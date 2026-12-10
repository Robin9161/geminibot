import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { getLocalDeviceStorePath } from "./local-device-store.mjs";
import { createLogger } from "./log.mjs";
import {
  buildManualUpgradeGuide,
  compareSemver,
  extractHighlightsFromMarkdown,
  getRecentReleaseNotes,
  getReleaseNotesForVersion,
  isNewerVersion,
  parseSemver,
  RELEASE_API_LATEST_URL,
  RELEASE_PAGE_URL,
} from "./release-notes.mjs";
import { atomicWriteBuffer, atomicWriteJson, readJsonStrict, withFileLock } from "./storage.mjs";
import { APP_VERSION } from "./version.mjs";

const log = createLogger("update-manager");

/**
 * 热更新严格白名单：仅允许覆盖这 5 个核心插件产物，严禁碰触 mcp_config.json 或任意脚本。
 */
export const ALLOWED_UPDATE_FILES = Object.freeze([
  "bin/app.html",
  "bin/server.mjs",
  "bin/feishu-daemon.mjs",
  "plugin.json",
  "assets/logo.svg",
]);

export const OFFICIAL_UPDATE_HOSTS = Object.freeze([
  "api.github.com",
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "raw.githubusercontent.com",
]);

export const DEFAULT_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_BUNDLE_GZ_BYTES = 25 * 1024 * 1024;
const MAX_BUNDLE_JSON_BYTES = 60 * 1024 * 1024;
const MAX_REDIRECT_HOPS = 4;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

const DEFAULT_UPDATE_STATE = Object.freeze({
  version: 1,
  lastCheckedAt: 0,
  etag: "",
  latestRelease: null,
  dismissedVersion: "",
  lastSeenVersion: "",
  pendingReloadVersion: "",
  pendingReloadInstalledAt: 0,
  mirrorManifestUrl: "",
  autoCheck: true,
  lastError: "",
  sourceUsed: "",
});

export function getUpdateStatePath({ env = process.env } = {}) {
  const override = String(env?.GEMINIBOT_UPDATE_STATE_FILE || "").trim();
  if (override) return path.resolve(override);
  return path.join(path.dirname(getLocalDeviceStorePath({ env })), "update-state.json");
}

function isPrivateOrLocalHost(hostname) {
  const h = String(hostname || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return true;
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h === "::1") return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h) || /^0\./.test(h)) {
    return true;
  }
  const m172 = h.match(/^172\.(\d+)\./);
  if (m172 && Number(m172[1]) >= 16 && Number(m172[1]) <= 31) return true;
  if (/^(?:fc|fd|fe80):/i.test(h)) return true;
  return false;
}

export function validateUpdateUrl(
  rawUrl,
  { allowLoopback = false, allowedHosts = null, requireHttps = true } = {}
) {
  const s = String(rawUrl || "").trim();
  if (!s) return { ok: false, error: "更新源地址不能为空" };
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    return { ok: false, error: "更新源 URL 格式无效" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "更新源 URL 禁止内嵌账号或密码" };
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  if (parsed.protocol === "http:") {
    if (!(allowLoopback && isLoopback)) {
      return { ok: false, error: "更新源必须使用 HTTPS 加密协议" };
    }
  } else if (parsed.protocol !== "https:") {
    return { ok: false, error: "更新源仅支持 HTTPS 协议" };
  }
  if (requireHttps && parsed.protocol !== "https:" && !(allowLoopback && isLoopback)) {
    return { ok: false, error: "更新源必须使用 HTTPS 协议" };
  }
  if (!allowLoopback && isPrivateOrLocalHost(host)) {
    return { ok: false, error: "禁止指向内网或回环地址作为更新源" };
  }
  if (Array.isArray(allowedHosts) && allowedHosts.length > 0 && !(allowLoopback && isLoopback)) {
    const allowedSet = new Set(allowedHosts.map((x) => String(x).toLowerCase()));
    if (!allowedSet.has(host)) {
      return { ok: false, error: `下载地址域名不在受信任白名单内：${host}` };
    }
  }
  return { ok: true, url: parsed.toString(), parsed };
}

