import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { promisify } from "node:util";
import { getLocalDate, getLocalNow, getWorkspaceDir } from "./drawer-store.mjs";
import { createLogger } from "./lib/log.mjs";
import {
  atomicWriteBuffer,
  atomicWriteJson,
  CorruptFileError,
  readJsonStrict,
  renameWithRetry,
  withFileLock,
} from "./lib/storage.mjs";

const execFileAsync = promisify(execFile);
const log = createLogger("nas-sync");

const ALLOWED_ENTRIES = [
  "diaries",
  "topics",
  "digests",
  "reviews",
  "state",
  "attachments",
  "data",
  "archive",
  "README.md",
  "AGENTS.md",
];
const SKIP_BASENAMES = new Set([
  ".git",
  ".plugin-src",
  "workspaces",
  ".DS_Store",
  "Thumbs.db",
  "desktop.ini",
  "bridge-config.json",
  "local-device.json",
  "device.json",
  "secrets.json",
  ".writer.lock.json",
  ".feishu-pair.json",
  ".migrated.json",
  ".nas-sync-manifest.json",
  ".nas-sync-manifest-v2.json",
  ".remote-attachments.json",
  ".secrets.local.json",
  ".daemon.pid",
  ".daemon-status.json",
  ".server-status.json",
  ".routine.lock",
  ".decision-reminder.lock",
  "feishu-daemon-launch.cmd",
  ".versions",
  ".snapshots",
  ".deadletter",
  "sync-cache",
]);

const MAX_SNAPSHOTS = 8;
const SSH_SAFE_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const IPV6_PURE_RE = /^[0-9a-fA-F:]+$/;

export const DEFAULT_NAS_CONFIG = {
  enabled: false,
  mode: "webdav",
  syncMode: "backup",
  schedule: "manual",
  autoIntervalSec: 60,
  lazyAttachmentThresholdBytes: 1024 * 1024,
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
  excludeThreads: false,
  lastSyncAt: null,
  lastStatus: "",
  lastFilesSynced: 0,
  lastError: "",
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getManifestPath(workspaceDir = getWorkspaceDir()) {
  return path.join(workspaceDir, "state/.nas-sync-manifest.json");
}

export function getIsoWeekLabel(dateStr = getLocalDate()) {
  const parts = String(dateStr || "").split("-").map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return getIsoWeekLabel(getLocalDate());
  }
  const [y, m, d] = parts;
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dayNum = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - dayNum);
  const isoYear = dt.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const weekNo = Math.ceil(((dt - yearStart) / 86_400_000 + 1) / 7);
  return `${isoYear}-W${String(weekNo).padStart(2, "0")}`;
}

function findExecutable(name, extraCandidates = []) {
  const candidates = [...extraCandidates];
  const pathEnv = process.env.PATH || process.env.Path || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];

  for (const dir of dirs) {
    for (const ext of exts) {
      candidates.push(path.join(dir, `${name}${ext}`));
    }
  }

  for (const c of candidates) {
    if (!c) continue;
    try {
      const st = fsSync.statSync(c);
      if (st.isFile()) return c;
    } catch {}
  }
  return null;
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

let cachedNasEnvInfo = null;

export function parseWindowsNetUseDrives(output = "") {
  const drives = [];
  const seen = new Set();
  for (const rawLine of String(output || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^([^\\:]*?)\b([A-Za-z]:)\s+(\\\\[^\s]+)/);
    if (!m) continue;
    const status = (m[1] || "").trim().toLowerCase();
    if (/^(unavailable|disconnected|不可用|已断开|断开)/.test(status)) continue;
    const root = `${m[2].toUpperCase()}\\`;
    if (!seen.has(root)) {
      seen.add(root);
      drives.push(root);
    }
  }
  return drives.sort();
}

function detectWindowsUgreenApp() {
  const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const candidates = [
    path.join(process.env.ProgramFiles || "C:\\Program Files", "UGREEN NAS"),
    process.env["ProgramFiles(x86)"] ? path.join(process.env["ProgramFiles(x86)"], "UGREEN NAS") : "",
    path.join(appData, "UGREEN_Nas_Pro"),
    path.join(appData, "com.ugreen.desktop"),
    path.join(localAppData, "com.ugreen.desktop-updater"),
  ].filter(Boolean);
  return candidates.some((p) => {
    try {
      return fsSync.existsSync(p);
    } catch {
      return false;
    }
  });
}

