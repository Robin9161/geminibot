import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { getLocalDate } from "./time.mjs";
import { createLogger, getWorkspaceDir } from "./log.mjs";
import { CorruptFileError, readJsonStrict } from "./storage.mjs";
import {
  acquireWriterLease,
  enqueueInboxEvent,
  isPidAlive,
  isServerOnline,
} from "./writer-lease.mjs";

const log = createLogger("daemon-controller");
const isStoreObj = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));

/**
 * 守护进程安全状态读取与恢复模式控制器：
 * - 捕获 store.json / bridge-config.json 的 CorruptFileError，绝不崩溃退出；
 * - 记录上次已隔离文件的 (mtimeMs, size)，若文件未改变则跳过重复 readJsonStrict，避免周期性刷出重复 .corrupt-* 副本；
 * - 文件恢复有效且可解析后，自动清除 daemonRecoveryMode 并回调 onRecovered。
 */
export function createDaemonStateController({
  getWorkspaceDirFn = getWorkspaceDir,
  getBridgeConfigPathFn,
  loadBridgeConfigFn,
  loadSecretsFn,
  loadAllThreadsFn,
  applyOverlayFn,
  readJsonStrictFn = readJsonStrict,
  defaultFeishuConfig = {},
  defaultNasConfig = {},
} = {}) {
  let daemonRecoveryMode = false;
  let lastCorruptStoreSig = null;
  let lastCorruptBridgeSig = null;
  let lastStoreMtime = 0;
  let lastStoreSize = 0;
  let lastBridgeConfigMtime = 0;
  let lastBridgeConfigSize = 0;

  const getStorePath = () => path.join(getWorkspaceDirFn(), "state", "store.json");

  async function safeLoadBridge() {
    const bridgePath = getBridgeConfigPathFn(getWorkspaceDirFn());
    const bst = await fs.stat(bridgePath).catch(() => null);
    if (
      bst &&
      lastCorruptBridgeSig &&
      bst.mtimeMs === lastCorruptBridgeSig.mtimeMs &&
      bst.size === lastCorruptBridgeSig.size
    ) {
      return { bridgeCfg: null, bst, skippedCorrupt: true };
    }
    try {
      const bridgeCfg = await loadBridgeConfigFn({ workspaceDir: getWorkspaceDirFn() });
      lastCorruptBridgeSig = null;
      return { bridgeCfg, bst, skippedCorrupt: false };
    } catch (err) {
      if (err instanceof CorruptFileError) {
        lastCorruptBridgeSig = bst ? { mtimeMs: bst.mtimeMs, size: bst.size } : { mtimeMs: -1, size: -1 };
        log.error("Daemon 读取 bridge-config.json 损坏并已隔离，跳过重复读取直至文件更新", {
          filePath: err.filePath,
          quarantinePath: err.quarantinePath,
        });
        return { bridgeCfg: null, bst, corruptErr: err };
      }
      throw err;
    }
  }

  async function reloadState({
    store,
    reloadThreads = true,
    onThreads,
    onSecrets,
    onBaseline,
  } = {}) {
    const wsDir = getWorkspaceDirFn();
    const storePath = getStorePath();
    const st = await fs.stat(storePath).catch(() => null);
    const loadedSecrets = await loadSecretsFn().catch(() => ({ feishuAppSecret: "", nasWebdavPass: "" }));
    onSecrets?.(loadedSecrets);

    const { bridgeCfg, bst } = await safeLoadBridge();

    const sameCorruptStore = Boolean(
      daemonRecoveryMode &&
        lastCorruptStoreSig &&
        st &&
        st.mtimeMs === lastCorruptStoreSig.mtimeMs &&
        st.size === lastCorruptStoreSig.size
    );
    if (sameCorruptStore) {
      if (bridgeCfg) {
        applyOverlayFn?.(store, bridgeCfg);
        lastBridgeConfigMtime = bst?.mtimeMs || 0;
        lastBridgeConfigSize = bst?.size || 0;
      }
      return { ok: false, recoveryMode: true, skippedDuplicateRead: true };
    }

    let raw;
    try {
      raw = await readJsonStrictFn(storePath, {
        validate: isStoreObj,
        fallback: () => ({
          version: 6,
          storageMode: "v6_jsonl",
          studio: { feishu: { ...defaultFeishuConfig }, nasBackup: { ...defaultNasConfig } },
          bots: [],
          groups: [],
          sections: [],
        }),
      });
    } catch (err) {
      daemonRecoveryMode = true;
      lastCorruptStoreSig = st ? { mtimeMs: st.mtimeMs, size: st.size } : { mtimeMs: -1, size: -1 };
      if (bridgeCfg) {
        applyOverlayFn?.(store, bridgeCfg);
        lastBridgeConfigMtime = bst?.mtimeMs || 0;
        lastBridgeConfigSize = bst?.size || 0;
      }
      log.error("Daemon 读取 store.json 损坏，已进入只读恢复模式（不崩溃，不重复生成损坏副本）", {
        filePath: err?.filePath || storePath,
        quarantinePath: err?.quarantinePath || null,
        error: err,
      });
      return { ok: false, recoveryMode: true, error: err };
    }

    const wasInRecovery = daemonRecoveryMode;
    daemonRecoveryMode = false;
    lastCorruptStoreSig = null;

    const legacyMap = raw.threads;
    delete raw.threads;
    applyOverlayFn?.(raw, bridgeCfg || null);

    store.version = raw.version || 6;
    store.storageMode = raw.storageMode || "v6_jsonl";
    store.studio = raw.studio || {};
    store.bots = raw.bots || [];
    store.groups = raw.groups || [];
    store.sections = raw.sections || [];

    if (reloadThreads && loadAllThreadsFn) {
      const nextThreads = await loadAllThreadsFn(legacyMap);
      onThreads?.(nextThreads);
    }

    onBaseline?.();
    lastStoreMtime = st?.mtimeMs || Date.now();
    lastStoreSize = st?.size || 0;
    lastBridgeConfigMtime = bst?.mtimeMs || 0;
    lastBridgeConfigSize = bst?.size || 0;

    return { ok: true, recoveryMode: false, recovered: wasInRecovery };
  }

  async function pollChanges({
    store,
    onThreads,
    onSecrets,
    onBaseline,
    onRecovered,
  } = {}) {
    const wsDir = getWorkspaceDirFn();
    const storePath = getStorePath();
    const st = await fs.stat(storePath).catch(() => null);
    if (daemonRecoveryMode) {
      const sigChanged = Boolean(
        !st || !lastCorruptStoreSig || st.mtimeMs !== lastCorruptStoreSig.mtimeMs || st.size !== lastCorruptStoreSig.size
      );
      if (!sigChanged) {
        return { recoveryMode: true, skippedDuplicateRead: true };
      }
      const res = await reloadState({ store, reloadThreads: false, onThreads, onSecrets, onBaseline });
      if (res.recovered) {
        await onRecovered?.();
      }
      return res;
    }

    if (st && (st.mtimeMs !== lastStoreMtime || st.size !== lastStoreSize)) {
      return reloadState({ store, reloadThreads: false, onThreads, onSecrets, onBaseline });
    }
    return { recoveryMode: false, changed: false };
  }

  async function syncBridgeIfChanged({ store, onSecrets, onBaseline } = {}) {
    const wsDir = getWorkspaceDirFn();
    const bridgePath = getBridgeConfigPathFn(wsDir);
    const [bst, loadedSecrets] = await Promise.all([
      fs.stat(bridgePath).catch(() => null),
      loadSecretsFn().catch(() => ({ feishuAppSecret: "", nasWebdavPass: "" })),
    ]);
    onSecrets?.(loadedSecrets);
    if (!bst) return false;
    if (
      lastCorruptBridgeSig &&
      bst.mtimeMs === lastCorruptBridgeSig.mtimeMs &&
      bst.size === lastCorruptBridgeSig.size
    ) {
      return false;
    }
    const changed = bst.mtimeMs !== lastBridgeConfigMtime || bst.size !== lastBridgeConfigSize;
    if (!changed) return false;
    const { bridgeCfg } = await safeLoadBridge();
    if (!bridgeCfg) return false;
    applyOverlayFn?.(store, bridgeCfg);
    onBaseline?.();
    lastBridgeConfigMtime = bst.mtimeMs;
    lastBridgeConfigSize = bst.size;
    return true;
  }

  return {
    isRecoveryMode: () => daemonRecoveryMode,
    getMeta: () => ({
      daemonRecoveryMode,
      lastCorruptStoreSig,
      lastCorruptBridgeSig,
      lastStoreMtime,
      lastStoreSize,
      lastBridgeConfigMtime,
      lastBridgeConfigSize,
    }),
    updateStoreStat: (st) => {
      if (st) {
        lastStoreMtime = st.mtimeMs;
        lastStoreSize = st.size;
      }
    },
    updateBridgeStat: (bst) => {
      if (bst) {
        lastBridgeConfigMtime = bst.mtimeMs;
        lastBridgeConfigSize = bst.size;
      }
    },
    reloadState,
    pollChanges,
    syncBridgeIfChanged,
  };
}