function normalizeStoredRelease(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const version = String(raw.version || "").trim().replace(/^v/i, "");
  if (!parseSemver(version)) return null;
  const highlights = Array.isArray(raw.highlights)
    ? raw.highlights.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 8)
    : [];
  const bundleSha256 = String(raw.bundleSha256 || "").trim().toLowerCase();
  return {
    version,
    tagName: String(raw.tagName || `v${version}`).trim(),
    publishedAt: String(raw.publishedAt || "").trim(),
    title: String(raw.title || `GeminiBot v${version}`).trim().slice(0, 140),
    summary: String(raw.summary || "").trim().slice(0, 400),
    highlights,
    notes: String(raw.notes || "").trim().slice(0, 12_000),
    minNodeVersion: String(raw.minNodeVersion || "22.5.0").trim(),
    releaseUrl: String(raw.releaseUrl || RELEASE_PAGE_URL).trim(),
    bundleUrl: String(raw.bundleUrl || "").trim(),
    bundleSha256: SHA256_HEX_RE.test(bundleSha256) ? bundleSha256 : "",
    bundleSize: Math.max(0, Number(raw.bundleSize || 0)),
    source: String(raw.source || "github").trim(),
  };
}

function normalizeUpdateState(raw) {
  const base = { ...DEFAULT_UPDATE_STATE };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  return {
    version: 1,
    lastCheckedAt: Number.isFinite(Number(raw.lastCheckedAt)) ? Number(raw.lastCheckedAt) : 0,
    etag: typeof raw.etag === "string" ? raw.etag.slice(0, 200) : "",
    latestRelease: normalizeStoredRelease(raw.latestRelease),
    dismissedVersion: typeof raw.dismissedVersion === "string" ? raw.dismissedVersion.trim().replace(/^v/i, "") : "",
    lastSeenVersion: typeof raw.lastSeenVersion === "string" ? raw.lastSeenVersion.trim().replace(/^v/i, "") : "",
    pendingReloadVersion:
      typeof raw.pendingReloadVersion === "string" ? raw.pendingReloadVersion.trim().replace(/^v/i, "") : "",
    pendingReloadInstalledAt: Number.isFinite(Number(raw.pendingReloadInstalledAt))
      ? Number(raw.pendingReloadInstalledAt)
      : 0,
    mirrorManifestUrl: typeof raw.mirrorManifestUrl === "string" ? raw.mirrorManifestUrl.trim().slice(0, 500) : "",
    autoCheck: raw.autoCheck !== false,
    lastError: typeof raw.lastError === "string" ? raw.lastError.slice(0, 400) : "",
    sourceUsed: typeof raw.sourceUsed === "string" ? raw.sourceUsed.slice(0, 120) : "",
  };
}

export async function loadUpdateState({ env = process.env } = {}) {
  const statePath = getUpdateStatePath({ env });
  const raw = await readJsonStrict(statePath, { fallback: () => ({ ...DEFAULT_UPDATE_STATE }) }).catch(() => ({
    ...DEFAULT_UPDATE_STATE,
  }));
  return normalizeUpdateState(raw);
}

async function saveUpdateState(nextState, { env = process.env } = {}) {
  const statePath = getUpdateStatePath({ env });
  const normalized = normalizeUpdateState(nextState);
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  await withFileLock(statePath, async () => {
    await atomicWriteJson(statePath, normalized);
  });
  return normalized;
}

/**
 * 安全 HTTP 获取二进制数据：带超时、重定向逐跳域名校验、严格大小上限防 OOM/炸弹。
 */
