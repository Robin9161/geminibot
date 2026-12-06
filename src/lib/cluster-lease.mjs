import { APP_VERSION } from "./version.mjs";

export const HEARTBEAT_INTERVAL_MS = 25_000;
export const DEVICE_ONLINE_TTL_MS = 60_000;
export const FEISHU_LEASE_TTL_MS = 90_000;
export const REMOTE_JOB_TTL_MS = 180_000;
export const RUN_LOCK_TTL_MS = 10 * 60_000;

function readJsonFromGot(got) {
  if (!got?.ok || !got.buffer) return null;
  try {
    const parsed = JSON.parse(got.buffer.toString("utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function isDeviceOnlineRecord(dev, nowMs = Date.now(), onlineTtlMs = DEVICE_ONLINE_TTL_MS) {
  if (!dev || dev.revoked) return false;
  const hb = Number(dev.lastHeartbeatMs || 0);
  if (!hb) return false;
  return nowMs - hb <= onlineTtlMs && nowMs >= hb - 30_000;
}

/**
 * 上报当前设备心跳与状态到 NAS sync/devices/<deviceId>.json（每台机器独占自己的文件）。
 */
export async function publishDeviceHeartbeat(
  backend,
  {
    deviceIdentity,
    feishuRole = "primary",
    holdingFeishuHost = false,
    syncMode = "bidirectional",
    mountedLabels = [],
    pendingSyncCount = 0,
    revoked = false,
    nowFn = Date.now,
  } = {}
) {
  if (!backend || !deviceIdentity?.deviceId) return null;
  const devPath = `sync/devices/${deviceIdentity.deviceId}.json`;
  const existing = readJsonFromGot(await backend.getBuffer(devPath));
  if (existing?.revoked && !revoked) {
    // 已被集群管理员踢出/吊销的设备，尊重吊销状态不私自洗白
    return { ...existing, online: false };
  }

  const now = nowFn();
  const payload = {
    version: 1,
    deviceId: deviceIdentity.deviceId,
    name: deviceIdentity.name,
    aliases: Array.isArray(deviceIdentity.aliases) ? deviceIdentity.aliases : [],
    platform: deviceIdentity.platform || process.platform,
    arch: deviceIdentity.arch || process.arch,
    hostname: deviceIdentity.hostname || "",
    appVersion: APP_VERSION,
    feishuRole,
    holdingFeishuHost: Boolean(holdingFeishuHost),
    syncMode,
    mountedLabels: Array.isArray(mountedLabels) ? mountedLabels : [],
    pendingSyncCount: Number(pendingSyncCount || 0),
    revoked: Boolean(revoked || existing?.revoked),
    revokedAt: existing?.revokedAt || (revoked ? now : null),
    revokedBy: existing?.revokedBy || "",
    lastHeartbeatMs: now,
    updatedAt: now,
  };

  await backend.putBuffer(devPath, Buffer.from(JSON.stringify(payload, null, 2), "utf-8"));
  return { ...payload, online: !payload.revoked };
}

/**
 * 列举 NAS sync/devices/*.json 中登记的所有个人设备及在线状态。
 */
export async function listClusterDevices(backend, { nowFn = Date.now, includeRevoked = false, onlineTtlMs = DEVICE_ONLINE_TTL_MS } = {}) {
  if (!backend) return [];
  const entries = await backend.listDir("sync/devices").catch(() => []);
  const now = nowFn();
  const devices = [];
  for (const ent of entries) {
    if (ent.isDir || !ent.name.endsWith(".json")) continue;
    const got = await backend.getBuffer(ent.relPath).catch(() => null);
    const doc = readJsonFromGot(got);
    if (!doc || !doc.deviceId) continue;
    if (!includeRevoked && doc.revoked) continue;
    devices.push({
      ...doc,
      online: isDeviceOnlineRecord(doc, now, onlineTtlMs),
    });
  }
  devices.sort((a, b) => Number(b.lastHeartbeatMs || 0) - Number(a.lastHeartbeatMs || 0));
  return devices;
}

/**
 * 从集群登记表踢出/吊销一台旧设备（并若其当前持有飞书主控租约则同步置过期）。
 */
export async function revokeClusterDevice(backend, targetDeviceId, { revokedBy = "", nowFn = Date.now } = {}) {
  if (!backend || !targetDeviceId) {
    return { ok: false, error: "INVALID_ARGS", message: "缺少目标 deviceId" };
  }
  const devPath = `sync/devices/${targetDeviceId}.json`;
  const got = await backend.getBuffer(devPath);
  const cur = readJsonFromGot(got);
  if (!cur) {
    return { ok: false, error: "DEVICE_NOT_FOUND", message: `未找到设备：${targetDeviceId}` };
  }
  const now = nowFn();
  const next = {
    ...cur,
    revoked: true,
    holdingFeishuHost: false,
    revokedAt: now,
    revokedBy: String(revokedBy || ""),
    updatedAt: now,
  };
  await backend.putBuffer(devPath, Buffer.from(JSON.stringify(next, null, 2), "utf-8"));

  const leasePath = "sync/leases/feishu-host.json";
  for (let attempt = 0; attempt < 3; attempt++) {
    const gotLease = await backend.getBuffer(leasePath).catch(() => null);
    const curLease = readJsonFromGot(gotLease);
    if (!curLease || curLease.hostDeviceId !== targetDeviceId) break;
    const putRes = await backend
      .putBuffer(
        leasePath,
        Buffer.from(
          JSON.stringify({ ...curLease, expiresAt: 0, releasedAt: now, releaseReason: "REVOKED" }, null, 2),
          "utf-8"
        ),
        gotLease?.etag ? { ifMatch: gotLease.etag } : {}
      )
      .catch(() => ({ conflict: false }));
    if (!putRes?.conflict) break;
  }

  return { ok: true, device: next };
}

export async function readFeishuHostLease(backend) {
  if (!backend) return { lease: null, etag: "" };
  const got = await backend.getBuffer("sync/leases/feishu-host.json").catch(() => null);
  return {
    lease: readJsonFromGot(got),
    etag: got?.etag || "",
  };
}

/**
 * 申请、续租或基于故障超时（>90s）/用户强制切换接管唯一飞书主控租约。
 */
export async function acquireOrRenewFeishuHostLease(
  backend,
  {
    deviceId,
    deviceName,
    role = "primary",
    allowFailoverTakeover = true,
    forceTakeover = false,
    setAsPrimary = false,
    reclaimIfPrimary = false,
    revokedDeviceIds = new Set(),
    ttlMs = FEISHU_LEASE_TTL_MS,
    nowFn = Date.now,
  } = {}
) {
  if (!backend || !deviceId) {
    return { holding: false, lease: null, reason: "INVALID_ARGS" };
  }
  if (revokedDeviceIds instanceof Set && revokedDeviceIds.has(deviceId)) {
    return { holding: false, lease: null, reason: "DEVICE_REVOKED" };
  }
  const selfGot = await backend.getBuffer(`sync/devices/${deviceId}.json`).catch(() => null);
  const selfDoc = readJsonFromGot(selfGot);
  if (selfDoc?.revoked) {
    return { holding: false, lease: null, reason: "DEVICE_REVOKED" };
  }

  const leasePath = "sync/leases/feishu-host.json";
  for (let attempt = 0; attempt < 3; attempt++) {
    const now = nowFn();
    const got = await backend.getBuffer(leasePath).catch(() => null);
    const cur = readJsonFromGot(got);
    const curEtag = got?.etag || "";

    if (!cur) {
      if (role === "worker" && !forceTakeover && !setAsPrimary) {
        return { holding: false, lease: null, reason: "WORKER_ROLE" };
      }
      const next = {
        hostDeviceId: deviceId,
        hostName: deviceName || deviceId,
        primaryDeviceId: setAsPrimary || role === "primary" ? deviceId : "",
        epoch: 1,
        acquiredAt: now,
        expiresAt: now + ttlMs,
        updatedAt: now,
      };
      const putRes = await backend.putBuffer(leasePath, Buffer.from(JSON.stringify(next, null, 2), "utf-8"), {
        ifNoneMatch: "*",
      });
      if (putRes.conflict) continue;
      return { holding: true, lease: next, tookOverFrom: null, newlyAcquired: true };
    }

    if (!cur.hostDeviceId) {
      const designatedMe = Boolean(reclaimIfPrimary && cur.primaryDeviceId === deviceId);
      if (role === "worker" && !forceTakeover && !setAsPrimary && !designatedMe) {
        return { holding: false, lease: cur, reason: "WORKER_ROLE" };
      }
      const next = {
        ...cur,
        hostDeviceId: deviceId,
        hostName: deviceName || deviceId,
        primaryDeviceId: setAsPrimary ? deviceId : cur.primaryDeviceId || (role === "primary" ? deviceId : ""),
        epoch: Number(cur.epoch || 0) + 1,
        acquiredAt: now,
        expiresAt: now + ttlMs,
        updatedAt: now,
      };
      const putRes = await backend.putBuffer(
        leasePath,
        Buffer.from(JSON.stringify(next, null, 2), "utf-8"),
        curEtag ? { ifMatch: curEtag } : {}
      );
      if (putRes.conflict) continue;
      return { holding: true, lease: next, tookOverFrom: null, newlyAcquired: true };
    }

    // 情况 A: 本机即当前持有者
    if (cur.hostDeviceId === deviceId) {
      if (role === "worker" && !forceTakeover && !setAsPrimary) {
        const released = { ...cur, expiresAt: 0, releasedAt: now, updatedAt: now };
        await backend
          .putBuffer(leasePath, Buffer.from(JSON.stringify(released, null, 2), "utf-8"), curEtag ? { ifMatch: curEtag } : {})
          .catch(() => {});
        return { holding: false, lease: released, reason: "WORKER_ROLE_RELEASED" };
      }
      const next = {
        ...cur,
        hostName: deviceName || cur.hostName,
        primaryDeviceId: setAsPrimary ? deviceId : cur.primaryDeviceId || (role === "primary" ? deviceId : ""),
        expiresAt: now + ttlMs,
        updatedAt: now,
      };
      const putRes = await backend.putBuffer(
        leasePath,
        Buffer.from(JSON.stringify(next, null, 2), "utf-8"),
        curEtag ? { ifMatch: curEtag } : {}
      );
      if (putRes.conflict) continue;
      return { holding: true, lease: next, tookOverFrom: null, newlyAcquired: Number(cur.expiresAt || 0) <= 0 };
    }

    // 情况 B: 当前由另一台设备持有，检查是否可接管（含实时核对持有者是否已被吊销）
    const isExpired = Number(cur.expiresAt || 0) <= now;
    let holderRevoked = revokedDeviceIds instanceof Set && revokedDeviceIds.has(cur.hostDeviceId);
    if (!holderRevoked) {
      const holderGot = await backend.getBuffer(`sync/devices/${cur.hostDeviceId}.json`).catch(() => null);
      const holderDoc = readJsonFromGot(holderGot);
      if (holderDoc?.revoked) holderRevoked = true;
    }
    const isDesignatedPrimary = Boolean(
      setAsPrimary ||
        cur.primaryDeviceId === deviceId ||
        (reclaimIfPrimary && !cur.primaryDeviceId && role === "primary")
    );
    const canAutoFailover = (isExpired || holderRevoked) && (allowFailoverTakeover || role === "primary" || isDesignatedPrimary);

    if (!forceTakeover && !canAutoFailover && !isDesignatedPrimary) {
      return {
        holding: false,
        lease: cur,
        reason: "HELD_BY_OTHER_HOST",
      };
    }

    if (role === "worker" && !forceTakeover && !setAsPrimary) {
      return { holding: false, lease: cur, reason: "WORKER_ROLE" };
    }

    const next = {
      hostDeviceId: deviceId,
      hostName: deviceName || deviceId,
      primaryDeviceId: setAsPrimary ? deviceId : cur.primaryDeviceId || (role === "primary" ? deviceId : ""),
      epoch: Number(cur.epoch || 0) + 1,
      acquiredAt: now,
      expiresAt: now + ttlMs,
      updatedAt: now,
      previousHostDeviceId: cur.hostDeviceId,
      previousHostName: cur.hostName || cur.hostDeviceId,
    };
    const putRes = await backend.putBuffer(
      leasePath,
      Buffer.from(JSON.stringify(next, null, 2), "utf-8"),
      curEtag ? { ifMatch: curEtag } : {}
    );
    if (putRes.conflict) continue;
    return {
      holding: true,
      lease: next,
      newlyAcquired: true,
      tookOverFrom:
        cur.hostDeviceId && !isExpired
          ? { deviceId: cur.hostDeviceId, name: cur.hostName || cur.hostDeviceId, reason: forceTakeover ? "manual" : isDesignatedPrimary ? "primary_reclaim" : "failover" }
          : cur.hostDeviceId
            ? { deviceId: cur.hostDeviceId, name: cur.hostName || cur.hostDeviceId, reason: "expired_failover" }
            : null,
    };
  }

  const latest = await readFeishuHostLease(backend);
  return { holding: latest.lease?.hostDeviceId === deviceId, lease: latest.lease, reason: "RACE_LOST" };
}

/**
 * 修改集群中指定设备的首选飞书主控归属（更新 sync/leases/feishu-host.json 中的 primaryDeviceId）。
 */
export async function setClusterPrimaryFeishuHost(backend, { primaryDeviceId, primaryDeviceName = "", nowFn = Date.now } = {}) {
  if (!backend || !primaryDeviceId) return { ok: false, error: "INVALID_ARGS" };
  const leasePath = "sync/leases/feishu-host.json";
  for (let attempt = 0; attempt < 3; attempt++) {
    const got = await backend.getBuffer(leasePath).catch(() => null);
    const cur = readJsonFromGot(got);
    const now = nowFn();
    const next = cur
      ? {
          ...cur,
          primaryDeviceId,
          updatedAt: now,
        }
      : {
          hostDeviceId: "",
          hostName: primaryDeviceName || "",
          primaryDeviceId,
          epoch: 0,
          acquiredAt: 0,
          expiresAt: 0,
          updatedAt: now,
        };
    const putRes = await backend
      .putBuffer(
        leasePath,
        Buffer.from(JSON.stringify(next, null, 2), "utf-8"),
        cur ? (got?.etag ? { ifMatch: got.etag } : {}) : { ifNoneMatch: "*" }
      )
      .catch(() => ({ ok: false, conflict: false }));
    if (putRes?.conflict) continue;
    if (putRes?.ok === false) return { ok: false, error: "WRITE_FAILED" };
    return { ok: true, lease: next };
  }
  return { ok: false, error: "CONTENTION" };
}

export async function releaseFeishuHostLease(backend, { deviceId, nowFn = Date.now } = {}) {
  if (!backend || !deviceId) return { released: false };
  const leasePath = "sync/leases/feishu-host.json";
  const got = await backend.getBuffer(leasePath).catch(() => null);
  const cur = readJsonFromGot(got);
  if (!cur || cur.hostDeviceId !== deviceId) return { released: false };
  const released = { ...cur, expiresAt: 0, releasedAt: nowFn(), updatedAt: nowFn() };
  const res = await backend
    .putBuffer(leasePath, Buffer.from(JSON.stringify(released, null, 2), "utf-8"), got?.etag ? { ifMatch: got.etag } : {})
    .catch(() => ({ ok: false }));
  return { released: Boolean(res?.ok) };
}

function safeLockKey(raw) {
  return String(raw || "").replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "default";
}

/**
 * 跨设备按日幂等运行锁（sync/runs/<kind>-<date>-<key>.json），防止早报/晚间例行/决策提醒/人物志提案重复触发。
 */
export async function tryClaimDailyRun(
  backend,
  { kind, key = "default", date, deviceId, ttlMs = RUN_LOCK_TTL_MS, nowFn = Date.now } = {}
) {
  if (!backend || !kind || !date || !deviceId) {
    return { claimed: false, reason: "INVALID_ARGS" };
  }
  const runPath = `sync/runs/${safeLockKey(kind)}-${safeLockKey(date)}-${safeLockKey(key)}.json`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const now = nowFn();
    const got = await backend.getBuffer(runPath).catch(() => null);
    const cur = readJsonFromGot(got);
    if (!cur) {
      const next = {
        kind,
        key,
        date,
        status: "running",
        deviceId,
        startedAt: now,
        updatedAt: now,
      };
      const putRes = await backend.putBuffer(runPath, Buffer.from(JSON.stringify(next, null, 2), "utf-8"), {
        ifNoneMatch: "*",
      });
      if (putRes.conflict) continue;
      return { claimed: true, runPath, record: next };
    }

    if (cur.status === "done") {
      return { claimed: false, reason: "ALREADY_DONE", record: cur };
    }
    if (cur.status === "running" && cur.deviceId !== deviceId && now - Number(cur.startedAt || 0) < ttlMs) {
      return { claimed: false, reason: "IN_PROGRESS_REMOTE", record: cur };
    }
    const next = {
      kind,
      key,
      date,
      status: "running",
      deviceId,
      startedAt: now,
      updatedAt: now,
    };
    const putRes = await backend.putBuffer(
      runPath,
      Buffer.from(JSON.stringify(next, null, 2), "utf-8"),
      got?.etag ? { ifMatch: got.etag } : {}
    );
    if (putRes.conflict) continue;
    return { claimed: true, runPath, record: next };
  }
  return { claimed: false, reason: "CONTENTION" };
}

export async function completeDailyRun(
  backend,
  { kind, key = "default", date, deviceId, status = "done", error = "", nowFn = Date.now } = {}
) {
  if (!backend || !kind || !date) return;
  const runPath = `sync/runs/${safeLockKey(kind)}-${safeLockKey(date)}-${safeLockKey(key)}.json`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const now = nowFn();
    const got = await backend.getBuffer(runPath).catch(() => null);
    const cur = readJsonFromGot(got);
    if (cur && cur.deviceId && deviceId && cur.deviceId !== deviceId) {
      // 锁已被其它设备合法接管，不再覆盖对方状态
      return;
    }
    if (cur && cur.status === "done" && status !== "done") {
      return;
    }
    const { error: _oldErr, ...baseRest } = cur || {};
    const next = {
      ...baseRest,
      kind,
      key,
      date,
      deviceId: deviceId || baseRest.deviceId || "",
      status: status === "done" ? "done" : "failed",
      finishedAt: now,
      updatedAt: now,
      ...(error ? { error: String(error).slice(0, 300) } : {}),
    };
    const putRes = await backend
      .putBuffer(
        runPath,
        Buffer.from(JSON.stringify(next, null, 2), "utf-8"),
        cur ? (got?.etag ? { ifMatch: got.etag } : {}) : { ifNoneMatch: "*" }
      )
      .catch(() => ({ conflict: false }));
    if (!putRes?.conflict) return;
  }
}

/**
 * 跨设备活跃对话软锁（sync/leases/active-job-<threadId>.json），避免双端并发同时调用同一角色推理撞车。
 */
export async function getRemoteJobLock(backend, threadId, { myDeviceId = "", nowFn = Date.now } = {}) {
  if (!backend || !threadId) return null;
  const lockPath = `sync/leases/active-job-${safeLockKey(threadId)}.json`;
  const got = await backend.getBuffer(lockPath).catch(() => null);
  const cur = readJsonFromGot(got);
  if (!cur) return null;
  if (Number(cur.expiresAt || 0) <= nowFn()) return null;
  if (myDeviceId && cur.deviceId === myDeviceId) return null;
  return cur;
}

export async function acquireRemoteJobLock(
  backend,
  { threadId, deviceId, deviceName = "", botName = "", ttlMs = REMOTE_JOB_TTL_MS, nowFn = Date.now } = {}
) {
  if (!backend || !threadId || !deviceId) return { ok: true };
  const lockPath = `sync/leases/active-job-${safeLockKey(threadId)}.json`;
  const now = nowFn();
  const payload = {
    threadId,
    deviceId,
    deviceName: deviceName || deviceId,
    botName: botName || "",
    startedAt: now,
    expiresAt: now + ttlMs,
  };
  await backend.putBuffer(lockPath, Buffer.from(JSON.stringify(payload, null, 2), "utf-8")).catch(() => {});
  return { ok: true, lock: payload };
}

export async function renewRemoteJobLock(
  backend,
  { threadId, deviceId, ttlMs = REMOTE_JOB_TTL_MS, nowFn = Date.now } = {}
) {
  if (!backend || !threadId || !deviceId) return { ok: false };
  const lockPath = `sync/leases/active-job-${safeLockKey(threadId)}.json`;
  const got = await backend.getBuffer(lockPath).catch(() => null);
  const cur = readJsonFromGot(got);
  if (!cur || cur.deviceId !== deviceId) return { ok: false };
  const next = { ...cur, expiresAt: nowFn() + ttlMs };
  await backend
    .putBuffer(lockPath, Buffer.from(JSON.stringify(next, null, 2), "utf-8"), got?.etag ? { ifMatch: got.etag } : {})
    .catch(() => {});
  return { ok: true, lock: next };
}

export async function releaseRemoteJobLock(backend, { threadId, deviceId } = {}) {
  if (!backend || !threadId) return;
  const lockPath = `sync/leases/active-job-${safeLockKey(threadId)}.json`;
  const got = await backend.getBuffer(lockPath).catch(() => null);
  const cur = readJsonFromGot(got);
  if (cur && deviceId && cur.deviceId !== deviceId) return;
  await backend.deleteFile(lockPath).catch(() => {});
}