function detectWindowsMountedVolumes() {
  try {
    const out = execFileSync("net", ["use"], {
      encoding: "utf8",
      timeout: 1500,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return parseWindowsNetUseDrives(out);
  } catch {
    return [];
  }
}

export function getNasEnvironmentInfo() {
  const wsPath = getWorkspaceDir();
  const cacheKey = `${process.platform}|${process.env.GEMINIBOT_RSYNC_BIN || ""}|${process.env.GEMINIBOT_SSH_BIN || ""}|${wsPath}`;
  const now = Date.now();
  if (cachedNasEnvInfo && cachedNasEnvInfo.key === cacheKey && now - cachedNasEnvInfo.at < 5000) {
    return {
      ...cachedNasEnvInfo.info,
      mountedVolumes: [...cachedNasEnvInfo.info.mountedVolumes],
    };
  }

  const hasUgreenApp =
    process.platform === "darwin"
      ? fsSync.existsSync("/Applications/UGREEN NAS.app")
      : process.platform === "win32"
      ? detectWindowsUgreenApp()
      : false;
  let mountedVolumes = [];
  if (process.platform === "darwin") {
    try {
      mountedVolumes = fsSync
        .readdirSync("/Volumes")
        .filter((v) => v && v !== "Macintosh HD" && !v.startsWith("."))
        .map((v) => path.join("/Volumes", v));
    } catch {}
  } else if (process.platform === "win32") {
    mountedVolumes = detectWindowsMountedVolumes();
  }

  const rsyncPath = process.env.GEMINIBOT_RSYNC_BIN
    ? fsSync.existsSync(process.env.GEMINIBOT_RSYNC_BIN)
      ? process.env.GEMINIBOT_RSYNC_BIN
      : null
    : findExecutable(
        "rsync",
        process.platform === "win32" ? [] : ["/usr/bin/rsync", "/opt/homebrew/bin/rsync", "/usr/local/bin/rsync"]
      );
  const sshPath = process.env.GEMINIBOT_SSH_BIN
    ? fsSync.existsSync(process.env.GEMINIBOT_SSH_BIN)
      ? process.env.GEMINIBOT_SSH_BIN
      : null
    : findExecutable(
        "ssh",
        process.platform === "win32"
          ? [path.join(process.env.SystemRoot || "C:\\Windows", "System32", "OpenSSH", "ssh.exe")]
          : ["/usr/bin/ssh", "/opt/homebrew/bin/ssh", "/usr/local/bin/ssh"]
      );

  const info = {
    platform: process.platform,
    hasRsync: Boolean(rsyncPath),
    rsyncPath: rsyncPath || null,
    hasSsh: Boolean(sshPath),
    sshPath: sshPath || null,
    hasUgreenApp,
    mountedVolumes,
    workspacePath: wsPath,
  };
  cachedNasEnvInfo = { key: cacheKey, at: now, info };
  return { ...info, mountedVolumes: [...mountedVolumes] };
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
    const envInfo = getNasEnvironmentInfo();
    if (!envInfo.hasRsync) {
      return {
        ok: false,
        error: "RSYNC_NOT_AVAILABLE",
        message: "当前系统未检测到 rsync 命令（Windows 默认不含 rsync），无法使用 SSH + rsync 模式；请改用 WebDAV 或挂载目录模式。",
      };
    }
    if (!envInfo.hasSsh) {
      return {
        ok: false,
        error: "SSH_NOT_AVAILABLE",
        message: "当前系统未检测到 ssh 命令，无法使用 SSH 模式。",
      };
    }
    const { user, host, port } = validated;
    const rdir = String(cfg.sshRemoteDir || "/volume1/GeminiBot").trim();
    if (!rdir || /[\r\n\0]/.test(rdir)) {
      return { ok: false, error: "INVALID_SSH_TARGET", message: "SSH 远程目录格式不合法" };
    }
    try {
      const safeDir = rdir.replace(/'/g, "'\\''");
      const { stdout } = await execFileAsync(
        envInfo.sshPath || "ssh",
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

export function shouldSkipSyncPath(relPath, baseName, { excludeThreads = false } = {}) {
  if (!baseName) return true;
  if (SKIP_BASENAMES.has(baseName)) return true;
  if (baseName.endsWith(".tmp")) return true;
  if (baseName.endsWith(".lock")) return true;
  if (baseName.includes(".corrupt-")) return true;
  if (/\.(?:sync-)?conflict-/i.test(baseName)) return true;
  if (/\.bak\.\d+$/i.test(baseName)) return true;
  if (baseName.startsWith(".backup-v5-")) return true;
  if (baseName.startsWith(".writer.lock")) return true;
  const lowerBase = baseName.toLowerCase();
  if (
    lowerBase.startsWith("index.db") ||
    lowerBase === ".index.sqlite" ||
    lowerBase === ".index.sqlite-wal" ||
    lowerBase === ".index.sqlite-shm" ||
    lowerBase.endsWith(".sqlite") ||
    lowerBase.endsWith(".sqlite-wal") ||
    lowerBase.endsWith(".sqlite-shm")
  ) {
    return true;
  }

  const normRel = String(relPath || "").replace(/\\/g, "/");
  if (
    normRel === "state/inbox" ||
    normRel.startsWith("state/inbox/") ||
    normRel === "state/logs" ||
    normRel.startsWith("state/logs/") ||
    normRel === "state/sync-cache" ||
    normRel.startsWith("state/sync-cache/") ||
    normRel.includes("/.deadletter/") ||
    normRel.endsWith("/.deadletter")
  ) {
    return true;
  }
  if (excludeThreads && (normRel === "state/threads" || normRel.startsWith("state/threads/"))) return true;
  return false;
}

function isWithinRealRoot(candidateReal, rootReal) {
  if (!candidateReal || !rootReal) return false;
  if (process.platform === "win32") {
    const c = candidateReal.toLowerCase();
    const r = rootReal.toLowerCase();
    const rPrefix = r.endsWith(path.sep) ? r : r + path.sep;
    return c === r || c.startsWith(rPrefix);
  }
  const rPrefix = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
  return candidateReal === rootReal || candidateReal.startsWith(rPrefix);
}

export async function collectSyncFiles({ excludeThreads = false, workspaceDir = getWorkspaceDir() } = {}) {
  const files = [];
  const wsRealRoot = await fs.realpath(workspaceDir).catch(() => path.resolve(workspaceDir));
  const visitedRealDirs = new Set();

  const walk = async (absPath, relPath) => {
    const base = path.basename(absPath);
    if (shouldSkipSyncPath(relPath, base, { excludeThreads })) return;

    const st = await fs.lstat(absPath).catch(() => null);
    if (!st) return;

    if (st.isSymbolicLink()) {
      log.warn("NAS 同步跳过符号链接/连接点以防止工作区外泄", { relPath, absPath });
      return;
    }

    const real = await fs.realpath(absPath).catch(() => null);
    if (!isWithinRealRoot(real, wsRealRoot)) {
      log.warn("NAS 同步跳过越界路径", { relPath, absPath, real });
      return;
    }

    if (st.isDirectory()) {
      const dirKey = process.platform === "win32" ? real.toLowerCase() : real;
      if (visitedRealDirs.has(dirKey)) {
        log.warn("NAS 同步检测到目录循环引用，已跳过", { relPath, absPath });
        return;
      }
      visitedRealDirs.add(dirKey);
      const children = await fs.readdir(absPath).catch(() => []);
      for (const ch of children) {
        await walk(path.join(absPath, ch), relPath ? `${relPath}/${ch}` : ch);
      }
    } else if (st.isFile()) {
      files.push({ absPath, relPath, size: st.size });
    }
  };

  for (const entry of ALLOWED_ENTRIES) {
    await walk(path.join(workspaceDir, entry), entry);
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

export function buildRsyncArgs(targetDest, extra = [], { excludeThreads = false, todayDate = getLocalDate(), workspaceDir = getWorkspaceDir() } = {}) {
  const args = [
    "-az",
    "--backup",
    `--backup-dir=.versions/${todayDate}`,
    "--itemize-changes",
    ...extra,
    "--exclude=*.tmp",
    "--exclude=*.lock",
    "--exclude=*.lock/**",
    "--exclude=*.corrupt-*",
    "--exclude=*.conflict-*",
    "--exclude=*.sync-conflict-*",
    "--exclude=*.bak.[0-9]*",
    "--exclude=.backup-v5-*",
    "--exclude=.writer.lock*",
    "--exclude=.server-status.json",
    "--exclude=index.db*",
    "--exclude=.index.sqlite",
    "--exclude=.index.sqlite-wal",
    "--exclude=.index.sqlite-shm",
    "--exclude=*.sqlite",
    "--exclude=*.sqlite-wal",
    "--exclude=*.sqlite-shm",
    "--exclude=/state/inbox",
    "--exclude=/state/inbox/**",
    "--exclude=/state/logs",
    "--exclude=/state/logs/**",
    "--exclude=/state/sync-cache",
    "--exclude=/state/sync-cache/**",
    "--exclude=/state/bridge-config.json",
    "--exclude=local-device.json",
    "--exclude=device.json",
    "--exclude=secrets.json",
    "--exclude=.feishu-pair.json",
    "--exclude=.migrated.json",
    "--exclude=.nas-sync-manifest.json",
    "--exclude=.nas-sync-manifest-v2.json",
    "--exclude=.remote-attachments.json",
    "--exclude=.routine.lock",
    "--exclude=.decision-reminder.lock",
    "--exclude=feishu-daemon-launch.cmd",
    "--exclude=.secrets.local.json",
    "--exclude=.daemon.pid",
    "--exclude=.daemon-status.json",
    "--exclude=.DS_Store",
    "--exclude=Thumbs.db",
    "--exclude=.versions",
    "--exclude=.versions/**",
    "--exclude=.snapshots",
    "--exclude=.snapshots/**",
    "--exclude=.deadletter",
    "--exclude=.deadletter/**",
  ];
  if (excludeThreads) {
    args.push("--exclude=/state/threads", "--exclude=/state/threads/**");
  }
  for (const dir of ["diaries", "topics", "digests", "reviews", "state", "attachments", "data", "archive"]) {
    args.push(`--include=/${dir}/`, `--include=/${dir}/**`);
  }
  for (const f of ["README.md", "AGENTS.md"]) {
    args.push(`--include=/${f}`);
  }
  args.push("--exclude=*", `${workspaceDir}/`, targetDest);
  return args;
}

async function moveFileToBackupVersion(srcFile, destRoot, relPosix, todayDate) {
  const baseVersionPath = path.join(destRoot, ".versions", todayDate, ...relPosix.split("/"));
  await fs.mkdir(path.dirname(baseVersionPath), { recursive: true });
  let targetPath = baseVersionPath;
  if (fsSync.existsSync(targetPath)) {
    targetPath = `${baseVersionPath}.${Date.now()}`;
  }
  try {
    await renameWithRetry(srcFile, targetPath);
  } catch (err) {
    if (err?.code === "EXDEV") {
      await fs.copyFile(srcFile, targetPath);
      await fs.unlink(srcFile).catch(() => {});
    } else {
      throw err;
    }
  }
}

async function walkDestFiles(destRoot) {
  const out = [];
  const destRealRoot = await fs.realpath(destRoot).catch(() => path.resolve(destRoot));
  const visitedRealDirs = new Set();

  const walk = async (absDir, relPrefix) => {
    const names = await fs.readdir(absDir).catch(() => []);
    for (const name of names) {
      if (name === ".versions" || name === ".snapshots" || name === ".DS_Store" || name === ".deadletter") continue;
      if (name === ".nas-sync-manifest.json" || name.endsWith(".tmp") || name.endsWith(".lock")) continue;
      const abs = path.join(absDir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = await fs.lstat(abs).catch(() => null);
      if (!st) continue;
      if (st.isSymbolicLink()) {
        log.warn("NAS 目标遍历跳过符号链接/连接点", { relPath: rel, absPath: abs });
        continue;
      }
      const real = await fs.realpath(abs).catch(() => null);
      if (!isWithinRealRoot(real, destRealRoot)) {
        log.warn("NAS 目标遍历跳过越界路径", { relPath: rel, absPath: abs, real });
        continue;
      }
      if (st.isDirectory()) {
        const dirKey = process.platform === "win32" ? real.toLowerCase() : real;
        if (visitedRealDirs.has(dirKey)) continue;
        visitedRealDirs.add(dirKey);
        await walk(abs, rel);
      } else if (st.isFile()) {
        out.push({ absPath: abs, relPath: rel });
      }
    }
  };
  await walk(destRoot, "");
  return out;
}

async function ensureWeeklySnapshotAndPrune(destRoot, files, weekLabel) {
  const snapshotsRoot = path.join(destRoot, ".snapshots");
  const snapDir = path.join(snapshotsRoot, weekLabel);
  await fs.mkdir(snapDir, { recursive: true });

  const desiredSet = new Set(files.map((f) => f.relPath));
  const existingSnapFiles = await walkDestFiles(snapDir);
  for (const oldFile of existingSnapFiles) {
    if (!desiredSet.has(oldFile.relPath)) {
      await fs.unlink(oldFile.absPath).catch(() => {});
    }
  }

  for (const f of files) {
    const snapTarget = path.join(snapDir, ...f.relPath.split("/"));
    const buf = await fs.readFile(f.absPath);
    let same = false;
    const st = await fs.stat(snapTarget).catch(() => null);
    if (st && st.size === buf.length) {
      const existingBuf = await fs.readFile(snapTarget).catch(() => null);
      if (existingBuf && Buffer.compare(existingBuf, buf) === 0) {
        same = true;
      }
    }
    if (!same) {
      await atomicWriteBuffer(snapTarget, buf);
    }
  }

  const ents = await fs.readdir(snapshotsRoot, { withFileTypes: true }).catch(() => []);
  const weekDirs = ents
    .filter((e) => e.isDirectory() && /^\d{4}-W\d{2}$/.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

  while (weekDirs.length > MAX_SNAPSHOTS) {
    const oldest = weekDirs.shift();
    await fs.rm(path.join(snapshotsRoot, oldest), { recursive: true, force: true }).catch(() => {});
  }
}

async function syncMountPureNode(mp, cfg, { todayDate, weekLabel, workspaceDir }) {
  await fs.mkdir(mp, { recursive: true });
  const files = await collectSyncFiles({
    excludeThreads: Boolean(cfg.excludeThreads),
    workspaceDir,
  });
  const srcRelSet = new Set(files.map((f) => f.relPath));

  // 1) Move destination files that no longer exist locally (or are excluded) into .versions/<date>/
  const existingDest = await walkDestFiles(mp);
  for (const d of existingDest) {
    if (!srcRelSet.has(d.relPath)) {
      await moveFileToBackupVersion(d.absPath, mp, d.relPath, todayDate);
    }
  }

  // 2) Incremental size+hash copy; move overwritten destination files into .versions/<date>/
  let filesSynced = 0;
  for (const f of files) {
    const srcBuf = await fs.readFile(f.absPath);
    const srcHash = crypto.createHash("sha1").update(srcBuf).digest("hex");
    const destAbs = path.join(mp, ...f.relPath.split("/"));
    const destStat = await fs.stat(destAbs).catch(() => null);

    if (destStat && destStat.isFile()) {
      if (destStat.size === srcBuf.length) {
        const destBuf = await fs.readFile(destAbs).catch(() => null);
        if (destBuf) {
          const destHash = crypto.createHash("sha1").update(destBuf).digest("hex");
          if (destHash === srcHash) continue;
        }
      }
      await moveFileToBackupVersion(destAbs, mp, f.relPath, todayDate);
    }

    await atomicWriteBuffer(destAbs, srcBuf);
    filesSynced++;
  }

  // 3) Create/refresh weekly snapshot and retain <= 8 snapshots
  await ensureWeeklySnapshotAndPrune(mp, files, weekLabel);

  return {
    filesSynced,
    totalScanned: files.length,
    snapshotWeek: weekLabel,
  };
}

async function ensureWebdavDir(baseUrl, remoteDirRel, auth) {
  const segs = String(remoteDirRel || "").split("/").filter(Boolean);
  let cur = "";
  for (const seg of segs) {
    cur = cur ? `${cur}/${seg}` : seg;
    const url = joinRemoteUrl(baseUrl, cur) + "/";
    const res = await webdavRequest(url, { method: "MKCOL", ...auth });
    if (![200, 201, 204, 405].includes(res.statusCode)) {
      throw new Error(`创建 WebDAV 远端目录 ${cur} 失败（HTTP ${res.statusCode}）`);
    }
  }
}

function parseWebdavPropfindXml(xmlBody, baseUrl, remoteBase) {
  const remoteFiles = new Set();
  const baseUrlPath = decodeURIComponent(new URL(baseUrl).pathname).replace(/\/+$/, "");
  const cleanBase = String(remoteBase || "").replace(/^\/+|\/+$/g, "");
  const prefixSegs = [
    ...baseUrlPath.split("/").filter(Boolean),
    ...cleanBase.split("/").filter(Boolean),
  ];
  const expectedPrefix = prefixSegs.length ? `/${prefixSegs.join("/")}/` : "/";

  const responseBlocks = xmlBody.match(/<(?:[A-Za-z0-9_-]+:)?response\b[^>]*>[\s\S]*?<\/(?:[A-Za-z0-9_-]+:)?response>/gi) || [];
  const itemsToParse = responseBlocks.length ? responseBlocks : [xmlBody];

  for (const block of itemsToParse) {
    const isCollection = /<(?:[A-Za-z0-9_-]+:)?collection\b/i.test(block);
    if (responseBlocks.length && isCollection) continue;

    const hrefMatches = [...block.matchAll(/<(?:[A-Za-z0-9_-]+:)?href\b[^>]*>([^<]+)<\/(?:[A-Za-z0-9_-]+:)?href>/gi)];
    for (const m of hrefMatches) {
      let hrefPath = String(m[1] || "").trim();
      if (!hrefPath) continue;
      if (/^https?:\/\//i.test(hrefPath)) {
        try {
          hrefPath = new URL(hrefPath).pathname;
        } catch {}
      }
      try {
        hrefPath = decodeURIComponent(hrefPath);
      } catch {}
      if (hrefPath.endsWith("/")) continue;

      let rel = "";
      if (hrefPath.startsWith(expectedPrefix)) {
        rel = hrefPath.slice(expectedPrefix.length);
      } else if (cleanBase && hrefPath.includes(`/${cleanBase}/`)) {
        rel = hrefPath.split(`/${cleanBase}/`).slice(1).join(`/${cleanBase}/`);
      } else {
        rel = hrefPath.replace(/^\/+/, "");
      }
      rel = rel.replace(/^\/+/, "");
      if (rel) remoteFiles.add(rel);
    }
  }
  return remoteFiles;
}

async function listWebdavRemoteFiles(baseUrl, remoteBase, auth) {
  const targetUrl = remoteBase ? `${joinRemoteUrl(baseUrl, remoteBase)}/` : `${joinRemoteUrl(baseUrl, "")}`;
  const res = await webdavRequest(targetUrl, {
    method: "PROPFIND",
    headers: { Depth: "infinity" },
    ...auth,
  });

  if (res.statusCode === 404) {
    return new Set();
  }
  if (res.statusCode === 401) {
    throw new Error(`WebDAV 鉴权失败（HTTP 401）`);
  }
  if (res.statusCode === 207 || res.statusCode === 200) {
    return parseWebdavPropfindXml(res.body || "", baseUrl, remoteBase);
  }

  // Fallback to Depth: 1 BFS when server disables Depth: infinity (e.g. 400/403)
  if (res.statusCode === 400 || res.statusCode === 403) {
    const collected = new Set();
    const queue = [remoteBase];
    const visited = new Set();
    while (queue.length) {
      const dirRel = queue.shift();
      if (visited.has(dirRel)) continue;
      visited.add(dirRel);
      const u = dirRel ? `${joinRemoteUrl(baseUrl, dirRel)}/` : `${joinRemoteUrl(baseUrl, "")}`;
      const r1 = await webdavRequest(u, { method: "PROPFIND", headers: { Depth: "1" }, ...auth });
      if (r1.statusCode === 404) continue;
      if (r1.statusCode !== 207 && r1.statusCode !== 200) {
        throw new Error(`WebDAV PROPFIND 失败（HTTP ${r1.statusCode}）`);
      }
      const blocks = r1.body.match(/<(?:[A-Za-z0-9_-]+:)?response\b[^>]*>[\s\S]*?<\/(?:[A-Za-z0-9_-]+:)?response>/gi) || [];
      const baseUrlPath = decodeURIComponent(new URL(baseUrl).pathname).replace(/\/+$/, "");
      const cleanRoot = String(remoteBase || "").replace(/^\/+|\/+$/g, "");
      const rootPrefix = "/" + [...baseUrlPath.split("/").filter(Boolean), ...cleanRoot.split("/").filter(Boolean)].join("/") + "/";

      for (const b of blocks) {
        const isDir = /<(?:[A-Za-z0-9_-]+:)?collection\b/i.test(b);
        const hm = b.match(/<(?:[A-Za-z0-9_-]+:)?href\b[^>]*>([^<]+)<\/(?:[A-Za-z0-9_-]+:)?href>/i);
        if (!hm) continue;
        let hp = hm[1].trim();
        if (/^https?:\/\//i.test(hp)) {
          try { hp = new URL(hp).pathname; } catch {}
        }
        try { hp = decodeURIComponent(hp); } catch {}
        const cleanHp = hp.replace(/\/+$/, "");
        const relFromRoot = cleanHp.startsWith(rootPrefix.replace(/\/+$/, ""))
          ? cleanHp.slice(rootPrefix.replace(/\/+$/, "").length).replace(/^\/+/, "")
          : "";
        if (!relFromRoot) continue;
        if (isDir || hp.endsWith("/")) {
          const nextDir = cleanRoot ? `${cleanRoot}/${relFromRoot}` : relFromRoot;
          if (!visited.has(nextDir)) queue.push(nextDir);
        } else {
          collected.add(relFromRoot);
        }
      }
    }
    return collected;
  }

  throw new Error(`WebDAV PROPFIND 探测失败（HTTP ${res.statusCode}）`);
}

async function putWebdavWithRetry(putUrl, buf, auth, { maxRetries = 3, baseDelayMs = 150, relPath = "" } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const putRes = await webdavRequest(putUrl, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: buf,
        ...auth,
      });
      if (putRes.statusCode >= 200 && putRes.statusCode < 300) {
        return putRes;
      }
      lastErr = new Error(`上传 ${relPath} 失败（HTTP ${putRes.statusCode}）`);
    } catch (err) {
      lastErr = err;
    }
    if (attempt < maxRetries) {
      await sleep(baseDelayMs * 2 ** attempt);
    }
  }
  throw lastErr;
}

export async function syncToNas(cfg = {}) {
  const mode = cfg.mode || "webdav";
  const wsDir = getWorkspaceDir();
  const { date: todayDate, hhmm } = getLocalNow();
  const nowStr = `${todayDate} ${hhmm}`;
  const weekLabel = getIsoWeekLabel(todayDate);
  const excludeThreads = Boolean(cfg.excludeThreads);

  if (mode === "mount") {
    const mp = String(cfg.mountPath || "").trim();
    if (!mp) throw new Error("请先填写目标挂载或同步目录");
    await fs.mkdir(mp, { recursive: true });

    const envInfo = getNasEnvironmentInfo();
    const usePureNode = process.platform === "win32" || !envInfo.hasRsync || cfg._forceNodeMount === true;

    if (usePureNode) {
      const res = await syncMountPureNode(mp, { ...cfg, excludeThreads }, { todayDate, weekLabel, workspaceDir: wsDir });
      return {
        ok: true,
        mode,
        engine: "node",
        filesSynced: res.filesSynced,
        totalScanned: res.totalScanned,
        snapshotWeek: res.snapshotWeek,
        syncedAt: nowStr,
        message:
          res.filesSynced > 0
            ? `已增量镜像同步 ${res.filesSynced} 个变更文件到 NAS 目录（历史旧版留存于 .versions/${todayDate}，周快照 ${weekLabel}）`
            : `本地与 NAS 目录已完全一致（无需传输，周快照 ${weekLabel} 已校验）`,
      };
    }

    const dest = mp.endsWith("/") ? mp : `${mp}/`;
    const { stdout } = await execFileAsync(
      envInfo.rsyncPath,
      buildRsyncArgs(dest, [], { excludeThreads, todayDate, workspaceDir: wsDir }),
      { timeout: 120_000 }
    );
    const filesSynced = parseRsyncCount(stdout);
    const files = await collectSyncFiles({ excludeThreads, workspaceDir: wsDir });
    await ensureWeeklySnapshotAndPrune(mp, files, weekLabel);
    return {
      ok: true,
      mode,
      engine: "rsync",
      filesSynced,
      snapshotWeek: weekLabel,
      syncedAt: nowStr,
      message:
        filesSynced > 0
          ? `已镜像同步 ${filesSynced} 个变更文件到 NAS 目录（周快照 ${weekLabel}）`
          : `本地与 NAS 目录已完全一致（无需传输，周快照 ${weekLabel}）`,
    };
  }

  if (mode === "ssh") {
    const { user, host, port } = validateSshTarget(cfg);
    const rdir = String(cfg.sshRemoteDir || "/volume1/GeminiBot").trim();
    if (!rdir || /[\r\n\0]/.test(rdir)) {
      throw new Error("SSH 远程目录格式不合法");
    }
    const envInfo = getNasEnvironmentInfo();
    if (!envInfo.hasRsync) {
      throw new Error("当前系统未检测到 rsync 命令（Windows 默认不含 rsync），无法使用 SSH + rsync 模式；请改用 WebDAV 或挂载目录模式。");
    }
    if (!envInfo.hasSsh) {
      throw new Error("当前系统未检测到 ssh 命令，无法使用 SSH + rsync 模式。");
    }

    const safeDir = rdir.replace(/'/g, "'\\''");
    await execFileAsync(
      envInfo.sshPath || "ssh",
      [
        "-p",
        String(port),
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-o",
        "ConnectTimeout=8",
        "--",
        `${user}@${host}`,
        `mkdir -p '${safeDir}'`,
      ],
      { timeout: 12_000 }
    );
    const dest = `${user}@${host}:${rdir.endsWith("/") ? rdir : `${rdir}/`}`;
    const sshCmd = `ssh -p ${port} -o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new`;
    const { stdout } = await execFileAsync(
      envInfo.rsyncPath,
      buildRsyncArgs(dest, ["-e", sshCmd], { excludeThreads, todayDate, workspaceDir: wsDir }),
      { timeout: 180_000 }
    );
    const filesSynced = parseRsyncCount(stdout);

    // Create weekly snapshot on remote SSH host and prune > 8 oldest snapshots
    const remoteSnapCmd =
      `cd '${safeDir}' && mkdir -p '.snapshots/${weekLabel}' && ` +
      `(tar --exclude='.versions' --exclude='.snapshots' -cf - . | (cd '.snapshots/${weekLabel}' && tar -xf -)) && ` +
      `ls -1dt .snapshots/* 2>/dev/null | tail -n +9 | xargs -r rm -rf --`;
    await execFileAsync(
      envInfo.sshPath || "ssh",
      [
        "-p",
        String(port),
        "-o",
        "BatchMode=yes",
        "-o",
        "StrictHostKeyChecking=accept-new",
        "-o",
        "ConnectTimeout=8",
        "--",
        `${user}@${host}`,
        remoteSnapCmd,
      ],
      { timeout: 60_000 }
    );

    return {
      ok: true,
      mode,
      engine: "rsync-ssh",
      filesSynced,
      snapshotWeek: weekLabel,
      syncedAt: nowStr,
      message: filesSynced > 0 ? `已通过 SSH 镜像同步 ${filesSynced} 个文件（周快照 ${weekLabel}）` : "远程绿联 NAS 已是最新镜像",
    };
  }

  // WebDAV incremental mirror with PROPFIND check, MKCOL strict error, PUT retry, and immediate per-file manifest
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
  const manifestPath = getManifestPath(wsDir);
  let manifest = {};
  try {
    manifest = await readJsonStrict(manifestPath, {
      fallback: () => ({}),
      validate: (v) => Boolean(v && typeof v === "object" && !Array.isArray(v)),
    });
  } catch (err) {
    if (err instanceof CorruptFileError) {
      log.warn("WebDAV 同步 manifest 损坏，已隔离并重置重传", { error: err });
      manifest = {};
    } else {
      throw err;
    }
  }

  const createdDirs = new Set();
  if (remoteBase) {
    await ensureWebdavDir(urlStr, remoteBase, auth);
    createdDirs.add(remoteBase);
  }

  const remoteFiles = await listWebdavRemoteFiles(urlStr, remoteBase, auth);
  const files = await collectSyncFiles({ excludeThreads, workspaceDir: wsDir });
  const workingManifest = { ...manifest };
  const activeRelSet = new Set(files.map((f) => f.relPath));

  let filesSynced = 0;
  const retryDelayMs = typeof cfg._putRetryDelayMs === "number" ? cfg._putRetryDelayMs : 150;

  for (const f of files) {
    const buf = await fs.readFile(f.absPath);
    const hash = crypto.createHash("sha1").update(buf).digest("hex");
    const sig = `${f.size}:${hash}`;

    const existsOnRemote = remoteFiles.has(f.relPath);
    if (workingManifest[f.relPath] === sig && existsOnRemote) {
      continue;
    }

    const remoteFileRel = remoteBase ? `${remoteBase}/${f.relPath}` : f.relPath;
    const remoteDirRel = path.posix.dirname(remoteFileRel);
    if (remoteDirRel && remoteDirRel !== "." && !createdDirs.has(remoteDirRel)) {
      await ensureWebdavDir(urlStr, remoteDirRel, auth);
      createdDirs.add(remoteDirRel);
    }

    const putUrl = joinRemoteUrl(urlStr, remoteFileRel);
    await putWebdavWithRetry(putUrl, buf, auth, {
      maxRetries: 3,
      baseDelayMs: retryDelayMs,
      relPath: f.relPath,
    });

    workingManifest[f.relPath] = sig;
    await withFileLock(manifestPath, () => atomicWriteJson(manifestPath, workingManifest));
    filesSynced++;
  }

  let pruned = false;
  for (const key of Object.keys(workingManifest)) {
    if (!activeRelSet.has(key)) {
      delete workingManifest[key];
      pruned = true;
    }
  }
  if (pruned || !fsSync.existsSync(manifestPath)) {
    await withFileLock(manifestPath, () => atomicWriteJson(manifestPath, workingManifest));
  }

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