/**
 * 飞书守护进程事件统一路由：
 * - 若 server 在线或无法抢占有效 server 租约 -> 写入 state/inbox/*.json 交由 server 处理与落盘；
 * - 若 server 不在线且成功取得 .writer.lock -> 临时作为唯一写入者本地处理并落盘。
 */
export async function routeDaemonEvent({
  eventPayload,
  onLocalExecute,
  workspaceDir = getWorkspaceDir(),
  pid = process.pid,
  nowFn = Date.now,
  isPidAliveFn = isPidAlive,
  acquireLeaseFn = acquireWriterLease,
  enqueueInboxFn = enqueueInboxEvent,
  isServerOnlineFn = isServerOnline,
}) {
  const srv = await isServerOnlineFn({ workspaceDir, nowFn, isPidAliveFn });
  if (srv.online) {
    const enq = await enqueueInboxFn(eventPayload, { workspaceDir, nowFn, pid });
    return { routed: "inbox", reason: "SERVER_ONLINE", ...enq };
  }

  const leaseRes = await acquireLeaseFn({
    owner: "daemon",
    pid,
    workspaceDir,
    nowFn,
    isPidAliveFn,
  });
  if (!leaseRes.ok) {
    const enq = await enqueueInboxFn(eventPayload, { workspaceDir, nowFn, pid });
    return { routed: "inbox", reason: leaseRes.reason || "LEASE_BUSY", ...enq };
  }

  const result = await onLocalExecute(leaseRes.lease);
  return { routed: "local", lease: leaseRes.lease, result };
}

