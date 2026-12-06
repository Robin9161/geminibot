import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { normalizeTlsFingerprint } from "../nas-sync.mjs";
import { createLogger } from "./log.mjs";
import { atomicWriteBuffer, renameWithRetry, withFileLock } from "./storage.mjs";

const log = createLogger("webdav-client");

const SKIP_FILE_NAMES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function sanitizeSyncRelPath(relPath) {
  const raw = String(relPath || "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!raw) return "";
  if (raw.includes("\0")) throw new Error(`同步路径包含非法空字节: ${raw}`);
  const segs = raw.split("/").filter(Boolean);
  for (const s of segs) {
    if (s === "." || s === "..") {
      throw new Error(`同步路径禁止穿越段: ${raw}`);
    }
  }
  return segs.map((s) => s.normalize("NFC")).join("/");
}

function joinRemoteUrl(baseUrl, remoteRelPath) {
  const u = new URL(baseUrl);
  const baseSegs = u.pathname.split("/").filter(Boolean);
  const relSegs = String(remoteRelPath || "")
    .split("/")
    .filter(Boolean)
    .map((s) => encodeURIComponent(s));
  u.pathname = "/" + [...baseSegs, ...relSegs].join("/");
  return u.toString();
}

function createPinnedTlsAgent(hostname, expectedFingerprint) {
  const agent = new https.Agent({ keepAlive: false });
  agent.createConnection = (opts, onReady) => {
    let settled = false;
    const done = (err, sock) => {
      if (settled) return;
      settled = true;
      onReady(err, sock);
    };
    const sniHost = opts.servername || hostname;
    const sock = tls.connect({
      host: opts.host,
      port: opts.port,
      ...(sniHost && net.isIP(sniHost) === 0 ? { servername: sniHost } : {}),
      rejectUnauthorized: false,
    });
    sock.once("error", (err) => done(err));
    sock.once("secureConnect", () => {
      try {
        const peer = sock.getPeerCertificate(false);
        const actualFp = String(peer?.fingerprint256 || "").replace(/:/g, "").toLowerCase();
        if (!actualFp || actualFp !== expectedFingerprint) {
          const err = new Error(
            `WebDAV TLS 证书 SHA-256 指纹不匹配（期望 ${expectedFingerprint}，实际 ${actualFp || "无证书"}）`
          );
          err.code = "TLS_FINGERPRINT_MISMATCH";
          sock.destroy(err);
          done(err);
          return;
        }
        done(null, sock);
      } catch (err) {
        sock.destroy(err);
        done(err);
      }
    });
    return sock;
  };
  return agent;
}

/**
 * 底层二进制/头信息完整 WebDAV HTTP 请求封装。
 */
export function webdavBinaryRequest(
  targetUrl,
  {
    method = "GET",
    headers = {},
    body = null,
    user = "",
    pass = "",
    allowSelfSigned = false,
    tlsCertFingerprint = "",
    timeoutMs = 20_000,
  } = {}
) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch {
      reject(new Error("WebDAV 地址格式无效，请检查 http:// 或 https://"));
      return;
    }
    if (!["http:", "https:"].includes(parsed.protocol)) {
      reject(new Error("WebDAV 仅支持 http:// 或 https:// 协议"));
      return;
    }

    const isHttps = parsed.protocol === "https:";
    const mod = isHttps ? https : http;
    let expectedFp = "";
    try {
      expectedFp = isHttps ? normalizeTlsFingerprint(tlsCertFingerprint) : "";
    } catch (err) {
      reject(err);
      return;
    }

    const reqHeaders = { ...headers };
    if (user) {
      reqHeaders.Authorization = "Basic " + Buffer.from(`${user}:${pass || ""}`).toString("base64");
    }
    const bodyBuf = body === null || body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf-8");
    if (bodyBuf !== null) {
      reqHeaders["Content-Length"] = bodyBuf.length;
    }

    const tlsOpts = {};
    if (isHttps) {
      if (expectedFp) {
        tlsOpts.agent = createPinnedTlsAgent(parsed.hostname, expectedFp);
      } else {
        tlsOpts.rejectUnauthorized = !Boolean(allowSelfSigned);
      }
    }

    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method,
        headers: reqHeaders,
        timeout: timeoutMs,
        ...tlsOpts,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          const buffer = Buffer.concat(chunks);
          const normHeaders = {};
          for (const [k, v] of Object.entries(res.headers || {})) {
            normHeaders[String(k).toLowerCase()] = v;
          }
          resolve({
            statusCode: res.statusCode || 0,
            headers: normHeaders,
            buffer,
            body: buffer.toString("utf-8"),
          });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error(`连接绿联 NAS WebDAV 超时（${Math.round(timeoutMs / 1000)} 秒）`));
    });
    req.on("error", reject);
    if (bodyBuf !== null) req.write(bodyBuf);
    req.end();
  });
}

