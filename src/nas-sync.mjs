import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";
import { getBeijingNow, getWorkspaceDir, WORKSPACE_DIR } from "./drawer-store.mjs";

const execFileAsync = promisify(execFile);

const ALLOWED_ENTRIES = ["diaries", "topics", "state", "attachments", "data", "archive", "README.md", "AGENTS.md"];
const SKIP_BASENAMES = new Set([
  ".git",
  ".plugin-src",
  "workspaces",
  ".DS_Store",
  ".nas-sync-manifest.json",
  ".secrets.local.json",
  ".daemon.pid",
  ".daemon-status.json",
]);

const SSH_SAFE_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const IPV6_PURE_RE = /^[0-9a-fA-F:]+$/;

export const DEFAULT_NAS_CONFIG = {
  enabled: false,
  mode: "webdav",
  schedule: "manual",
  webdavUrl: "",
  webdavUser: "",
  webdavPass: "",
  webdavRemoteDir: "/GeminiBot",
  allowSelfSigned: false,
  tlsCertFingerprint: "",
  mountPath: "",
  sshHost: "",
  sshUser: "",
  sshPort: 22,
  sshRemoteDir: "/volume1/GeminiBot",
  lastSyncAt: null,
  lastStatus: "",
  lastFilesSynced: 0,
  lastError: "",
};

function getManifestPath() {
  return path.join(getWorkspaceDir(), "state/.nas-sync-manifest.json");
}

export function validateSshTarget({ sshHost, sshUser, sshPort = 22 } = {}) {
  const user = String(sshUser || "").trim();
  const host = String(sshHost || "").trim();
  const port = Number(sshPort ?? 22);

  if (!user || !SSH_SAFE_NAME_RE.test(user)) {
    throw new Error("SSH 用户名格式不合法（禁止以 '-' 开头、禁止空格或特殊字符）");
  }
  if (!host || host.startsWith("-")) {
    throw new Error("SSH 主机地址格式不合法（禁止以 '-' 开头）");
  }
  const isSafeHostnameOrV4 = SSH_SAFE_NAME_RE.test(host);
  const isSafeIpv6 = IPV6_PURE_RE.test(host) && net.isIP(host) === 6;
  if (!isSafeHostnameOrV4 && !isSafeIpv6) {
    throw new Error("SSH 主机地址格式不合法（仅支持安全域名、IPv4 或纯 IPv6 地址）");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("SSH 端口必须是 1 到 65535 之间的整数");
  }
  return { user, host, port };
}

export function normalizeTlsFingerprint(fp) {
  const raw = String(fp || "").trim();
  if (!raw) return "";
  const cleaned = raw.replace(/^sha-?256:/i, "").replace(/[:\s]/g, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleaned)) {
    throw new Error("WebDAV TLS 证书 SHA-256 指纹格式无效（需为 64 位十六进制字符）");
  }
  return cleaned;
}

export function getPlaintextWebdavWarning(cfg = {}) {
  const urlStr = String(cfg?.webdavUrl || "").trim().toLowerCase();
  const hasCreds = Boolean(String(cfg?.webdavUser || "").trim() || String(cfg?.webdavPass || "").trim());
  if (urlStr.startsWith("http://") && hasCreds) {
    return "⚠️ 安全警告：当前 WebDAV 使用明文 http:// 传输账号密码，建议改用 https:// 并配置 TLS 证书指纹。";
  }
  return "";
}

export function getNasEnvironmentInfo() {
  const hasUgreenApp = fsSync.existsSync("/Applications/UGREEN NAS.app");
  let mountedVolumes = [];
  try {
    mountedVolumes = fsSync
      .readdirSync("/Volumes")
      .filter((v) => v && v !== "Macintosh HD" && !v.startsWith("."))
      .map((v) => path.join("/Volumes", v));
  } catch {}
  return {
    hasUgreenApp,
    mountedVolumes,
    workspacePath: getWorkspaceDir(),
  };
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

export function webdavRequest(
  targetUrl,
  { method = "PROPFIND", headers = {}, body = null, user = "", pass = "", allowSelfSigned = false, tlsCertFingerprint = "" } = {}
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
    if (body !== null && body !== undefined) {
      reqHeaders["Content-Length"] = Buffer.byteLength(body);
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
        timeout: 15_000,
        ...tlsOpts,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode || 0,
            body: Buffer.concat(chunks).toString("utf-8"),
          });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("连接绿联 NAS 超时（15 秒），请检查外网地址与端口转发/组网"));
    });
    req.on("error", reject);
    if (body !== null && body !== undefined) req.write(body);
    req.end();
  });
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

