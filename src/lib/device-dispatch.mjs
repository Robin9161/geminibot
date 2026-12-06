import crypto from "node:crypto";
import { createLogger } from "./log.mjs";

const log = createLogger("device-dispatch");

export const DISPATCH_DEFAULT_TTL_MS = 24 * 60 * 60_000;
export const DISPATCH_RUNNING_TTL_MS = 180_000;
export const DISPATCH_ACTIVE_INTERVAL_MS = 2500;
export const DISPATCH_IDLE_INTERVAL_MS = 6000;
export const DISPATCH_ACTIVE_HOLD_MS = 120_000;

function safeKey(raw) {
  return String(raw || "").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80) || "default";
}

function readJsonFromGot(got) {
  if (!got?.ok || !got.buffer) return null;
  try {
    const parsed = JSON.parse(got.buffer.toString("utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function generateDispatchTaskId(nowMs = Date.now()) {
  const ts = String(Math.max(0, Math.floor(nowMs))).padStart(13, "0");
  return `dsp-${ts}-${crypto.randomUUID().slice(0, 6)}`;
}

/**
 * 向目标设备的共享 NAS 收件箱写入派单任务：sync/dispatch/inbox/<targetDeviceId>/<taskId>.json
 */
export async function enqueueDeviceTask(backend, task = {}, { nowFn = Date.now } = {}) {
  if (!backend || !task?.targetDeviceId) {
    return { ok: false, error: "INVALID_ARGS", message: "缺少同步后端或目标设备 ID" };
  }
  const now = nowFn();
  const taskId = String(task.taskId || generateDispatchTaskId(now));
  const targetDeviceId = safeKey(task.targetDeviceId);
  const ttlMs = Math.max(60_000, Number(task.ttlMs || DISPATCH_DEFAULT_TTL_MS));
  const relPath = `sync/dispatch/inbox/${targetDeviceId}/${safeKey(taskId)}.json`;

  const doc = {
    version: 1,
    taskId,
    status: "queued",
    targetDeviceId: String(task.targetDeviceId),
    targetDeviceName: String(task.targetDeviceName || task.targetDeviceId),
    botId: String(task.botId || ""),
    botName: String(task.botName || ""),
    prompt: String(task.prompt || ""),
    chatId: String(task.chatId || ""),
    replyToMessageId: String(task.replyToMessageId || ""),
    threadId: String(task.threadId || task.botId || ""),
    originDeviceId: String(task.originDeviceId || ""),
    originDeviceName: String(task.originDeviceName || ""),
    senderOpenId: String(task.senderOpenId || ""),
    attachments: Array.isArray(task.attachments) ? task.attachments : [],
    badge: String(task.badge || "📱 飞书跨设备派单"),
    promotedFromOffline: Boolean(task.promotedFromOffline),
    retryCount: Number(task.retryCount || 0),
    metadata: task.metadata && typeof task.metadata === "object" ? task.metadata : {},
    createdAt: Number(task.createdAt || now),
    updatedAt: now,
    expiresAt: Number(task.expiresAt || now + ttlMs),
  };

  const putRes = await backend.putBuffer(
    relPath,
    Buffer.from(JSON.stringify(doc, null, 2), "utf-8"),
    { ifNoneMatch: "*" }
  );
  if (putRes.conflict) {
    return { ok: true, alreadyExists: true, taskId, relPath, task: doc };
  }
  return { ok: true, taskId, relPath, task: doc };
}

/**
 * 写入离线设备待确认派单：sync/dispatch/pending-offline/<targetDeviceId>/<taskId>.json
 */
export async function enqueuePendingOfflineTask(backend, task = {}, { nowFn = Date.now } = {}) {
  if (!backend || !task?.targetDeviceId) {
    return { ok: false, error: "INVALID_ARGS", message: "缺少同步后端或目标设备 ID" };
  }
  const now = nowFn();
  const taskId = String(task.taskId || generateDispatchTaskId(now));
  const targetDeviceId = safeKey(task.targetDeviceId);
  const ttlMs = Math.max(60_000, Number(task.ttlMs || DISPATCH_DEFAULT_TTL_MS));
  const relPath = `sync/dispatch/pending-offline/${targetDeviceId}/${safeKey(taskId)}.json`;

  const doc = {
    version: 1,
    taskId,
    status: String(task.status || "awaiting_choice"), // awaiting_choice | queued | handled_by_host | cancelled
    targetDeviceId: String(task.targetDeviceId),
    targetDeviceName: String(task.targetDeviceName || task.targetDeviceId),
    botId: String(task.botId || ""),
    botName: String(task.botName || ""),
    prompt: String(task.prompt || ""),
    chatId: String(task.chatId || ""),
    replyToMessageId: String(task.replyToMessageId || ""),
    threadId: String(task.threadId || task.botId || ""),
    originDeviceId: String(task.originDeviceId || ""),
    originDeviceName: String(task.originDeviceName || ""),
    senderOpenId: String(task.senderOpenId || ""),
    attachments: Array.isArray(task.attachments) ? task.attachments : [],
    metadata: task.metadata && typeof task.metadata === "object" ? task.metadata : {},
    createdAt: Number(task.createdAt || now),
    updatedAt: now,
    expiresAt: Number(task.expiresAt || now + ttlMs),
  };

  await backend.putBuffer(relPath, Buffer.from(JSON.stringify(doc, null, 2), "utf-8"));
  return { ok: true, taskId, relPath, task: doc };
}

export async function getPendingOfflineTask(backend, targetDeviceId, taskId) {
  if (!backend || !targetDeviceId || !taskId) return null;
  const relPath = `sync/dispatch/pending-offline/${safeKey(targetDeviceId)}/${safeKey(taskId)}.json`;
  const got = await backend.getBuffer(relPath).catch(() => null);
  const task = readJsonFromGot(got);
  if (!task) return null;
  return { task, etag: got?.etag || "", relPath };
}

export async function updatePendingOfflineTaskStatus(
  backend,
  targetDeviceId,
  taskId,
  status,
  extra = {},
  { nowFn = Date.now, allowedFromStatuses = null } = {}
) {
  if (!backend || !targetDeviceId || !taskId) return { ok: false, error: "INVALID_ARGS" };
  const relPath = `sync/dispatch/pending-offline/${safeKey(targetDeviceId)}/${safeKey(taskId)}.json`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const got = await backend.getBuffer(relPath).catch(() => null);
    const cur = readJsonFromGot(got);
    if (!cur) return { ok: false, error: "TASK_NOT_FOUND" };
    if (
      Array.isArray(allowedFromStatuses) &&
      allowedFromStatuses.length > 0 &&
      !allowedFromStatuses.includes(cur.status)
    ) {
      return { ok: false, error: "STATUS_CONFLICT", currentStatus: cur.status, task: cur };
    }
    const next = {
      ...cur,
      ...extra,
      status: String(status || cur.status),
      updatedAt: nowFn(),
    };
    const putRes = await backend.putBuffer(
      relPath,
      Buffer.from(JSON.stringify(next, null, 2), "utf-8"),
      got?.etag ? { ifMatch: got.etag } : {}
    );
    if (!putRes.conflict) {
      return { ok: true, task: next };
    }
  }
  return { ok: false, error: "CONTENTION" };
}

export async function deletePendingOfflineTask(backend, targetDeviceId, taskId) {
  if (!backend || !targetDeviceId || !taskId) return false;
  const relPath = `sync/dispatch/pending-offline/${safeKey(targetDeviceId)}/${safeKey(taskId)}.json`;
  return backend.deleteFile(relPath).catch(() => false);
}

export async function listPendingOfflineTasks(backend, targetDeviceId = "", { nowFn = Date.now } = {}) {
  if (!backend) return [];
  const now = nowFn();
  const out = [];
  const collectDir = async (devKey) => {
    const ents = await backend.listDir(`sync/dispatch/pending-offline/${devKey}`).catch(() => []);
    for (const ent of ents) {
      if (ent.isDir || !ent.name.endsWith(".json")) continue;
      const got = await backend.getBuffer(ent.relPath).catch(() => null);
      const doc = readJsonFromGot(got);
      if (!doc) continue;
      if (Number(doc.expiresAt || 0) > 0 && now > Number(doc.expiresAt)) continue;
      out.push(doc);
    }
  };
  if (targetDeviceId) {
    await collectDir(safeKey(targetDeviceId));
  } else {
    const dirs = await backend.listDir("sync/dispatch/pending-offline").catch(() => []);
    for (const d of dirs) {
      if (d.isDir) await collectDir(d.name);
    }
  }
  out.sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0));
  return out;
}

