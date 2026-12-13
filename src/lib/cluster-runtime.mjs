import crypto from "node:crypto";
import { loadSecrets, exportEncryptedPairingBundle, importEncryptedPairingBundle } from "../secrets-store.mjs";
import {
  acquireOrRenewFeishuHostLease,
  acquireRemoteJobLock,
  completeDailyRun,
  getRemoteJobLock,
  HEARTBEAT_INTERVAL_MS,
  listClusterDevices,
  publishDeviceHeartbeat,
  readFeishuHostLease,
  releaseFeishuHostLease,
  releaseRemoteJobLock,
  renewRemoteJobLock,
  revokeClusterDevice,
  setClusterPrimaryFeishuHost,
  tryClaimDailyRun,
} from "./cluster-lease.mjs";
import {
  loadOrCreateDeviceIdentity,
  updateDeviceIdentity,
  validateDeviceNameAndAliases,
} from "./device-identity.mjs";
import {
  claimNextInboxTask,
  completeRunningTask,
  createAdaptiveDispatchPoller,
  deletePendingOfflineTask,
  drainDispatchOutbox,
  enqueueDeviceTask,
  enqueuePendingOfflineTask,
  getPendingOfflineTask,
  listPendingOfflineTasks,
  promoteQueuedOfflineTasks,
  recoverStaleRunningTasks,
  renewRunningTaskLease,
  updatePendingOfflineTaskStatus,
  writeDispatchOutbox,
} from "./device-dispatch.mjs";
import { loadLocalDeviceState, patchLocalDeviceState } from "./local-device-store.mjs";
import { createLogger, getWorkspaceDir } from "./log.mjs";
import {
  ensureAttachmentMaterialized,
  listConflictFiles,
  pushDirtyFiles,
  recordSoftDelete,
  resolveConflictFile,
  runBidirectionalSync,
} from "./sync-engine.mjs";
import { getLocalDate, isValidTimezone, setConfiguredTimezone } from "./time.mjs";
import { createSyncBackend } from "./webdav-client.mjs";

const log = createLogger("cluster-runtime");

function buildBackendFingerprint(cfg = {}, secrets = {}) {
  const pass = String(secrets?.nasWebdavPass || cfg?.webdavPass || "");
  const passHash = pass ? crypto.createHash("sha256").update(pass).digest("hex").slice(0, 12) : "";
  return JSON.stringify({
    mode: cfg?.mode || "",
    mountPath: cfg?.mountPath || "",
    webdavUrl: cfg?.webdavUrl || "",
    webdavUser: cfg?.webdavUser || "",
    webdavRemoteDir: cfg?.webdavRemoteDir || "",
    allowSelfSigned: Boolean(cfg?.allowSelfSigned),
    tlsCertFingerprint: cfg?.tlsCertFingerprint || "",
    passHash,
  });
}

/**
 * 创建桌面端 (server) 与后台守护 (feishu-daemon) 共用的多设备协同运行时控制器：
 * - 同机进程互斥受控于 canRunClusterTasksFn（server 在线时由 server 承担；server 退出后由持有写租约的 daemon 接棒）
 * - 25s 设备心跳、90s 唯一飞书主控租约 + 自动接管/失租停桥
 * - 60s 增量双向同步 + 3s 脏文件快速推送
 * - 自适应 NAS 派单收件箱认领与 outbox 中继投递
 */