async function fetchBufferSafe(
  rawUrl,
  {
    headers = {},
    timeoutMs = 8000,
    maxBytes = MAX_MANIFEST_BYTES,
    allowLoopback = false,
    allowedHosts = null,
    fetchImpl = globalThis.fetch,
  } = {}
) {
  if (typeof fetchImpl !== "function") {
    throw new Error("当前 Node 运行时缺少 fetch API");
  }
  let currentUrl = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const check = validateUpdateUrl(currentUrl, { allowLoopback, allowedHosts });
    if (!check.ok) throw new Error(check.error);

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error("请求超时")), timeoutMs);
    let resp;
    try {
      resp = await fetchImpl(check.url, {
        method: "GET",
        redirect: "manual",
        signal: ctrl.signal,
        headers: {
          "User-Agent": `GeminiBot-Studio/${APP_VERSION}`,
          ...headers,
        },
      });
    } catch (err) {
      clearTimeout(timer);
      const msg = err?.name === "AbortError" ? `网络请求超时（>${Math.round(timeoutMs / 1000)}秒）` : err?.message || "网络请求失败";
      throw new Error(msg);
    }

    if (resp.status >= 300 && resp.status < 400 && resp.headers?.get?.("location")) {
      clearTimeout(timer);
      if (hop >= MAX_REDIRECT_HOPS) throw new Error("更新下载重定向次数过多");
      currentUrl = new URL(resp.headers.get("location"), check.url).toString();
      // 跨跳重定向不透传 If-None-Match 等头
      headers = { "User-Agent": `GeminiBot-Studio/${APP_VERSION}` };
      continue;
    }

    if (resp.status === 304) {
      clearTimeout(timer);
      return { status: 304, notModified: true, etag: resp.headers?.get?.("etag") || "", buffer: Buffer.alloc(0) };
    }

    if (!resp.ok) {
      clearTimeout(timer);
      throw new Error(`远端返回 HTTP ${resp.status}`);
    }

    const contentLen = Number(resp.headers?.get?.("content-length") || 0);
    if (contentLen > maxBytes) {
      clearTimeout(timer);
      throw new Error(`下载体积超出安全上限（${contentLen} > ${maxBytes} 字节）`);
    }

    try {
      const chunks = [];
      let total = 0;
      if (resp.body && typeof resp.body.getReader === "function") {
        const reader = resp.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const buf = Buffer.from(value);
          total += buf.length;
          if (total > maxBytes) {
            try {
              await reader.cancel();
            } catch {}
            throw new Error(`下载体积超出安全上限（>${maxBytes} 字节）`);
          }
          chunks.push(buf);
        }
      } else {
        const ab = await resp.arrayBuffer();
        const buf = Buffer.from(ab);
        if (buf.length > maxBytes) throw new Error(`下载体积超出安全上限（>${maxBytes} 字节）`);
        chunks.push(buf);
      }
      return {
        status: resp.status,
        notModified: false,
        etag: resp.headers?.get?.("etag") || "",
        buffer: Buffer.concat(chunks),
      };
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error("更新下载重定向失败");
}

function parseReleasePayloadToManifest(payload, { sourceLabel = "github", fallbackReleaseUrl = RELEASE_PAGE_URL } = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("远端版本清单格式无效");
  }

  // Case 1: 结构化 release-manifest.json
  if (payload.schema === "geminibot.release.manifest" || (payload.version && !payload.tag_name)) {
    const ver = String(payload.version || "").trim().replace(/^v/i, "");
    if (!parseSemver(ver)) throw new Error(`版本号格式无效：${payload.version}`);
    const notes = String(payload.notes || payload.body || "").trim();
    const highlights = Array.isArray(payload.highlights) && payload.highlights.length
      ? payload.highlights.map((x) => String(x || "").trim()).filter(Boolean).slice(0, 8)
      : extractHighlightsFromMarkdown(notes);
    return normalizeStoredRelease({
      version: ver,
      tagName: payload.tagName || `v${ver}`,
      publishedAt: payload.publishedAt || "",
      title: payload.title || `GeminiBot v${ver}`,
      summary: payload.summary || highlights[0] || "",
      highlights,
      notes,
      minNodeVersion: payload.minNodeVersion || "22.5.0",
      releaseUrl: payload.releaseUrl || fallbackReleaseUrl,
      bundleUrl: payload.bundleUrl || "",
      bundleSha256: payload.bundleSha256 || "",
      bundleSize: Number(payload.bundleSize || 0),
      source: sourceLabel,
    });
  }

  // Case 2: GitHub Releases API JSON
  const tagName = String(payload.tag_name || "").trim();
  const ver = tagName.replace(/^v/i, "");
  if (!parseSemver(ver)) {
    throw new Error(`GitHub Release 标签无法解析为语义化版本：${tagName || "(空)"}`);
  }
  const body = String(payload.body || "").trim();
  const highlights = extractHighlightsFromMarkdown(body);
  const assets = Array.isArray(payload.assets) ? payload.assets : [];
  const manifestAsset = assets.find((a) => String(a?.name || "").toLowerCase() === "release-manifest.json");
  const bundleAsset = assets.find((a) => /\.bundle\.json\.gz$/i.test(String(a?.name || "")));

  const baseRelease = normalizeStoredRelease({
    version: ver,
    tagName,
    publishedAt: String(payload.published_at || payload.created_at || ""),
    title: String(payload.name || `GeminiBot v${ver}`).trim(),
    summary: highlights[0] || `GeminiBot v${ver} 已发布`,
    highlights,
    notes: body,
    minNodeVersion: "22.5.0",
    releaseUrl: String(payload.html_url || fallbackReleaseUrl),
    bundleUrl: String(bundleAsset?.browser_download_url || ""),
    bundleSha256: "",
    bundleSize: Number(bundleAsset?.size || 0),
    source: sourceLabel,
  });

  return {
    release: baseRelease,
    manifestAssetUrl: String(manifestAsset?.browser_download_url || ""),
  };
}