/**
 * 设备恢复上线后，将其名下已确认“入队等上线执行（status === queued）”的离线任务升格推入 inbox。
 */
export async function promoteQueuedOfflineTasks(backend, targetDeviceId, { nowFn = Date.now } = {}) {
  if (!backend || !targetDeviceId) return { promoted: [], expired: 0 };
  const devKey = safeKey(targetDeviceId);
  const ents = await backend.listDir(`sync/dispatch/pending-offline/${devKey}`).catch(() => []);
  const now = nowFn();
  const promoted = [];
  let expired = 0;

  ents.sort((a, b) => a.name.localeCompare(b.name));
  for (const ent of ents) {
    if (ent.isDir || !ent.name.endsWith(".json")) continue;
    const got = await backend.getBuffer(ent.relPath).catch(() => null);
    const doc = readJsonFromGot(got);
    if (!doc) continue;
    if (Number(doc.expiresAt || 0) > 0 && now > Number(doc.expiresAt)) {
      await backend.deleteFile(ent.relPath).catch(() => {});
      expired++;
      continue;
    }
    if (doc.status !== "queued") continue;

    const enq = await enqueueDeviceTask(backend, { ...doc, promotedFromOffline: true }, { nowFn });
    if (enq.ok) {
      await backend.deleteFile(ent.relPath).catch(() => {});
      promoted.push(enq.task);
    }
  }
  return { promoted, expired };
}

