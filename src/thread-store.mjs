import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createLogger, getWorkspaceDir } from "./lib/log.mjs";
import { dehydrateMessage, hydrateMessage } from "./lib/preview-store.mjs";
import { atomicWriteText, CorruptFileError, readJsonStrict, withFileLock } from "./lib/storage.mjs";

const log = createLogger("thread-store");
const COMPACT_LINE_THRESHOLD = 500;

export function getThreadsDir(workspaceDir = getWorkspaceDir()) {
  return path.join(workspaceDir, "state", "threads");
}

function safeThreadId(threadId) {
  const safeId = String(threadId || "").replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!safeId || safeId === "." || safeId === "..") {
    throw new Error("Invalid threadId");
  }
  return safeId;
}

export function safeThreadFile(threadId, workspaceDir = getWorkspaceDir()) {
  return path.join(getThreadsDir(workspaceDir), `${safeThreadId(threadId)}.jsonl`);
}

export function safeThreadLegacyFile(threadId, workspaceDir = getWorkspaceDir()) {
  return path.join(getThreadsDir(workspaceDir), `${safeThreadId(threadId)}.json`);
}

function foldJsonlText(rawText, filePath) {
  const byId = new Map();
  const lines = String(rawText || "").split(/\r?\n/);
  let lineCount = 0;
  let badLines = 0;
  let firstBadErr = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    lineCount++;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch (err) {
      badLines++;
      if (!firstBadErr) firstBadErr = err;
      continue;
    }

    if (rec?.op === "msg" && rec.msg && typeof rec.msg === "object") {
      const m = rec.msg;
      const mid = String(m.id || "");
      if (mid) byId.set(mid, m);
    } else if (rec?.op === "patch" && rec.id && rec.patch && typeof rec.patch === "object") {
      const mid = String(rec.id);
      const cur = byId.get(mid);
      if (cur) {
        byId.set(mid, { ...cur, ...rec.patch });
      }
    } else if (rec?.op === "delete" && rec.id) {
      byId.delete(String(rec.id));
    } else if (rec && !rec.op && rec.id) {
      byId.set(String(rec.id), rec);
    }
  }

  if (badLines > 0) {
    const quarantinePath = `${filePath}.corrupt-${Date.now()}-${crypto.randomUUID().slice(0, 4)}`;
    try {
      fsSync.copyFileSync(filePath, quarantinePath);
    } catch {}
    if (badLines === lineCount) {
      throw new CorruptFileError(
        `对话 JSONL 文件完全损坏，已隔离副本至 ${path.basename(quarantinePath)}`,
        { filePath, quarantinePath, cause: firstBadErr }
      );
    }
  }

  return {
    messages: [...byId.values()],
    lineCount,
    hadBadLines: badLines > 0,
  };
}

async function readFoldedThreadUnlocked(threadId, workspaceDir = getWorkspaceDir()) {
  const jsonlPath = safeThreadFile(threadId, workspaceDir);
  const legacyPath = safeThreadLegacyFile(threadId, workspaceDir);

  if (fsSync.existsSync(jsonlPath)) {
    const raw = await fs.readFile(jsonlPath, "utf-8");
    const folded = foldJsonlText(raw, jsonlPath);
    if (folded.hadBadLines) {
      const repairedLines = [];
      for (const m of folded.messages) {
        const dehydrated = await dehydrateMessage(m, workspaceDir);
        repairedLines.push(JSON.stringify({ op: "msg", msg: dehydrated }));
      }
      await atomicWriteText(jsonlPath, repairedLines.length ? `${repairedLines.join("\n")}\n` : "");
      log.warn("检测到对话 JSONL 部分截断坏行，已隔离原副本并原子修复重整", {
        threadId,
        jsonlPath,
        messageCount: folded.messages.length,
      });
    }
    return folded;
  }

  if (fsSync.existsSync(legacyPath)) {
    const parsed = await readJsonStrict(legacyPath, { fallback: () => [] });
    const list = Array.isArray(parsed) ? parsed : [];
    const byId = new Map();
    for (let idx = 0; idx < list.length; idx++) {
      const m = list[idx];
      if (!m || typeof m !== "object") continue;
      const mid = m.id ? String(m.id) : `legacy-${idx}`;
      byId.set(mid, m.id ? m : { ...m, id: mid });
    }
    return { messages: [...byId.values()], lineCount: byId.size, hadBadLines: false };
  }

  return { messages: [], lineCount: 0, hadBadLines: false };
}

async function ensureJsonlInitializedFromLegacyUnlocked(threadId, workspaceDir) {
  const jsonlPath = safeThreadFile(threadId, workspaceDir);
  if (fsSync.existsSync(jsonlPath)) return;

  const legacyPath = safeThreadLegacyFile(threadId, workspaceDir);
  await fs.mkdir(path.dirname(jsonlPath), { recursive: true });
  if (!fsSync.existsSync(legacyPath)) return;

  const parsed = await readJsonStrict(legacyPath, { fallback: () => [] });
  const list = Array.isArray(parsed) ? parsed : [];
  const lines = [];
  for (const m of list) {
    if (!m || typeof m !== "object") continue;
    const msg = m.id ? m : { ...m, id: `m-${Date.now()}-${crypto.randomUUID().slice(0, 5)}` };
    const dehydrated = await dehydrateMessage(msg, workspaceDir);
    lines.push(JSON.stringify({ op: "msg", msg: dehydrated }));
  }
  await atomicWriteText(jsonlPath, lines.length ? lines.join("\n") + "\n" : "");
}