/**
 * 组装前端与诊断面板所需的标准化更新摘要（纯本地计算，<1ms）。
 */
export function buildUpdateSummary(state, currentVersion = APP_VERSION) {
  const st = normalizeUpdateState(state);
  const curVer = String(currentVersion || APP_VERSION).trim().replace(/^v/i, "");
  const latest = st.latestRelease;

  // 如果当前运行版本已经 >= 待重载版本，说明用户已完成重载生效
  const stillPendingReload = Boolean(
    st.pendingReloadVersion && isNewerVersion(st.pendingReloadVersion, curVer)
  );
  const hasUpdate = Boolean(latest && isNewerVersion(latest.version, curVer));
  const dismissed = Boolean(hasUpdate && st.dismissedVersion && st.dismissedVersion === latest.version);
  const canAutoUpdate = Boolean(
    hasUpdate &&
      latest?.bundleUrl &&
      latest?.bundleSha256 &&
      SHA256_HEX_RE.test(latest.bundleSha256)
  );

  const currentNotes = getReleaseNotesForVersion(curVer) || getRecentReleaseNotes(1)[0] || null;
  const shouldShowWhatsNew = Boolean(
    currentNotes &&
      currentNotes.version === curVer &&
      (!st.lastSeenVersion || isNewerVersion(curVer, st.lastSeenVersion))
  );

  const targetVersionForGuide = hasUpdate ? latest.version : curVer;
  const manualGuide = buildManualUpgradeGuide({
    version: targetVersionForGuide,
    releaseUrl: latest?.releaseUrl || RELEASE_PAGE_URL,
  });

  return {
    currentVersion: curVer,
    hasUpdate,
    dismissed,
    showBadge: Boolean(stillPendingReload || (hasUpdate && !dismissed)),
    canAutoUpdate,
    pendingReloadVersion: stillPendingReload ? st.pendingReloadVersion : "",
    pendingReloadInstalledAt: stillPendingReload ? st.pendingReloadInstalledAt : 0,
    latest: latest
      ? {
          ...latest,
          isNewer: hasUpdate,
        }
      : null,
    lastCheckedAt: st.lastCheckedAt,
    lastError: st.lastError,
    sourceUsed: st.sourceUsed,
    autoCheck: st.autoCheck,
    mirrorManifestUrl: st.mirrorManifestUrl,
    shouldShowWhatsNew,
    currentReleaseNotes: currentNotes,
    recentReleaseNotes: getRecentReleaseNotes(6),
    manualGuide,
  };
}

export async function getCachedUpdateSummary({ currentVersion = APP_VERSION, env = process.env } = {}) {
  const st = await loadUpdateState({ env });
  const curVer = String(currentVersion || APP_VERSION).trim().replace(/^v/i, "");
  if (st.pendingReloadVersion && !isNewerVersion(st.pendingReloadVersion, curVer)) {
    st.pendingReloadVersion = "";
    st.pendingReloadInstalledAt = 0;
    await saveUpdateState(st, { env }).catch(() => {});
  }
  return buildUpdateSummary(st, curVer);
}

/**
 * 从 GitHub Releases（及可选镜像源）检查最新版本并写入本地节流缓存。
 */