/**
 * CAS 原子认领本设备 inbox 中的下一条待执行任务，移入 sync/dispatch/running/<taskId>.json。
 */
export async function claimNextInboxTask(
  backend,
  targetDeviceId,
  { leaseTtlMs = DISPATCH_RUNNING_TTL_MS, nowFn = Date.now } = {}
) {
  if (!backend || !targetDeviceId) return { claimed: false, task: null };
  const devKey = safeKey(targetDeviceId);
  const ents = await backend.listDir(`sync/dispatch/inbox/${devKey}`).catch(() => []);
  if (!ents.length) return { claimed: false, task: null };

  const jsonEnts = ents.filter((e) => !e.isDir && e.name.endsWith(".json")).sort((a, b) => a.name.localeCompare(b.name));
  const now = nowFn();

  for (const ent of jsonEnts) {
    const got = await backend.getBuffer(ent.relPath).catch(() => null);
    const doc = readJsonFromGot(got);
    if (!doc || !doc.taskId) {
      await backend.deleteFile(ent.relPath).catch(() => {});
      continue;
    }
    if (Number(doc.expiresAt || 0) > 0 && now > Number(doc.expiresAt)) {
      await backend.deleteFile(ent.relPath).catch(() => {});
      continue;
    }

    const runPath = `sync/dispatch/running/${safeKey(doc.taskId)}.json`;
    const runningDoc = {
      ...doc,
      status: "running",
      claimedByDeviceId: String(targetDeviceId),
      claimedAt: now,
      leaseExpiresAt: now + leaseTtlMs,
      updatedAt: now,
    };
    const putRes = await backend
      .putBuffer(runPath, Buffer.from(JSON.stringify(runningDoc, null, 2), "utf-8"), { ifNoneMatch: "*" })
      .catch(() => ({ conflict: true }));
    if (putRes?.conflict) {
      continue;
    }
    await backend.deleteFile(ent.relPath).catch(() => {});
    return { claimed: true, task: runningDoc };
  }

  return { claimed: false, task: null };
}