async function maybeCompactJsonlUnlocked(jsonlPath, workspaceDir) {
  if (!fsSync.existsSync(jsonlPath)) return false;
  const raw = await fs.readFile(jsonlPath, "utf-8");
  let newlineCount = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw.charCodeAt(i) === 10) newlineCount++;
  }
  if (newlineCount <= COMPACT_LINE_THRESHOLD) return false;

  const { messages, lineCount, hadBadLines } = foldJsonlText(raw, jsonlPath);
  if (lineCount <= COMPACT_LINE_THRESHOLD) return false;
  if (lineCount === messages.length && !hadBadLines) return false;

  const lines = [];
  for (const m of messages) {
    const dehydrated = await dehydrateMessage(m, workspaceDir);
    lines.push(JSON.stringify({ op: "msg", msg: dehydrated }));
  }
  await atomicWriteText(jsonlPath, lines.length ? lines.join("\n") + "\n" : "");
  return true;
}

/**
 * 向指定对话 JSONL 追加一条消息（带跨进程锁、base64 预览剥离与 >500 行原子压缩）。
 */
export async function appendThreadMessage(threadId, msg, { workspaceDir = getWorkspaceDir() } = {}) {
  const jsonlPath = safeThreadFile(threadId, workspaceDir);
  if (!msg || typeof msg !== "object") throw new Error("Invalid message object");
  const normalized = msg.id ? { ...msg } : { ...msg, id: `msg-${Date.now()}-${crypto.randomUUID().slice(0, 5)}` };

  return withFileLock(jsonlPath, async () => {
    await ensureJsonlInitializedFromLegacyUnlocked(threadId, workspaceDir);
    const dehydrated = await dehydrateMessage(normalized, workspaceDir);
    await fs.mkdir(path.dirname(jsonlPath), { recursive: true });
    await fs.appendFile(jsonlPath, `${JSON.stringify({ op: "msg", msg: dehydrated })}\n`, "utf-8");
    await maybeCompactJsonlUnlocked(jsonlPath, workspaceDir);
    return dehydrated;
  });
}

/**
 * 对指定消息追加 patch 增量记录。
 */
export async function patchThreadMessage(threadId, msgId, patch = {}, { workspaceDir = getWorkspaceDir() } = {}) {
  const jsonlPath = safeThreadFile(threadId, workspaceDir);
  if (!msgId) throw new Error("Invalid msgId");

  return withFileLock(jsonlPath, async () => {
    await ensureJsonlInitializedFromLegacyUnlocked(threadId, workspaceDir);
    const dehydratedPatch = await dehydrateMessage(patch, workspaceDir);
    await fs.mkdir(path.dirname(jsonlPath), { recursive: true });
    await fs.appendFile(
      jsonlPath,
      `${JSON.stringify({ op: "patch", id: String(msgId), patch: dehydratedPatch })}\n`,
      "utf-8"
    );
    await maybeCompactJsonlUnlocked(jsonlPath, workspaceDir);
  });
}

/**
 * 对指定消息追加 delete 删除记录。
 */
export async function deleteThreadMessage(threadId, msgId, { workspaceDir = getWorkspaceDir() } = {}) {
  const jsonlPath = safeThreadFile(threadId, workspaceDir);
  if (!msgId) return;

  return withFileLock(jsonlPath, async () => {
    await ensureJsonlInitializedFromLegacyUnlocked(threadId, workspaceDir);
    if (!fsSync.existsSync(jsonlPath)) return;
    await fs.appendFile(jsonlPath, `${JSON.stringify({ op: "delete", id: String(msgId) })}\n`, "utf-8");
    await maybeCompactJsonlUnlocked(jsonlPath, workspaceDir);
  });
}

/**
 * 按 id 归并保存消息列表（合并/追加而非盲目覆盖其他进程并发新增的消息）。
 */