function decodeXmlEntities(str) {
  return String(str || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function extractXmlTagText(block, tagName) {
  const re = new RegExp(`<(?:[A-Za-z0-9_-]+:)?${tagName}\\b[^>]*>([\\s\\S]*?)<\\/(?:[A-Za-z0-9_-]+:)?${tagName}>`, "i");
  const m = block.match(re);
  return m ? decodeXmlEntities(m[1].trim()) : "";
}

function normalizeEtagHeader(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  return s.replace(/^W\//i, "").trim();
}

function parseWebdavPropfindEntries(xmlBody, baseUrl, remoteBase, { requestRelDir = "" } = {}) {
  const entries = [];
  const baseUrlPath = decodeURIComponent(new URL(baseUrl).pathname).replace(/\/+$/, "");
  const cleanBase = String(remoteBase || "").replace(/^\/+|\/+$/g, "");
  const prefixSegs = [
    ...baseUrlPath.split("/").filter(Boolean),
    ...cleanBase.split("/").filter(Boolean),
  ];
  const expectedPrefix = (prefixSegs.length ? `/${prefixSegs.join("/")}/` : "/").normalize("NFC");
  const reqDirClean = sanitizeSyncRelPath(requestRelDir);

  const responseBlocks =
    xmlBody.match(/<(?:[A-Za-z0-9_-]+:)?response\b[^>]*>[\s\S]*?<\/(?:[A-Za-z0-9_-]+:)?response>/gi) || [];

  for (const block of responseBlocks) {
    const isDir = /<(?:[A-Za-z0-9_-]+:)?collection\b/i.test(block);
    const rawHref = extractXmlTagText(block, "href");
    if (!rawHref) continue;

    let hrefPath = rawHref;
    if (/^https?:\/\//i.test(hrefPath)) {
      try {
        hrefPath = new URL(hrefPath).pathname;
      } catch {}
    }
    try {
      hrefPath = decodeURIComponent(hrefPath);
    } catch {}
    hrefPath = hrefPath.normalize("NFC");

    const trimmedHref = hrefPath.replace(/\/+$/, "");
    const prefixNoSlash = expectedPrefix.replace(/\/+$/, "");
    let rel = "";
    if (hrefPath.startsWith(expectedPrefix)) {
      rel = hrefPath.slice(expectedPrefix.length);
    } else if (prefixNoSlash && trimmedHref === prefixNoSlash) {
      rel = "";
    } else if (cleanBase && hrefPath.includes(`/${cleanBase}/`)) {
      rel = hrefPath.split(`/${cleanBase}/`).slice(1).join(`/${cleanBase}/`);
    } else {
      rel = hrefPath.replace(/^\/+/, "");
    }
    rel = rel.replace(/^\/+|\/+$/g, "");
    if (!rel || rel === reqDirClean) continue;

    const cleanRel = sanitizeSyncRelPath(rel);
    const sizeStr = extractXmlTagText(block, "getcontentlength");
    const size = sizeStr !== "" && Number.isFinite(Number(sizeStr)) ? Number(sizeStr) : 0;
    const etag = normalizeEtagHeader(extractXmlTagText(block, "getetag"));
    const lastModStr = extractXmlTagText(block, "getlastmodified");
    const lastModifiedMs = lastModStr ? Date.parse(lastModStr) || 0 : 0;

    entries.push({
      name: path.posix.basename(cleanRel),
      relPath: cleanRel,
      isDir: Boolean(isDir || rawHref.endsWith("/")),
      size,
      etag,
      lastModifiedMs,
    });
  }
  return entries;
}

function shouldFilterListedEntry(relPath, excludePrefixes = []) {
  const base = path.posix.basename(relPath);
  if (!base || SKIP_FILE_NAMES.has(base) || base.endsWith(".tmp") || base.endsWith(".lock")) return true;
  for (const rawPref of excludePrefixes) {
    const p = String(rawPref || "").replace(/\/+$/, "");
    if (!p) continue;
    if (relPath === p || relPath.startsWith(`${p}/`)) return true;
  }
  return false;
}

/**
 * 创建统一 SyncBackend 接口的 WebDAV 后端（MacBook 外网穿透 & 通用 WebDAV）。
 */
export function createWebDavBackend(cfg = {}) {
  const baseUrl = String(cfg.webdavUrl || "").trim();
  if (!baseUrl) throw new Error("请先配置 WebDAV 地址");
  const remoteBase = String(cfg.webdavRemoteDir || "/GeminiBot").replace(/^\/+|\/+$/g, "");
  const auth = {
    user: cfg.webdavUser || "",
    pass: cfg.webdavPass || "",
    allowSelfSigned: cfg.allowSelfSigned === true,
    tlsCertFingerprint: cfg.tlsCertFingerprint || "",
  };
  const createdDirs = new Set();
  let supportsConditionalHeaders = cfg._forceNoConditionalHeaders ? false : null;

  const fullRemoteRel = (relPath) => {
    const clean = sanitizeSyncRelPath(relPath);
    if (!remoteBase) return clean;
    return clean ? `${remoteBase}/${clean}` : remoteBase;
  };

  async function ensureDir(relDir = "") {
    const clean = sanitizeSyncRelPath(relDir);
    const combined = fullRemoteRel(clean);
    if (!combined) return;
    const segs = combined.split("/").filter(Boolean);
    let cur = "";
    for (const seg of segs) {
      cur = cur ? `${cur}/${seg}` : seg;
      if (createdDirs.has(cur)) continue;
      const url = joinRemoteUrl(baseUrl, cur) + "/";
      const res = await webdavBinaryRequest(url, { method: "MKCOL", ...auth });
      if ([200, 201, 204, 301, 405].includes(res.statusCode)) {
        createdDirs.add(cur);
        continue;
      }
      if (res.statusCode === 401 || res.statusCode === 403) {
        throw new Error(`WebDAV 创建目录权限不足（HTTP ${res.statusCode}）：${cur}`);
      }
      throw new Error(`创建 WebDAV 远端目录 ${cur} 失败（HTTP ${res.statusCode}）`);
    }
  }

  async function listDir(relDir = "") {
    const cleanDir = sanitizeSyncRelPath(relDir);
    const targetRel = fullRemoteRel(cleanDir);
    const url = targetRel ? `${joinRemoteUrl(baseUrl, targetRel)}/` : `${joinRemoteUrl(baseUrl, "")}`;
    const res = await webdavBinaryRequest(url, {
      method: "PROPFIND",
      headers: { Depth: "1" },
      ...auth,
    });
    if (res.statusCode === 404) return [];
    if (res.statusCode === 401 || res.statusCode === 403) {
      throw new Error(`WebDAV 列举目录鉴权失败（HTTP ${res.statusCode}）`);
    }
    if (res.statusCode !== 207 && res.statusCode !== 200) {
      throw new Error(`WebDAV PROPFIND(Depth:1) 失败（HTTP ${res.statusCode}）`);
    }
    const raw = parseWebdavPropfindEntries(res.body || "", baseUrl, remoteBase, { requestRelDir: cleanDir });
    const out = [];
    for (const ent of raw) {
      if (ent.relPath === cleanDir) continue;
      if (cleanDir && !ent.relPath.startsWith(`${cleanDir}/`)) continue;
      const under = cleanDir ? ent.relPath.slice(cleanDir.length + 1) : ent.relPath;
      if (!under || under.includes("/")) continue;
      if (SKIP_FILE_NAMES.has(ent.name) || ent.name.endsWith(".tmp") || ent.name.endsWith(".lock")) continue;
      out.push(ent);
    }
    return out;
  }

  async function listTree(relRoot = "", { excludePrefixes = [".versions/", ".snapshots/", "sync/"] } = {}) {
    const cleanRoot = sanitizeSyncRelPath(relRoot);
    const targetRel = fullRemoteRel(cleanRoot);
    const url = targetRel ? `${joinRemoteUrl(baseUrl, targetRel)}/` : `${joinRemoteUrl(baseUrl, "")}`;

    const res = await webdavBinaryRequest(url, {
      method: "PROPFIND",
      headers: { Depth: "infinity" },
      ...auth,
    });
    if (res.statusCode === 404) return [];
    if (res.statusCode === 401) throw new Error("WebDAV 鉴权失败（HTTP 401）");

    if (res.statusCode === 207 || res.statusCode === 200) {
      const parsed = parseWebdavPropfindEntries(res.body || "", baseUrl, remoteBase, { requestRelDir: cleanRoot });
      return parsed.filter((ent) => !ent.isDir && !shouldFilterListedEntry(ent.relPath, excludePrefixes));
    }

    // 回退 Depth: 1 BFS（避免 Depth: infinity 被服务器禁用，并跳过排除目录提速）
    if ([400, 403, 405, 501].includes(res.statusCode)) {
      const files = [];
      const queue = [cleanRoot];
      const visited = new Set();
      while (queue.length) {
        const dirRel = queue.shift();
        if (visited.has(dirRel)) continue;
        visited.add(dirRel);
        if (dirRel && shouldFilterListedEntry(dirRel, excludePrefixes)) continue;
        const children = await listDir(dirRel);
        for (const ch of children) {
          if (shouldFilterListedEntry(ch.relPath, excludePrefixes)) continue;
          if (ch.isDir) {
            if (!visited.has(ch.relPath)) queue.push(ch.relPath);
          } else {
            files.push(ch);
          }
        }
      }
      return files;
    }

    throw new Error(`WebDAV PROPFIND(listTree) 失败（HTTP ${res.statusCode}）`);
  }

  async function statFile(relPath) {
    const clean = sanitizeSyncRelPath(relPath);
    if (!clean) return { exists: false, size: 0, etag: "", lastModifiedMs: 0 };
    const url = joinRemoteUrl(baseUrl, fullRemoteRel(clean));
    const res = await webdavBinaryRequest(url, {
      method: "PROPFIND",
      headers: { Depth: "0" },
      ...auth,
    });
    if (res.statusCode === 404) {
      return { exists: false, size: 0, etag: "", lastModifiedMs: 0 };
    }
    if (res.statusCode === 401 || res.statusCode === 403) {
      throw new Error(`WebDAV stat 鉴权失败（HTTP ${res.statusCode}）`);
    }
    if (res.statusCode === 207 || res.statusCode === 200) {
      const parsed = parseWebdavPropfindEntries(res.body || "", baseUrl, remoteBase, { requestRelDir: "" });
      const exact = parsed.find((x) => x.relPath === clean) || parsed[0];
      if (exact) {
        return {
          exists: true,
          size: exact.size,
          etag: exact.etag || normalizeEtagHeader(res.headers?.etag),
          lastModifiedMs: exact.lastModifiedMs || (res.headers?.["last-modified"] ? Date.parse(res.headers["last-modified"]) || 0 : 0),
        };
      }
      // 某些简化服务器对 PROPFIND Depth:0 返回 200 但仅带响应头
      const hRes = await webdavBinaryRequest(url, { method: "HEAD", ...auth });
      if (hRes.statusCode === 404) return { exists: false, size: 0, etag: "", lastModifiedMs: 0 };
      return {
        exists: hRes.statusCode >= 200 && hRes.statusCode < 300,
        size: Number(hRes.headers?.["content-length"] || 0),
        etag: normalizeEtagHeader(hRes.headers?.etag),
        lastModifiedMs: hRes.headers?.["last-modified"] ? Date.parse(hRes.headers["last-modified"]) || 0 : 0,
      };
    }
    const headRes = await webdavBinaryRequest(url, { method: "HEAD", ...auth });
    if (headRes.statusCode === 404) return { exists: false, size: 0, etag: "", lastModifiedMs: 0 };
    if (headRes.statusCode >= 200 && headRes.statusCode < 300) {
      return {
        exists: true,
        size: Number(headRes.headers?.["content-length"] || 0),
        etag: normalizeEtagHeader(headRes.headers?.etag),
        lastModifiedMs: headRes.headers?.["last-modified"] ? Date.parse(headRes.headers["last-modified"]) || 0 : 0,
      };
    }
    throw new Error(`WebDAV statFile(${clean}) 失败（HTTP ${headRes.statusCode}）`);
  }

  async function getBuffer(relPath) {
    const clean = sanitizeSyncRelPath(relPath);
    if (!clean) return { ok: false, notFound: true, statusCode: 404 };
    const url = joinRemoteUrl(baseUrl, fullRemoteRel(clean));
    const res = await webdavBinaryRequest(url, { method: "GET", ...auth });
    if (res.statusCode === 404) {
      return { ok: false, notFound: true, statusCode: 404 };
    }
    if (res.statusCode === 401 || res.statusCode === 403) {
      throw new Error(`WebDAV 下载鉴权失败（HTTP ${res.statusCode}）：${clean}`);
    }
    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`WebDAV 下载 ${clean} 失败（HTTP ${res.statusCode}）`);
    }
    return {
      ok: true,
      statusCode: res.statusCode,
      buffer: res.buffer,
      etag: normalizeEtagHeader(res.headers?.etag),
      lastModifiedMs: res.headers?.["last-modified"] ? Date.parse(res.headers["last-modified"]) || 0 : 0,
    };
  }

  async function putBuffer(relPath, buf, { ifMatch = null, ifNoneMatch = null, maxRetries = 3, baseDelayMs = 150 } = {}) {
    const clean = sanitizeSyncRelPath(relPath);
    if (!clean) throw new Error("putBuffer 缺少有效的相对路径");
    const parentDir = path.posix.dirname(clean);
    if (parentDir && parentDir !== ".") {
      await ensureDir(parentDir);
    } else if (remoteBase) {
      await ensureDir("");
    }

    const url = joinRemoteUrl(baseUrl, fullRemoteRel(clean));
    const bodyBuf = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf ?? ""), "utf-8");

    // 若服务端已知不支持条件写，或发起前预先检查条件降低盲覆竞态
    if (supportsConditionalHeaders === false && (ifMatch || ifNoneMatch)) {
      const curStat = await statFile(clean);
      if (ifNoneMatch === "*" && curStat.exists) {
        return { ok: false, conflict: true, statusCode: 412, currentEtag: curStat.etag };
      }
      if (ifMatch && (!curStat.exists || curStat.etag !== normalizeEtagHeader(ifMatch))) {
        return { ok: false, conflict: true, statusCode: 412, currentEtag: curStat.etag };
      }
    }

    let lastErr = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      try {
        const headers = { "Content-Type": "application/octet-stream" };
        if (supportsConditionalHeaders !== false) {
          if (ifMatch) headers["If-Match"] = normalizeEtagHeader(ifMatch);
          if (ifNoneMatch) headers["If-None-Match"] = String(ifNoneMatch);
        }
        const putRes = await webdavBinaryRequest(url, {
          method: "PUT",
          headers,
          body: bodyBuf,
          ...auth,
        });
        if (putRes.statusCode === 401 || putRes.statusCode === 403) {
          throw new Error(`WebDAV 上传鉴权失败（HTTP ${putRes.statusCode}）：${clean}`);
        }
        if (putRes.statusCode === 412) {
          supportsConditionalHeaders = true;
          return { ok: false, conflict: true, statusCode: 412 };
        }
        if ((ifMatch || ifNoneMatch) && [400, 501].includes(putRes.statusCode)) {
          // 服务端不支持条件写头，标记降级为预检 + 无条件 PUT
          supportsConditionalHeaders = false;
          const curStat = await statFile(clean);
          if (ifNoneMatch === "*" && curStat.exists) {
            return { ok: false, conflict: true, statusCode: 412, currentEtag: curStat.etag };
          }
          if (ifMatch && (!curStat.exists || curStat.etag !== normalizeEtagHeader(ifMatch))) {
            return { ok: false, conflict: true, statusCode: 412, currentEtag: curStat.etag };
          }
          const retryPlain = await webdavBinaryRequest(url, {
            method: "PUT",
            headers: { "Content-Type": "application/octet-stream" },
            body: bodyBuf,
            ...auth,
          });
          if (retryPlain.statusCode === 401 || retryPlain.statusCode === 403) {
            throw new Error(`WebDAV 上传鉴权失败（HTTP ${retryPlain.statusCode}）：${clean}`);
          }
          if (retryPlain.statusCode >= 200 && retryPlain.statusCode < 300) {
            let etag = normalizeEtagHeader(retryPlain.headers?.etag);
            if (!etag) {
              const st = await statFile(clean).catch(() => null);
              etag = st?.etag || "";
            }
            return { ok: true, statusCode: retryPlain.statusCode, etag };
          }
          lastErr = new Error(`WebDAV 上传 ${clean} 失败（HTTP ${retryPlain.statusCode}）`);
        } else if (putRes.statusCode >= 200 && putRes.statusCode < 300) {
          let etag = normalizeEtagHeader(putRes.headers?.etag);
          if (!etag) {
            const st = await statFile(clean).catch(() => null);
            etag = st?.etag || "";
          }
          return { ok: true, statusCode: putRes.statusCode, etag };
        } else {
          lastErr = new Error(`WebDAV 上传 ${clean} 失败（HTTP ${putRes.statusCode}）`);
        }
      } catch (err) {
        if (/鉴权失败/.test(String(err?.message || ""))) throw err;
        lastErr = err;
      }
      if (attempt < maxRetries) {
        await sleep(baseDelayMs * 2 ** attempt);
      }
    }
    throw lastErr;
  }

  async function deleteFile(relPath) {
    const clean = sanitizeSyncRelPath(relPath);
    if (!clean) return { ok: true };
    const url = joinRemoteUrl(baseUrl, fullRemoteRel(clean));
    const res = await webdavBinaryRequest(url, { method: "DELETE", ...auth });
    if (res.statusCode === 404 || (res.statusCode >= 200 && res.statusCode < 300)) {
      return { ok: true, statusCode: res.statusCode };
    }
    throw new Error(`WebDAV 删除 ${clean} 失败（HTTP ${res.statusCode}）`);
  }

  async function moveToVersionBackup(relPath, todayDate) {
    const clean = sanitizeSyncRelPath(relPath);
    if (!clean) return { ok: true, backedUp: false };
    const got = await getBuffer(clean);
    if (!got.ok || !got.buffer) {
      return { ok: true, backedUp: false };
    }
    const verRel = `.versions/${todayDate}/${clean}`;
    await putBuffer(verRel, got.buffer).catch((err) => {
      log.warn("WebDAV 保留旧版副本失败，跳过版本留存", { relPath: clean, error: err?.message });
    });
    await deleteFile(clean);
    return { ok: true, backedUp: true, versionRelPath: verRel };
  }

  return {
    kind: "webdav",
    remoteBase,
    ensureDir,
    listDir,
    listTree,
    statFile,
    getBuffer,
    putBuffer,
    deleteFile,
    moveToVersionBackup,
  };
}