/**
 * 检查并推送当日早报：
 * - 仅当今日例行早报已生成且尚未推送（shared routine.lastBriefPushedDate !== today）时才尝试推送；
 * - 仅当 pushToFeishu 返回 ok: true 时才更新 lastBriefDate 与 routine.lastBriefPushedDate，避免凌晨空占位或失败锁死。
 */
export async function checkAndPushMorningBrief({
  store,
  threads = {},
  readThreadFn = null,
  pushToFeishuFn,
  persistStoreFn = null,
  state = { lastBriefDate: null },
  secrets = {},
  nowDateFn = getLocalDate,
}) {
  if (store?.studio?.vacationMode || !store?.studio?.feishu?.autoPushBriefs) {
    return { pushed: false, reason: "disabled" };
  }

  const today = nowDateFn();
  if (state.lastBriefDate === today) {
    return { pushed: false, reason: "already_pushed_mem" };
  }

  const tp = (store.bots || []).find((b) => !b.archived && b.drawerKind === "topic");
  if (!tp?.routine || tp.routine.lastRunDate !== today) {
    return { pushed: false, reason: "not_run_today" };
  }

  if (tp.routine.lastBriefPushedDate === today) {
    state.lastBriefDate = today;
    return { pushed: false, reason: "already_pushed_shared" };
  }

  let msgs = Array.isArray(threads?.[tp.id]) ? threads[tp.id] : [];
  if (typeof readThreadFn === "function") {
    const res = await readThreadFn(tp.id, { limit: 12, hydrate: false }).catch(() => null);
    if (Array.isArray(res?.messages) && res.messages.length) {
      msgs = res.messages;
    }
  }

  let latest = null;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m?.sender === "bot" && String(m.badge || "").includes("自动例行")) {
      latest = m;
      break;
    }
  }
  if (!latest?.text) {
    return { pushed: false, reason: "no_routine_message" };
  }

  const pushRes = await pushToFeishuFn({
    store,
    appSecret: secrets?.feishuAppSecret || "",
    title: `${today} 早报提醒`,
    markdown: latest.text,
    roleName: tp.name,
  });

  if (pushRes?.ok === true) {
    state.lastBriefDate = today;
    tp.routine.lastBriefPushedDate = today;
    await persistStoreFn?.();
    return { pushed: true, date: today };
  }

  return { pushed: false, reason: "push_failed", pushRes };
}