export async function checkForUpdate({
  force = false,
  currentVersion = APP_VERSION,
  env = process.env,
  fetchImpl = globalThis.fetch,
  nowFn = Date.now,
  timeoutMs = 6000,
} = {}) {
  const state = await loadUpdateState({ env });
  const nowMs = nowFn();
  const allowLoopback = env?.GEMINIBOT_ALLOW_LOOPBACK_UPDATE === "1";

  if (!force && !state.autoCheck) {
    return { ok: true, skipped: true, reason: "AUTO_CHECK_DISABLED", summary: buildUpdateSummary(state, currentVersion) };
  }

  if (!force && state.lastCheckedAt > 0 && nowMs - state.lastCheckedAt < DEFAULT_CHECK_INTERVAL_MS) {
    return { ok: true, cached: true, summary: buildUpdateSummary(state, currentVersion) };
  }

  const primaryUrl = String(env?.GEMINIBOT_UPDATE_API_URL || RELEASE_API_LATEST_URL).trim();
  const sources = [];
  if (state.mirrorManifestUrl) {
    sources.push({ url: state.mirrorManifestUrl, label: "mirror", allowedHosts: null, useEtag: false });
  }
  sources.push({
    url: primaryUrl,
    label: "github",
    allowedHosts: allowLoopback ? null : OFFICIAL_UPDATE_HOSTS,
    useEtag: true,
  });

  let lastErr = "";
  for (const src of sources) {
    try {
      const headers = { Accept: "application/vnd.github+json, application/json" };
      if (src.useEtag && !force && state.etag) {
        headers["If-None-Match"] = state.etag;
      }
      const res = await fetchBufferSafe(src.url, {
        headers,
        timeoutMs,
        maxBytes: MAX_MANIFEST_BYTES,
        allowLoopback,
        allowedHosts: src.allowedHosts,
        fetchImpl,
      });

      if (res.notModified) {
        state.lastCheckedAt = nowMs;
        state.lastError = "";
        state.sourceUsed = src.label;
        await saveUpdateState(state, { env });
        return { ok: true, notModified: true, summary: buildUpdateSummary(state, currentVersion) };
      }

      const json = JSON.parse(res.buffer.toString("utf-8"));
      const parsed = parseReleasePayloadToManifest(json, { sourceLabel: src.label });

      let finalRelease = null;
      if (parsed && parsed.release) {
        finalRelease = parsed.release;
        // 如果 GitHub Release 附带了 release-manifest.json，补充拉取结构化亮点与 SHA-256
        if (parsed.manifestAssetUrl) {
          try {
            const mRes = await fetchBufferSafe(parsed.manifestAssetUrl, {
              headers: { Accept: "application/json" },
              timeoutMs,
              maxBytes: MAX_MANIFEST_BYTES,
              allowLoopback,
              allowedHosts: allowLoopback ? null : OFFICIAL_UPDATE_HOSTS,
              fetchImpl,
            });
            const mJson = JSON.parse(mRes.buffer.toString("utf-8"));
            const rich = parseReleasePayloadToManifest(mJson, {
              sourceLabel: src.label,
              fallbackReleaseUrl: finalRelease.releaseUrl,
            });
            if (rich && !rich.release && rich.version) {
              finalRelease = {
                ...finalRelease,
                ...rich,
                releaseUrl: rich.releaseUrl || finalRelease.releaseUrl,
              };
            }
          } catch (manifestErr) {
            log.warn("拉取 release-manifest.json 失败，已降级使用 GitHub Release 基础信息", {
              error: manifestErr?.message,
            });
          }
        }
      } else {
        finalRelease = parsed;
      }

      if (!finalRelease) throw new Error("未解析到有效版本信息");

      state.lastCheckedAt = nowMs;
      state.latestRelease = finalRelease;
      state.lastError = "";
      state.sourceUsed = src.label;
      if (src.useEtag && res.etag) state.etag = res.etag;
      await saveUpdateState(state, { env });
      return { ok: true, summary: buildUpdateSummary(state, currentVersion) };
    } catch (err) {
      lastErr = `${src.label}: ${err?.message || "检查失败"}`;
      log.warn("检查更新源失败，尝试下一个源或保留缓存", { source: src.label, error: err?.message });
    }
  }

  state.lastError = lastErr || "检查更新失败，请稍后重试";
  await saveUpdateState(state, { env }).catch(() => {});
  return {
    ok: false,
    error: state.lastError,
    summary: buildUpdateSummary(state, currentVersion),
  };
}

/**
 * 校验并解包预构建更新包（.bundle.json.gz）：
 * 1) 强校验整包 SHA-256；
 * 2) 限制解压大小防 gzip 炸弹；
 * 3) 校验版本号 > 当前版本防降级攻击；
 * 4) 严格按 5 文件白名单校验每个文件的 SHA-256 与 plugin.json 版本号。
 */