export async function completeRunningTask(backend, { taskId } = {}) {
  if (!backend || !taskId) return false;
  return backend.deleteFile(`sync/dispatch/running/${safeKey(taskId)}.json`).catch(() => false);
}

export async function renewRunningTaskLease(
  backend,
  { taskId, leaseTtlMs = DISPATCH_RUNNING_TTL_MS, nowFn = Date.now } = {}
) {
  if (!backend || !taskId) return false;
  const runPath = `sync/dispatch/running/${safeKey(taskId)}.json`;
  const got = await backend.getBuffer(runPath).catch(() => null);
  const cur = readJsonFromGot(got);
  if (!cur) return false;
  const now = nowFn();
  const next = { ...cur, leaseExpiresAt: now + leaseTtlMs, updatedAt: now };
  const putRes = await backend
    .putBuffer(runPath, Buffer.from(JSON.stringify(next, null, 2), "utf-8"), got?.etag ? { ifMatch: got.etag } : {})
    .catch(() => ({ conflict: true }));
  return !putRes?.conflict;
}

export async function recoverStaleRunningTasks(backend, { maxRetries = 2, nowFn = Date.now } = {}) {
  if (!backend) return { recovered: [], timedOut: [] };
  const ents = await backend.listDir("sync/dispatch/running").catch(() => []);
  const now = nowFn();
  const recovered = [];
  const timedOut = [];
  for (const ent of ents) {
    if (ent.isDir || !ent.name.endsWith(".json")) continue;
    const got = await backend.getBuffer(ent.relPath).catch(() => null);
    const doc = readJsonFromGot(got);
    if (!doc) {
      await backend.deleteFile(ent.relPath).catch(() => {});
      continue;
    }
    if (Number(doc.leaseExpiresAt || 0) > 0 && now > Number(doc.leaseExpiresAt)) {
      const attempt = Number(doc.retryCount || 0) + 1;
      if (attempt <= maxRetries) {
        const requeued = await enqueueDeviceTask(
          backend,
          { ...doc, status: "queued", retryCount: attempt },
          { nowFn }
        ).catch(() => ({ ok: false }));
        if (requeued?.ok) {
          await backend.deleteFile(ent.relPath).catch(() => {});
          recovered.push(doc.taskId);
        }
      } else {
        if (doc.chatId) {
          await writeDispatchOutbox(
            backend,
            {
              taskId: `${doc.taskId}-timeout-${attempt}`,
              chatId: doc.chatId,
              replyToMessageId: doc.replyToMessageId || "",
              title: "跨设备任务执行超时",
              roleName: `⚠️ ${doc.targetDeviceName || "工作机"}`,
              headerTemplate: "red",
              text: `指派给「**${doc.targetDeviceName || doc.targetDeviceId}**」的任务多次超时未响应（可能中途休眠或崩溃），请确认设备在线后重试。`,
              deviceId: doc.targetDeviceId || "",
              deviceName: doc.targetDeviceName || "",
            },
            { nowFn }
          ).catch(() => {});
        }
        await backend.deleteFile(ent.relPath).catch(() => {});
        timedOut.push(doc.taskId);
      }
    }
  }
  return { recovered, timedOut };
}

/**
 * 当目标工作机未在本机保存飞书 AppSecret 时，把结果写入 NAS outbox 交由当前飞书主控代投递。
 */