/**
 * 计算本地/挂载盘文件的确定性 ETag（小文本与状态文件精确按内容 SHA-1；>2MB 大附件按尺寸+时间戳）。
 */
async function computeMountEtag(absPath, st) {
  if (!st || !st.isFile()) return "";
  if (st.size <= 2 * 1024 * 1024) {
    const buf = await fs.readFile(absPath);
    const sha1 = crypto.createHash("sha1").update(buf).digest("hex");
    return `"${sha1}"`;
  }
  return `"sz-${st.size}-${Math.floor(st.mtimeMs)}"`;
}

function isWithinMountRoot(candidate, root) {
  if (!candidate || !root) return false;
  const normRoot = process.platform === "win32" ? root.toLowerCase() : root;
  const normCand = process.platform === "win32" ? candidate.toLowerCase() : candidate;
  const prefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
  return normCand === normRoot || normCand.startsWith(prefix);
}

function resolveWithinMount(mountRoot, relPath) {
  const clean = sanitizeSyncRelPath(relPath);
  const rootAbs = path.resolve(mountRoot);
  if (!clean) return { absPath: rootAbs, cleanRel: "" };
  const absPath = path.resolve(rootAbs, ...clean.split("/"));
  if (!isWithinMountRoot(absPath, rootAbs)) {
    throw new Error(`挂载目录越界访问被拦截: ${relPath}`);
  }
  return { absPath, cleanRel: clean };
}