export async function saveThread(threadId, messages = [], { workspaceDir = getWorkspaceDir() } = {}) {
  const jsonlPath = safeThreadFile(threadId, workspaceDir);
  const incoming = Array.isArray(messages) ? messages : [];

  return withFileLock(jsonlPath, async () => {
    await ensureJsonlInitializedFromLegacyUnlocked(threadId, workspaceDir);
    const { messages: diskMsgs } = await readFoldedThreadUnlocked(threadId, workspaceDir);
    const diskById = new Map(diskMsgs.map((m) => [String(m.id), m]));

    const toAppend = [];
    for (const rawMsg of incoming) {
      if (!rawMsg || typeof rawMsg !== "object") continue;
      const withId = rawMsg.id ? rawMsg : { ...rawMsg, id: `msg-${Date.now()}-${crypto.randomUUID().slice(0, 5)}` };
      const dehydrated = await dehydrateMessage(withId, workspaceDir);
      const mid = String(dehydrated.id);
      const existing = diskById.get(mid);
      if (!existing || JSON.stringify(existing) !== JSON.stringify(dehydrated)) {
        toAppend.push(JSON.stringify({ op: "msg", msg: dehydrated }));
        diskById.set(mid, dehydrated);
      }
    }

    if (!fsSync.existsSync(jsonlPath)) {
      await atomicWriteText(jsonlPath, toAppend.length ? `${toAppend.join("\n")}\n` : "");
    } else if (toAppend.length) {
      await fs.appendFile(jsonlPath, `${toAppend.join("\n")}\n`, "utf-8");
    }

    await maybeCompactJsonlUnlocked(jsonlPath, workspaceDir);
    return [...diskById.values()];
  });
}

/**
 * 读取对话消息切片（支持 beforeId / sinceId / limit 分页，并按需水合切片内的图片预览）。
 */
export async function readThread(
  threadId,
  { beforeId = null, sinceId = null, limit = 160, hydrate = true, workspaceDir = getWorkspaceDir() } = {}
) {
  const jsonlPath = safeThreadFile(threadId, workspaceDir);

  const { messages: all } = await withFileLock(jsonlPath, () =>
    readFoldedThreadUnlocked(threadId, workspaceDir)
  );

  const totalCount = all.length;
  const effLimit = limit === 0 || limit === null || limit === Infinity ? 0 : Math.max(1, Number(limit) || 160);

  let slice;
  let hasMore = false;
  if (beforeId) {
    const idx = all.findIndex((m) => String(m.id) === String(beforeId));
    const pool = idx > 0 ? all.slice(0, idx) : [];
    slice = effLimit > 0 ? pool.slice(-effLimit) : pool;
    hasMore = effLimit > 0 && pool.length > effLimit;
  } else if (sinceId) {
    const idx = all.findIndex((m) => String(m.id) === String(sinceId));
    const pool = idx >= 0 ? all.slice(idx + 1) : all;
    slice = effLimit > 0 ? pool.slice(0, effLimit) : pool;
    hasMore = effLimit > 0 && pool.length > effLimit;
  } else {
    slice = effLimit > 0 ? all.slice(-effLimit) : all;
    hasMore = effLimit > 0 && all.length > effLimit;
  }

  const finalMsgs = hydrate
    ? await Promise.all(slice.map((m) => hydrateMessage(m, workspaceDir)))
    : slice;

  return {
    threadId,
    messages: finalMsgs,
    totalCount,
    hasMore,
  };
}

/**
 * 读取全部对话（.jsonl 优先，支持旧 .json 及历史 monolithic store.threads 兼容）。
 */
export async function loadAllThreads(
  legacyThreadsMap = null,
  { workspaceDir = getWorkspaceDir(), hydrate = false, onCorruptThread = null } = {}
) {
  const threadsDir = getThreadsDir(workspaceDir);
  await fs.mkdir(threadsDir, { recursive: true });
  const out = {};
  const files = await fs.readdir(threadsDir).catch(() => []);
  const ids = new Set();

  for (const fn of files) {
    if (fn.includes(".corrupt-") || fn.endsWith(".tmp") || fn.endsWith(".lock")) continue;
    if (fn.endsWith(".jsonl")) {
      ids.add(fn.slice(0, -6));
    } else if (fn.endsWith(".json")) {
      ids.add(fn.slice(0, -5));
    }
  }

  for (const tid of ids) {
    try {
      const res = await readThread(tid, { limit: 0, hydrate, workspaceDir });
      out[tid] = res.messages;
    } catch (err) {
      if (err instanceof CorruptFileError) {
        log.error("单个对话记录损坏，已隔离并降级为空记录以免阻断启动", {
          threadId: tid,
          filePath: err.filePath,
          quarantinePath: err.quarantinePath,
          error: err,
        });
        out[tid] = [];
        onCorruptThread?.({
          threadId: tid,
          filePath: err.filePath,
          quarantinePath: err.quarantinePath,
          message: err.message,
        });
        continue;
      }
      throw err;
    }
  }

  if (legacyThreadsMap && typeof legacyThreadsMap === "object") {
    for (const [tid, msgs] of Object.entries(legacyThreadsMap)) {
      if (!Array.isArray(msgs)) continue;
      if (!out[tid] || msgs.length > out[tid].length) {
        out[tid] = await saveThread(tid, msgs, { workspaceDir });
      }
    }
  }
  return out;
}

export async function deleteThreadFile(threadId, { workspaceDir = getWorkspaceDir() } = {}) {
  const jsonlPath = safeThreadFile(threadId, workspaceDir);
  const legacyPath = safeThreadLegacyFile(threadId, workspaceDir);
  await withFileLock(jsonlPath, async () => {
    await fs.unlink(jsonlPath).catch(() => {});
    await fs.unlink(legacyPath).catch(() => {});
  });
}