export async function writeDispatchOutbox(backend, record = {}, { ttlMs = 3600_000, nowFn = Date.now } = {}) {
  if (!backend || !record?.taskId || !record?.chatId) {
    return { ok: false, error: "INVALID_ARGS" };
  }
  const now = nowFn();
  const relPath = `sync/dispatch/outbox/${safeKey(record.taskId)}.json`;
  const doc = {
    version: 1,
    taskId: String(record.taskId),
    chatId: String(record.chatId),
    replyToMessageId: String(record.replyToMessageId || ""),
    title: String(record.title || ""),
    roleName: String(record.roleName || ""),
    headerTemplate: String(record.headerTemplate || "orange"),
    text: String(record.text || ""),
    card: record.card && typeof record.card === "object" ? record.card : null,
    footerActions: Array.isArray(record.footerActions) ? record.footerActions : [],
    botId: String(record.botId || ""),
    deviceId: String(record.deviceId || ""),
    deviceName: String(record.deviceName || ""),
    modelId: String(record.modelId || ""),
    createdAt: Number(record.createdAt || now),
    expiresAt: now + ttlMs,
  };
  await backend.putBuffer(relPath, Buffer.from(JSON.stringify(doc, null, 2), "utf-8"));
  return { ok: true, relPath, record: doc };
}

export async function drainDispatchOutbox(backend, deliverFn, { nowFn = Date.now } = {}) {
  if (!backend || typeof deliverFn !== "function") return { delivered: 0, failed: 0 };
  const ents = await backend.listDir("sync/dispatch/outbox").catch(() => []);
  const jsonEnts = ents.filter((e) => !e.isDir && e.name.endsWith(".json")).sort((a, b) => a.name.localeCompare(b.name));
  const now = nowFn();
  let delivered = 0;
  let failed = 0;

  for (const ent of jsonEnts) {
    const got = await backend.getBuffer(ent.relPath).catch(() => null);
    const doc = readJsonFromGot(got);
    if (!doc) {
      await backend.deleteFile(ent.relPath).catch(() => {});
      continue;
    }
    if (Number(doc.expiresAt || 0) > 0 && now > Number(doc.expiresAt)) {
      await backend.deleteFile(ent.relPath).catch(() => {});
      continue;
    }
    try {
      const ok = await deliverFn(doc);
      if (ok !== false) {
        await backend.deleteFile(ent.relPath).catch(() => {});
        delivered++;
      } else {
        failed++;
      }
    } catch (err) {
      failed++;
      log.warn("outbox 投递失败，稍后重试", { taskId: doc.taskId, error: err?.message });
    }
  }
  return { delivered, failed };
}

/**
 * 创建自适应单飞派单轮询器：有任务活动时 2.5s 高频响应并保持 2 分钟，空闲后退避为 6s。
 */
export function createAdaptiveDispatchPoller({
  pollFn,
  activeMs = DISPATCH_ACTIVE_INTERVAL_MS,
  idleMs = DISPATCH_IDLE_INTERVAL_MS,
  activeHoldMs = DISPATCH_ACTIVE_HOLD_MS,
  nowFn = Date.now,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
} = {}) {
  let running = false;
  let timer = null;
  let inFlight = false;
  let lastActiveAtMs = 0;

  const getIntervalMs = () => {
    if (!lastActiveAtMs) return idleMs;
    return nowFn() - lastActiveAtMs < activeHoldMs ? activeMs : idleMs;
  };

  const markActive = () => {
    lastActiveAtMs = nowFn();
  };

  const scheduleNext = () => {
    if (!running) return;
    if (timer !== null) clearTimer(timer);
    timer = setTimer(() => {
      timer = null;
      void runOnce();
    }, getIntervalMs());
    timer?.unref?.();
  };

  const runOnce = async () => {
    if (!running || inFlight) return false;
    inFlight = true;
    try {
      const res = await pollFn?.();
      if (res && (res === true || res.worked)) {
        markActive();
      }
      return Boolean(res);
    } catch (err) {
      log.warn("派单轮询异常", { error: err?.message });
      return false;
    } finally {
      inFlight = false;
      scheduleNext();
    }
  };

  return {
    start() {
      if (running) return;
      running = true;
      lastActiveAtMs = nowFn();
      void runOnce();
    },
    stop() {
      running = false;
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
    },
    triggerNow() {
      markActive();
      if (!running) return Promise.resolve(false);
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
      return runOnce();
    },
    markActive,
    isRunning: () => running,
    getIntervalMs,
  };
}