export async function testNasConnection(cfg = {}) {
  const mode = cfg.mode || "webdav";
  const t0 = Date.now();

  if (mode === "mount") {
    const mp = String(cfg.mountPath || "").trim();
    if (!mp) return { ok: false, message: "请填写 NAS 共享挂载路径或绿联客户端本地同步目录" };
    const checkDir = fsSync.existsSync(mp) ? mp : path.dirname(mp);
    try {
      await fs.access(checkDir, fsSync.constants.W_OK);
      return { ok: true, latencyMs: Date.now() - t0, message: `目录可读写：${mp}` };
    } catch (e) {
      return { ok: false, message: `路径不可访问或无写入权限：${mp}（${e.message}）` };
    }
  }

  if (mode === "ssh") {
    let validated;
    try {
      validated = validateSshTarget(cfg);
    } catch (e) {
      return { ok: false, error: "INVALID_SSH_TARGET", message: e.message };
    }
    const { user, host, port } = validated;
    const rdir = String(cfg.sshRemoteDir || "/volume1/GeminiBot").trim();
    if (!rdir || /[\r\n\0]/.test(rdir)) {
      return { ok: false, error: "INVALID_SSH_TARGET", message: "SSH 远程目录格式不合法" };
    }
    try {
      const safeDir = rdir.replace(/'/g, "'\\''");
      const { stdout } = await execFileAsync(
        "ssh",
        [
          "-p",
          String(port),
          "-o",
          "BatchMode=yes",
          "-o",
          "ConnectTimeout=7",
          "-o",
          "StrictHostKeyChecking=accept-new",
          "--",
          `${user}@${host}`,
          `mkdir -p '${safeDir}' && echo OK`,
        ],
        { timeout: 10_000 }
      );
      if (!stdout.includes("OK")) throw new Error("SSH 未返回预期结果");
      return { ok: true, latencyMs: Date.now() - t0, message: `SSH 连通并确认目标目录可用：${user}@${host}:${rdir}` };
    } catch (e) {
      return { ok: false, message: `SSH 连接失败（需配置免密公钥）：${e.message}` };
    }
  }

  // WebDAV
  const urlStr = String(cfg.webdavUrl || "").trim();
  if (!urlStr) return { ok: false, message: "请填写绿联 NAS 的 WebDAV 访问地址" };
  const warning = getPlaintextWebdavWarning(cfg);
  try {
    const res = await webdavRequest(urlStr, {
      method: "PROPFIND",
      headers: { Depth: "0" },
      user: cfg.webdavUser,
      pass: cfg.webdavPass,
      allowSelfSigned: cfg.allowSelfSigned === true,
      tlsCertFingerprint: cfg.tlsCertFingerprint || "",
    });
    const latencyMs = Date.now() - t0;
    if (res.statusCode === 401 || res.statusCode === 403) {
      return {
        ok: false,
        statusCode: res.statusCode,
        latencyMs,
        ...(warning ? { warning } : {}),
        message: `账号或密码校验失败（HTTP ${res.statusCode}）`,
      };
    }
    if ([200, 204, 207, 301, 302, 405].includes(res.statusCode)) {
      return {
        ok: true,
        statusCode: res.statusCode,
        latencyMs,
        ...(warning ? { warning } : {}),
        message: `WebDAV 连接正常（HTTP ${res.statusCode}，${latencyMs}ms）${warning ? `；${warning}` : ""}`,
      };
    }
    return {
      ok: false,
      statusCode: res.statusCode,
      latencyMs,
      ...(warning ? { warning } : {}),
      message: `服务器返回状态 HTTP ${res.statusCode}`,
    };
  } catch (e) {
    return {
      ok: false,
      ...(warning ? { warning } : {}),
      message: `WebDAV 连接失败：${e.message}`,
    };
  }
}

async function collectSyncFiles() {
  const wsDir = getWorkspaceDir();
  const files = [];
  const walk = async (absPath, relPath) => {
    const st = await fs.stat(absPath).catch(() => null);
    if (!st) return;
    const base = path.basename(absPath);
    if (SKIP_BASENAMES.has(base) || base.endsWith(".tmp")) return;
    if (st.isDirectory()) {
      const children = await fs.readdir(absPath).catch(() => []);
      for (const ch of children) {
        await walk(path.join(absPath, ch), relPath ? `${relPath}/${ch}` : ch);
      }
    } else if (st.isFile()) {
      files.push({ absPath, relPath, size: st.size });
    }
  };
  for (const entry of ALLOWED_ENTRIES) {
    await walk(path.join(wsDir, entry), entry);
  }
  return files;
}

function parseRsyncCount(stdout) {
  let count = 0;
  for (const line of String(stdout || "").split(/\r?\n/)) {
    if (!line || line.endsWith("/")) continue;
    if (line.startsWith(">f") || line.startsWith("<f") || line.startsWith("cf")) count++;
  }
  return count;
}

function buildRsyncArgs(targetDest, extra = []) {
  const wsDir = getWorkspaceDir();
  const args = [
    "-az",
    "--delete",
    "--itemize-changes",
    ...extra,
    "--exclude=*.tmp",
    "--exclude=.nas-sync-manifest.json",
    "--exclude=.secrets.local.json",
    "--exclude=.daemon.pid",
    "--exclude=.daemon-status.json",
    "--exclude=.DS_Store",
  ];
  for (const dir of ["diaries", "topics", "state", "attachments", "data", "archive"]) {
    args.push(`--include=/${dir}/`, `--include=/${dir}/**`);
  }
  for (const f of ["README.md", "AGENTS.md"]) {
    args.push(`--include=/${f}`);
  }
  args.push("--exclude=*", `${wsDir}/`, targetDest);
  return args;
}

async function ensureWebdavDir(baseUrl, remoteDirRel, auth) {
  const segs = String(remoteDirRel || "").split("/").filter(Boolean);
  let cur = "";
  for (const seg of segs) {
    cur = cur ? `${cur}/${seg}` : seg;
    const url = joinRemoteUrl(baseUrl, cur) + "/";
    const res = await webdavRequest(url, { method: "MKCOL", ...auth });
    if (![200, 201, 204, 301, 405].includes(res.statusCode)) {
      // Ignore 405 (already exists) and try parent creation gracefully
    }
  }
}

export async function syncToNas(cfg = {}) {
  const mode = cfg.mode || "webdav";
  const nowStr = (() => {
    const { date, hhmm } = getBeijingNow();
    return `${date} ${hhmm}`;
  })();

  if (mode === "mount") {
    const mp = String(cfg.mountPath || "").trim();
    if (!mp) throw new Error("请先填写目标挂载或同步目录");
    await fs.mkdir(mp, { recursive: true });
    const dest = mp.endsWith("/") ? mp : `${mp}/`;
    const { stdout } = await execFileAsync("/usr/bin/rsync", buildRsyncArgs(dest), { timeout: 120_000 });
    const filesSynced = parseRsyncCount(stdout);
    return {
      ok: true,
      mode,
      filesSynced,
      syncedAt: nowStr,
      message: filesSynced > 0 ? `已镜像同步 ${filesSynced} 个变更文件到 NAS 目录` : "本地与 NAS 目录已完全一致（无需传输）",
    };
  }

  if (mode === "ssh") {
    const { user, host, port } = validateSshTarget(cfg);
    const rdir = String(cfg.sshRemoteDir || "/volume1/GeminiBot").trim();
    if (!rdir || /[\r\n\0]/.test(rdir)) {
      throw new Error("SSH 远程目录格式不合法");
    }
    const safeDir = rdir.replace(/'/g, "'\\''");
    await execFileAsync(
      "ssh",
      ["-p", String(port), "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=accept-new", "-o", "ConnectTimeout=8", "--", `${user}@${host}`, `mkdir -p '${safeDir}'`],
      { timeout: 12_000 }
    );
    const dest = `${user}@${host}:${rdir.endsWith("/") ? rdir : `${rdir}/`}`;
    const sshCmd = `ssh -p ${port} -o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new`;
    const { stdout } = await execFileAsync("/usr/bin/rsync", buildRsyncArgs(dest, ["-e", sshCmd]), { timeout: 180_000 });
    const filesSynced = parseRsyncCount(stdout);
    return {
      ok: true,
      mode,
      filesSynced,
      syncedAt: nowStr,
      message: filesSynced > 0 ? `已通过 SSH 镜像同步 ${filesSynced} 个文件` : "远程绿联 NAS 已是最新镜像",
    };
  }

  // WebDAV incremental mirror
  const urlStr = String(cfg.webdavUrl || "").trim();
  if (!urlStr) throw new Error("请先填写绿联 NAS WebDAV 地址");
  const warning = getPlaintextWebdavWarning(cfg);
  const auth = {
    user: cfg.webdavUser || "",
    pass: cfg.webdavPass || "",
    allowSelfSigned: cfg.allowSelfSigned === true,
    tlsCertFingerprint: cfg.tlsCertFingerprint || "",
  };
  const remoteBase = String(cfg.webdavRemoteDir || "/GeminiBot").replace(/^\/+|\/+$/g, "");
  const manifestPath = getManifestPath();
  let manifest = {};
  try {
    manifest = JSON.parse(await fs.readFile(manifestPath, "utf-8"));
  } catch {}

  const files = await collectSyncFiles();
  const createdDirs = new Set();
  if (remoteBase) {
    await ensureWebdavDir(urlStr, remoteBase, auth);
    createdDirs.add(remoteBase);
  }

  let filesSynced = 0;
  const nextManifest = {};
  for (const f of files) {
    const buf = await fs.readFile(f.absPath);
    const hash = crypto.createHash("sha1").update(buf).digest("hex");
    nextManifest[f.relPath] = `${f.size}:${hash}`;
    if (manifest[f.relPath] === nextManifest[f.relPath]) continue;

    const remoteFileRel = remoteBase ? `${remoteBase}/${f.relPath}` : f.relPath;
    const remoteDirRel = path.posix.dirname(remoteFileRel);
    if (remoteDirRel && remoteDirRel !== "." && !createdDirs.has(remoteDirRel)) {
      await ensureWebdavDir(urlStr, remoteDirRel, auth);
      createdDirs.add(remoteDirRel);
    }

    const putUrl = joinRemoteUrl(urlStr, remoteFileRel);
    const putRes = await webdavRequest(putUrl, {
      method: "PUT",
      headers: { "Content-Type": "application/octet-stream" },
      body: buf,
      ...auth,
    });
    if (putRes.statusCode < 200 || putRes.statusCode >= 300) {
      throw new Error(`上传 ${f.relPath} 失败（HTTP ${putRes.statusCode}）`);
    }
    filesSynced++;
  }

  await fs.mkdir(path.dirname(manifestPath), { recursive: true });
  await fs.writeFile(manifestPath, JSON.stringify(nextManifest, null, 2), "utf-8");

  return {
    ok: true,
    mode,
    filesSynced,
    totalScanned: files.length,
    syncedAt: nowStr,
    ...(warning ? { warning } : {}),
    message:
      filesSynced > 0
        ? `已增量镜像同步 ${filesSynced} 个变更文件至绿联 NAS（共扫描 ${files.length} 个核心文件）`
        : `全部 ${files.length} 个文件均与绿联 NAS 一致，无需上传`,
  };
}
