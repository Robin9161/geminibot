import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { getWorkspaceDir } from "./log.mjs";
import { createLogger } from "./log.mjs";
import { atomicWriteJson, atomicWriteText, CorruptFileError, readJsonStrict, renameWithRetry, withFileLock } from "./storage.mjs";

const log = createLogger("writer-lease");

export const DEFAULT_LEASE_TTL_MS = 60_000;
export const DEFAULT_SERVER_STALE_MS = 45_000;

let inboxSeq = 0;

export function getWriterLeasePath(workspaceDir = getWorkspaceDir()) {
  return path.join(workspaceDir, "state", ".writer.lock.json");
}

export function getServerStatusPath(workspaceDir = getWorkspaceDir()) {
  return path.join(workspaceDir, "state", ".server-status.json");
}

export function getInboxDir(workspaceDir = getWorkspaceDir()) {
  return path.join(workspaceDir, "state", "inbox");
}

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export async function writeServerHeartbeat({
  workspaceDir = getWorkspaceDir(),
  pid = process.pid,
  nowFn = Date.now,
} = {}) {
  const statusPath = getServerStatusPath(workspaceDir);
  const now = nowFn();
  const payload = {
    pid,
    ts: now,
    updatedAt: new Date(now).toISOString(),
  };
  await withFileLock(statusPath, () => atomicWriteJson(statusPath, payload));
  return payload;
}

export async function clearServerHeartbeat({
  workspaceDir = getWorkspaceDir(),
  pid = process.pid,
} = {}) {
  const statusPath = getServerStatusPath(workspaceDir);
  await withFileLock(statusPath, async () => {
    let cur = null;
    try {
      cur = await readJsonStrict(statusPath, { fallback: () => null });
    } catch {
      cur = null;
    }
    if (!cur || Number(cur.pid) === Number(pid)) {
      await fs.unlink(statusPath).catch(() => {});
    }
  });
}

export async function isServerOnline({
  workspaceDir = getWorkspaceDir(),
  nowFn = Date.now,
  staleMs = DEFAULT_SERVER_STALE_MS,
  isPidAliveFn = isPidAlive,
} = {}) {
  const statusPath = getServerStatusPath(workspaceDir);
  let status = null;
  try {
    status = await readJsonStrict(statusPath, { fallback: () => null });
  } catch {
    return { online: false, status: null };
  }
  if (!status || !status.pid) return { online: false, status: null };
  const alive = isPidAliveFn(status.pid);
  const fresh = nowFn() - Number(status.ts || 0) < staleMs;
  return { online: Boolean(alive && fresh), status };
}

export function isLeaseValid(lease, { nowFn = Date.now, isPidAliveFn = isPidAlive } = {}) {
  if (!lease || typeof lease !== "object") return false;
  if (!lease.owner || !lease.pid) return false;
  if (Number(lease.expiresAt || 0) <= nowFn()) return false;
  return Boolean(isPidAliveFn(lease.pid));
}

export async function readWriterLease({ workspaceDir = getWorkspaceDir() } = {}) {
  const leasePath = getWriterLeasePath(workspaceDir);
  try {
    return await readJsonStrict(leasePath, { fallback: () => null });
  } catch (err) {
    if (err instanceof CorruptFileError) {
      log.warn("写入租约文件损坏，已隔离并视作无有效租约", { error: err });
      return null;
    }
    throw err;
  }
}

/**
 * 申请或续期单写入者租约（state/.writer.lock.json）。
 */
export async function acquireWriterLease({
  owner,
  pid = process.pid,
  ttlMs = DEFAULT_LEASE_TTL_MS,
  workspaceDir = getWorkspaceDir(),
  nowFn = Date.now,
  isPidAliveFn = isPidAlive,
} = {}) {
  if (owner !== "server" && owner !== "daemon") {
    throw new Error(`Invalid writer lease owner: ${owner}`);
  }
  const leasePath = getWriterLeasePath(workspaceDir);

  return withFileLock(leasePath, async () => {
    let cur = null;
    try {
      cur = await readJsonStrict(leasePath, { fallback: () => null });
    } catch (err) {
      if (err instanceof CorruptFileError) {
        log.warn("写入租约文件损坏，已隔离并允许重新获取租约", { error: err });
        cur = null;
      } else {
        throw err;
      }
    }

    const sameHolder = cur && cur.owner === owner && Number(cur.pid) === Number(pid);
    if (cur && !sameHolder && isLeaseValid(cur, { nowFn, isPidAliveFn })) {
      return {
        ok: false,
        reason: cur.owner === "server" ? "HELD_BY_SERVER" : "HELD_BY_DAEMON",
        lease: cur,
      };
    }

    const now = nowFn();
    const next = {
      owner,
      pid,
      acquiredAt: sameHolder && cur.acquiredAt ? cur.acquiredAt : now,
      expiresAt: now + ttlMs,
    };
    await atomicWriteJson(leasePath, next);
    return { ok: true, lease: next };
  });
}

export async function renewWriterLease(opts = {}) {
  return acquireWriterLease(opts);
}