export function verifyAndUnpackBundle(
  gzBuffer,
  { expectedVersion, expectedSha256, currentVersion = APP_VERSION, nodeVersion = process.versions.node } = {}
) {
  if (!Buffer.isBuffer(gzBuffer) || gzBuffer.length === 0) {
    throw new Error("下载的更新包为空");
  }
  const cleanExpectedSha = String(expectedSha256 || "").trim().toLowerCase();
  if (!SHA256_HEX_RE.test(cleanExpectedSha)) {
    throw new Error("缺少合法的 SHA-256 校验值，已拒绝自动安装");
  }
  const actualSha = crypto.createHash("sha256").update(gzBuffer).digest("hex").toLowerCase();
  if (actualSha !== cleanExpectedSha) {
    throw new Error(`更新包 SHA-256 校验不匹配（期望 ${cleanExpectedSha.slice(0, 12)}…，实际 ${actualSha.slice(0, 12)}…），已中止安装`);
  }

  let jsonText;
  try {
    const raw = zlib.gunzipSync(gzBuffer, { maxOutputLength: MAX_BUNDLE_JSON_BYTES });
    jsonText = raw.toString("utf-8");
  } catch (err) {
    throw new Error(`解压更新包失败：${err?.message || "格式损坏"}`);
  }

  let bundle;
  try {
    bundle = JSON.parse(jsonText);
  } catch {
    throw new Error("更新包内部 JSON 损坏，无法解析");
  }

  if (bundle?.schema !== "geminibot.plugin.bundle" || Number(bundle?.formatVersion) !== 1) {
    throw new Error("不支持的更新包格式版本");
  }
  const bundleVer = String(bundle.version || "").trim().replace(/^v/i, "");
  const expVer = String(expectedVersion || "").trim().replace(/^v/i, "");
  if (!parseSemver(bundleVer) || (expVer && bundleVer !== expVer)) {
    throw new Error(`更新包版本号异常（包内 ${bundleVer || "空"}，清单 ${expVer || "空"}）`);
  }
  if (!isNewerVersion(bundleVer, currentVersion)) {
    throw new Error(`更新包版本 v${bundleVer} 不高于当前版本 v${currentVersion}，已阻止降级覆盖`);
  }
  if (bundle.minNodeVersion && compareSemver(nodeVersion, bundle.minNodeVersion) < 0) {
    throw new Error(`新版本 v${bundleVer} 要求 Node.js >= ${bundle.minNodeVersion}（当前为 v${nodeVersion}），请先升级 Node.js`);
  }

  const filesObj = bundle.files;
  if (!filesObj || typeof filesObj !== "object" || Array.isArray(filesObj)) {
    throw new Error("更新包缺少文件清单");
  }

  const keys = Object.keys(filesObj).sort();
  const allowedSorted = [...ALLOWED_UPDATE_FILES].sort();
  if (keys.length !== allowedSorted.length || keys.some((k, idx) => k !== allowedSorted[idx])) {
    throw new Error("更新包文件清单与安全白名单不一致，已拒绝安装");
  }

  const unpacked = new Map();
  for (const relPath of ALLOWED_UPDATE_FILES) {
    const entry = filesObj[relPath];
    if (!entry || typeof entry !== "object") {
      throw new Error(`更新包缺少文件：${relPath}`);
    }
    const enc = entry.encoding === "base64" ? "base64" : "utf8";
    const buf = Buffer.from(String(entry.content ?? ""), enc);
    if (!buf.length) {
      throw new Error(`更新包内文件为空：${relPath}`);
    }
    const fileSha = String(entry.sha256 || "").trim().toLowerCase();
    if (!SHA256_HEX_RE.test(fileSha)) {
      throw new Error(`更新包内文件缺少合法 SHA-256：${relPath}`);
    }
    const actualFileSha = crypto.createHash("sha256").update(buf).digest("hex").toLowerCase();
    if (actualFileSha !== fileSha) {
      throw new Error(`更新包内文件哈希校验失败：${relPath}`);
    }
    unpacked.set(relPath, buf);
  }

  // 额外校验 plugin.json 内容版本号与包版本一致
  let pluginMeta;
  try {
    pluginMeta = JSON.parse(unpacked.get("plugin.json").toString("utf-8"));
  } catch {
    throw new Error("更新包内 plugin.json 不是合法 JSON");
  }
  if (String(pluginMeta?.version || "").trim() !== bundleVer) {
    throw new Error(`更新包内 plugin.json 版本（${pluginMeta?.version}）与包版本（${bundleVer}）不一致`);
  }

  return { ok: true, version: bundleVer, files: unpacked };
}

/**
 * 解析当前已安装的 GeminiBot 插件目录。
 */
export function resolveInstalledPluginDir({ pluginDir = null, env = process.env } = {}) {
  if (pluginDir) return path.resolve(pluginDir);
  if (env?.ANTIGRAVITY_PLUGIN_DIR) return path.resolve(env.ANTIGRAVITY_PLUGIN_DIR);

  // 若当前运行的是打包后的 <pluginDir>/bin/server.mjs，优先识别其父目录
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const candidate = path.basename(here) === "bin" ? path.dirname(here) : null;
    if (candidate && fsSync.existsSync(path.join(candidate, "plugin.json"))) {
      return candidate;
    }
  } catch {}

  return path.join(os.homedir(), ".gemini", "config", "plugins", "geminibot");
}