export function createClusterRuntime({
  getStore,
  getThreads = () => ({}),
  getSecrets = () => ({}),
  reloadSecretsFn = loadSecrets,
  getStoreMgrFn = () => null,
  persistStoreFn = null,
  getWorkspaceDirFn = getWorkspaceDir,
  canRunClusterTasksFn = () => true,
  onBecomeFeishuHost = null,
  onLoseFeishuHost = null,
  pushToFeishuFn = null,
  sendFeishuMessageFn = null,
  onExecuteDispatchTaskFn = null,
  beforeSyncExportFn = null,
  heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
  syncIntervalMs = 60_000,
  dirtyDebounceMs = 3000,
  nowFn = Date.now,
} = {}) {
  let started = false;
  let stopping = false;
  let hbTimer = null;
  let syncTimer = null;
  let dirtyTimer = null;
  let hbInFlightPromise = null;
  let pollInFlightPromise = null;
  let syncBusy = false;
  let wasHoldingFeishuHost = false;
  let lastPersistedHolding = null;
  let cachedBackendKey = "";
  let cachedBackend = null;
  let cachedDeviceIdentity = null;
  let cachedLocalState = null;
  let cachedLease = null;
  let cachedDevices = [];
  let cachedPendingOffline = [];
  let cachedConflicts = [];
  let cachedClusterMismatch = null;
  let lastRecoverMs = 0;

  const pendingDirtyPaths = new Set();

  function isBidirectionalActive() {
    const store = getStore?.();
    const nas = store?.studio?.nasBackup;
    return Boolean(nas?.enabled && nas?.syncMode === "bidirectional");
  }

  async function resolveSecretsSafe() {
    let sec = getSecrets?.() || {};
    if (!sec.feishuAppSecret && !sec.nasWebdavPass && typeof reloadSecretsFn === "function") {
      const loaded = await reloadSecretsFn().catch(() => null);
      if (loaded) sec = loaded;
    }
    return sec;
  }

  async function resolveBackend({ allowBackupFallback = false } = {}) {
    const store = getStore?.();
    const nas = store?.studio?.nasBackup || {};
    if (!nas.enabled) return null;
    if (!allowBackupFallback && nas.syncMode !== "bidirectional") return null;
    if (nas.mode !== "mount" && nas.mode !== "webdav") return null;
    if (nas.mode === "mount" && !String(nas.mountPath || "").trim()) return null;
    if (nas.mode === "webdav" && !String(nas.webdavUrl || "").trim()) return null;

    const sec = await resolveSecretsSafe();
    const fp = buildBackendFingerprint(nas, sec);
    if (cachedBackend && cachedBackendKey === fp) {
      return cachedBackend;
    }
    try {
      const backend = createSyncBackend(nas, sec);
      cachedBackend = backend;
      cachedBackendKey = fp;
      return backend;
    } catch (err) {
      log.warn("初始化 NAS 同步后端失败", { error: err?.message });
      return null;
    }
  }

  async function ensureDeviceAndLocalState() {
    const wsDir = getWorkspaceDirFn();
    cachedDeviceIdentity = await loadOrCreateDeviceIdentity();
    cachedLocalState = await loadLocalDeviceState(wsDir);
    return { wsDir, dev: cachedDeviceIdentity, local: cachedLocalState };
  }

  async function ensureTimezonePinned() {
    if (!isBidirectionalActive()) return;
    const store = getStore?.();
    if (!store?.studio) return;
    if (store.studio.timezone && isValidTimezone(store.studio.timezone)) return;
    try {
      const sysTz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (sysTz && isValidTimezone(sysTz)) {
        store.studio.timezone = sysTz;
        setConfiguredTimezone(sysTz);
        await persistStoreFn?.().catch(() => {});
      }
    } catch {}
  }

  function collectMountedLabels(store) {
    const set = new Set();
    for (const b of store?.bots || []) {
      for (const dir of [...(b?.kbDirs || []), ...(b?.mountedDirs || [])]) {
        const clean = String(dir || "").trim().replace(/[\\/]+$/, "");
        if (!clean) continue;
        const base = clean.split(/[\\/]/).pop() || clean;
        set.add(base);
        if (set.size >= 6) return [...set];
      }
    }
    return [...set];
  }

  async function persistHoldingFlagIfChanged(wsDir, holding) {
    if (lastPersistedHolding === Boolean(holding)) return;
    lastPersistedHolding = Boolean(holding);
    cachedLocalState = await patchLocalDeviceState(wsDir, {
      feishuLocal: { holdingFeishuHost: Boolean(holding) },
    }).catch(() => cachedLocalState);
  }

  async function refreshClusterMetadata(backend, wsDir) {
    try {
      cachedConflicts = await listConflictFiles(wsDir).catch(() => []);
      if (!backend) {
        cachedDevices = [];
        cachedPendingOffline = [];
        cachedLease = null;
        return;
      }
      const [devices, leaseRes, pendingOff] = await Promise.all([
        listClusterDevices(backend, { nowFn, includeRevoked: false }).catch(() => cachedDevices),
        readFeishuHostLease(backend).catch(() => ({ lease: cachedLease })),
        listPendingOfflineTasks(backend, "", { nowFn }).catch(() => cachedPendingOffline),
      ]);
      cachedDevices = devices;
      cachedLease = leaseRes?.lease || null;
      cachedPendingOffline = pendingOff;
    } catch {}
  }

  async function tickHeartbeatAndLease({ forceTakeover = false, setAsPrimary = false, waitIfBusy = false } = {}) {
    if (stopping) return { ok: false, skipped: true, reason: "STOPPING" };
    while (hbInFlightPromise) {
      if (!forceTakeover && !waitIfBusy) return { ok: false, skipped: true, reason: "BUSY" };
      await hbInFlightPromise.catch(() => {});
    }
    if (stopping) return { ok: false, skipped: true, reason: "STOPPING" };
    const run = (async () => {
      if (stopping || !(await Promise.resolve(canRunClusterTasksFn()).catch(() => false))) {
        return { ok: false, skipped: true, reason: stopping ? "STOPPING" : "NOT_ACTIVE_PROCESS" };
      }
      const { wsDir, dev, local } = await ensureDeviceAndLocalState();
      const backend = await resolveBackend();
      if (!backend) {
        if (wasHoldingFeishuHost) {
          wasHoldingFeishuHost = false;
          await persistHoldingFlagIfChanged(wsDir, false);
        }
        return { ok: true, active: false };
      }

      await ensureTimezonePinned();
      const store = getStore?.() || {};
      const sec = await resolveSecretsSafe();
      const feishuRole = String(local?.feishuLocal?.role || "primary");
      const hasFeishuCreds = Boolean(store?.studio?.feishu?.enabled && store?.studio?.feishu?.appId && sec?.feishuAppSecret);

      if (forceTakeover && !hasFeishuCreds) {
        return {
          ok: false,
          error: "MISSING_FEISHU_CREDENTIALS",
          message: "本设备尚未配置飞书 AppId/AppSecret，请先导入加密配对包或在设定页填写飞书密钥后再接管主控。",
        };
      }

      // 若本机无飞书密钥，不得以 primary/standby 身份抢走长连接租约，自动收敛为 worker
      const effectiveRole = hasFeishuCreds ? feishuRole : "worker";
      const allowFailoverTakeover = local?.feishuLocal?.allowFailoverTakeover !== false && effectiveRole !== "worker";

      const leaseRes = await acquireOrRenewFeishuHostLease(backend, {
        deviceId: dev.deviceId,
        deviceName: dev.name,
        role: effectiveRole,
        allowFailoverTakeover,
        forceTakeover,
        setAsPrimary,
        reclaimIfPrimary: effectiveRole === "primary",
        nowFn,
      });
      cachedLease = leaseRes?.lease || cachedLease;

      const latestDev = await loadOrCreateDeviceIdentity().catch(() => dev);
      cachedDeviceIdentity = latestDev;
      const mountedLabels = collectMountedLabels(store);
      await publishDeviceHeartbeat(backend, {
        deviceIdentity: latestDev,
        feishuRole: effectiveRole,
        holdingFeishuHost: Boolean(leaseRes?.holding),
        syncMode: "bidirectional",
        mountedLabels,
        pendingSyncCount: pendingDirtyPaths.size,
        nowFn,
      });

      await persistHoldingFlagIfChanged(wsDir, Boolean(leaseRes?.holding));
      if (leaseRes?.holding) {
        wasHoldingFeishuHost = true;
      }

      if (stopping) {
        return {
          ok: true,
          active: true,
          holdingFeishuHost: Boolean(leaseRes?.holding),
          lease: leaseRes?.lease || null,
          tookOverFrom: leaseRes?.tookOverFrom || null,
        };
      }

      if (wasHoldingFeishuHost && !leaseRes?.holding) {
        wasHoldingFeishuHost = false;
        await onLoseFeishuHost?.({
          reason: leaseRes?.reason || "LEASE_LOST",
          lease: leaseRes?.lease || null,
          deviceIdentity: latestDev,
        });
      } else if (leaseRes?.holding) {
        const becameHost = !wasHoldingFeishuHost || Boolean(leaseRes.newlyAcquired);
        wasHoldingFeishuHost = true;
        if (becameHost) {
          await onBecomeFeishuHost?.({
            lease: leaseRes.lease,
            tookOverFrom: leaseRes.tookOverFrom || null,
            deviceIdentity: latestDev,
          });
          if (leaseRes.tookOverFrom && leaseRes.tookOverFrom.deviceId !== latestDev.deviceId && pushToFeishuFn) {
            const fromName = leaseRes.tookOverFrom.name || leaseRes.tookOverFrom.deviceId;
            await pushToFeishuFn({
              store,
              appSecret: sec?.feishuAppSecret || "",
              title: "飞书主控设备已切换",
              roleName: "📢 多设备主控接管",
              markdown: `原主控「**${fromName}**」离线超时或已让渡控制权，当前已由「**${latestDev.name}**」自动接管飞书长连接与消息派单。`,
            }).catch(() => {});
          }
        }
      }

      await refreshClusterMetadata(backend, wsDir);
      return {
        ok: true,
        active: true,
        holdingFeishuHost: Boolean(leaseRes?.holding),
        lease: leaseRes?.lease || null,
        tookOverFrom: leaseRes?.tookOverFrom || null,
      };
    })();
    hbInFlightPromise = run;
    try {
      return await run;
    } catch (err) {
      log.warn("集群心跳与租约续期异常", { error: err?.message });
      return { ok: false, error: err?.message || "HEARTBEAT_ERROR" };
    } finally {
      if (hbInFlightPromise === run) hbInFlightPromise = null;
    }
  }

  async function syncNow({ forceJoinCluster = false, includeLocalSnapshotExport = true } = {}) {
    if (syncBusy) return { ok: false, error: "SYNC_IN_PROGRESS", message: "同步正在进行中，请稍候" };
    syncBusy = true;
    try {
      const { wsDir, dev, local } = await ensureDeviceAndLocalState();
      const backend = await resolveBackend({ allowBackupFallback: forceJoinCluster });
      if (!backend) {
        return { ok: false, error: "BACKEND_NOT_READY", message: "尚未启用双向 NAS 同步或同步配置不完整" };
      }

      if (includeLocalSnapshotExport && typeof beforeSyncExportFn === "function") {
        await Promise.resolve(beforeSyncExportFn({ workspaceDir: wsDir, deviceIdentity: dev })).catch((err) => {
          log.warn("双向同步前补采本机快照失败，将继续执行整库同步", { error: err?.message });
        });
      }

      await ensureTimezonePinned();
      const store = getStore?.() || {};
      const res = await runBidirectionalSync({
        workspaceDir: wsDir,
        backend,
        deviceIdentity: dev,
        localDeviceState: local,
        storeMgr: getStoreMgrFn?.() || null,
        forceJoinCluster,
        nowFn,
      });

      const nas = store?.studio?.nasBackup;
      if (res.ok) {
        cachedClusterMismatch = null;
        cachedConflicts = Array.isArray(res.conflicts) ? res.conflicts : await listConflictFiles(wsDir).catch(() => []);
        if (nas) {
          nas.lastSyncAt = res.syncedAt;
          nas.lastStatus = res.message;
          nas.lastFilesSynced = res.filesSynced;
          nas.lastError = "";
          await persistStoreFn?.().catch(() => {});
        }
        await refreshClusterMetadata(backend, wsDir);
      } else if (res.error === "CLUSTER_MISMATCH") {
        cachedClusterMismatch = {
          localClusterId: res.localClusterId,
          remoteClusterId: res.remoteClusterId,
          message: res.message,
        };
        if (nas) {
          nas.lastError = res.message;
          await persistStoreFn?.().catch(() => {});
        }
      }
      return res;
    } catch (err) {
      const msg = err?.message || String(err);
      const nas = getStore?.()?.studio?.nasBackup;
      if (nas) {
        nas.lastError = msg;
        await persistStoreFn?.().catch(() => {});
      }
      return { ok: false, error: "SYNC_FAILED", message: msg };
    } finally {
      syncBusy = false;
    }
  }

  async function flushDirtyPaths() {
    if (dirtyTimer !== null) {
      clearTimeout(dirtyTimer);
      dirtyTimer = null;
    }
    if (!pendingDirtyPaths.size) return { ok: true, pushed: 0 };
    if (!(await Promise.resolve(canRunClusterTasksFn()).catch(() => false)) || !isBidirectionalActive()) {
      return { ok: true, skipped: true };
    }
    const paths = [...pendingDirtyPaths];
    pendingDirtyPaths.clear();
    try {
      const { wsDir, dev, local } = await ensureDeviceAndLocalState();
      const backend = await resolveBackend();
      if (!backend) return { ok: false, skipped: true };
      const res = await pushDirtyFiles({
        workspaceDir: wsDir,
        backend,
        relPaths: paths,
        deviceIdentity: dev,
        localDeviceState: local,
        storeMgr: getStoreMgrFn?.() || null,
        nowFn,
      });
      if (!res.ok && res.error === "CLUSTER_MISMATCH") {
        cachedClusterMismatch = res;
      }
      return res;
    } catch (err) {
      log.warn("脏文件快速推送失败，待下轮全量同步补偿", { error: err?.message, count: paths.length });
      return { ok: false, error: err?.message };
    }
  }

  function markDirtyRelPaths(relPaths = []) {
    if (!isBidirectionalActive()) return;
    const arr = Array.isArray(relPaths) ? relPaths : [relPaths];
    let added = false;
    for (const p of arr) {
      const clean = String(p || "").trim();
      if (clean) {
        pendingDirtyPaths.add(clean);
        added = true;
      }
    }
    if (!added) return;
    if (dirtyTimer !== null) clearTimeout(dirtyTimer);
    dirtyTimer = setTimeout(() => {
      void flushDirtyPaths();
    }, dirtyDebounceMs);
    dirtyTimer?.unref?.();
  }

  async function deliverDispatchResult(task, execRes = {}, { selfDevice = null, backend = null } = {}) {
    if (!execRes || execRes.silent || (!execRes.replyText && !execRes.card)) {
      return { delivered: false };
    }
    const wsDir = getWorkspaceDirFn();
    const dev = selfDevice || cachedDeviceIdentity || (await loadOrCreateDeviceIdentity().catch(() => null)) || { deviceId: "", name: "" };
    const be = backend || (await resolveBackend().catch(() => null));
    const store = getStore?.() || {};
    const sec = await resolveSecretsSafe();

    const targetTid = task?.threadId || execRes?.botId || task?.botId;
    if (be) {
      const dirtySet = ["state/store.json"];
      if (targetTid) dirtySet.push(`state/threads/${targetTid}.jsonl`);
      await pushDirtyFiles({
        workspaceDir: wsDir,
        backend: be,
        relPaths: dirtySet,
        deviceIdentity: dev,
        localDeviceState: cachedLocalState,
        storeMgr: getStoreMgrFn?.() || null,
        nowFn,
      }).catch(() => {});
    }

    const targetChat = task?.chatId || store?.studio?.feishu?.defaultChatId || "";
    const appId = store?.studio?.feishu?.appId || "";
    const appSecret = sec?.feishuAppSecret || "";
    let deliveredDirect = false;

    if (targetChat && appId && appSecret && sendFeishuMessageFn) {
      const directRes = await sendFeishuMessageFn({
        chatId: targetChat,
        uuid: task?.taskId || "",
        appId,
        appSecret,
        title: execRes.title || "",
        text: execRes.replyText || "",
        card: execRes.card || null,
        roleName: execRes.roleName || `${dev.name}`,
        headerTemplate: execRes.headerTemplate || "orange",
        footerActions: execRes.footerActions || [],
        sourceDeviceMeta: { deviceName: dev.name, modelId: execRes.modelId || "" },
      }).catch(() => ({ ok: false }));
      deliveredDirect = Boolean(directRes?.ok);
    }

    if (!deliveredDirect && targetChat && be) {
      await writeDispatchOutbox(
        be,
        {
          taskId: task?.taskId || "",
          chatId: targetChat,
          replyToMessageId: task?.replyToMessageId || "",
          title: execRes.title || "",
          roleName: execRes.roleName || `${dev.name}`,
          headerTemplate: execRes.headerTemplate || "orange",
          text: execRes.replyText || "",
          card: execRes.card || null,
          footerActions: execRes.footerActions || [],
          botId: execRes.botId || task?.botId || "",
          deviceId: dev.deviceId,
          deviceName: dev.name,
          modelId: execRes.modelId || "",
        },
        { nowFn }
      );
      return { delivered: true, via: "outbox" };
    }
    return { delivered: deliveredDirect, via: deliveredDirect ? "direct" : "none" };
  }

  async function pollDispatchOnce() {
    if (stopping || !(await Promise.resolve(canRunClusterTasksFn()).catch(() => false))) return { worked: false };
    if (!isBidirectionalActive()) return { worked: false };
    if (pollInFlightPromise) {
      return pollInFlightPromise;
    }

    const run = (async () => {
      const backend = await resolveBackend();
      if (!backend) return { worked: false };

      const { wsDir, dev } = await ensureDeviceAndLocalState();
      let worked = false;
      const now = nowFn();

      if (now - lastRecoverMs >= 60_000) {
        lastRecoverMs = now;
        await recoverStaleRunningTasks(backend, { nowFn }).catch(() => {});
      }

      const prom = await promoteQueuedOfflineTasks(backend, dev.deviceId, { nowFn }).catch(() => ({ promoted: [] }));
      if (prom.promoted?.length) {
        worked = true;
      }

      const claim = await claimNextInboxTask(backend, dev.deviceId, { nowFn }).catch(() => ({ claimed: false }));
      if (claim?.claimed && claim.task) {
        worked = true;
        const task = claim.task;
        const renewTimer = setInterval(() => {
          void renewRunningTaskLease(backend, { taskId: task.taskId, nowFn }).catch(() => {});
        }, 60_000);
        renewTimer?.unref?.();
        try {
          // 先同步一次，确保执行方读到最新上下文
          await syncNow().catch(() => {});
          const execRes = onExecuteDispatchTaskFn
            ? await onExecuteDispatchTaskFn(task, {
                selfDevice: dev,
                backend,
                deliverLaterFn: (lateRes) => deliverDispatchResult(task, lateRes, { selfDevice: dev, backend }),
              })
            : null;

          await deliverDispatchResult(task, execRes, { selfDevice: dev, backend });
        } catch (err) {
          log.warn("执行远程派单任务异常", { taskId: task.taskId, error: err?.message });
          const store = getStore?.() || {};
          const targetChat = task.chatId || store?.studio?.feishu?.defaultChatId || "";
          if (targetChat) {
            await writeDispatchOutbox(
              backend,
              {
                taskId: task.taskId,
                chatId: targetChat,
                title: "跨设备任务执行异常",
                roleName: `⚠️ ${dev.name}`,
                headerTemplate: "red",
                text: `设备「**${dev.name}**」执行任务失败：${err?.message || "未知错误"}`,
                deviceId: dev.deviceId,
                deviceName: dev.name,
              },
              { nowFn }
            ).catch(() => {});
          }
        } finally {
          clearInterval(renewTimer);
          await completeRunningTask(backend, { taskId: task.taskId }).catch(() => {});
        }
      }

      if (wasHoldingFeishuHost && sendFeishuMessageFn) {
        const store = getStore?.() || {};
        const sec = await resolveSecretsSafe();
        const appId = store?.studio?.feishu?.appId || "";
        const appSecret = sec?.feishuAppSecret || "";
        if (appId && appSecret) {
          const outRes = await drainDispatchOutbox(
            backend,
            async (rec) => {
              const sendRes = await sendFeishuMessageFn({
                chatId: rec.chatId,
                uuid: rec.taskId,
                appId,
                appSecret,
                title: rec.title || "",
                text: rec.text || "",
                roleName: rec.roleName || "GeminiBot",
                headerTemplate: rec.headerTemplate || "orange",
                card: rec.card || null,
                footerActions: rec.footerActions || [],
                sourceDeviceMeta: { deviceName: rec.deviceName, modelId: rec.modelId },
              });
              return sendRes?.ok === true;
            },
            { nowFn }
          );
          if (outRes.delivered > 0) worked = true;
        }
      }

      return { worked };
    })();
    pollInFlightPromise = run;
    try {
      return await run;
    } finally {
      if (pollInFlightPromise === run) pollInFlightPromise = null;
    }
  }

  const dispatchPoller = createAdaptiveDispatchPoller({
    pollFn: pollDispatchOnce,
    nowFn,
  });

  function start() {
    if (started) return;
    started = true;
    void tickHeartbeatAndLease().then(async () => {
      if (stopping || !isBidirectionalActive()) return;
      dispatchPoller.start();
      const canRun = await Promise.resolve(canRunClusterTasksFn()).catch(() => false);
      if (canRun && !stopping) {
        void syncNow({ includeLocalSnapshotExport: true }).catch(() => {});
      }
    });

    hbTimer = setInterval(() => {
      void tickHeartbeatAndLease().then(() => {
        if (isBidirectionalActive() && !dispatchPoller.isRunning()) {
          dispatchPoller.start();
        } else if (!isBidirectionalActive() && dispatchPoller.isRunning()) {
          dispatchPoller.stop();
        }
      });
    }, heartbeatIntervalMs);
    hbTimer?.unref?.();

    syncTimer = setInterval(() => {
      if (!isBidirectionalActive()) return;
      void Promise.resolve(canRunClusterTasksFn())
        .then((ok) => (ok ? syncNow() : null))
        .catch(() => {});
    }, syncIntervalMs);
    syncTimer?.unref?.();
  }

  async function stop() {
    stopping = true;
    started = false;
    if (hbTimer !== null) {
      clearInterval(hbTimer);
      hbTimer = null;
    }
    if (syncTimer !== null) {
      clearInterval(syncTimer);
      syncTimer = null;
    }
    if (dirtyTimer !== null) {
      clearTimeout(dirtyTimer);
      dirtyTimer = null;
    }
    dispatchPoller.stop();
    const inflight = [hbInFlightPromise, pollInFlightPromise].filter(Boolean);
    if (inflight.length) {
      await Promise.allSettled(inflight);
    }
    await flushDirtyPaths().catch(() => {});
    if (wasHoldingFeishuHost || lastPersistedHolding) {
      wasHoldingFeishuHost = false;
      const backend = await resolveBackend().catch(() => null);
      const { wsDir, dev } = await ensureDeviceAndLocalState().catch(() => ({ wsDir: getWorkspaceDirFn(), dev: null }));
      await persistHoldingFlagIfChanged(wsDir, false).catch(() => {});
      if (backend && dev?.deviceId) {
        await releaseFeishuHostLease(backend, { deviceId: dev.deviceId, nowFn }).catch(() => {});
      }
    }
    stopping = false;
  }

  async function listDevices() {
    const { wsDir, dev, local } = await ensureDeviceAndLocalState();
    const backend = await resolveBackend();
    await refreshClusterMetadata(backend, wsDir);
    const devices = [...cachedDevices];
    if (!devices.some((d) => d.deviceId === dev.deviceId)) {
      devices.unshift({
        version: 1,
        deviceId: dev.deviceId,
        name: dev.name,
        aliases: dev.aliases || [],
        platform: dev.platform,
        arch: dev.arch,
        hostname: dev.hostname,
        feishuRole: local?.feishuLocal?.role || "primary",
        holdingFeishuHost: wasHoldingFeishuHost,
        syncMode: local?.syncState?.syncMode || "backup",
        online: true,
        isSelf: true,
        lastHeartbeatMs: nowFn(),
      });
    }
    const enriched = devices.map((d) => ({
      ...d,
      isSelf: d.deviceId === dev.deviceId,
      isPrimaryHost: Boolean(cachedLease?.primaryDeviceId === d.deviceId),
      pendingOfflineCount: cachedPendingOffline.filter((t) => t.targetDeviceId === d.deviceId).length,
    }));
    return {
      ok: true,
      selfDeviceId: dev.deviceId,
      deviceIdentity: dev,
      feishuRole: local?.feishuLocal?.role || "primary",
      holdingFeishuHost: wasHoldingFeishuHost,
      lease: cachedLease,
      devices: enriched,
      pendingOfflineCount: cachedPendingOffline.length,
    };
  }

  async function renameDevice({ name, aliases = [] } = {}) {
    const { dev } = await ensureDeviceAndLocalState();
    const store = getStore?.() || {};
    const backend = await resolveBackend();
    const otherDevices = backend
      ? (await listClusterDevices(backend, { nowFn, includeRevoked: false }).catch(() => [])).filter((d) => d.deviceId !== dev.deviceId)
      : [];
    const check = validateDeviceNameAndAliases({
      name,
      aliases,
      bots: store.bots || [],
      otherDevices,
      selfDeviceId: dev.deviceId,
    });
    if (!check.ok) return check;
    const updated = await updateDeviceIdentity(
      { name: check.name, aliases: check.aliases },
      { bots: store.bots || [], otherDevices }
    );
    cachedDeviceIdentity = updated;
    if (backend) {
      await tickHeartbeatAndLease({ waitIfBusy: true }).catch(() => {});
    }
    return { ok: true, deviceIdentity: updated };
  }

  async function setDeviceFeishuRole({ targetDeviceId = "", feishuRole = "standby" } = {}) {
    if (!["primary", "standby", "worker"].includes(feishuRole)) {
      return { ok: false, error: "INVALID_ROLE", message: "非法飞书角色（仅允许 primary / standby / worker）" };
    }
    const { wsDir, dev } = await ensureDeviceAndLocalState();
    const tid = targetDeviceId || dev.deviceId;
    const backend = await resolveBackend();

    if (tid === dev.deviceId) {
      cachedLocalState = await patchLocalDeviceState(wsDir, {
        feishuLocal: { role: feishuRole },
      });
      const store = getStore?.();
      if (store?.studio?.feishu && typeof store.studio.feishu === "object") {
        store.studio.feishu.localRole = feishuRole;
      }
      if (feishuRole === "primary" && backend) {
        await setClusterPrimaryFeishuHost(backend, { primaryDeviceId: dev.deviceId, primaryDeviceName: dev.name, nowFn });
      }
      await tickHeartbeatAndLease({ waitIfBusy: true }).catch(() => {});
      return { ok: true, targetDeviceId: tid, feishuRole, lease: cachedLease };
    }

    if (!backend) {
      return { ok: false, error: "BACKEND_NOT_READY", message: "尚未开启 NAS 双向同步，无法设置远端设备主控" };
    }
    if (feishuRole === "primary") {
      const devices = await listClusterDevices(backend, { nowFn, includeRevoked: false }).catch(() => []);
      const targetDev = devices.find((d) => d.deviceId === tid);
      if (!targetDev || targetDev.feishuRole === "worker") {
        return {
          ok: false,
          error: "TARGET_DEVICE_WORKER_OR_INVALID",
          message: "目标设备当前为纯执行节点（worker，可能尚未配置飞书凭据），无法设为首选飞书主控；请先在该设备导入加密配对包并将角色设为 standby/primary。",
        };
      }
      const res = await setClusterPrimaryFeishuHost(backend, { primaryDeviceId: tid, nowFn });
      await refreshClusterMetadata(backend, wsDir);
      return { ok: res.ok, targetDeviceId: tid, feishuRole, lease: res.lease || cachedLease };
    }
    return { ok: false, error: "REMOTE_ROLE_NOT_SUPPORTED", message: "仅支持将远端设备设为首选飞书主控（primary），standby/worker 需在对应本机修改。" };
  }

  async function takeoverFeishuHost() {
    const { wsDir } = await ensureDeviceAndLocalState();
    const store = getStore?.() || {};
    const sec = await resolveSecretsSafe();
    const hasFeishuCreds = Boolean(store?.studio?.feishu?.enabled && store?.studio?.feishu?.appId && sec?.feishuAppSecret);
    if (!hasFeishuCreds) {
      return {
        ok: false,
        error: "MISSING_FEISHU_CREDENTIALS",
        message: "本设备尚未配置飞书 AppId/AppSecret，请先导入加密配对包或在设定页填写飞书密钥后再接管主控。",
      };
    }
    cachedLocalState = await patchLocalDeviceState(wsDir, { feishuLocal: { role: "primary" } });
    if (store?.studio?.feishu && typeof store.studio.feishu === "object") {
      store.studio.feishu.localRole = "primary";
    }
    return tickHeartbeatAndLease({ forceTakeover: true, setAsPrimary: true, waitIfBusy: true });
  }

  async function revokeDevice(targetDeviceId) {
    const { wsDir, dev } = await ensureDeviceAndLocalState();
    if (!targetDeviceId || targetDeviceId === dev.deviceId) {
      return { ok: false, error: "CANNOT_REVOKE_SELF", message: "不能吊销当前正在使用的设备本身" };
    }
    const backend = await resolveBackend();
    if (!backend) {
      return { ok: false, error: "BACKEND_NOT_READY", message: "尚未开启 NAS 双向同步" };
    }
    const res = await revokeClusterDevice(backend, targetDeviceId, { revokedBy: dev.deviceId, nowFn });
    await refreshClusterMetadata(backend, wsDir);
    return res;
  }

  async function exportPairingBundle({ passphrase }) {
    const store = getStore?.() || {};
    const { local } = await ensureDeviceAndLocalState();
    return exportEncryptedPairingBundle({
      passphrase,
      feishuAppId: store?.studio?.feishu?.appId || "",
      clusterId: store?.studio?.clusterId || "",
      nasTransportHint: local?.nasTransport || store?.studio?.nasBackup || null,
      nowFn,
    });
  }

  async function importPairingBundle({ bundle, passphrase }) {
    const { wsDir } = await ensureDeviceAndLocalState();
    const res = await importEncryptedPairingBundle({ bundle, passphrase, nowFn });
    if (!res.ok) return res;

    const store = getStore?.();
    if (store) {
      store.studio ||= {};
      if (res.feishuAppId) {
        store.studio.feishu ||= {};
        store.studio.feishu.appId = res.feishuAppId;
        if (res.hasFeishuSecret) store.studio.feishu.enabled = true;
      }
      if (res.clusterId && !store.studio.clusterId) {
        store.studio.clusterId = res.clusterId;
      }
      if (res.nasTransportHint) {
        cachedLocalState = await patchLocalDeviceState(wsDir, {
          nasTransport: res.nasTransportHint,
          syncState: { enabled: true, syncMode: "bidirectional" },
        });
        store.studio.nasBackup = {
          ...(store.studio.nasBackup || {}),
          ...res.nasTransportHint,
          enabled: true,
          syncMode: "bidirectional",
        };
      }
      await persistStoreFn?.().catch(() => {});
    }
    return res;
  }

  function getStatus() {
    const store = getStore?.() || {};
    const nas = store?.studio?.nasBackup || {};
    const onlineDevices = cachedDevices.filter((d) => d.online).length;
    return {
      syncMode: nas.syncMode || cachedLocalState?.syncState?.syncMode || "backup",
      bidirectionalActive: isBidirectionalActive(),
      clusterId: store?.studio?.clusterId || "",
      clusterMismatch: cachedClusterMismatch,
      deviceId: cachedDeviceIdentity?.deviceId || "",
      deviceName: cachedDeviceIdentity?.name || "",
      aliases: cachedDeviceIdentity?.aliases || [],
      feishuRole: cachedLocalState?.feishuLocal?.role || "primary",
      holdingFeishuHost: wasHoldingFeishuHost,
      lease: cachedLease,
      onlineDevices: onlineDevices || (cachedDeviceIdentity ? 1 : 0),
      totalDevices: cachedDevices.length || (cachedDeviceIdentity ? 1 : 0),
      conflictsCount: cachedConflicts.length,
      pendingOfflineCount: cachedPendingOffline.length,
      lastSyncAt: nas.lastSyncAt || null,
      lastStatus: nas.lastStatus || "",
      lastError: nas.lastError || "",
      dispatchPollIntervalMs: dispatchPoller.getIntervalMs(),
    };
  }

  return {
    start,
    stop,
    isBidirectionalActive,
    getBackend: () => resolveBackend(),
    getDeviceIdentity: async () => (await ensureDeviceAndLocalState()).dev,
    getLocalDeviceState: async () => (await ensureDeviceAndLocalState()).local,
    getStatus,
    listDevices,
    renameDevice,
    setDeviceFeishuRole,
    takeoverFeishuHost,
    revokeDevice,
    exportPairingBundle,
    importPairingBundle,
    tickHeartbeatAndLease,
    syncNow,
    markDirtyRelPaths,
    flushDirtyPaths,
    pollDispatchOnce,
    triggerDispatchPollNow: () => dispatchPoller.triggerNow(),
    recordSoftDelete: (relPath) =>
      recordSoftDelete({
        workspaceDir: getWorkspaceDirFn(),
        relPath,
        deviceId: cachedDeviceIdentity?.deviceId || "",
      }),
    listConflicts: () => listConflictFiles(getWorkspaceDirFn()),
    resolveConflict: (conflictRelPath, resolution) =>
      resolveConflictFile({ workspaceDir: getWorkspaceDirFn(), conflictRelPath, resolution }),
    materializeAttachment: async (relPath) => {
      const backend = await resolveBackend({ allowBackupFallback: true });
      if (!backend) throw new Error("尚未配置绿联 NAS 同步后端");
      return ensureAttachmentMaterialized({ workspaceDir: getWorkspaceDirFn(), backend, relPath });
    },
    claimClusterRun: async ({ kind, key, date }) => {
      const backend = await resolveBackend();
      if (!backend) return { claimed: true, localOnly: true };
      const { dev } = await ensureDeviceAndLocalState();
      return tryClaimDailyRun(backend, { kind, key, date, deviceId: dev.deviceId, nowFn });
    },
    completeClusterRun: async ({ kind, key, date, status, error }) => {
      const backend = await resolveBackend();
      if (!backend) return;
      const { dev } = await ensureDeviceAndLocalState();
      return completeDailyRun(backend, { kind, key, date, deviceId: dev.deviceId, status, error, nowFn });
    },
    getRemoteJobLock: async (threadId) => {
      const backend = await resolveBackend();
      if (!backend) return null;
      const { dev } = await ensureDeviceAndLocalState();
      return getRemoteJobLock(backend, threadId, { myDeviceId: dev.deviceId, nowFn });
    },
    acquireRemoteJobLock: async ({ threadId, botName = "" }) => {
      const backend = await resolveBackend();
      if (!backend) return { acquired: false };
      const { dev } = await ensureDeviceAndLocalState();
      return acquireRemoteJobLock(backend, {
        threadId,
        deviceId: dev.deviceId,
        deviceName: dev.name,
        botName,
        nowFn,
      });
    },
    renewRemoteJobLock: async (threadId) => {
      const backend = await resolveBackend();
      if (!backend) return { ok: false };
      const { dev } = await ensureDeviceAndLocalState();
      return renewRemoteJobLock(backend, {
        threadId,
        deviceId: dev.deviceId,
        nowFn,
      });
    },
    releaseRemoteJobLock: async (threadId) => {
      const backend = await resolveBackend();
      if (!backend) return;
      const { dev } = await ensureDeviceAndLocalState();
      return releaseRemoteJobLock(backend, { threadId, deviceId: dev.deviceId });
    },
    deliverDispatchResult,
    dispatchOps: {
      enqueueDeviceTask: (task) => resolveBackend().then((be) => enqueueDeviceTask(be, task, { nowFn })),
      enqueuePendingOfflineTask: (task) => resolveBackend().then((be) => enqueuePendingOfflineTask(be, task, { nowFn })),
      getPendingOfflineTask: (targetDeviceId, taskId) =>
        resolveBackend().then((be) => getPendingOfflineTask(be, targetDeviceId, taskId)),
      updatePendingOfflineTaskStatus: (targetDeviceId, taskId, status, extra, opts = {}) =>
        resolveBackend().then((be) =>
          updatePendingOfflineTaskStatus(be, targetDeviceId, taskId, status, extra, { ...opts, nowFn })
        ),
      deletePendingOfflineTask: (targetDeviceId, taskId) =>
        resolveBackend().then((be) => deletePendingOfflineTask(be, targetDeviceId, taskId)),
    },
    isHoldingFeishuHost: () => wasHoldingFeishuHost,
  };
}