export async function releaseWriterLease({
  owner,
  pid = process.pid,
  workspaceDir = getWorkspaceDir(),
} = {}) {
  const leasePath = getWriterLeasePath(workspaceDir);
  await withFileLock(leasePath, async () => {
    if (!fsSync.existsSync(leasePath)) return;
    let cur = null;
    try {
      cur = await readJsonStrict(leasePath, { fallback: () => null });
    } catch {
      cur = null;
    }
    if (!cur || (cur.owner === owner && Number(cur.pid) === Number(pid))) {
      await fs.unlink(leasePath).catch(() => {});
    }
  });
}

/**
 * 将经过鉴权的飞书事件写入 state/inbox/<ts>-<pid>-<rand>.json 供 server 统一消费。
 */
export async function enqueueInboxEvent(
  eventPayload,
  { workspaceDir = getWorkspaceDir(), nowFn = Date.now, pid = process.pid } = {}
) {
  const inboxDir = getInboxDir(workspaceDir);
  await fs.mkdir(inboxDir, { recursive: true });
  const ts = nowFn();
  const seq = String(inboxSeq++ % 1000).padStart(3, "0");
  const rand = `${seq}${crypto.randomUUID().slice(0, 4)}`;
  const fileName = `${ts}-${pid}-${rand}.json`;
  const filePath = path.join(inboxDir, fileName);
  await atomicWriteJson(filePath, {
    ...eventPayload,
    enqueuedAt: ts,
    fromPid: pid,
  });
  return { filePath, fileName };
}

async function moveFileToDeadletter(inboxDir, fullPath, fileName, suffix, extraErrText = null) {
  const deadDir = path.join(inboxDir, ".deadletter");
  await fs.mkdir(deadDir, { recursive: true });
  const destPath = path.join(deadDir, `${fileName}.${Date.now()}${suffix}`);
  try {
    await renameWithRetry(fullPath, destPath);
  } catch {
    await fs.copyFile(fullPath, destPath).catch(() => {});
    await fs.unlink(fullPath).catch(() => {});
  }
  if (extraErrText) {
    await atomicWriteText(`${destPath}.err.txt`, extraErrText).catch(() => {});
  }
  return destPath;
}

/**
 * 按文件名顺序读取并消费 state/inbox/*.json：
 * - 单条损坏 JSON 或非对象直接移入 state/inbox/.deadletter/*.badjson 并记 error 日志；
 * - handler 单条抛错累计重试（最多 3 次）后移入 state/inbox/.deadletter/，绝不阻塞后续正常 inbox 文件。
 */
export async function consumeInboxEvents({
  workspaceDir = getWorkspaceDir(),
  handler,
  maxAttempts = 3,
} = {}) {
  const inboxDir = getInboxDir(workspaceDir);
  const ents = await fs.readdir(inboxDir, { withFileTypes: true }).catch(() => []);
  const files = ents
    .filter((e) => e.isFile() && e.name.endsWith(".json") && !e.name.includes(".corrupt-") && !e.name.endsWith(".tmp"))
    .map((e) => e.name)
    .sort((a, b) => a.localeCompare(b));

  let processed = 0;
  for (const name of files) {
    const fullPath = path.join(inboxDir, name);
    let rawText;
    try {
      rawText = await fs.readFile(fullPath, "utf-8");
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      log.error("读取收件箱事件文件失败", { filePath: fullPath, error: err });
      continue;
    }

    let evt;
    try {
      evt = JSON.parse(rawText);
    } catch (parseErr) {
      const dl = await moveFileToDeadletter(inboxDir, fullPath, name, ".badjson", parseErr?.stack || String(parseErr));
      log.error("收件箱事件 JSON 损坏，已移入死信目录（不阻塞后续消息）", {
        filePath: fullPath,
        deadletterPath: dl,
        error: parseErr,
      });
      continue;
    }

    if (!evt || typeof evt !== "object" || Array.isArray(evt)) {
      const dl = await moveFileToDeadletter(inboxDir, fullPath, name, ".badjson", "Inbox payload is not a JSON object");
      log.error("收件箱事件结构非法（非对象），已移入死信目录（不阻塞后续消息）", {
        filePath: fullPath,
        deadletterPath: dl,
      });
      continue;
    }

    try {
      await handler(evt, fullPath);
      await fs.unlink(fullPath).catch(() => {});
      processed++;
    } catch (handlerErr) {
      const attempts = Number(evt._attempts || 0) + 1;
      if (attempts >= maxAttempts) {
        const dl = await moveFileToDeadletter(
          inboxDir,
          fullPath,
          name,
          ".failed.json",
          `${handlerErr?.stack || handlerErr?.message || String(handlerErr)}\nattempts=${attempts}`
        );
        log.error("收件箱事件处理连续失败达到上限，已移入死信目录（不阻塞后续消息）", {
          filePath: fullPath,
          deadletterPath: dl,
          attempts,
          error: handlerErr,
        });
      } else {
        await atomicWriteJson(fullPath, {
          ...evt,
          _attempts: attempts,
          _lastError: handlerErr?.message || String(handlerErr),
          _lastFailedAt: Date.now(),
        }).catch(() => {});
        log.warn("收件箱事件处理失败，已记录重试计数并继续处理后续事件", {
          filePath: fullPath,
          attempts,
          maxAttempts,
          error: handlerErr,
        });
      }
    }
  }
  return processed;
}
