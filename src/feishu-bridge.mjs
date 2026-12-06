import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as Lark from "@larksuiteoapi/node-sdk";
import {
  addTopicCard,
  extractPrivateDiaryDates,
  getLocalDate,
  getLocalNow,
  getPrivateDiaryRelPaths,
  getWorkspaceDir,
  listMdFiles,
  loadTopicCards,
  pickSafeRecentThreadMsg,
} from "./drawer-store.mjs";
import { normalizeDeviceMentionToken } from "./lib/device-identity.mjs";
import { atomicWriteJson } from "./lib/storage.mjs";
import { syncToNas } from "./nas-sync.mjs";
import { getFeishuPairPath, writeSecuredJsonFile } from "./secrets-store.mjs";
import { runBotDmTurn, runMasterOrchestratorTurn } from "./runner.mjs";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_FEISHU_CONFIG = {
  enabled: false,
  appId: "",
  autoPushBriefs: true,
  defaultChatId: "",
  activeBotId: "",
  ownerOpenIds: [],
  allowGroupChat: false,
  lastError: "",
};

const PAIR_CODE_TTL_MS = 10 * 60_000;
const PAIR_MAX_ATTEMPTS = 5;
const MAX_FEISHU_MEDIA_BYTES = 8 * 1024 * 1024;
const SENDER_RATE_LIMIT_MAX = 6;
const SENDER_RATE_LIMIT_WINDOW_MS = 60_000;

let lastPairDisplay = null;
let pairQueue = Promise.resolve();
const senderRateBuckets = new Map();
const rejectNoticeBuckets = new Map();

function enqueuePairOp(fn) {
  const run = pairQueue.then(fn, fn);
  pairQueue = run.catch(() => {});
  return run;
}

export function generateFeishuPairCode({ ttlMs = PAIR_CODE_TTL_MS, nowFn = Date.now, pairPath = null } = {}) {
  return enqueuePairOp(async () => {
    const targetPath = pairPath || getFeishuPairPath();
    const code = String(crypto.randomInt(100000, 1000000));
    const salt = crypto.randomBytes(16).toString("hex");
    const codeHash = crypto.createHash("sha256").update(`${salt}:${code}`).digest("hex");
    const expiresAt = nowFn() + ttlMs;
    await writeSecuredJsonFile(targetPath, { salt, codeHash, expiresAt, attempts: 0 });
    lastPairDisplay = { pairPath: targetPath, code, codeHash, expiresAt };
    return {
      ok: true,
      code,
      expiresAt,
      expiresInSeconds: Math.max(1, Math.round(ttlMs / 1000)),
    };
  });
}

export function clearFeishuPairCode({ pairPath = null } = {}) {
  return enqueuePairOp(async () => {
    const targetPath = pairPath || getFeishuPairPath();
    if (!pairPath || lastPairDisplay?.pairPath === targetPath) {
      lastPairDisplay = null;
    }
    await fs.unlink(targetPath).catch((err) => {
      if (err?.code !== "ENOENT") throw err;
    });
  });
}

export function getFeishuPairCodeStatus({ nowFn = Date.now, pairPath = null } = {}) {
  const targetPath = pairPath || getFeishuPairPath();
  let rec = null;
  try {
    rec = JSON.parse(fsSync.readFileSync(targetPath, "utf-8"));
  } catch {
    return { active: false };
  }
  const expiresAt = Number(rec?.expiresAt || 0);
  const attempts = Number(rec?.attempts || 0);
  if (!rec?.salt || !rec?.codeHash || !expiresAt || nowFn() > expiresAt || attempts >= PAIR_MAX_ATTEMPTS) {
    try {
      fsSync.unlinkSync(targetPath);
    } catch {}
    if (lastPairDisplay?.pairPath === targetPath) lastPairDisplay = null;
    return { active: false };
  }
  const showCode =
    lastPairDisplay && lastPairDisplay.pairPath === targetPath && lastPairDisplay.codeHash === rec.codeHash
      ? lastPairDisplay.code
      : undefined;
  return {
    active: true,
    ...(showCode ? { code: showCode } : {}),
    expiresAt,
    remainingSeconds: Math.max(0, Math.ceil((expiresAt - nowFn()) / 1000)),
  };
}

export function verifyAndConsumePairCode(inputCode, { nowFn = Date.now, pairPath = null } = {}) {
  return enqueuePairOp(async () => {
    const targetPath = pairPath || getFeishuPairPath();
    let rec = null;
    try {
      rec = JSON.parse(await fs.readFile(targetPath, "utf-8"));
    } catch {
      return { ok: false, reason: "NO_ACTIVE_CODE" };
    }
    const expiresAt = Number(rec?.expiresAt || 0);
    if (!rec?.salt || !rec?.codeHash || !expiresAt) {
      return { ok: false, reason: "NO_ACTIVE_CODE" };
    }
    if (Number(rec.attempts || 0) >= PAIR_MAX_ATTEMPTS) {
      await fs.unlink(targetPath).catch((err) => {
        if (err?.code !== "ENOENT") throw err;
      });
      if (lastPairDisplay?.pairPath === targetPath) lastPairDisplay = null;
      return { ok: false, reason: "INVALID_CODE" };
    }
    if (nowFn() > expiresAt) {
      await fs.unlink(targetPath).catch((err) => {
        if (err?.code !== "ENOENT") throw err;
      });
      if (lastPairDisplay?.pairPath === targetPath) lastPairDisplay = null;
      return { ok: false, reason: "EXPIRED" };
    }
    const nextAttempts = Number(rec.attempts || 0) + 1;
    const recordFailedAttempt = async () => {
      if (nextAttempts >= PAIR_MAX_ATTEMPTS) {
        await fs.unlink(targetPath).catch((err) => {
          if (err?.code !== "ENOENT") throw err;
        });
        if (lastPairDisplay?.pairPath === targetPath) lastPairDisplay = null;
      } else {
        await writeSecuredJsonFile(targetPath, {
          salt: rec.salt,
          codeHash: rec.codeHash,
          expiresAt,
          attempts: nextAttempts,
        });
      }
    };

    const cand = String(inputCode || "").trim();
    if (!/^\d{6}$/.test(cand)) {
      await recordFailedAttempt();
      return { ok: false, reason: "INVALID_CODE" };
    }
    const candDigest = crypto.createHash("sha256").update(`${rec.salt}:${cand}`).digest();
    const expectedDigest = Buffer.from(String(rec.codeHash), "hex");
    const matched = expectedDigest.length === candDigest.length && crypto.timingSafeEqual(candDigest, expectedDigest);
    if (!matched) {
      await recordFailedAttempt();
      return { ok: false, reason: "INVALID_CODE" };
    }

    await fs.unlink(targetPath).catch((err) => {
      if (err?.code !== "ENOENT") throw err;
    });
    if (lastPairDisplay?.pairPath === targetPath) lastPairDisplay = null;
    return { ok: true };
  });
}

export function isAuthorized(cfgOrStore, openId, chatType = "p2p") {
  const cfg = cfgOrStore?.studio?.feishu || cfgOrStore || {};
  const owners = Array.isArray(cfg.ownerOpenIds) ? cfg.ownerOpenIds.filter(Boolean) : [];
  if (!owners.length) {
    return { ok: false, reason: "NOT_PAIRED" };
  }
  const oid = String(openId || "").trim();
  if (!oid || !owners.includes(oid)) {
    return { ok: false, reason: "NOT_OWNER" };
  }
  if (chatType && chatType !== "p2p" && !cfg.allowGroupChat) {
    return { ok: false, reason: "GROUP_NOT_ALLOWED" };
  }
  return { ok: true };
}

export function resetFeishuRateLimits() {
  senderRateBuckets.clear();
  rejectNoticeBuckets.clear();
}

export function checkSenderRateLimit(
  openId,
  { limit = SENDER_RATE_LIMIT_MAX, windowMs = SENDER_RATE_LIMIT_WINDOW_MS, nowFn = Date.now } = {}
) {
  const key = String(openId || "").trim() || "__anon__";
  const now = nowFn();
  const cutoff = now - windowMs;
  const arr = (senderRateBuckets.get(key) || []).filter((ts) => ts > cutoff);
  if (arr.length >= limit) {
    senderRateBuckets.set(key, arr);
    return {
      ok: false,
      count: arr.length,
      retryAfterSec: Math.max(1, Math.ceil((arr[0] + windowMs - now) / 1000)),
    };
  }
  arr.push(now);
  senderRateBuckets.set(key, arr);
  return { ok: true, count: arr.length };
}

function shouldSendRejectNotice(openId, nowFn = Date.now) {
  const key = String(openId || "").trim() || "__anon__";
  const now = nowFn();
  const arr = (rejectNoticeBuckets.get(key) || []).filter((ts) => ts > now - 60_000);
  if (arr.length >= 2) {
    rejectNoticeBuckets.set(key, arr);
    return false;
  }
  arr.push(now);
  rejectNoticeBuckets.set(key, arr);
  return true;
}

const DAEMON_LABEL = "com.geminibot.feishu-daemon";
export const WIN_DAEMON_TASK_NAME = "GeminiBotDaemon";

/**
 * 动态定位飞书后台守护进程入口：
 * 优先级：GEMINIBOT_DAEMON_BIN -> ANTIGRAVITY_PLUGIN_DIR/bin/feishu-daemon.mjs -> 入口同级或 ../bin/feishu-daemon.mjs -> ~/.gemini/config/plugins/geminibot/bin/feishu-daemon.mjs
 */
export function resolveDaemonBin({
  env = process.env,
  existsSync = fsSync.existsSync,
  homedir = os.homedir(),
  entryDir = MODULE_DIR,
} = {}) {
  if (env?.GEMINIBOT_DAEMON_BIN && String(env.GEMINIBOT_DAEMON_BIN).trim()) {
    return String(env.GEMINIBOT_DAEMON_BIN).trim();
  }
  const pluginDir = env?.ANTIGRAVITY_PLUGIN_DIR && String(env.ANTIGRAVITY_PLUGIN_DIR).trim();
  const candidates = [];
  if (pluginDir) {
    candidates.push(path.join(pluginDir, "bin", "feishu-daemon.mjs"));
  }
  candidates.push(
    path.resolve(entryDir, "feishu-daemon.mjs"),
    path.resolve(entryDir, "../bin/feishu-daemon.mjs"),
    path.join(homedir, ".gemini", "config", "plugins", "geminibot", "bin", "feishu-daemon.mjs")
  );
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[0];
}

function getPlistPath(homedir = os.homedir()) {
  return path.join(homedir, "Library", "LaunchAgents", `${DAEMON_LABEL}.plist`);
}

function getWinLaunchCmdPath(workspaceDir = getWorkspaceDir()) {
  return path.join(workspaceDir, "state", "feishu-daemon-launch.cmd");
}

const getDaemonStatusPath = (workspaceDir = getWorkspaceDir()) => path.join(workspaceDir, "state", ".daemon-status.json");

const bridge = {
  state: "disconnected",
  appId: "",
  restClient: null,
  wsClient: null,
  lastMessageAt: null,
  lastError: "",
  seenMsgIds: [],
};