async function resolveWithinMountReal(mountRoot, relPath) {
  const { absPath, cleanRel } = resolveWithinMount(mountRoot, relPath);
  const rootAbs = path.resolve(mountRoot);
  if (!cleanRel) return { absPath, cleanRel };

  let rootLst = null;
  try {
    rootLst = await fs.lstat(rootAbs);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (!rootLst) {
    return { absPath, cleanRel };
  }

  const realRoot = await fs.realpath(rootAbs).catch(() => rootAbs);
  const parts = cleanRel.split("/").filter(Boolean);
  let cur = rootAbs;
  for (const seg of parts) {
    cur = path.join(cur, seg);
    let lst = null;
    try {
      lst = await fs.lstat(cur);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    if (!lst) break;
    if (lst.isSymbolicLink()) {
      throw new Error(`挂载目录禁止访问符号链接: ${cleanRel}`);
    }
    const realCur = await fs.realpath(cur).catch(() => null);
    if (!isWithinMountRoot(realCur, realRoot)) {
      throw new Error(`挂载目录符号链接越界被拦截: ${cleanRel}`);
    }
  }
  return { absPath, cleanRel };
}

/**
 * 创建统一 SyncBackend 接口的挂载盘后端（Windows Z:\GeminiBot / macOS SMB），
 * 与 WebDavBackend 共享完全相同的 sync/ 目录协议并采用 atomicWriteBuffer 防止另一端读到半写文件。
 */
export function createMountDirBackend(mountPath) {
  const mp = String(mountPath || "").trim();
  if (!mp) throw new Error("请先配置 NAS 共享挂载路径");
  const rootAbs = path.resolve(mp);

  async function ensureDir(relDir = "") {
    const { absPath } = await resolveWithinMountReal(rootAbs, relDir);
    await fs.mkdir(absPath, { recursive: true });
  }

  async function listDir(relDir = "") {
    const { absPath, cleanRel } = await resolveWithinMountReal(rootAbs, relDir);
    const ents = await fs.readdir(absPath, { withFileTypes: true }).catch(() => []);
    const out = [];
    for (const ent of ents) {
      if (!ent.name || SKIP_FILE_NAMES.has(ent.name) || ent.name.endsWith(".tmp") || ent.name.endsWith(".lock")) continue;
      if (ent.isSymbolicLink()) continue;
      const full = path.join(absPath, ent.name);
      const childRel = cleanRel ? `${cleanRel}/${ent.name.normalize("NFC")}` : ent.name.normalize("NFC");
      if (ent.isDirectory()) {
        out.push({
          name: ent.name.normalize("NFC"),
          relPath: childRel,
          isDir: true,
          size: 0,
          etag: "",
          lastModifiedMs: 0,
        });
      } else if (ent.isFile()) {
        const st = await fs.stat(full).catch(() => null);
        if (!st) continue;
        const etag = await computeMountEtag(full, st).catch(() => "");
        out.push({
          name: ent.name.normalize("NFC"),
          relPath: childRel,
          isDir: false,
          size: st.size,
          etag,
          lastModifiedMs: st.mtimeMs,
        });
      }
    }
    return out;
  }

  async function listTree(relRoot = "", { excludePrefixes = [".versions/", ".snapshots/", "sync/"] } = {}) {
    const { absPath, cleanRel } = await resolveWithinMountReal(rootAbs, relRoot);
    const out = [];
    const visitedReal = new Set();
    const realRoot = await fs.realpath(rootAbs).catch(() => rootAbs);

    const walk = async (curAbs, curRel) => {
      const ents = await fs.readdir(curAbs, { withFileTypes: true }).catch(() => []);
      for (const ent of ents) {
        if (!ent.name || ent.isSymbolicLink()) continue;
        const childRel = curRel ? `${curRel}/${ent.name.normalize("NFC")}` : ent.name.normalize("NFC");
        if (shouldFilterListedEntry(childRel, excludePrefixes)) continue;
        const full = path.join(curAbs, ent.name);
        const real = await fs.realpath(full).catch(() => null);
        if (!isWithinMountRoot(real, realRoot)) continue;

        if (ent.isDirectory()) {
          const normReal = process.platform === "win32" ? String(real).toLowerCase() : String(real);
          if (visitedReal.has(normReal)) continue;
          visitedReal.add(normReal);
          await walk(full, childRel);
        } else if (ent.isFile()) {
          const st = await fs.stat(full).catch(() => null);
          if (!st) continue;
          const etag = await computeMountEtag(full, st).catch(() => "");
          out.push({
            name: ent.name.normalize("NFC"),
            relPath: childRel,
            isDir: false,
            size: st.size,
            etag,
            lastModifiedMs: st.mtimeMs,
          });
        }
      }
    };

    if (fsSync.existsSync(absPath)) {
      await walk(absPath, cleanRel);
    }
    return out;
  }

  async function statFile(relPath) {
    const { absPath, cleanRel } = await resolveWithinMountReal(rootAbs, relPath);
    if (!cleanRel) return { exists: false, size: 0, etag: "", lastModifiedMs: 0 };
    const st = await fs.lstat(absPath).catch(() => null);
    if (!st || st.isSymbolicLink() || !st.isFile()) return { exists: false, size: 0, etag: "", lastModifiedMs: 0 };
    return {
      exists: true,
      size: st.size,
      etag: await computeMountEtag(absPath, st).catch(() => ""),
      lastModifiedMs: st.mtimeMs,
    };
  }

  async function getBuffer(relPath) {
    const { absPath, cleanRel } = await resolveWithinMountReal(rootAbs, relPath);
    if (!cleanRel) return { ok: false, notFound: true, statusCode: 404 };
    return withFileLock(absPath, async () => {
      try {
        const lst = await fs.lstat(absPath);
        if (lst.isSymbolicLink() || !lst.isFile()) return { ok: false, notFound: true, statusCode: 404 };
        const [st, buffer] = await Promise.all([fs.stat(absPath), fs.readFile(absPath)]);
        const sha1 = crypto.createHash("sha1").update(buffer).digest("hex");
        const etag = st.size <= 2 * 1024 * 1024 ? `"${sha1}"` : `"sz-${st.size}-${Math.floor(st.mtimeMs)}"`;
        return {
          ok: true,
          statusCode: 200,
          buffer,
          etag,
          lastModifiedMs: st.mtimeMs,
        };
      } catch (err) {
        if (err?.code === "ENOENT") return { ok: false, notFound: true, statusCode: 404 };
        throw err;
      }
    });
  }

  async function putBuffer(relPath, buf, { ifMatch = null, ifNoneMatch = null } = {}) {
    const { absPath, cleanRel } = await resolveWithinMountReal(rootAbs, relPath);
    if (!cleanRel) throw new Error("putBuffer 缺少有效路径");
    const bodyBuf = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf ?? ""), "utf-8");

    return withFileLock(absPath, async () => {
      const lst = await fs.lstat(absPath).catch(() => null);
      if (lst?.isSymbolicLink()) {
        throw new Error(`禁止向符号链接写入: ${cleanRel}`);
      }
      const st = lst && lst.isFile() ? lst : null;
      if (ifNoneMatch === "*" && st) {
        return { ok: false, conflict: true, statusCode: 412 };
      }
      if (ifMatch) {
        if (!st) return { ok: false, conflict: true, statusCode: 412 };
        const curEtag = await computeMountEtag(absPath, st).catch(() => "");
        if (curEtag !== normalizeEtagHeader(ifMatch)) {
          return { ok: false, conflict: true, statusCode: 412, currentEtag: curEtag };
        }
      }
      await atomicWriteBuffer(absPath, bodyBuf);
      const nextStat = await fs.stat(absPath);
      const nextEtag =
        nextStat.size <= 2 * 1024 * 1024
          ? `"${crypto.createHash("sha1").update(bodyBuf).digest("hex")}"`
          : `"sz-${nextStat.size}-${Math.floor(nextStat.mtimeMs)}"`;
      return { ok: true, statusCode: st ? 200 : 201, etag: nextEtag };
    });
  }

  async function deleteFile(relPath) {
    const { absPath, cleanRel } = await resolveWithinMountReal(rootAbs, relPath);
    if (!cleanRel) return { ok: true };
    return withFileLock(absPath, async () => {
      await fs.unlink(absPath).catch((err) => {
        if (err?.code !== "ENOENT") throw err;
      });
      return { ok: true, statusCode: 200 };
    });
  }

  async function moveToVersionBackup(relPath, todayDate) {
    const { absPath, cleanRel } = await resolveWithinMountReal(rootAbs, relPath);
    if (!cleanRel || !fsSync.existsSync(absPath)) {
      return { ok: true, backedUp: false };
    }
    const verRel = `.versions/${todayDate}/${cleanRel}`;
    const verAbsBase = (await resolveWithinMountReal(rootAbs, verRel)).absPath;
    await withFileLock(absPath, async () => {
      if (!fsSync.existsSync(absPath)) return;
      await fs.mkdir(path.dirname(verAbsBase), { recursive: true });
      let dest = verAbsBase;
      if (fsSync.existsSync(dest)) {
        dest = `${verAbsBase}.${Date.now()}`;
      }
      try {
        await renameWithRetry(absPath, dest);
      } catch (err) {
        if (err?.code === "EXDEV") {
          await fs.copyFile(absPath, dest);
          await fs.unlink(absPath).catch(() => {});
        } else {
          throw err;
        }
      }
    });
    return { ok: true, backedUp: true, versionRelPath: verRel };
  }

  return {
    kind: "mount",
    remoteBase: "",
    mountPath: rootAbs,
    ensureDir,
    listDir,
    listTree,
    statFile,
    getBuffer,
    putBuffer,
    deleteFile,
    moveToVersionBackup,
  };
}

/**
 * 根据本机配置 + secrets 构造统一 SyncBackend（双向同步支持 WebDAV 与 Mount）。
 */
export function createSyncBackend(cfg = {}, secrets = {}) {
  const mode = cfg?.mode || "webdav";
  if (mode === "mount") {
    return createMountDirBackend(cfg.mountPath);
  }
  if (mode === "webdav") {
    return createWebDavBackend({
      ...cfg,
      webdavPass: secrets?.nasWebdavPass || cfg?.webdavPass || "",
    });
  }
  throw new Error(`多设备双向同步当前支持「WebDAV」或「挂载目录（如 Z:\\GeminiBot）」，暂不支持 ${mode} 模式`);
}