function tryKickstartMacFeishuDaemon({ env = process.env } = {}) {
  if (process.platform !== "darwin") return;
  if (env?.GEMINIBOT_DISABLE_DAEMON_RESTART === "1") return;
  if (typeof process.getuid !== "function") return;
  const uid = process.getuid();
  const plistPath = path.join(os.homedir(), "Library", "LaunchAgents", "com.geminibot.feishu-daemon.plist");
  if (!fsSync.existsSync(plistPath)) return;
  execFile("launchctl", ["kickstart", "-k", `gui/${uid}/com.geminibot.feishu-daemon`], { timeout: 5000 }, () => {});
}

/**
 * 一键下载、强制校验并原子热替换插件文件（绝不覆盖 mcp_config.json；任一步失败自动回滚）。
 */
export async function applyPluginUpdate({
  currentVersion = APP_VERSION,
  pluginDir = null,
  env = process.env,
  fetchImpl = globalThis.fetch,
  nowFn = Date.now,
  allowGitDir = false,
  writeFileFn = atomicWriteBuffer,
} = {}) {
  const allowLoopback = env?.GEMINIBOT_ALLOW_LOOPBACK_UPDATE === "1";
  let state = await loadUpdateState({ env });
  const targetDir = resolveInstalledPluginDir({ pluginDir, env });

  // 防止开发源码仓库被热更新误覆盖
  if (!allowGitDir && fsSync.existsSync(path.join(targetDir, ".git"))) {
    const summary = buildUpdateSummary(state, currentVersion);
    return {
      ok: false,
      fallbackRequired: true,
      error: "检测到当前目录为 Git 源码仓库，已阻止热覆盖以保护本地代码，请改用 git pull && npm run install:plugin 升级。",
      manualGuide: summary.manualGuide,
      summary,
    };
  }

  // 若本地还没有有效最新版本或缺少校验和，先强制查一次远端
  if (!state.latestRelease || !isNewerVersion(state.latestRelease.version, currentVersion) || !state.latestRelease.bundleSha256) {
    const checked = await checkForUpdate({ force: true, currentVersion, env, fetchImpl, nowFn });
    state = await loadUpdateState({ env });
    if (!checked.ok && !state.latestRelease) {
      return {
        ok: false,
        fallbackRequired: true,
        error: checked.error || "无法连接更新源，请使用下方手动升级方式",
        manualGuide: checked.summary.manualGuide,
        summary: checked.summary,
      };
    }
  }

  const latest = state.latestRelease;
  const curSummary = buildUpdateSummary(state, currentVersion);
  if (!latest || !isNewerVersion(latest.version, currentVersion)) {
    return {
      ok: true,
      alreadyUpToDate: true,
      installedVersion: currentVersion,
      requiresReload: false,
      summary: curSummary,
    };
  }

  if (!latest.bundleUrl || !SHA256_HEX_RE.test(latest.bundleSha256 || "")) {
    return {
      ok: false,
      fallbackRequired: true,
      error: `v${latest.version} 暂未附带免编译校验包（release-manifest.json + bundle），请使用下方一键复制指令升级。`,
      manualGuide: curSummary.manualGuide,
      summary: curSummary,
    };
  }

  // 允许官方 GitHub 域名，以及用户显式配置的镜像站同源域名
  const allowedBundleHosts = [...OFFICIAL_UPDATE_HOSTS];
  if (state.mirrorManifestUrl) {
    const mirrorCheck = validateUpdateUrl(state.mirrorManifestUrl, { allowLoopback });
    if (mirrorCheck.ok) {
      allowedBundleHosts.push(mirrorCheck.parsed.hostname.toLowerCase());
    }
  }

  let gzBuf;
  try {
    const dl = await fetchBufferSafe(latest.bundleUrl, {
      timeoutMs: 45_000,
      maxBytes: MAX_BUNDLE_GZ_BYTES,
      allowLoopback,
      allowedHosts: allowLoopback ? null : allowedBundleHosts,
      fetchImpl,
    });
    gzBuf = dl.buffer;
  } catch (err) {
    return {
      ok: false,
      fallbackRequired: true,
      error: `下载更新包失败：${err?.message || "网络异常"}`,
      manualGuide: curSummary.manualGuide,
      summary: curSummary,
    };
  }

  let unpacked;
  try {
    unpacked = verifyAndUnpackBundle(gzBuf, {
      expectedVersion: latest.version,
      expectedSha256: latest.bundleSha256,
      currentVersion,
    });
  } catch (err) {
    return {
      ok: false,
      fallbackRequired: true,
      error: err?.message || "更新包安全校验未通过",
      manualGuide: curSummary.manualGuide,
      summary: curSummary,
    };
  }

  await fs.mkdir(path.join(targetDir, "bin"), { recursive: true });
  await fs.mkdir(path.join(targetDir, "assets"), { recursive: true });
  const lockTarget = path.join(targetDir, ".update.lock");

  let rolledBack = false;
  try {
    await withFileLock(lockTarget, async () => {
      // 1) 备份现有白名单文件（内存 + 磁盘 .update-backup），绝不碰 mcp_config.json
      const backupDir = path.join(targetDir, ".update-backup");
      await fs.mkdir(path.join(backupDir, "bin"), { recursive: true });
      await fs.mkdir(path.join(backupDir, "assets"), { recursive: true });

      const originals = new Map();
      for (const relPath of ALLOWED_UPDATE_FILES) {
        const abs = path.join(targetDir, ...relPath.split("/"));
        const bakAbs = path.join(backupDir, ...relPath.split("/"));
        if (fsSync.existsSync(abs)) {
          const prevBuf = await fs.readFile(abs);
          originals.set(relPath, prevBuf);
          await atomicWriteBuffer(bakAbs, prevBuf);
        } else {
          originals.set(relPath, null);
        }
      }

      // 2) 依次原子写入新文件；若任一步失败立即回滚
      const written = [];
      try {
        for (const relPath of ALLOWED_UPDATE_FILES) {
          const abs = path.join(targetDir, ...relPath.split("/"));
          await writeFileFn(abs, unpacked.files.get(relPath));
          written.push(relPath);
        }
      } catch (writeErr) {
        rolledBack = true;
        for (const relPath of written) {
          const abs = path.join(targetDir, ...relPath.split("/"));
          const orig = originals.get(relPath);
          try {
            if (orig !== null) {
              await atomicWriteBuffer(abs, orig);
            } else if (fsSync.existsSync(abs)) {
              await fs.unlink(abs);
            }
          } catch (rbErr) {
            log.error("热更新回滚单文件失败", { relPath, error: rbErr?.message });
          }
        }
        throw writeErr;
      }
    });
  } catch (err) {
    return {
      ok: false,
      rolledBack,
      fallbackRequired: true,
      error: `写入更新文件失败${rolledBack ? "（已自动回滚至原版本）" : ""}：${err?.message || "权限或文件占用"}`,
      manualGuide: curSummary.manualGuide,
      summary: curSummary,
    };
  }

  state.pendingReloadVersion = unpacked.version;
  state.pendingReloadInstalledAt = nowFn();
  state.dismissedVersion = "";
  state.lastError = "";
  await saveUpdateState(state, { env });

  tryKickstartMacFeishuDaemon({ env });

  return {
    ok: true,
    installedVersion: unpacked.version,
    previousVersion: currentVersion,
    requiresReload: true,
    pluginDir: targetDir,
    summary: buildUpdateSummary(state, currentVersion),
  };
}