function isPidAlive(pid) {
  if (!pid || Number.isNaN(Number(pid))) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function getDaemonStatus({
  platform = process.platform,
  execFileSyncFn = execFileSync,
  existsSync = fsSync.existsSync,
  workspaceDir = getWorkspaceDir(),
  homedir = os.homedir(),
} = {}) {
  let installed = false;
  if (platform === "darwin") {
    installed = existsSync(getPlistPath(homedir));
  } else if (platform === "win32") {
    try {
      execFileSyncFn("schtasks", ["/Query", "/TN", WIN_DAEMON_TASK_NAME], {
        stdio: "pipe",
        windowsHide: true,
        timeout: 3000,
      });
      installed = true;
    } catch {
      installed = false;
    }
  }

  let statusObj = null;
  try {
    statusObj = JSON.parse(fsSync.readFileSync(getDaemonStatusPath(workspaceDir), "utf-8"));
  } catch {}
  const running = Boolean(statusObj?.pid && isPidAlive(statusObj.pid) && Date.now() - Number(statusObj.ts || 0) < 90_000);
  return {
    installed,
    running,
    pid: running ? statusObj.pid : null,
    updatedAt: statusObj?.updatedAt || null,
    feishuState: running ? statusObj?.feishuState || "disconnected" : "disconnected",
    lastMessageAt: statusObj?.lastMessageAt || null,
    lastError: statusObj?.lastError || "",
  };
}

export async function writeDaemonHeartbeat({ feishuState, lastError = "" } = {}) {
  const { date, hhmm } = getLocalNow();
  const payload = {
    pid: process.pid,
    ts: Date.now(),
    updatedAt: `${date} ${hhmm}`,
    feishuState: feishuState || bridge.state,
    lastMessageAt: bridge.lastMessageAt,
    lastError: lastError || bridge.lastError || "",
  };
  await atomicWriteJson(getDaemonStatusPath(), payload);
}

export async function installFeishuDaemon({
  platform = process.platform,
  execFileSyncFn = execFileSync,
  spawnFn = spawn,
  workspaceDir = getWorkspaceDir(),
  daemonBin = null,
  nodeBin = process.execPath,
  homedir = os.homedir(),
  waitMs = 900,
} = {}) {
  const resolvedDaemonBin = daemonBin || resolveDaemonBin({ homedir });

  if (platform === "win32") {
    const launchCmdPath = getWinLaunchCmdPath(workspaceDir);
    for (const p of [workspaceDir, nodeBin, resolvedDaemonBin, launchCmdPath]) {
      if (/[\r\n"]/.test(String(p || ""))) {
        throw new Error("Windows 守护脚本路径不能包含引号或换行符");
      }
    }
    const escBatch = (v) => String(v).replace(/%/g, "%%");
    await fs.mkdir(path.dirname(launchCmdPath), { recursive: true });
    const cmdContent = [
      "@echo off",
      "chcp 65001 >nul",
      `set "GEMINIBOT_WORKSPACE=${escBatch(workspaceDir)}"`,
      `"${escBatch(nodeBin)}" "${escBatch(resolvedDaemonBin)}"`,
      "",
    ].join("\r\n");
    await fs.writeFile(launchCmdPath, cmdContent, "utf-8");

    const trArg = /[\s&()^%;,!<>|]/.test(launchCmdPath) ? `"${launchCmdPath}"` : launchCmdPath;
    execFileSyncFn(
      "schtasks",
      ["/Create", "/F", "/SC", "ONLOGON", "/TN", WIN_DAEMON_TASK_NAME, "/TR", trArg],
      { stdio: "pipe", windowsHide: true, timeout: 5000 }
    );

    const child = spawnFn(nodeBin, [resolvedDaemonBin], {
      cwd: workspaceDir,
      env: { ...process.env, GEMINIBOT_WORKSPACE: workspaceDir },
      detached: true,
      windowsHide: true,
      stdio: "ignore",
    });
    child?.unref?.();

    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
    return getDaemonStatus({ platform, execFileSyncFn, workspaceDir, homedir });
  }

  if (platform !== "darwin") {
    return {
      installed: false,
      running: false,
      unsupported: true,
      message: "开机自启服务仅自动支持 macOS (LaunchAgent) 与 Windows (计划任务)；Linux 等系统请使用 systemd --user 或 pm2 运行 bin/feishu-daemon.mjs。",
    };
  }

  const plistPath = getPlistPath(homedir);
  const uid = process.getuid();
  await fs.mkdir(path.dirname(plistPath), { recursive: true });
  const pathEnv = [
    path.dirname(nodeBin),
    path.join(homedir, ".local/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].join(":");
  const logOut = path.join(os.tmpdir(), "geminibot-feishu-daemon.out.log");
  const logErr = path.join(os.tmpdir(), "geminibot-feishu-daemon.err.log");
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${DAEMON_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBin}</string>
    <string>${resolvedDaemonBin}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>WorkingDirectory</key><string>${workspaceDir}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${pathEnv}</string>
    <key>GEMINIBOT_WORKSPACE</key><string>${workspaceDir}</string>
  </dict>
  <key>StandardOutPath</key><string>${logOut}</string>
  <key>StandardErrorPath</key><string>${logErr}</string>
</dict>
</plist>
`;
  await fs.writeFile(plistPath, plist, "utf-8");
  try { execFileSyncFn("/bin/launchctl", ["bootout", `gui/${uid}`, plistPath], { stdio: "ignore" }); } catch {}
  execFileSyncFn("/bin/launchctl", ["bootstrap", `gui/${uid}`, plistPath], { stdio: "pipe" });
  if (waitMs > 0) {
    await new Promise((r) => setTimeout(r, waitMs));
  }
  return getDaemonStatus({ platform, execFileSyncFn, workspaceDir, homedir });
}

export async function uninstallFeishuDaemon({
  platform = process.platform,
  execFileSyncFn = execFileSync,
  workspaceDir = getWorkspaceDir(),
  homedir = os.homedir(),
} = {}) {
  const statusPath = getDaemonStatusPath(workspaceDir);

  if (platform === "win32") {
    try {
      execFileSyncFn("schtasks", ["/Delete", "/F", "/TN", WIN_DAEMON_TASK_NAME], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 4000,
      });
    } catch {}
    try {
      const statusObj = JSON.parse(fsSync.readFileSync(statusPath, "utf-8"));
      if (statusObj?.pid && Number(statusObj.pid) !== process.pid && isPidAlive(statusObj.pid)) {
        process.kill(Number(statusObj.pid), "SIGTERM");
      }
    } catch {}
    await fs.unlink(getWinLaunchCmdPath(workspaceDir)).catch(() => {});
    await fs.unlink(statusPath).catch(() => {});
    return getDaemonStatus({ platform, execFileSyncFn, workspaceDir, homedir });
  }

  if (platform !== "darwin") {
    return getDaemonStatus({ platform, execFileSyncFn, workspaceDir, homedir });
  }

  const plistPath = getPlistPath(homedir);
  const uid = process.getuid();
  try { execFileSyncFn("/bin/launchctl", ["bootout", `gui/${uid}`, plistPath], { stdio: "ignore" }); } catch {}
  await fs.unlink(plistPath).catch(() => {});
  await fs.unlink(statusPath).catch(() => {});
  return getDaemonStatus({ platform, execFileSyncFn, workspaceDir, homedir });
}

export function getFeishuStatus(cfg = {}, { ignoreDaemon = false } = {}) {
  const daemon = getDaemonStatus();
  const ownerOpenIds = Array.isArray(cfg?.ownerOpenIds) ? cfg.ownerOpenIds.filter(Boolean) : [];
  const base = {
    appId: cfg?.appId || bridge.appId || "",
    defaultChatId: cfg?.defaultChatId || "",
    activeBotId: cfg?.activeBotId || "",
    autoPushBriefs: cfg?.autoPushBriefs !== false,
    ownerOpenIds,
    ownerBound: ownerOpenIds.length > 0,
    allowGroupChat: Boolean(cfg?.allowGroupChat),
    pairCode: getFeishuPairCodeStatus(),
  };
  if (!ignoreDaemon && daemon.running) {
    return {
      ...base,
      appId: cfg?.appId || "",
      connected: daemon.feishuState === "connected",
      state: daemon.feishuState || "connecting",
      lastMessageAt: daemon.lastMessageAt || bridge.lastMessageAt,
      lastError: daemon.lastError || "",
      managedByDaemon: true,
      daemon,
    };
  }
  return {
    ...base,
    connected: bridge.state === "connected",
    state: bridge.state,
    lastMessageAt: bridge.lastMessageAt,
    lastError: bridge.lastError || cfg?.lastError || "",
    managedByDaemon: false,
    daemon,
  };
}

export async function testFeishuConnection({ appId, appSecret } = {}) {
  const id = String(appId || "").trim();
  const secret = String(appSecret || "").trim();
  if (!id || !secret) return { ok: false, message: "请先填写飞书应用的 App ID 与 App Secret" };

  try {
    const res = await fetch("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app_id: id, app_secret: secret }),
      signal: AbortSignal.timeout(10_000),
    });
    const j = await res.json();
    if (j.code === 0 && j.tenant_access_token) {
      return { ok: true, message: "飞书应用凭据有效（tenant_access_token 获取成功）" };
    }
    return { ok: false, message: `飞书校验失败（${j.code}）：${j.msg || "请检查 App ID / App Secret"}` };
  } catch (e) {
    return { ok: false, message: `请求飞书开放平台失败：${e.message}` };
  }
}

export function stopFeishuBridge() {
  try {
    bridge.wsClient?.close?.();
  } catch {}
  bridge.wsClient = null;
  bridge.restClient = null;
  bridge.state = "disconnected";
}

function recordSeen(msgId) {
  if (!msgId) return false;
  if (bridge.seenMsgIds.includes(msgId)) return true;
  bridge.seenMsgIds.push(msgId);
  if (bridge.seenMsgIds.length > 400) bridge.seenMsgIds.shift();
  return false;
}

function extractPostText(contentObj) {
  const lines = [];
  if (contentObj?.title) lines.push(contentObj.title);
  const body = contentObj?.content || contentObj?.zh_cn?.content || contentObj?.en_us?.content || [];
  for (const para of body) {
    if (!Array.isArray(para)) continue;
    const parts = para
      .map((node) => node?.text || (node?.href ? `${node.text || "链接"}(${node.href})` : ""))
      .filter(Boolean);
    if (parts.length) lines.push(parts.join(" "));
  }
  return lines.join("\n").trim();
}

export async function readStreamToBuffer(res, maxBytes = MAX_FEISHU_MEDIA_BYTES) {
  if (!res) return null;
  if (Buffer.isBuffer(res)) {
    if (res.length > maxBytes) {
      const err = new Error("附件超过 8MB 大小上限");
      err.code = "FILE_TOO_LARGE";
      throw err;
    }
    return res;
  }
  const collect = async (iter) => {
    const chunks = [];
    let total = 0;
    for await (const ch of iter) {
      const buf = Buffer.isBuffer(ch) ? ch : Buffer.from(ch);
      total += buf.length;
      if (total > maxBytes) {
        if (typeof iter.destroy === "function") iter.destroy();
        const err = new Error("附件超过 8MB 大小上限");
        err.code = "FILE_TOO_LARGE";
        throw err;
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks);
  };
  if (typeof res.getReadableStream === "function") {
    return collect(res.getReadableStream());
  }
  if (typeof res[Symbol.asyncIterator] === "function") {
    return collect(res);
  }
  if (res.data && Buffer.isBuffer(res.data)) {
    if (res.data.length > maxBytes) {
      const err = new Error("附件超过 8MB 大小上限");
      err.code = "FILE_TOO_LARGE";
      throw err;
    }
    return res.data;
  }
  return null;
}

const ROLE_ICON = {
  选题师: "💡",
  日记师: "📔",
  反思师: "🪞",
  视频师: "🎬",
  写作助手: "✍️",
  发布助手: "📣",
};

function getActiveBots(store) {
  return (store?.bots || []).filter((b) => !b.archived);
}

function cardBtn(content, value, type = "default") {
  return {
    tag: "button",
    text: { tag: "plain_text", content: String(content).slice(0, 32) },
    type,
    value,
  };
}

function findBotForMenuKey(store, key) {
  const bots = getActiveBots(store);
  const rules = {
    switch_topic: (b) => b.name.includes("选题"),
    switch_diary: (b) => b.name.includes("日记"),
    switch_reflect: (b) => b.name.includes("反思"),
    switch_video: (b) => b.name.includes("视频"),
    switch_writer: (b) => b.name.includes("写作") || b.name.includes("长文"),
    switch_publish: (b) => b.name.includes("发布"),
  };
  const fn = rules[key];
  if (!fn) return null;
  return bots.find(fn) || null;
}

function matchMentionCandidate(rawTokNfc, candRaw) {
  const candNfc = String(candRaw || "").trim().normalize("NFC");
  if (!candNfc || !rawTokNfc) return null;
  const tokLower = rawTokNfc.toLowerCase();
  const candLower = candNfc.toLowerCase();
  if (tokLower === candLower) {
    return { exact: true, normLen: candLower.length, remainder: "" };
  }
  if (!tokLower.startsWith(candLower)) return null;
  let cut = Math.min(rawTokNfc.length, candNfc.length);
  while (cut > 0 && rawTokNfc.slice(0, cut).toLowerCase().length > candLower.length) cut--;
  while (cut < rawTokNfc.length && rawTokNfc.slice(0, cut).toLowerCase() !== candLower) cut++;
  if (rawTokNfc.slice(0, cut).toLowerCase() !== candLower) return null;
  return {
    exact: false,
    normLen: candLower.length,
    remainder: rawTokNfc.slice(cut).trim(),
  };
}

async function isClusterHostAuthorized(clusterRuntime, isHostAuthorizedFn = null) {
  if (typeof isHostAuthorizedFn === "function") {
    const allowed = Boolean(await Promise.resolve(isHostAuthorizedFn()).catch(() => false));
    if (!allowed) {
      stopFeishuBridge();
    }
    return allowed;
  }
  if (
    clusterRuntime?.isBidirectionalActive?.() &&
    typeof clusterRuntime.isHoldingFeishuHost === "function" &&
    !clusterRuntime.isHoldingFeishuHost()
  ) {
    stopFeishuBridge();
    return false;
  }
  return true;
}

export function parseFeishuMentions(text, { devices = [], bots = [] } = {}) {
  let rest = String(text || "").trim();
  let targetDevice = null;
  let targetBot = null;
  let matchedDeviceToken = "";
  let matchedBotToken = "";

  const activeBots = Array.isArray(bots) ? bots : [];
  const devMatchers = [];
  for (const d of Array.isArray(devices) ? devices : []) {
    if (!d || d.revoked) continue;
    const tokens = [d.name, ...(Array.isArray(d.aliases) ? d.aliases : [])]
      .map((t) => String(t || "").trim())
      .filter(Boolean);
    for (const tk of tokens) {
      devMatchers.push({ raw: tk, device: d });
    }
  }

  for (let i = 0; i < 2; i++) {
    const m = rest.match(/^@([^\s@，。！？,.:;：；、]+)\s*([\s\S]*)/);
    if (!m) break;
    const rawTok = m[1];
    const rawTokNfc = rawTok.normalize("NFC");
    const after = (m[2] || "").trim();
    const candidates = [];

    if (!targetDevice) {
      for (const dm of devMatchers) {
        const hit = matchMentionCandidate(rawTokNfc, dm.raw);
        if (hit) candidates.push({ kind: "device", item: dm.device, ...hit });
      }
    }
    if (!targetBot) {
      for (const b of activeBots) {
        const hit = matchMentionCandidate(rawTokNfc, b?.name);
        if (hit) candidates.push({ kind: "bot", item: b, ...hit });
      }
    }
    if (!candidates.length) break;

    candidates.sort((a, b) => {
      if (Number(b.exact) !== Number(a.exact)) return Number(b.exact) - Number(a.exact);
      if (b.normLen !== a.normLen) return b.normLen - a.normLen;
      return a.kind === b.kind ? 0 : a.kind === "device" ? -1 : 1;
    });
    const best = candidates[0];
    if (best.kind === "device") {
      targetDevice = best.item;
      matchedDeviceToken = rawTok;
    } else {
      targetBot = best.item;
      matchedBotToken = rawTok;
    }
    rest = [best.remainder, after].filter(Boolean).join(" ").trim();
  }

  return {
    targetDevice,
    targetBot,
    bodyText: rest,
    matchedDeviceToken,
    matchedBotToken,
  };
}

export function buildDevicesControlCard({ devices = [], lease = null, selfDeviceId = "", pendingOfflineCount = 0 } = {}) {
  const lines = [];
  const list = Array.isArray(devices) ? devices : [];
  if (!list.length) {
    lines.push("暂无已登记的多设备成员。请先在桌面端开启「多设备双向无损同步」。");
  } else {
    for (const d of list) {
      const statusBadge = d.online ? "🟢 在线" : "⚪ 离线";
      const selfTag = d.deviceId === selfDeviceId ? "（本机）" : "";
      const hostTag = lease?.hostDeviceId === d.deviceId || d.holdingFeishuHost ? " · 👑 飞书主控" : "";
      const aliasStr = Array.isArray(d.aliases) && d.aliases.length ? ` · 别名：${d.aliases.join(" / ")}` : "";
      const offCnt = Number(d.pendingOfflineCount || 0) > 0 ? ` · 待机队列 ${d.pendingOfflineCount}` : "";
      lines.push(`- ${statusBadge} **${d.name}**${selfTag}${hostTag}${aliasStr}${offCnt}`);
    }
  }
  lines.push("");
  lines.push(`💡 使用提示：直接发送 \`@设备名 任务内容\` 或 \`@设备名 @角色名 任务内容\` 定向派单。${pendingOfflineCount ? `\n⏳ 当前共有 ${pendingOfflineCount} 条离线待确认/待执行任务。` : ""}`);

  return {
    config: { wide_screen_mode: true },
    header: { template: "blue", title: { tag: "plain_text", content: "🖥️ GeminiBot 多设备协同中心" } },
    elements: [
      { tag: "markdown", content: lines.join("\n") },
      {
        tag: "action",
        actions: [
          cardBtn("🎛️ 打开主控台", { action: "open_panel" }, "primary"),
          cardBtn("📊 运行状态", { action: "studio_status" }, "default"),
        ],
      },
    ],
  };
}

export function buildOfflineDeviceChoiceCard({
  targetDevice,
  hostDeviceName = "当前主控",
  taskId,
  botName = "",
  promptPreview = "",
} = {}) {
  const targetName = targetDevice?.name || targetDevice?.deviceId || "目标设备";
  const cleanPreview = String(promptPreview || "").replace(/\s+/g, " ").trim().slice(0, 120);
  const lines = [
    `目标设备「**${targetName}**」当前离线，无法实时读取该设备独有的本地目录或应用环境。`,
    botName ? `- 指定角色：**${botName}**` : "- 路由方式：主控智能分派",
    cleanPreview ? `- 任务内容：\`${cleanPreview}\`` : "",
    "",
    `请选择处理方式（24 小时内有效）：`,
    `- **📥 入队等上线执行**：待「${targetName}」开机连入绿联 NAS 后自动领单并回传飞书；`,
    `- **⚡ 改由当前主控代办**：立即由在线主控「**${hostDeviceName}**」基于已同步知识库为您处理。`,
  ].filter(Boolean);

  return {
    config: { wide_screen_mode: true },
    header: { template: "orange", title: { tag: "plain_text", content: `💤 ${targetName} 当前离线 · 请选择派单方式` } },
    elements: [
      { tag: "markdown", content: lines.join("\n") },
      {
        tag: "action",
        actions: [
          cardBtn(
            "📥 入队等上线执行",
            { action: "offline_dispatch_queue", taskId, targetDeviceId: targetDevice?.deviceId || "" },
            "primary"
          ),
          cardBtn(
            "⚡ 改由当前主控代办",
            { action: "offline_dispatch_host", taskId, targetDeviceId: targetDevice?.deviceId || "" },
            "default"
          ),
        ],
      },
    ],
  };
}

export function buildControlPanelCard(store, { notice = "", clusterStatus = null } = {}) {
  const activeBots = getActiveBots(store);
  const activeBotId = store?.studio?.feishu?.activeBotId || "";
  const lockedBot = activeBotId ? activeBots.find((b) => b.id === activeBotId) : null;
  const modeLabel = lockedBot
    ? `🔒 当前已切换到「**${lockedBot.name}**」`
    : "🎛️ 当前处于「**主控**」模式（日常问题由主控直接答复，专职需求自动分派）";

  const nasCfg = store?.studio?.nasBackup || {};
  const nasLine = nasCfg.enabled
    ? `☁️ NAS 同步：上次同步 ${nasCfg.lastSyncAt || "待执行"}`
    : "☁️ NAS 同步：未开启";

  const mdLines = [];
  if (notice) mdLines.push(`> ${notice}\n`);
  mdLines.push(modeLabel);
  mdLines.push(`👥 在线伙伴：${activeBots.length} 位 · ${nasLine}`);
  if (clusterStatus?.bidirectionalActive) {
    mdLines.push(
      `🖥️ 多设备集群：${clusterStatus.onlineDevices || 1}/${clusterStatus.totalDevices || 1} 台在线 · 主控「${clusterStatus.deviceName || "当前设备"}」`
    );
  }
  mdLines.push(
    clusterStatus?.bidirectionalActive
      ? "💡 输入 `@角色名 内容` 或 `@设备名 @角色名 内容` 单次定向，也可发送 `/设备` 查看离线/在线成员。"
      : "💡 点击下方按钮**切换角色 / 快捷操作**，或直接输入 `@角色名 内容` 单次指定。"
  );

  const roleActions = [
    cardBtn("🎛️ 主控", { action: "switch_bot", botId: "", inPlace: true }, !lockedBot ? "primary" : "default"),
    ...activeBots.slice(0, 8).map((b) =>
      cardBtn(
        `${ROLE_ICON[b.name] || "🤖"} ${b.name}`,
        { action: "switch_bot", botId: b.id, inPlace: true },
        lockedBot?.id === b.id ? "primary" : "default"
      )
    ),
  ];

  const utilActions = [
    cardBtn("📋 今日简报", { action: "today_brief" }, "default"),
    cardBtn("📌 最近选题", { action: "recent_topics" }, "default"),
    ...(clusterStatus?.bidirectionalActive ? [cardBtn("🖥️ 多设备", { action: "show_devices" }, "default")] : []),
    cardBtn("☁️ 立即同步 NAS", { action: "nas_sync_now" }, "default"),
    cardBtn("📊 运行状态", { action: "studio_status" }, "default"),
  ];

  return {
    config: { wide_screen_mode: true },
    header: {
      template: "blue",
      title: { tag: "plain_text", content: "🎛️ GeminiBot 主控台" },
    },
    elements: [
      { tag: "markdown", content: mdLines.join("\n") },
      { tag: "hr" },
      { tag: "action", actions: roleActions },
      { tag: "action", actions: utilActions },
    ],
  };
}

export async function buildTodayBriefCard(store, threads = {}, { workspaceDir = getWorkspaceDir() } = {}) {
  const today = getLocalDate();
  const [diaries, reports, topics, privateSet] = await Promise.all([
    listMdFiles("diaries/entries", true, { workspaceDir }).catch(() => []),
    listMdFiles("topics/daily", true, { workspaceDir }).catch(() => []),
    loadTopicCards({ workspaceDir }).catch(() => []),
    getPrivateDiaryRelPaths(workspaceDir).catch(() => new Set()),
  ]);
  const privateDates = extractPrivateDiaryDates(privateSet);
  const publicDiaries = diaries.filter((d) => !d.private && !privateSet.has(d.relPath));
  const todayDiary = publicDiaries.find((d) => d.date === today) || publicDiaries[0];
  const latestReport = reports.find((r) => r.date === today) || reports[0];
  const todoTopics = (topics || []).filter((c) => !["done", "published"].includes(c.status)).slice(0, 4);

  const lines = [`**📅 ${today} 工作室简报**`];
  if (latestReport) {
    lines.push(`\n**📰 最新早报**（${latestReport.date} · ${latestReport.title}）：\n${latestReport.preview || "见工作台早报详情"}`);
  }
  if (todayDiary) {
    lines.push(`\n**📔 最近日记**（${todayDiary.date} · ${todayDiary.title}）：\n${todayDiary.preview || "已记录"}`);
  }
  if (todoTopics.length) {
    lines.push("\n**📌 待拍选题（Top 4）**：");
    todoTopics.forEach((t, i) => lines.push(`${i + 1}. [${t.category || "选题"}] ${t.title}`));
  }
  const activeBots = getActiveBots(store);
  const recentReplies = activeBots
    .map((b) => {
      const { msg, hasHidden } = pickSafeRecentThreadMsg(b, threads[b.id] || [], privateSet, privateDates);
      if (msg?.text) return `- **${b.name}**：${String(msg.text).replace(/\s+/g, " ").slice(0, 48)}`;
      if (hasHidden) return `- **${b.name}**：近期有未公开的私密记录`;
      return "";
    })
    .filter(Boolean)
    .slice(0, 3);
  if (recentReplies.length) {
    lines.push("\n**💬 近期对话动态**：\n" + recentReplies.join("\n"));
  }

  return {
    config: { wide_screen_mode: true },
    header: { template: "blue", title: { tag: "plain_text", content: `📋 今日简报 · ${today}` } },
    elements: [
      { tag: "markdown", content: lines.join("\n").slice(0, 3600) },
      {
        tag: "action",
        actions: [
          cardBtn("🎛️ 打开主控台", { action: "open_panel" }, "primary"),
          cardBtn("☁️ 立即备份 NAS", { action: "nas_sync_now" }, "default"),
        ],
      },
    ],
  };
}

async function buildRecentTopicsCard() {
  const topics = await loadTopicCards().catch(() => []);
  const pending = (topics || []).filter((c) => !["done", "published"].includes(c.status)).slice(0, 6);
  const lines = pending.length
    ? pending.map((t, i) => `${i + 1}. **${t.title}**（${t.category || "未分类"}）${t.note ? `\n   _${t.note.slice(0, 70)}_` : ""}`)
    : ["当前看板暂无待拍选题，可以在飞书发想法让我记下来。"];
  return {
    config: { wide_screen_mode: true },
    header: { template: "orange", title: { tag: "plain_text", content: "📌 近期待拍选题看板" } },
    elements: [
      { tag: "markdown", content: lines.join("\n\n").slice(0, 3600) },
      { tag: "action", actions: [cardBtn("🎛️ 打开主控台", { action: "open_panel" }, "default")] },
    ],
  };
}

function buildStudioStatusCard(store, { clusterStatus = null } = {}) {
  const daemon = getDaemonStatus();
  const activeBots = getActiveBots(store);
  const activeBotId = store?.studio?.feishu?.activeBotId || "";
  const locked = activeBotId ? activeBots.find((b) => b.id === activeBotId) : null;
  const nasCfg = store?.studio?.nasBackup || {};
  const lines = [
    `- **飞书长连接**：${daemon.running ? `后台守护运行中 (PID ${daemon.pid} · ${daemon.feishuState})` : `工作台桥接 (${bridge.state})`}`,
    `- **对话模式**：${locked ? `🔒 已切换「${locked.name}」` : "🎛️ 主控自动调度"}`,
    `- **在岗角色**：${activeBots.map((b) => b.name).join("、")}`,
    `- **NAS 同步**：${nasCfg.enabled ? `${nasCfg.syncMode === "bidirectional" ? "多设备双向无损 · " : ""}${nasCfg.mountPath || nasCfg.webdavUrl}（上次：${nasCfg.lastSyncAt || "未同步"} · ${nasCfg.lastStatus || "就绪"}）` : "未开启"}`,
  ];
  if (clusterStatus?.bidirectionalActive) {
    lines.push(
      `- **设备集群**：${clusterStatus.onlineDevices || 1}/${clusterStatus.totalDevices || 1} 台在线 · 主控「${clusterStatus.deviceName || "本机"}」`
    );
  }
  return {
    config: { wide_screen_mode: true },
    header: { template: "blue", title: { tag: "plain_text", content: "📊 GeminiBot 运行状态" } },
    elements: [
      { tag: "markdown", content: lines.join("\n") },
      {
        tag: "action",
        actions: [
          cardBtn("🎛️ 控制台", { action: "open_panel" }, "primary"),
          ...(clusterStatus?.bidirectionalActive ? [cardBtn("🖥️ 设备列表", { action: "show_devices" }, "default")] : []),
          cardBtn("☁️ 立即同步 NAS", { action: "nas_sync_now" }, "default"),
        ],
      },
    ],
  };
}

const onDemandRestClients = new Map();

function getOrCreateRestClient({ appId = "", appSecret = "", clientFactory = null } = {}) {
  if (bridge.restClient) return bridge.restClient;
  const id = String(appId || "").trim();
  const secret = String(appSecret || "").trim();
  if (!id || !secret) return null;
  if (typeof clientFactory === "function") {
    return clientFactory({ appId: id, appSecret: secret });
  }
  const key = `${id}:${crypto.createHash("sha256").update(secret).digest("hex").slice(0, 12)}`;
  let client = onDemandRestClients.get(key);
  if (!client) {
    client = new Lark.Client({ appId: id, appSecret: secret, domain: Lark.Domain.Feishu });
    onDemandRestClients.set(key, client);
  }
  return client;
}

async function resolveFeishuCreds(store, secrets = {}, loadSecretsFn = null) {
  const cfg = store?.studio?.feishu || {};
  let appSecret = secrets?.feishuAppSecret || cfg.appSecret || "";
  if (!appSecret && typeof loadSecretsFn === "function") {
    const loaded = await loadSecretsFn().catch(() => null);
    appSecret = loaded?.feishuAppSecret || "";
  }
  return { appId: cfg.appId || "", appSecret };
}

export async function sendFeishuMessage({
  chatId = "",
  openId = "",
  title = "",
  text = "",
  roleName = "GeminiBot",
  appId = "",
  appSecret = "",
  card = null,
  headerTemplate = "orange",
  footerActions = [],
  uuid = "",
  sourceDeviceMeta = null,
  clientFactory = null,
}) {
  const client = getOrCreateRestClient({ appId, appSecret, clientFactory });
  const receiveId = chatId || openId;
  const receiveType = chatId ? "chat_id" : "open_id";
  if (!client || !receiveId) return { ok: false, message: "飞书长连接尚未绑定会话" };

  const devFooterText = sourceDeviceMeta?.deviceName
    ? `📍 ${sourceDeviceMeta.deviceName}${sourceDeviceMeta.modelId ? ` · ${sourceDeviceMeta.modelId}` : ""}`
    : "";

  let payload;
  if (card) {
    let finalCard = card;
    if (devFooterText && Array.isArray(card.elements)) {
      finalCard = {
        ...card,
        elements: [
          ...card.elements,
          { tag: "note", elements: [{ tag: "plain_text", content: devFooterText }] },
        ],
      };
    }
    payload = { msg_type: "interactive", content: JSON.stringify(finalCard) };
  } else {
    const clean = String(text || "").trim().slice(0, 3600);
    const hasFooter = Array.isArray(footerActions) && footerActions.length > 0;
    const useCard = Boolean(title) || hasFooter || Boolean(devFooterText) || clean.length > 180 || /[#*`]/.test(clean);

    const elements = [{ tag: "markdown", content: clean }];
    if (title) {
      elements.push({
        tag: "action",
        actions: [
          cardBtn("📌 收入本地选题看板", { action: "pin_topic", title: title.slice(0, 50), note: clean.slice(0, 140) }, "primary"),
        ],
      });
    }
    if (hasFooter) {
      elements.push({
        tag: "action",
        actions: footerActions.map((a) => cardBtn(a.label, a.value, a.type || "default")),
      });
    }
    if (devFooterText) {
      elements.push({ tag: "note", elements: [{ tag: "plain_text", content: devFooterText }] });
    }

    payload = useCard
      ? {
          msg_type: "interactive",
          content: JSON.stringify({
            config: { wide_screen_mode: true },
            header: {
              template: headerTemplate || "orange",
              title: { tag: "plain_text", content: `${roleName}${title ? ` · ${title}` : ""}`.slice(0, 60) },
            },
            elements,
          }),
        }
      : {
          msg_type: "text",
          content: JSON.stringify({ text: `【${roleName}】\n${clean}` }),
        };
  }

  try {
    await client.im.v1.message.create({
      params: { receive_id_type: receiveType },
      data: {
        receive_id: receiveId,
        ...payload,
        ...(uuid ? { uuid: String(uuid).slice(0, 50) } : {}),
      },
    });
    return { ok: true, idempotentUuid: uuid || null };
  } catch (e) {
    return { ok: false, message: e.message };
  }
}

export async function pushToFeishu({
  store,
  appSecret = "",
  title = "",
  markdown = "",
  roleName = "GeminiBot",
  card = null,
  clientFactory = null,
}) {
  const cfg = store?.studio?.feishu || {};
  const secret = appSecret || cfg.appSecret || "";
  if (!cfg.enabled || !cfg.defaultChatId) return { ok: false, skipped: true };
  if (bridge.state !== "connected" && !(cfg.appId && secret)) return { ok: false, skipped: true };
  return sendFeishuMessage({
    chatId: cfg.defaultChatId,
    title,
    text: markdown,
    roleName,
    appId: cfg.appId,
    appSecret: secret,
    card,
    clientFactory,
  });
}

async function runNasSyncAndNotify({ chatId = "", openId = "", store, persistStore, loadSecretsFn, secrets = {}, sendReplyFn = sendFeishuMessage }) {
  const cfg = store?.studio?.nasBackup;
  const target = { chatId: chatId || store?.studio?.feishu?.defaultChatId || "", openId };
  const creds = await resolveFeishuCreds(store, secrets, loadSecretsFn);
  if (!cfg?.enabled) {
    await sendReplyFn({
      ...target,
      ...creds,
      roleName: "☁️ 绿联 NAS 备份",
      headerTemplate: "red",
      text: "绿联 NAS 镜像同步尚未开启，请先在工作台设置同步路径。",
      footerActions: [{ label: "🎛️ 打开主控台", value: { action: "open_panel" } }],
    });
    return { ok: false, message: "NAS backup disabled" };
  }
  try {
    const latestSecrets = (await loadSecretsFn?.().catch(() => null)) || secrets || {};
    const res = await syncToNas({
      ...cfg,
      webdavPass: latestSecrets.nasWebdavPass || cfg.webdavPass || "",
    });
    cfg.lastSyncAt = res.syncedAt;
    cfg.lastStatus = res.message;
    cfg.lastFilesSynced = res.filesSynced;
    cfg.lastError = "";
    await persistStore?.();
    await sendReplyFn({
      ...target,
      ...creds,
      roleName: "☁️ 绿联 NAS 镜像备份",
      headerTemplate: "green",
      text: `**✅ 镜像同步完成**\n- 时间：${res.syncedAt}\n- 目录：\`${cfg.mountPath || cfg.webdavRemoteDir}\`\n- 结果：${res.message}\n\n（绿联云客户端将在后台自动增量传回你家 NAS）`,
      footerActions: [{ label: "🎛️ 打开主控台", value: { action: "open_panel" } }],
    });
    return res;
  } catch (e) {
    cfg.lastError = e.message;
    await persistStore?.();
    await sendReplyFn({
      ...target,
      ...creds,
      roleName: "☁️ 绿联 NAS 镜像备份",
      headerTemplate: "red",
      text: `❌ 镜像同步失败：${e.message}`,
      footerActions: [{ label: "🎛️ 打开主控台", value: { action: "open_panel" } }],
    });
    return { ok: false, message: e.message };
  }
}

async function switchFeishuBot({ store, persistStore, botId = "" }) {
  store.studio ||= {};
  store.studio.feishu ||= { ...DEFAULT_FEISHU_CONFIG };
  const activeBots = getActiveBots(store);
  const bot = botId ? activeBots.find((b) => b.id === botId) : null;
  store.studio.feishu.activeBotId = bot ? bot.id : "";
  await persistStore?.();
  return bot;
}

export async function handleFeishuCardAction({
  val,
  chatId = "",
  openId = "",
  chatType = "p2p",
  store,
  threads = {},
  persistStore,
  persistThread = null,
  activeJobs = null,
  getViewingThreadId = null,
  clusterRuntime = null,
  isHostAuthorizedFn = null,
  loadSecretsFn,
  secrets = {},
  sendReplyFn = sendFeishuMessage,
}) {
  const auth = isAuthorized(store, openId, chatType);
  if (!auth.ok) {
    return {
      toast: {
        type: "error",
        content:
          auth.reason === "NOT_PAIRED"
            ? "⛔ 机器人尚未配对主人，请先在桌面端生成配对码"
            : auth.reason === "GROUP_NOT_ALLOWED"
            ? "⛔ 未开启群聊卡片操作权限"
            : "⛔ 未授权操作：仅限已绑定主人使用",
      },
    };
  }
  if (!(await isClusterHostAuthorized(clusterRuntime, isHostAuthorizedFn))) {
    return { toast: { type: "warning", content: "⛔ 当前设备已不再持有飞书主控权，已停止响应" } };
  }
  if (!val || typeof val !== "object") return { toast: { type: "info", content: "已收到操作" } };
  const targetChat = chatId || store?.studio?.feishu?.defaultChatId || "";
  const creds = await resolveFeishuCreds(store, secrets, loadSecretsFn);

  if (val.action === "pin_topic" && val.title) {
    await addTopicCard({ title: val.title, category: "飞书早报收入", note: val.note || "" });
    return { toast: { type: "success", content: "📌 已收入本地选题看板！" } };
  }

  if (val.action === "switch_bot") {
    const bot = await switchFeishuBot({ store, persistStore, botId: val.botId || "" });
    const notice = bot
      ? `🔒 已锁定与「${bot.name}」连续对话，接下来你发的消息都会直接交给 ${bot.name}。`
      : "🎛️ 已切回「主控」模式。";
    if (val.inPlace) {
      return {
        toast: { type: "success", content: bot ? `已切换至 ${bot.name}` : "已切回主控" },
        card: { type: "raw", data: buildControlPanelCard(store, { notice }) },
      };
    }
    await sendReplyFn({
      chatId: targetChat,
      openId,
      ...creds,
      roleName: bot ? `🔒 已切换 · ${bot.name}` : "🎛️ GeminiBot 主控",
      headerTemplate: bot ? "orange" : "blue",
      text: notice,
      footerActions: [
        { label: "🎛️ 打开主控台", value: { action: "open_panel" }, type: "primary" },
        ...(bot ? [{ label: "🔓 切回主控", value: { action: "switch_bot", botId: "" } }] : []),
      ],
    });
    return { toast: { type: "success", content: bot ? `已切换至 ${bot.name}` : "已切回主控" } };
  }

  if (val.action === "open_panel") {
    const clusterStatus = clusterRuntime?.getStatus?.() || null;
    await sendReplyFn({ chatId: targetChat, openId, ...creds, card: buildControlPanelCard(store, { clusterStatus }) });
    return { toast: { type: "info", content: "已打开主控台" } };
  }

  if (val.action === "show_devices") {
    if (!clusterRuntime) {
      return { toast: { type: "info", content: "当前处于单机模式，未启用多设备集群" } };
    }
    const devRes = await clusterRuntime.listDevices();
    await sendReplyFn({
      chatId: targetChat,
      openId,
      ...creds,
      card: buildDevicesControlCard(devRes),
    });
    return { toast: { type: "success", content: "🖥️ 设备列表已送达" } };
  }

  if (val.action === "offline_dispatch_queue") {
    if (!clusterRuntime?.dispatchOps || !val.taskId || !val.targetDeviceId) {
      return { toast: { type: "error", content: "未开启集群派单或缺少任务标识" } };
    }
    const upd = await clusterRuntime.dispatchOps.updatePendingOfflineTaskStatus(
      val.targetDeviceId,
      val.taskId,
      "queued",
      {},
      { allowedFromStatuses: ["awaiting_choice"] }
    );
    if (!upd?.ok) {
      return { toast: { type: "warning", content: "该离线任务已过期或已被处理" } };
    }
    await sendReplyFn({
      chatId: targetChat,
      openId,
      ...creds,
      roleName: "📥 已加入设备上线队列",
      headerTemplate: "blue",
      text: `已将任务加入「**${upd.task.targetDeviceName}**」的上线自动执行队列。\n该设备下次启动并连入绿联 NAS 后会自动领取并汇报结果。`,
    });
    return { toast: { type: "success", content: `已加入「${upd.task.targetDeviceName}」上线队列` } };
  }

  if (val.action === "offline_dispatch_host") {
    if (!clusterRuntime?.dispatchOps || !val.taskId || !val.targetDeviceId) {
      return { toast: { type: "error", content: "未开启集群派单或缺少任务标识" } };
    }
    const got = await clusterRuntime.dispatchOps.getPendingOfflineTask(val.targetDeviceId, val.taskId);
    if (!got?.task || got.task.status !== "awaiting_choice") {
      return { toast: { type: "warning", content: "该离线任务已过期或已被处理" } };
    }
    // CAS 抢占标记，防止连点按钮重复触发主控代办
    const claimed = await clusterRuntime.dispatchOps.updatePendingOfflineTaskStatus(
      val.targetDeviceId,
      val.taskId,
      "handled_by_host",
      {},
      { allowedFromStatuses: ["awaiting_choice"] }
    );
    if (!claimed?.ok) {
      return { toast: { type: "warning", content: "该任务正在处理或已被接手" } };
    }
    const task = claimed.task || got.task;
    await clusterRuntime.dispatchOps.deletePendingOfflineTask(val.targetDeviceId, val.taskId).catch(() => {});
    const selfDev = await clusterRuntime.getDeviceIdentity().catch(() => null);
    const hostLabel = selfDev?.name ? `${selfDev.name}（代办 ${task.targetDeviceName}）` : "当前主控代办";
    const dispatchPrompt = task.botName ? `@${task.botName} ${task.prompt}` : task.prompt;
    void dispatchFeishuMessage({
      store,
      threads,
      persistStore,
      persistThread,
      activeJobs: activeJobs || new Map(),
      getViewingThreadId: getViewingThreadId || (() => null),
      chatId: task.chatId || targetChat,
      text: dispatchPrompt,
      attachments: Array.isArray(task.attachments) ? task.attachments : [],
      loadSecretsFn,
      secrets,
      clusterRuntime: null, // 由当前在线主控直接执行，不再重新路由去远端
      sourceDeviceOverride: { deviceId: selfDev?.deviceId || "", deviceName: hostLabel },
      replyFn: (opts) =>
        sendReplyFn({
          chatId: task.chatId || targetChat,
          openId,
          ...creds,
          sourceDeviceMeta: { deviceName: hostLabel, modelId: opts.modelId || "" },
          ...opts,
        }),
    });
    return { toast: { type: "success", content: `⚡ 已改由 ${selfDev?.name || "当前主控"} 立即代办…` } };
  }

  if (val.action === "today_brief") {
    const card = await buildTodayBriefCard(store, threads);
    await sendReplyFn({ chatId: targetChat, openId, ...creds, card });
    return { toast: { type: "success", content: "📋 今日简报已送达" } };
  }

  if (val.action === "recent_topics") {
    const card = await buildRecentTopicsCard();
    await sendReplyFn({ chatId: targetChat, openId, ...creds, card });
    return { toast: { type: "success", content: "📌 近期选题已送达" } };
  }

  if (val.action === "studio_status") {
    const clusterStatus = clusterRuntime?.getStatus?.() || null;
    await sendReplyFn({ chatId: targetChat, openId, ...creds, card: buildStudioStatusCard(store, { clusterStatus }) });
    return { toast: { type: "success", content: "📊 状态卡片已送达" } };
  }

  if (val.action === "nas_sync_now") {
    if (clusterRuntime?.isBidirectionalActive?.()) {
      void clusterRuntime.syncNow().then(async (res) => {
        await sendReplyFn({
          chatId: targetChat,
          openId,
          ...creds,
          roleName: "☁️ 绿联 NAS 双向同步",
          headerTemplate: res?.ok ? "green" : "red",
          text: res?.ok
            ? `**✅ 双向无损同步完成**\n- 时间：${res.syncedAt}\n- 结果：${res.message}`
            : `❌ 双向同步失败：${res?.message || res?.error || "未知错误"}`,
          footerActions: [{ label: "🎛️ 打开主控台", value: { action: "open_panel" } }],
        });
      });
      return { toast: { type: "info", content: "☁️ 正在执行多设备双向同步，完成后通知你…" } };
    }
    void runNasSyncAndNotify({ chatId: targetChat, openId, store, persistStore, loadSecretsFn, secrets, sendReplyFn });
    return { toast: { type: "info", content: "☁️ 正在镜像同步到 NAS 目录，完成后通知你…" } };
  }

  return { toast: { type: "info", content: "已收到操作" } };
}

export async function handleFeishuMenuEvent({
  eventKey = "",
  chatId = "",
  openId = "",
  store,
  threads = {},
  persistStore,
  clusterRuntime = null,
  isHostAuthorizedFn = null,
  loadSecretsFn,
  secrets = {},
  sendReplyFn = sendFeishuMessage,
}) {
  const auth = isAuthorized(store, openId, "p2p");
  if (!auth.ok) return { ok: false, error: auth.reason };
  if (!(await isClusterHostAuthorized(clusterRuntime, isHostAuthorizedFn))) return { ok: false, error: "NOT_FEISHU_HOST" };
  const targetChat = chatId || store?.studio?.feishu?.defaultChatId || "";
  const creds = await resolveFeishuCreds(store, secrets, loadSecretsFn);
  const clusterStatus = clusterRuntime?.getStatus?.() || null;
  if (eventKey === "open_panel") {
    await sendReplyFn({ chatId: targetChat, openId, ...creds, card: buildControlPanelCard(store, { clusterStatus }) });
    return;
  }
  if (eventKey === "mode_master") {
    await switchFeishuBot({ store, persistStore, botId: "" });
    await sendReplyFn({
      chatId: targetChat,
      openId,
      ...creds,
      card: buildControlPanelCard(store, {
        notice: "✅ 已切回【主控】模式，发什么消息都会先由主控接手，必要时自动转给对应角色。",
        clusterStatus,
      }),
    });
    return;
  }
  if (eventKey === "switch_more") {
    await sendReplyFn({
      chatId: targetChat,
      openId,
      ...creds,
      card: buildControlPanelCard(store, { notice: "👇 点击下方任意按钮即可锁定角色连续深聊：", clusterStatus }),
    });
    return;
  }
  if (eventKey.startsWith("switch_")) {
    const bot = findBotForMenuKey(store, eventKey);
    if (bot) {
      await switchFeishuBot({ store, persistStore, botId: bot.id });
      await sendReplyFn({
        chatId: targetChat,
        openId,
        ...creds,
        roleName: `🔒 已切换 · ${bot.name}`,
        headerTemplate: "orange",
        text: `已进入与 **${bot.name}** 的连续对话模式（直接发文字/图片/语音都会由它接住）。`,
        footerActions: [
          { label: "🎛️ 切回主控", value: { action: "switch_bot", botId: "" }, type: "primary" },
          { label: "🎭 切换其他角色", value: { action: "open_panel" } },
        ],
      });
      return;
    }
    await sendReplyFn({ chatId: targetChat, openId, ...creds, card: buildControlPanelCard(store, { clusterStatus }) });
    return;
  }
  if (eventKey === "today_brief") {
    await sendReplyFn({ chatId: targetChat, openId, ...creds, card: await buildTodayBriefCard(store, threads) });
    return;
  }
  if (eventKey === "nas_sync_now") {
    if (clusterRuntime?.isBidirectionalActive?.()) {
      const res = await clusterRuntime.syncNow();
      await sendReplyFn({
        chatId: targetChat,
        openId,
        ...creds,
        roleName: "☁️ 绿联 NAS 双向同步",
        headerTemplate: res?.ok ? "green" : "red",
        text: res?.ok ? `✅ **${res.message}**（${res.syncedAt}）` : `❌ 同步失败：${res?.message || "未知错误"}`,
      });
      return;
    }
    await runNasSyncAndNotify({ chatId: targetChat, openId, store, persistStore, loadSecretsFn, secrets, sendReplyFn });
    return;
  }
  if (eventKey === "studio_status") {
    await sendReplyFn({ chatId: targetChat, openId, ...creds, card: buildStudioStatusCard(store, { clusterStatus }) });
  }
}

export async function dispatchFeishuMessage({
  store,
  threads,
  persistStore,
  persistThread,
  activeJobs,
  getViewingThreadId,
  chatId = "",
  senderOpenId = "",
  messageId = "",
  text,
  attachments = [],
  clusterRuntime = null,
  sourceDeviceOverride = null,
  loadSecretsFn,
  secrets = {},
  replyFn,
}) {
  const activeBots = getActiveBots(store);
  let clean = String(text || "").trim();
  const targetChat = chatId || store?.studio?.feishu?.defaultChatId || "";
  const clusterStatus = clusterRuntime?.getStatus?.() || null;

  // 1. Slash commands
  if (/^\/?(?:菜单|menu|help|控制台|panel)$/i.test(clean)) {
    await replyFn?.({ card: buildControlPanelCard(store, { clusterStatus }) });
    return;
  }
  if (/^\/?(?:设备|devices?)$/i.test(clean)) {
    if (!clusterRuntime) {
      await replyFn?.({
        roleName: "🖥️ 多设备管理",
        headerTemplate: "blue",
        text: "当前工作区尚未开启多设备 NAS 双向同步，可在桌面端 DIY →「NAS 同步与多设备」开启。",
      });
      return;
    }
    const devRes = await clusterRuntime.listDevices();
    await replyFn?.({ card: buildDevicesControlCard(devRes) });
    return;
  }
  if (/^\/?(?:主控|auto|master|回到主控|切回主控)$/i.test(clean)) {
    await switchFeishuBot({ store, persistStore, botId: "" });
    await replyFn?.({ card: buildControlPanelCard(store, { notice: "✅ 已切回【主控】模式。", clusterStatus }) });
    return;
  }
  if (/^\/?(?:简报|今日简报|brief)$/i.test(clean)) {
    await replyFn?.({ card: await buildTodayBriefCard(store, threads) });
    return;
  }
  if (/^\/?(?:状态|status)$/i.test(clean)) {
    await replyFn?.({ card: buildStudioStatusCard(store, { clusterStatus }) });
    return;
  }
  if (/^\/?(?:备份|nas|sync|立即备份|立即同步)$/i.test(clean)) {
    if (clusterRuntime?.isBidirectionalActive?.()) {
      const res = await clusterRuntime.syncNow();
      await replyFn?.({
        roleName: "☁️ 绿联 NAS 双向同步",
        headerTemplate: res?.ok ? "green" : "red",
        text: res?.ok ? `✅ **${res.message}**（${res.syncedAt}）` : `❌ 同步失败：${res?.message || "未知错误"}`,
      });
      return;
    }
    await runNasSyncAndNotify({ chatId: targetChat, store, persistStore, loadSecretsFn, secrets });
    return;
  }
  const switchCmd = clean.match(/^\/(?:切换|use)\s+(.+)$/i);
  if (switchCmd) {
    const q = switchCmd[1].trim();
    const matched = activeBots.find((b) => b.name === q || b.name.includes(q));
    if (!matched) {
      await replyFn?.({ card: buildControlPanelCard(store, { notice: `未找到角色「${q}」，请直接从下方点选：`, clusterStatus }) });
      return;
    }
    await switchFeishuBot({ store, persistStore, botId: matched.id });
    await replyFn?.({
      roleName: `🔒 已切换 · ${matched.name}`,
      headerTemplate: "orange",
      text: `已锁定与 **${matched.name}** 对话，直接发消息即可。`,
      footerActions: [
        { label: "🎛️ 切回主控", value: { action: "switch_bot", botId: "" }, type: "primary" },
        { label: "🎛️ 主控台", value: { action: "open_panel" } },
      ],
    });
    return;
  }

  let selfDeviceMeta = sourceDeviceOverride || null;
  if (clusterRuntime?.isBidirectionalActive?.()) {
    const devInfo = await clusterRuntime.listDevices().catch(() => null);
    const devices = devInfo?.devices || [];
    const selfDeviceId = devInfo?.selfDeviceId || "";
    const selfDev = devices.find((d) => d.deviceId === selfDeviceId) || devInfo?.deviceIdentity || null;
    if (!selfDeviceMeta && selfDev?.name) {
      selfDeviceMeta = { deviceId: selfDev.deviceId || selfDeviceId || "", deviceName: selfDev.name };
    }

    const parsed = parseFeishuMentions(clean, { devices, bots: activeBots });
    if (parsed.targetDevice && parsed.targetDevice.deviceId !== selfDeviceId) {
      const targetDev = parsed.targetDevice;
      const lockedId = store?.studio?.feishu?.activeBotId;
      const targetBot = parsed.targetBot || (lockedId ? activeBots.find((b) => b.id === lockedId) : null) || null;
      const promptBody = parsed.bodyText;

      if (!promptBody) {
        await replyFn?.({
          roleName: `🖥️ 派单指引 · ${targetDev.name}`,
          headerTemplate: "blue",
          text: `请在 \`@${parsed.matchedDeviceToken || targetDev.name}\` 后补充具体指令，例如：\n\`@${targetDev.name} ${targetBot ? `@${targetBot.name} ` : ""}帮我查看今天的工作笔记\``,
        });
        return;
      }

      if (attachments.length && clusterRuntime?.markDirtyRelPaths) {
        const rels = attachments.map((a) => a?.relPath).filter(Boolean);
        if (rels.length) {
          clusterRuntime.markDirtyRelPaths(rels);
          await clusterRuntime.flushDirtyPaths?.().catch(() => {});
        }
      }

      if (targetDev.online) {
        const enq = await clusterRuntime.dispatchOps.enqueueDeviceTask({
          targetDeviceId: targetDev.deviceId,
          targetDeviceName: targetDev.name,
          botId: targetBot?.id || "",
          botName: targetBot?.name || "",
          prompt: promptBody,
          chatId: targetChat,
          replyToMessageId: messageId,
          threadId: targetBot?.id || "",
          originDeviceId: selfDeviceId,
          originDeviceName: selfDev?.name || "",
          senderOpenId,
          attachments,
        });
        if (!enq?.ok) {
          await replyFn?.({
            roleName: "⚠️ 跨设备派单失败",
            headerTemplate: "red",
            text: `无法将任务写入共享 NAS 派单队列：${enq?.message || enq?.error || "请检查 NAS 连接"}`,
          });
          return;
        }
        await replyFn?.({
          roleName: `📤 已派单 · ${targetDev.name}`,
          headerTemplate: "blue",
          text: `已指派 **${targetDev.name}**${targetBot ? `（角色：${targetBot.name}）` : ""} 处理，稍后由该设备直接回传结果。\n> ${promptBody.slice(0, 120)}`,
        });
        return;
      }

      // 目标设备离线 -> 写入 pending-offline 并立即回复二选一卡片
      const offRes = await clusterRuntime.dispatchOps.enqueuePendingOfflineTask({
        status: "awaiting_choice",
        targetDeviceId: targetDev.deviceId,
        targetDeviceName: targetDev.name,
        botId: targetBot?.id || "",
        botName: targetBot?.name || "",
        prompt: promptBody,
        chatId: targetChat,
        replyToMessageId: messageId,
        threadId: targetBot?.id || "",
        originDeviceId: selfDeviceId,
        originDeviceName: selfDev?.name || "",
        senderOpenId,
        attachments,
      });
      await replyFn?.({
        card: buildOfflineDeviceChoiceCard({
          targetDevice: targetDev,
          hostDeviceName: selfDev?.name || "当前主控",
          taskId: offRes.taskId,
          botName: targetBot?.name || "",
          promptPreview: promptBody,
        }),
      });
      return;
    }

    if (parsed.targetDevice && parsed.targetDevice.deviceId === selfDeviceId) {
      if (!parsed.bodyText && !parsed.targetBot) {
        await replyFn?.({ card: buildControlPanelCard(store, { notice: `当前即为「${parsed.targetDevice.name}」在响应。`, clusterStatus }) });
        return;
      }
      clean = parsed.targetBot ? `@${parsed.targetBot.name} ${parsed.bodyText}`.trim() : parsed.bodyText;
    }
  }

  // Helper to send a message to a specific bot thread
  const runTargetBot = async (targetBot, promptText, { headerLabel, footerActions, badge = "📱 飞书送达" }) => {
    const uMsg = {
      id: `fs-${Date.now()}-${crypto.randomUUID().slice(0, 5)}`,
      sender: "user",
      senderName: store.studio?.userProfile?.nickname || "你",
      badge,
      text: promptText,
      ...(selfDeviceMeta?.deviceId ? { deviceId: selfDeviceMeta.deviceId } : {}),
      ...(selfDeviceMeta?.deviceName ? { deviceName: selfDeviceMeta.deviceName } : {}),
      ...(attachments.length ? { attachments } : {}),
      ts: Date.now(),
    };
    threads[targetBot.id] ||= [];
    threads[targetBot.id].push(uMsg);
    targetBot.updatedAt = uMsg.ts;
    targetBot.lastPreview = `📱 ${promptText.slice(0, 44)}`;
    await persistThread?.(targetBot.id);
    await persistStore?.();
    clusterRuntime?.markDirtyRelPaths?.(["state/store.json", `state/threads/${targetBot.id}.jsonl`]);

    await runBotDmTurn({
      store,
      threads,
      persistStore,
      persistThreadFn: persistThread,
      activeJobs,
      getViewingThreadId,
      botId: targetBot.id,
      userText: promptText,
      userMsgId: uMsg.id,
      effort: "low",
      attachments,
      isUntrustedInput: true,
      untrustedSource: "feishu",
      deviceContext: selfDeviceMeta,
      onReplyComplete: async (replyMsg, speaker) => {
        clusterRuntime?.markDirtyRelPaths?.(["state/store.json", `state/threads/${targetBot.id}.jsonl`]);
        await replyFn?.({
          title: "",
          text: replyMsg.text,
          modelId: replyMsg.modelUsed || speaker.modelId || "",
          botId: speaker.id,
          roleName: headerLabel || `${ROLE_ICON[speaker.name] || "🤖"} ${speaker.name}`,
          headerTemplate: "orange",
          footerActions,
          ...(selfDeviceMeta ? { sourceDeviceMeta: { ...selfDeviceMeta, modelId: replyMsg.modelUsed || "" } } : {}),
        });
      },
    });
  };

  // 2. Explicit @角色名
  const atMatch = clean.match(/^@([^\s@，。！？,.:;：；、]+)\s*([\s\S]*)/);
  if (atMatch) {
    const rawBotTok = atMatch[1].normalize("NFC");
    const sortedActive = [...activeBots].sort((a, b) => (b.name?.length || 0) - (a.name?.length || 0));
    const exactBot = sortedActive.find((b) => String(b.name || "").normalize("NFC").toLowerCase() === rawBotTok.toLowerCase());
    const atBot =
      exactBot ||
      sortedActive.find((b) => {
        const hit = matchMentionCandidate(rawBotTok, b.name);
        return Boolean(hit);
      });
    if (atBot) {
      const hit = matchMentionCandidate(rawBotTok, atBot.name);
      const bodyText = [hit?.remainder || "", (atMatch[2] || "").trim()].filter(Boolean).join(" ").trim();
      if (!bodyText) {
        await switchFeishuBot({ store, persistStore, botId: atBot.id });
        await replyFn?.({
          roleName: `🔒 已切换 · ${atBot.name}`,
          headerTemplate: "orange",
          text: `已锁定与 **${atBot.name}** 对话，直接发消息即可。`,
          footerActions: [
            { label: "🎛️ 切回主控", value: { action: "switch_bot", botId: "" }, type: "primary" },
            { label: "🎛️ 主控台", value: { action: "open_panel" } },
          ],
        });
        return;
      }
      await runTargetBot(atBot, bodyText, {
        footerActions: [
          { label: `🔒 锁定${atBot.name}`, value: { action: "switch_bot", botId: atBot.id } },
          { label: "🎛️ 主控台", value: { action: "open_panel" } },
        ],
      });
      return;
    }
  }

  // 3. Locked bot mode
  const lockedId = store?.studio?.feishu?.activeBotId;
  if (lockedId) {
    const lockedBot = activeBots.find((b) => b.id === lockedId);
    if (lockedBot) {
      await runTargetBot(lockedBot, clean, {
        footerActions: [
          { label: "🎛️ 切回主控", value: { action: "switch_bot", botId: "" }, type: "primary" },
          { label: "🎭 切换角色", value: { action: "open_panel" } },
        ],
      });
      return;
    }
    if (store?.studio?.feishu) store.studio.feishu.activeBotId = "";
  }

  // 4. Default Master Orchestrator mode
  const masterResult = await runMasterOrchestratorTurn({
    store,
    threads,
    userText: clean,
    attachments,
    isUntrustedInput: true,
    untrustedSource: "feishu",
    deviceContext: selfDeviceMeta,
  });
  if (masterResult.mode === "delegate") {
    const delegatedBot = activeBots.find((b) => b.id === masterResult.botId);
    if (delegatedBot) {
      await runTargetBot(delegatedBot, clean, {
        headerLabel: `🎛️ 主控 → ${delegatedBot.name}${masterResult.reason ? ` · ${masterResult.reason}` : ""}`,
        badge: "🎛️ 主控分派",
        footerActions: [
          { label: `🔒 锁定${delegatedBot.name}`, value: { action: "switch_bot", botId: delegatedBot.id }, type: "primary" },
          { label: "🎛️ 打开主控台", value: { action: "open_panel" } },
        ],
      });
      return;
    }
  }

  const nowTs = Date.now();
  threads["feishu-master"] ||= [];
  threads["feishu-master"].push(
    {
      id: `fm-u-${nowTs}`,
      sender: "user",
      senderName: store.studio?.userProfile?.nickname || "你",
      badge: "📱 飞书送达",
      text: clean,
      ...(selfDeviceMeta?.deviceId ? { deviceId: selfDeviceMeta.deviceId } : {}),
      ...(selfDeviceMeta?.deviceName ? { deviceName: selfDeviceMeta.deviceName } : {}),
      ts: nowTs,
    },
    {
      id: `fm-b-${nowTs + 1}`,
      sender: "bot",
      senderName: "主控",
      text: masterResult.reply,
      ...(masterResult.modelUsed ? { modelUsed: masterResult.modelUsed } : {}),
      ...(selfDeviceMeta?.deviceId ? { deviceId: selfDeviceMeta.deviceId } : {}),
      ...(selfDeviceMeta?.deviceName ? { deviceName: selfDeviceMeta.deviceName } : {}),
      ts: nowTs + 1,
    }
  );
  if (threads["feishu-master"].length > 80) {
    threads["feishu-master"] = threads["feishu-master"].slice(-80);
  }
  await persistThread?.("feishu-master");
  await persistStore?.();
  clusterRuntime?.markDirtyRelPaths?.(["state/store.json", "state/threads/feishu-master.jsonl"]);

  const quickSwitchBots = ["选题师", "日记师", "反思师"]
    .map((n) => activeBots.find((b) => b.name === n))
    .filter(Boolean);
  await replyFn?.({
    roleName: "🎛️ GeminiBot 主控",
    headerTemplate: "blue",
    text: masterResult.reply,
    modelId: masterResult.modelUsed || "",
    ...(selfDeviceMeta ? { sourceDeviceMeta: { ...selfDeviceMeta, modelId: masterResult.modelUsed || "" } } : {}),
    footerActions: [
      ...quickSwitchBots.map((b) => ({
        label: `${ROLE_ICON[b.name] || "🤖"} ${b.name}`,
        value: { action: "switch_bot", botId: b.id },
      })),
      { label: "🎛️ 主控台", value: { action: "open_panel" }, type: "primary" },
    ],
  });
}

export function createFeishuEventHandlers({
  store,
  restClient = null,
  persistStore,
  saveAttachmentFn,
  onIncomingMessage,
  onCardAction,
  onBotMenu,
  syncBeforeAuthFn = null,
  clusterRuntime = null,
  isHostAuthorizedFn = null,
  pairPath = null,
  sendReplyFn = (opts) => sendFeishuMessage(opts),
  nowFn = Date.now,
  maxMediaBytes = MAX_FEISHU_MEDIA_BYTES,
  rateLimitPerMin = SENDER_RATE_LIMIT_MAX,
} = {}) {
  const replyNotice = async (chatId, text, headerTemplate = "red", roleName = "🔐 GeminiBot 安全网关") => {
    if (!chatId) return;
    try {
      await sendReplyFn({ chatId, text, headerTemplate, roleName });
    } catch {}
  };

  return {
    "im.message.receive_v1": async (data) => {
      try {
        if (data?.sender?.sender_type === "app") return;
        const msg = data?.message;
        if (!msg?.message_id || recordSeen(msg.message_id)) return;
        if (syncBeforeAuthFn) await syncBeforeAuthFn().catch(() => {});

        const chatId = String(msg.chat_id || "").trim();
        const rawMsgChatType = String(msg.chat_type || "").trim();
        const defaultChatId = String(store?.studio?.feishu?.defaultChatId || "").trim();
        const chatType = rawMsgChatType
          ? rawMsgChatType
          : chatId && defaultChatId && chatId === defaultChatId
          ? "p2p"
          : "group";
        const senderOpenId = String(data?.sender?.sender_id?.open_id || "").trim();

        let parsedContent = {};
        try {
          parsedContent = JSON.parse(msg.content || "{}");
        } catch {}

        // 1) 配对绑定命令仅在尚未绑定主人且私聊环境下允许生效
        if (msg.message_type === "text") {
          const rawCmd = String(parsedContent.text || "").replace(/@_user_\d+/g, "").trim();
          const bindMatch = rawCmd.match(/^(?:\/绑定|\/bind)(?:\s+(.*))?$/i);
          if (bindMatch) {
            store.studio ||= {};
            store.studio.feishu ||= { ...DEFAULT_FEISHU_CONFIG };
            const existingOwners = Array.isArray(store.studio.feishu.ownerOpenIds)
              ? store.studio.feishu.ownerOpenIds.filter(Boolean)
              : [];
            if (existingOwners.length > 0) {
              if (shouldSendRejectNotice(senderOpenId, nowFn)) {
                await replyNotice(chatId, "❌ 机器人已绑定主人，已拒绝本次配对请求。");
              }
              return;
            }
            if (rawMsgChatType !== "p2p") {
              await replyNotice(chatId, "❌ 仅支持在显式私聊（p2p）中完成首次配对绑定。");
              return;
            }
            if (!senderOpenId) {
              await replyNotice(chatId, "❌ 未获取到飞书用户 OpenID，无法完成配对。");
              return;
            }
            const verifyRes = await verifyAndConsumePairCode(bindMatch[1] || "", { nowFn, pairPath });
            if (!verifyRes.ok) {
              await replyNotice(
                chatId,
                verifyRes.reason === "EXPIRED"
                  ? "❌ 配对码已过期，请在桌面端重新生成。"
                  : "❌ 配对码无效或尚未生成，请在 GeminiBot 桌面端「DIY → 连飞书」生成 6 位配对码。"
              );
              return;
            }
            store.studio.feishu.ownerOpenIds = [senderOpenId];
            if (chatId) store.studio.feishu.defaultChatId = chatId;
            await persistStore?.();
            await replyNotice(
              chatId,
              "✅ **主人身份配对成功！**\n已绑定你的飞书 OpenID 并锁定当前私聊会话作为推送目标。现在可直接对话或发送 `/菜单` 打开主控台。",
              "green",
              "🔐 GeminiBot 安全配对"
            );
            return;
          }
        }

        // 2) 统一鉴权（未配对 / 非主人 / 未开群聊权限）
        const auth = isAuthorized(store, senderOpenId, chatType);
        if (!auth.ok) {
          if (auth.reason === "NOT_PAIRED") {
            if (chatType === "p2p" && shouldSendRejectNotice(senderOpenId, nowFn)) {
              await replyNotice(
                chatId,
                "🔒 机器人尚未配对主人。请先在 GeminiBot 桌面端「DIY → 连飞书」生成 6 位配对码，并在私聊发送 `/绑定 配对码`。",
                "orange"
              );
            }
          } else if (auth.reason === "NOT_OWNER") {
            if (chatType === "p2p" && shouldSendRejectNotice(senderOpenId, nowFn)) {
              await replyNotice(chatId, "⛔ 未授权访问：仅限已绑定主人使用。");
            }
          } else if (auth.reason === "GROUP_NOT_ALLOWED") {
            if (shouldSendRejectNotice(chatId || senderOpenId, nowFn)) {
              await replyNotice(
                chatId,
                "⛔ 当前未开启群聊交互（请在桌面端 DIY → 连飞书 开启“允许群聊触发”）。",
                "orange"
              );
            }
          }
          return;
        }
        if (!(await isClusterHostAuthorized(clusterRuntime, isHostAuthorizedFn))) {
          return;
        }

        const { date, hhmm } = getLocalNow(nowFn());
        bridge.lastMessageAt = `${date} ${hhmm}`;

        // 3) 按发送者滑动窗口限流（默认每分钟 6 条）
        const rl = checkSenderRateLimit(senderOpenId, { limit: rateLimitPerMin, nowFn });
        if (!rl.ok) {
          await replyNotice(
            chatId,
            `⏳ 发送过于频繁（每分钟上限 ${rateLimitPerMin} 条），请在 ${rl.retryAfterSec} 秒后再试。`,
            "orange",
            "⏳ GeminiBot 限流保护"
          );
          return;
        }

        // 4) 解析消息类型与附件（大文件、失败与不支持类型给出明确反馈）
        let text = "";
        const attachments = [];
        const mType = msg.message_type;

        if (mType === "text") {
          text = String(parsedContent.text || "").replace(/@_user_\d+/g, "").trim();
        } else if (mType === "post") {
          text = extractPostText(parsedContent);
        } else if (mType === "image" || mType === "audio" || mType === "file") {
          const isImg = mType === "image";
          const fileKey = isImg ? parsedContent.image_key : parsedContent.file_key;
          if (!fileKey || !restClient || !saveAttachmentFn) {
            await replyNotice(chatId, "⚠️ 附件资源信息缺失或桥接未就绪，暂无法接收。");
            return;
          }
          try {
            const res = await restClient.im.v1.messageResource.get({
              path: { message_id: msg.message_id, file_key: fileKey },
              params: { type: isImg ? "image" : "file" },
            });
            const buf = await readStreamToBuffer(res, maxMediaBytes);
            if (!buf?.length) {
              await replyNotice(chatId, "⚠️ 下载的附件内容为空，请重新发送。");
              return;
            }
            if (isImg) {
              attachments.push(
                await saveAttachmentFn({
                  name: `feishu-${Date.now()}.png`,
                  mime: "image/png",
                  base64: buf.toString("base64"),
                })
              );
              text = "这是我从飞书发来的一张图片，请帮我看一下并整理归档。";
            } else if (mType === "audio") {
              attachments.push(
                await saveAttachmentFn({
                  name: `feishu-voice-${Date.now()}.opus`,
                  mime: "audio/opus",
                  base64: buf.toString("base64"),
                })
              );
              text = "这是我从飞书发来的一段语音条消息，请识别语音内容或帮我整理成日记碎片。";
            } else {
              const fname = parsedContent.file_name || `feishu-file-${Date.now()}.bin`;
              attachments.push(
                await saveAttachmentFn({
                  name: fname,
                  mime: "application/octet-stream",
                  base64: buf.toString("base64"),
                })
              );
              text = `这是我从飞书传来的文件《${fname}》，请帮我阅读并总结要点。`;
            }
          } catch (err) {
            const isTooLarge = err?.code === "FILE_TOO_LARGE" || /8MB/.test(String(err?.message || ""));
            await replyNotice(
              chatId,
              isTooLarge
                ? "⚠️ 附件体积超过 8MB 限制，请压缩或拆分后再发送。"
                : `⚠️ 附件下载或处理失败：${err?.message || "未知错误"}`
            );
            return;
          }
        } else {
          await replyNotice(
            chatId,
            `⚠️ 暂不支持该消息类型（${mType || "unknown"}），当前支持文字、富文本、图片、语音条和 8MB 以内文件。`,
            "orange",
            "⚠️ GeminiBot 消息提示"
          );
          return;
        }

        if (!text && !attachments.length) return;
        await onIncomingMessage?.({
          chatId,
          chatType,
          senderOpenId,
          messageId: msg.message_id,
          text,
          attachments,
          replyFn: async (opts) => sendReplyFn({ chatId, ...opts }),
        });
      } catch (err) {
        bridge.lastError = err.message;
      }
    },

    "card.action.trigger": async (data) => {
      try {
        if (syncBeforeAuthFn) await syncBeforeAuthFn().catch(() => {});
        const val = data?.action?.value;
        const rawCardChatId = String(data?.context?.open_chat_id || data?.open_chat_id || "").trim();
        const defaultChatId = String(store?.studio?.feishu?.defaultChatId || "").trim();
        const cardChatId = rawCardChatId || defaultChatId;
        const cardOpenId = String(data?.operator?.open_id || "").trim();
        const rawChatType = String(data?.context?.chat_type || data?.chat_type || "").trim();
        const cardChatType = rawChatType
          ? rawChatType
          : defaultChatId && rawCardChatId && rawCardChatId === defaultChatId
          ? "p2p"
          : "group";

        const auth = isAuthorized(store, cardOpenId, cardChatType);
        if (!auth.ok) {
          return {
            toast: {
              type: "error",
              content:
                auth.reason === "NOT_PAIRED"
                  ? "⛔ 机器人尚未配对主人，请先在桌面端配对"
                  : auth.reason === "GROUP_NOT_ALLOWED"
                  ? "⛔ 未开启群聊卡片交互权限"
                  : "⛔ 未授权操作：仅限已绑定主人使用",
            },
          };
        }
        if (!(await isClusterHostAuthorized(clusterRuntime, isHostAuthorizedFn))) {
          return { toast: { type: "warning", content: "⛔ 当前设备已不再持有飞书主控权，已停止响应" } };
        }

        if (onCardAction) {
          return await onCardAction({ val, chatId: cardChatId, openId: cardOpenId, chatType: cardChatType });
        }
        return await handleFeishuCardAction({
          val,
          chatId: cardChatId,
          openId: cardOpenId,
          chatType: cardChatType,
          store,
          persistStore,
          clusterRuntime,
          isHostAuthorizedFn,
        });
      } catch (e) {
        bridge.lastError = e.message;
        return { toast: { type: "error", content: `操作失败：${e.message}` } };
      }
    },

    "application.bot.menu_v6": async (data) => {
      try {
        if (syncBeforeAuthFn) await syncBeforeAuthFn().catch(() => {});
        const eventKey = data?.event_key || "";
        const openId = String(data?.operator?.operator_id?.open_id || "").trim();
        const chatId = store?.studio?.feishu?.defaultChatId || "";
        const auth = isAuthorized(store, openId, "p2p");
        if (!auth.ok) {
          return { ok: false, error: auth.reason };
        }
        if (!(await isClusterHostAuthorized(clusterRuntime, isHostAuthorizedFn))) {
          return { ok: false, error: "NOT_FEISHU_HOST" };
        }
        if (eventKey && onBotMenu) {
          await onBotMenu({ eventKey, chatId, openId });
        }
      } catch (e) {
        bridge.lastError = e.message;
      }
    },
  };
}

export async function startFeishuBridge({
  store,
  appSecret = "",
  persistStore,
  saveAttachmentFn,
  onIncomingMessage,
  onCardAction,
  onBotMenu,
  syncBeforeAuthFn = null,
  clusterRuntime = null,
  isHostAuthorizedFn = null,
}) {
  stopFeishuBridge();
  const cfg = store?.studio?.feishu || {};
  const appId = String(cfg.appId || "").trim();
  const secret = String(appSecret || cfg.appSecret || "").trim();
  if (!cfg.enabled || !appId || !secret) {
    bridge.state = "disconnected";
    bridge.lastError = "";
    return getFeishuStatus(cfg, { ignoreDaemon: true });
  }

  bridge.state = "connecting";
  bridge.appId = appId;
  bridge.lastError = "";

  try {
    const restClient = new Lark.Client({ appId, appSecret: secret, domain: Lark.Domain.Feishu });
    const wsClient = new Lark.WSClient({
      appId,
      appSecret: secret,
      domain: Lark.Domain.Feishu,
      loggerLevel: Lark.LoggerLevel.error,
    });
    bridge.restClient = restClient;
    bridge.wsClient = wsClient;

    const handlers = createFeishuEventHandlers({
      store,
      restClient,
      persistStore,
      saveAttachmentFn,
      onIncomingMessage,
      onCardAction,
      onBotMenu,
      syncBeforeAuthFn,
      clusterRuntime,
      isHostAuthorizedFn,
      sendReplyFn: (opts) => sendFeishuMessage({ appId, appSecret: secret, ...opts }),
    });
    const eventDispatcher = new Lark.EventDispatcher({}).register(handlers);

    await wsClient.start({ eventDispatcher });
    bridge.state = "connected";
    bridge.lastError = "";
  } catch (e) {
    bridge.state = "error";
    bridge.lastError = e.message;
    if (store?.studio?.feishu) store.studio.feishu.lastError = e.message;
  }

  return getFeishuStatus(store?.studio?.feishu, { ignoreDaemon: true });
}