/**
 * 双向模式下判定飞书后台守护是否仍持有集群主控权：
 * - 同机 server 在线时由 server 周期写 local-device.json 的 holdingFeishuHost，daemon 以此为准避免因自身未跑集群 tick 被误杀；
 * - 同机 server 离线后由 daemon 接棒跑集群心跳，直接以 daemon 进程内 clusterRuntime.isHoldingFeishuHost() 为准。
 */
export async function resolveDaemonFeishuHostAllowed({
  workspaceDir,
  isBidirectional = false,
  serverOnline = false,
  isClusterHoldingHostFn = null,
  loadLocalDeviceStateFn = null,
} = {}) {
  if (!isBidirectional) return true;
  if (serverOnline) {
    if (typeof loadLocalDeviceStateFn !== "function") return false;
    const localDev = await loadLocalDeviceStateFn(workspaceDir).catch(() => null);
    return Boolean(localDev?.feishuLocal?.holdingFeishuHost);
  }
  return Boolean(typeof isClusterHoldingHostFn === "function" ? isClusterHoldingHostFn() : false);
}

/**
 * 统一协调 daemon 的单写者租约：server 在线或恢复模式让出；server 离线时无论当前是否持租都主动尝试获取或续期。
 */
export async function reconcileDaemonWriterLease({
  workspaceDir,
  recoveryMode = false,
  serverOnline = false,
  holdingWriterLease = false,
  acquireFn,
  renewFn,
  releaseFn,
} = {}) {
  if (recoveryMode || serverOnline) {
    if (holdingWriterLease && typeof releaseFn === "function") {
      await releaseFn({ workspaceDir }).catch(() => {});
    }
    return {
      holdingWriterLease: false,
      changed: Boolean(holdingWriterLease),
      action: holdingWriterLease ? "released" : "noop",
    };
  }
  if (!holdingWriterLease) {
    const res = typeof acquireFn === "function" ? await acquireFn({ workspaceDir }).catch(() => ({ ok: false })) : { ok: false };
    return {
      holdingWriterLease: Boolean(res?.ok),
      changed: Boolean(res?.ok),
      action: res?.ok ? "acquired" : "busy",
    };
  }
  const res = typeof renewFn === "function" ? await renewFn({ workspaceDir }).catch(() => ({ ok: false })) : { ok: false };
  return {
    holdingWriterLease: Boolean(res?.ok),
    changed: !res?.ok,
    action: res?.ok ? "renewed" : "lost",
  };
}