/**
 * 忽略指定版本提醒，或保存自动检查 / 备用镜像源配置。
 */
export async function updatePreferences({
  dismissVersion = undefined,
  mirrorManifestUrl = undefined,
  autoCheck = undefined,
  currentVersion = APP_VERSION,
  env = process.env,
} = {}) {
  const allowLoopback = env?.GEMINIBOT_ALLOW_LOOPBACK_UPDATE === "1";
  const state = await loadUpdateState({ env });

  if (dismissVersion !== undefined) {
    state.dismissedVersion = String(dismissVersion || "").trim().replace(/^v/i, "");
  }
  if (autoCheck !== undefined) {
    state.autoCheck = Boolean(autoCheck);
  }
  if (mirrorManifestUrl !== undefined) {
    const clean = String(mirrorManifestUrl || "").trim();
    if (!clean) {
      state.mirrorManifestUrl = "";
    } else {
      const check = validateUpdateUrl(clean, { allowLoopback });
      if (!check.ok) {
        return { ok: false, error: check.error, summary: buildUpdateSummary(state, currentVersion) };
      }
      state.mirrorManifestUrl = check.url;
    }
  }

  await saveUpdateState(state, { env });
  return { ok: true, summary: buildUpdateSummary(state, currentVersion) };
}

/**
 * 标记当前版本的「升级后首开新功能播报」已读。
 */
export async function ackWhatsNew({ version = APP_VERSION, env = process.env } = {}) {
  const state = await loadUpdateState({ env });
  const clean = String(version || APP_VERSION).trim().replace(/^v/i, "");
  if (parseSemver(clean)) {
    state.lastSeenVersion = clean;
    await saveUpdateState(state, { env });
  }
  return { ok: true, summary: buildUpdateSummary(state, version) };
}
