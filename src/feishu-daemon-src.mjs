import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  checkAndRunNightlyAiWorkReview,
  exportLocalAiWorkSnapshot,
  normalizeAiWorkReviewConfig,
} from "./ai-work-review-store.mjs";
import { getBridgeConfigPath, loadBridgeConfig, saveBridgeConfig } from "./bridge-config-store.mjs";
import { checkAndPushDecisionReminders } from "./decision-store.mjs";
import { getWorkspaceDir, saveAttachment } from "./drawer-store.mjs";
import { createClusterRuntime } from "./lib/cluster-runtime.mjs";
import { closeAllIndexDbs } from "./lib/index-db.mjs";
import {
  applyLocalDeviceOverlay,
  extractLocalFieldsFromStore,
  loadLocalDeviceState,
  sanitizeStoreForSync,
  saveLocalDeviceState,
} from "./lib/local-device-store.mjs";
import { runAgyStream } from "./runner.mjs";
import { setConfiguredTimezone, getLocalNow } from "./lib/time.mjs";
import {
  DEFAULT_FEISHU_CONFIG,
  dispatchFeishuMessage,
  getFeishuStatus,
  handleFeishuCardAction,
  handleFeishuMenuEvent,
  pushToFeishu,
  sendFeishuMessage,
  startFeishuBridge,
  stopFeishuBridge,
  writeDaemonHeartbeat,
} from "./feishu-bridge.mjs";
import {
  checkAndPushMorningBrief,
  createDaemonStateController,
  reconcileDaemonWriterLease,
  resolveDaemonFeishuHostAllowed,
  routeDaemonEvent,
} from "./lib/daemon-controller.mjs";
import { createLogger, installProcessErrorHandlers } from "./lib/log.mjs";
import { atomicWriteJson, CorruptFileError, readJsonStrict, rotateBackups, withFileLock } from "./lib/storage.mjs";
import {
  acquireWriterLease,
  isServerOnline,
  releaseWriterLease,
  renewWriterLease,
} from "./lib/writer-lease.mjs";
import { DEFAULT_NAS_CONFIG, syncToNas } from "./nas-sync.mjs";
import { loadSecrets } from "./secrets-store.mjs";
import { loadAllThreads, readThread, saveThread } from "./thread-store.mjs";

installProcessErrorHandlers("feishu-daemon");
const log = createLogger("feishu-daemon");

const getStorePath = () => path.join(getWorkspaceDir(), "state/store.json");

let store = { version: 6, storageMode: "v6_jsonl", studio: {}, bots: [], groups: [], sections: [] };
let threads = {};
let secrets = { feishuAppSecret: "", nasWebdavPass: "" };
const activeJobs = new Map();
let writeChain = Promise.resolve();
let lastConnectedBridgeFingerprint = "";
let lastSyncedFeishu = null;
let lastSyncedNas = null;
let lastSyncedAiWork = null;
let holdingWriterLease = false;
let localDeviceState = null;
const briefState = { lastBriefDate: null };
const daemonStartupNow = getLocalNow();
let lastDaemonAiSnapshotMs = 0;

function computeBridgeConnectFingerprint(feishuCfg = {}, appSecret = "") {
  const secretHash = appSecret
    ? crypto.createHash("sha256").update(String(appSecret)).digest("hex")
    : "";
  return JSON.stringify({
    enabled: Boolean(feishuCfg?.enabled),
    appId: String(feishuCfg?.appId || "").trim(),
    secretHash,
  });
}

function recordSyncedBaseline() {
  setConfiguredTimezone(store.studio?.timezone);
  lastSyncedFeishu = structuredClone(store.studio?.feishu || { ...DEFAULT_FEISHU_CONFIG });
  lastSyncedNas = structuredClone(store.studio?.nasBackup || { ...DEFAULT_NAS_CONFIG });
  lastSyncedAiWork = structuredClone(normalizeAiWorkReviewConfig(store.studio?.aiWorkReview || {}));
}

function applyBridgeOverlay(targetStore, bridgeCfg) {
  targetStore.studio ||= {};
  targetStore.studio.feishu = {
    ...DEFAULT_FEISHU_CONFIG,
    ...(targetStore.studio.feishu || {}),
    ...(bridgeCfg?.feishu || {}),
  };
  delete targetStore.studio.feishu.appSecret;
  targetStore.studio.nasBackup = {
    ...DEFAULT_NAS_CONFIG,
    ...(targetStore.studio.nasBackup || {}),
    ...(bridgeCfg?.nasBackup || {}),
  };
  delete targetStore.studio.nasBackup.webdavPass;
  if (localDeviceState) {
    applyLocalDeviceOverlay(targetStore, localDeviceState);
  }
}

const daemonCtrl = createDaemonStateController({
  getWorkspaceDirFn: getWorkspaceDir,
  getBridgeConfigPathFn: getBridgeConfigPath,
  loadBridgeConfigFn: loadBridgeConfig,
  loadSecretsFn: loadSecrets,
  loadAllThreadsFn: loadAllThreads,
  applyOverlayFn: applyBridgeOverlay,
  defaultFeishuConfig: DEFAULT_FEISHU_CONFIG,
  defaultNasConfig: DEFAULT_NAS_CONFIG,
});

async function reloadState({ reloadThreads = true } = {}) {
  const wsDir = getWorkspaceDir();
  localDeviceState = await loadLocalDeviceState(wsDir).catch(() => localDeviceState);
  const res = await daemonCtrl.reloadState({
    store,
    reloadThreads,
    onThreads: (t) => {
      threads = t;
    },
    onSecrets: (s) => {
      secrets = s;
    },
    onBaseline: recordSyncedBaseline,
  });
  if (res?.ok && !res.recoveryMode) {
    localDeviceState = extractLocalFieldsFromStore(store, localDeviceState);
    await saveLocalDeviceState(wsDir, localDeviceState).catch(() => {});
  }
  return res;
}

async function syncBridgeConfigIfChanged() {
  localDeviceState = await loadLocalDeviceState(getWorkspaceDir()).catch(() => localDeviceState);
  return daemonCtrl.syncBridgeIfChanged({
    store,
    onSecrets: (s) => {
      secrets = s;
    },
    onBaseline: recordSyncedBaseline,
  });
}

function mergeLocalFieldDiffs(diskBase, localCur, baseline, allowedKeys) {
  const merged = { ...diskBase };
  for (const k of allowedKeys) {
    const localVal = localCur?.[k];
    const baseVal = baseline?.[k];
    if (localVal !== undefined && JSON.stringify(localVal) !== JSON.stringify(baseVal)) {
      merged[k] = localVal;
    }
  }
  return merged;
}

function persistStore() {
  if (daemonCtrl.isRecoveryMode()) {
    return Promise.reject(new Error("RECOVERY_MODE_READONLY"));
  }
  const op = async () => {
    if (daemonCtrl.isRecoveryMode()) {
      throw new Error("RECOVERY_MODE_READONLY");
    }
    const storePath = getStorePath();
    const bridgePath = getBridgeConfigPath();
    const wsDir = getWorkspaceDir();

    const srv = await isServerOnline({ workspaceDir: wsDir });
    const allowWriteStore = !srv.online && holdingWriterLease;

    await withFileLock(storePath, async () => {
      const [diskBridge, disk] = await Promise.all([
        loadBridgeConfig(),
        readJsonStrict(storePath, { fallback: () => null }),
      ]);

      const diskFeishuBase = {
        ...DEFAULT_FEISHU_CONFIG,
        ...(disk?.studio?.feishu || {}),
        ...(diskBridge?.feishu || {}),
      };
      const diskNasBase = {
        ...DEFAULT_NAS_CONFIG,
        ...(disk?.studio?.nasBackup || {}),
        ...(diskBridge?.nasBackup || {}),
      };

      const mergedFeishu = mergeLocalFieldDiffs(
        diskFeishuBase,
        store.studio?.feishu,
        lastSyncedFeishu,
        ["ownerOpenIds", "defaultChatId", "activeBotId", "lastError"]
      );
      const mergedNas = mergeLocalFieldDiffs(
        diskNasBase,
        store.studio?.nasBackup,
        lastSyncedNas,
        ["lastSyncAt", "lastStatus", "lastFilesSynced", "lastError"]
      );
      delete mergedFeishu.appSecret;
      delete mergedNas.webdavPass;

      await saveBridgeConfig({
        feishu: mergedFeishu,
        nasBackup: mergedNas,
      });
      const bst = await fs.stat(bridgePath).catch(() => null);
      daemonCtrl.updateBridgeStat(bst);

      if (!allowWriteStore) {
        recordSyncedBaseline();
        return;
      }

      const mergedBots = Array.isArray(disk?.bots)
        ? disk.bots.map((db) => {
            const local = (store.bots || []).find((b) => b.id === db.id);
            if (local && Number(local.updatedAt || 0) >= Number(db.updatedAt || 0)) return local;
            return {
              ...db,
              ...(local?.agySessionId ? { agySessionId: local.agySessionId } : {}),
              ...(local?.kbDirs ? { kbDirs: local.kbDirs } : {}),
              ...(local?.mountedDirs ? { mountedDirs: local.mountedDirs } : {}),
            };
          })
        : store.bots || [];

      const mergedAiWork = mergeLocalFieldDiffs(
        normalizeAiWorkReviewConfig(disk?.studio?.aiWorkReview || {}),
        store.studio?.aiWorkReview,
        lastSyncedAiWork,
        ["lastAutoRunDate", "lastAutoStatus", "lastAutoError"]
      );
      const nextStudio = {
        ...(disk?.studio || {}),
        feishu: mergedFeishu,
        nasBackup: mergedNas,
        aiWorkReview: mergedAiWork,
      };
      store.studio = nextStudio;
      recordSyncedBaseline();

      if (fsSync.existsSync(storePath)) {
        await rotateBackups(storePath, 3);
      }

      const clean = {
        version: 6,
        storageMode: "v6_jsonl",
        studio: nextStudio,
        bots: mergedBots,
        groups: disk?.groups || store.groups || [],
        sections: disk?.sections || store.sections || [],
        ...(disk?.deletedEntities ? { deletedEntities: disk.deletedEntities } : {}),
      };
      localDeviceState = extractLocalFieldsFromStore(clean, localDeviceState);
      await saveLocalDeviceState(wsDir, localDeviceState).catch(() => {});
      const diskPayload =
        nextStudio?.nasBackup?.syncMode === "bidirectional"
          ? sanitizeStoreForSync(clean, { stripMachineOnly: true })
          : clean;
      await atomicWriteJson(storePath, diskPayload);
      const st = await fs.stat(storePath).catch(() => null);
      daemonCtrl.updateStoreStat(st);
    });
  };
  const run = writeChain.then(op, op);
  writeChain = run.catch(() => {});
  return run;
}

const persistThread = (tid) =>
  saveThread(tid, threads[tid] || []).then((res) => {
    clusterRuntime?.markDirtyRelPaths?.(["state/store.json", `state/threads/${tid}.jsonl`]);
    return res;
  });

const daemonStoreMgrAdapter = {
  getStore: () => store,
  persistStore: () => persistStore(),
  getLocalDeviceState: () => localDeviceState,
  setLocalDeviceState: (next) => {
    localDeviceState = next;
  },
  reloadAfterSync: async ({ reloadThreads = true } = {}) => {
    await reloadState({ reloadThreads });
    return { ok: true };
  },
};

const clusterRuntime = createClusterRuntime({
  getStore: () => store,
  getThreads: () => threads,
  getSecrets: () => secrets,
  reloadSecretsFn: async () => {
    secrets = await loadSecrets();
    return secrets;
  },
  getStoreMgrFn: () => daemonStoreMgrAdapter,
  persistStoreFn: persistStore,
  getWorkspaceDirFn: getWorkspaceDir,
  canRunClusterTasksFn: async () => {
    if (daemonCtrl.isRecoveryMode()) return false;
    const srv = await isServerOnline({ workspaceDir: getWorkspaceDir() });
    return !srv.online && holdingWriterLease;
  },
  onBecomeFeishuHost: async () => {
    await bootBridge();
  },
  onLoseFeishuHost: async () => {
    stopFeishuBridge();
  },
  pushToFeishuFn: pushToFeishu,
  sendFeishuMessageFn: sendFeishuMessage,
  onExecuteDispatchTaskFn: async (task, { selfDevice, deliverLaterFn }) => {
    if (daemonCtrl.isRecoveryMode()) return { silent: true };
    if (!(await ensureLeaseBeforeLocalWrite())) return { silent: true };
    await reloadState();
    let settled = false;
    let captured = null;
    const activeBots = (store.bots || []).filter((b) => !b.archived);
    const targetBot = task.botId
      ? activeBots.find((b) => b.id === task.botId)
      : task.botName
      ? activeBots.find((b) => b.name === task.botName)
      : null;
    const wsDir = getWorkspaceDir();
    const rawAttachments = Array.isArray(task.attachments) ? task.attachments : [];
    for (const att of rawAttachments) {
      if (att?.relPath && !fsSync.existsSync(path.join(wsDir, att.relPath))) {
        await clusterRuntime.materializeAttachment(att.relPath).catch(() => {});
      }
    }
    const toExecResult = (opts) => ({
      replyText: opts.text || "",
      card: opts.card || null,
      modelId: opts.modelId || "",
      botId: opts.botId || targetBot?.id || "",
      roleName: opts.roleName || `${selfDevice?.name || "GeminiBot"}`,
      headerTemplate: opts.headerTemplate || "orange",
      footerActions: opts.footerActions || [],
      title: opts.title || "",
    });
    const dispatchText = targetBot ? `@${targetBot.name} ${task.prompt}` : task.prompt;
    await dispatchFeishuMessage({
      store,
      threads,
      persistStore,
      persistThread,
      activeJobs,
      getViewingThreadId: () => null,
      chatId: task.chatId || store.studio?.feishu?.defaultChatId || "",
      senderOpenId: task.senderOpenId || "",
      text: dispatchText,
      attachments: rawAttachments,
      loadSecretsFn: loadSecrets,
      secrets,
      clusterRuntime: null,
      sourceDeviceOverride: { deviceId: selfDevice?.deviceId || "", deviceName: selfDevice?.name || "" },
      replyFn: async (opts) => {
        if (!settled && !captured) {
          captured = opts;
        } else if (settled && deliverLaterFn) {
          await deliverLaterFn(toExecResult(opts)).catch(() => {});
        }
      },
    });
    settled = true;
    if (!captured) return { silent: true };
    return toExecResult(captured);
  },
});

async function ensureLeaseBeforeLocalWrite() {
  const res = await acquireWriterLease({
    owner: "daemon",
    pid: process.pid,
    workspaceDir: getWorkspaceDir(),
  });
  holdingWriterLease = res.ok;
  return res.ok;
}

async function checkDaemonFeishuHostAllowed() {
  const wsDir = getWorkspaceDir();
  const isBidi = Boolean(store.studio?.nasBackup?.enabled && store.studio?.nasBackup?.syncMode === "bidirectional");
  if (!isBidi) return true;
  const srv = await isServerOnline({ workspaceDir: wsDir });
  return resolveDaemonFeishuHostAllowed({
    workspaceDir: wsDir,
    isBidirectional: true,
    serverOnline: Boolean(srv?.online),
    isClusterHoldingHostFn: () => clusterRuntime.isHoldingFeishuHost(),
    loadLocalDeviceStateFn: loadLocalDeviceState,
  });
}

async function bootBridge() {
  await reloadState();
  lastConnectedBridgeFingerprint = computeBridgeConnectFingerprint(store.studio?.feishu, secrets.feishuAppSecret);
  const localHostAllowed = await checkDaemonFeishuHostAllowed();
  if (localHostAllowed && store.studio?.feishu?.enabled && store.studio?.feishu?.appId && secrets.feishuAppSecret) {
    await startFeishuBridge({
      store,
      appSecret: secrets.feishuAppSecret,
      persistStore,
      saveAttachmentFn: saveAttachment,
      syncBeforeAuthFn: syncBridgeConfigIfChanged,
      clusterRuntime,
      isHostAuthorizedFn: checkDaemonFeishuHostAllowed,
      onIncomingMessage: async (msg) => {
        if (daemonCtrl.isRecoveryMode()) {
          const reply =
            msg.replyFn ||
            ((opts) =>
              sendFeishuMessage({
                chatId: msg.chatId || store.studio?.feishu?.defaultChatId || "",
                openId: msg.openId || msg.senderOpenId || msg.senderId || "",
                appId: store.studio?.feishu?.appId || "",
                appSecret: secrets.feishuAppSecret || "",
                ...opts,
              }));
          await reply({
            roleName: "系统恢复保护",
            headerTemplate: "red",
            text: "⚠️ 桌面端主数据文件损坏，当前处于只读恢复模式（已保护历史数据），暂不支持处理对话写入；请先在桌面端系统体检弹窗中从备份恢复。",
          }).catch(() => {});
          return;
        }
        const { replyFn: _dropFn, ...serializable } = msg;
        await routeDaemonEvent({
          eventPayload: { kind: "message", ...serializable },
          workspaceDir: getWorkspaceDir(),
          onLocalExecute: async () => {
            holdingWriterLease = true;
            await reloadState();
            await dispatchFeishuMessage({
              store,
              threads,
              persistStore,
              persistThread,
              activeJobs,
              getViewingThreadId: () => null,
              clusterRuntime,
              loadSecretsFn: loadSecrets,
              secrets,
              ...msg,
              replyFn:
                msg.replyFn ||
                ((opts) =>
                  sendFeishuMessage({
                    chatId: msg.chatId || store.studio?.feishu?.defaultChatId,
                    appId: store.studio?.feishu?.appId,
                    appSecret: secrets.feishuAppSecret,
                    ...opts,
                  })),
            });
          },
        });
      },
      onCardAction: async ({ val, chatId, openId, chatType }) => {
        if (daemonCtrl.isRecoveryMode()) {
          return { toast: { type: "error", content: "桌面端当前处于只读恢复模式，请先恢复备份" } };
        }
        const routed = await routeDaemonEvent({
          eventPayload: { kind: "card_action", val, chatId, openId, chatType },
          workspaceDir: getWorkspaceDir(),
          onLocalExecute: async () => {
            holdingWriterLease = true;
            await reloadState();
            return handleFeishuCardAction({
              val,
              chatId,
              openId,
              chatType,
              store,
              threads,
              persistStore,
              persistThread,
              activeJobs,
              getViewingThreadId: () => null,
              clusterRuntime,
              isHostAuthorizedFn: checkDaemonFeishuHostAllowed,
              loadSecretsFn: loadSecrets,
              secrets,
            });
          },
        });
        if (routed.routed === "inbox") {
          return { toast: { type: "info", content: "已转交工作台主进程处理…" } };
        }
        return routed.result;
      },
      onBotMenu: async ({ eventKey, chatId, openId }) => {
        if (daemonCtrl.isRecoveryMode()) {
          await sendFeishuMessage({
            chatId: chatId || store.studio?.feishu?.defaultChatId || "",
            openId,
            appId: store.studio?.feishu?.appId || "",
            appSecret: secrets.feishuAppSecret || "",
            roleName: "系统恢复保护",
            headerTemplate: "red",
            text: "⚠️ 桌面端主数据文件损坏，当前处于只读恢复模式，请先在桌面端恢复备份。",
          }).catch(() => {});
          return;
        }
        await routeDaemonEvent({
          eventPayload: { kind: "bot_menu", eventKey, chatId, openId },
          workspaceDir: getWorkspaceDir(),
          onLocalExecute: async () => {
            holdingWriterLease = true;
            await reloadState();
            return handleFeishuMenuEvent({
              eventKey,
              chatId,
              openId,
              store,
              threads,
              persistStore,
              clusterRuntime,
              isHostAuthorizedFn: checkDaemonFeishuHostAllowed,
              loadSecretsFn: loadSecrets,
              secrets,
            });
          },
        });
      },
    });
  } else {
    stopFeishuBridge();
  }
  await writeDaemonHeartbeat();
}

await reloadState().catch(() => {});
if (!daemonCtrl.isRecoveryMode()) {
  const initWs = getWorkspaceDir();
  const initSrv = await isServerOnline({ workspaceDir: initWs }).catch(() => ({ online: false }));
  const initLease = await reconcileDaemonWriterLease({
    workspaceDir: initWs,
    recoveryMode: false,
    serverOnline: Boolean(initSrv?.online),
    holdingWriterLease,
    acquireFn: ({ workspaceDir }) => acquireWriterLease({ owner: "daemon", pid: process.pid, workspaceDir }),
    renewFn: ({ workspaceDir }) => renewWriterLease({ owner: "daemon", pid: process.pid, workspaceDir }),
    releaseFn: ({ workspaceDir }) => releaseWriterLease({ owner: "daemon", pid: process.pid, workspaceDir }),
  });
  holdingWriterLease = initLease.holdingWriterLease;
  if (holdingWriterLease && store.studio?.nasBackup?.enabled && store.studio?.nasBackup?.syncMode === "bidirectional") {
    await clusterRuntime.tickHeartbeatAndLease({ waitIfBusy: true }).catch(() => {});
  }
}

await bootBridge().catch((err) => {
  log.error("Feishu daemon 初始化异常，进入待恢复守护态", { error: err });
});
clusterRuntime.start();
log.info("Feishu daemon 启动完成", { recoveryMode: daemonCtrl.isRecoveryMode() });

// 15 秒心跳：同步配置、根据 server 在线状态管理写入租约并写入守护进程心跳
setInterval(async () => {
  try {
    const wsDir = getWorkspaceDir();
    const srv = await isServerOnline({ workspaceDir: wsDir });
    const leaseStep = await reconcileDaemonWriterLease({
      workspaceDir: wsDir,
      recoveryMode: daemonCtrl.isRecoveryMode(),
      serverOnline: Boolean(srv?.online),
      holdingWriterLease,
      acquireFn: ({ workspaceDir }) => acquireWriterLease({ owner: "daemon", pid: process.pid, workspaceDir }),
      renewFn: ({ workspaceDir }) => renewWriterLease({ owner: "daemon", pid: process.pid, workspaceDir }),
      releaseFn: ({ workspaceDir }) => releaseWriterLease({ owner: "daemon", pid: process.pid, workspaceDir }),
    });
    holdingWriterLease = leaseStep.holdingWriterLease;
    if (leaseStep.action === "acquired" && store.studio?.nasBackup?.enabled && store.studio?.nasBackup?.syncMode === "bidirectional") {
      await clusterRuntime.tickHeartbeatAndLease({ waitIfBusy: true }).catch(() => {});
      clusterRuntime.triggerDispatchPollNow?.();
    }

    await syncBridgeConfigIfChanged();
    const nextFp = computeBridgeConnectFingerprint(store.studio?.feishu, secrets.feishuAppSecret);
    if (nextFp !== lastConnectedBridgeFingerprint) {
      await bootBridge();
      return;
    }
    if (store.studio?.nasBackup?.enabled && store.studio?.nasBackup?.syncMode === "bidirectional") {
      const localHostAllowed = await checkDaemonFeishuHostAllowed();
      const feishuConnected = getFeishuStatus(store.studio?.feishu, { ignoreDaemon: true }).state === "connected";
      if (!localHostAllowed && feishuConnected) {
        stopFeishuBridge();
      } else if (localHostAllowed && !feishuConnected && store.studio?.feishu?.enabled && secrets.feishuAppSecret) {
        await bootBridge();
        return;
      }
    }
    localDeviceState = await loadLocalDeviceState(wsDir).catch(() => localDeviceState);
    await daemonCtrl.pollChanges({
      store,
      onThreads: (t) => {
        threads = t;
      },
      onSecrets: (s) => {
        secrets = s;
      },
      onBaseline: recordSyncedBaseline,
      onRecovered: () => bootBridge(),
    });
    await writeDaemonHeartbeat();
  } catch (err) {
    if (err instanceof CorruptFileError) {
      log.error("Daemon 检测到文件损坏，跳过刷新以防覆盖", { error: err });
    } else {
      log.warn("Daemon 监控状态刷新异常", { error: err });
    }
  }
}, 15_000);

// Lightweight NAS mirror auto-sync when server is offline and daemon acquires writer lease
let lastNasCheckMs = 0;
setInterval(async () => {
  try {
    if (daemonCtrl.isRecoveryMode()) return;
    const wsDir = getWorkspaceDir();
    const srv = await isServerOnline({ workspaceDir: wsDir });
    if (srv.online) return;

    const cfg = store.studio?.nasBackup;
    if (!cfg?.enabled || cfg.syncMode === "bidirectional" || !cfg.schedule || cfg.schedule === "manual") return;
    const intervalMs = cfg.schedule === "6h" ? 6 * 3600_000 : 24 * 3600_000;
    if (Date.now() - lastNasCheckMs < Math.min(intervalMs, 30 * 60_000)) return;
    if (!(await ensureLeaseBeforeLocalWrite())) return;

    lastNasCheckMs = Date.now();
    secrets = await loadSecrets();
    const res = await syncToNas({ ...cfg, webdavPass: secrets.nasWebdavPass || cfg.webdavPass || "" });
    cfg.lastSyncAt = res.syncedAt;
    cfg.lastStatus = res.message;
    cfg.lastFilesSynced = res.filesSynced;
    cfg.lastError = "";
    await persistStore();
  } catch (e) {
    log.error("Daemon NAS 自动镜像同步失败", { error: e });
    if (store.studio?.nasBackup) {
      store.studio.nasBackup.lastError = e.message;
      await persistStore().catch(() => {});
    }
  }
}, 60_000).unref();

setInterval(async () => {
  try {
    if (daemonCtrl.isRecoveryMode()) return;
    const wsDir = getWorkspaceDir();
    const srv = await isServerOnline({ workspaceDir: wsDir });
    if (srv.online) return;
    await reloadState({ reloadThreads: false });
    if (daemonCtrl.isRecoveryMode()) return;
    if (!clusterRuntime.isBidirectionalActive() || clusterRuntime.isHoldingFeishuHost()) {
      await checkAndPushMorningBrief({
        store,
        threads,
        readThreadFn: readThread,
        pushToFeishuFn: pushToFeishu,
        persistStoreFn: async () => {
          if (await ensureLeaseBeforeLocalWrite()) {
            await persistStore();
          }
        },
        state: briefState,
        secrets,
      });
    }
    if (store.studio?.feishu?.enabled && !store.studio?.vacationMode && (await ensureLeaseBeforeLocalWrite())) {
      if (!clusterRuntime.isBidirectionalActive() || clusterRuntime.isHoldingFeishuHost()) {
        await checkAndPushDecisionReminders({
          store,
          secrets,
          pushToFeishuFn: pushToFeishu,
          claimClusterRunFn: (p) => clusterRuntime.claimClusterRun(p),
          completeClusterRunFn: (p) => clusterRuntime.completeClusterRun(p),
        });
      }
    }
    if (await ensureLeaseBeforeLocalWrite()) {
      const nowMs = Date.now();
      if (store.studio?.aiWorkReview?.enabled !== false && nowMs - lastDaemonAiSnapshotMs >= 15 * 60_000) {
        lastDaemonAiSnapshotMs = nowMs;
        const devIdent = await clusterRuntime.getDeviceIdentity().catch(() => null);
        const exp = await exportLocalAiWorkSnapshot({ store, deviceIdentity: devIdent }).catch(() => null);
        if (exp?.changed && exp?.relPath) clusterRuntime.markDirtyRelPaths(exp.relPath);
      }
      const isNightlyAuth =
        !clusterRuntime.isBidirectionalActive() ||
        clusterRuntime.isHoldingFeishuHost() ||
        !store.studio?.feishu?.enabled;
      if (!store.studio?.vacationMode && isNightlyAuth) {
        const devIdent = await clusterRuntime.getDeviceIdentity().catch(() => null);
        const nightRes = await checkAndRunNightlyAiWorkReview({
          store,
          secrets,
          pushToFeishuFn: pushToFeishu,
          claimClusterRunFn: (p) => clusterRuntime.claimClusterRun(p),
          completeClusterRunFn: (p) => clusterRuntime.completeClusterRun(p),
          startupDate: daemonStartupNow.date,
          startupHhmm: daemonStartupNow.hhmm,
          nowMs,
          runAgyStreamFn: runAgyStream,
          persistStoreFn: persistStore,
          deviceIdentity: devIdent,
        }).catch(() => null);
        if (nightRes?.relPath) {
          clusterRuntime.markDirtyRelPaths([
            nightRes.relPath,
            ...(nightRes.exportedSnapshotRelPath ? [nightRes.exportedSnapshotRelPath] : []),
            "state/store.json",
          ]);
        }
      }
    }
  } catch (err) {
    log.warn("Daemon 早报检查推送异常", { error: err });
  }
}, 120_000).unref();

const shutdown = async () => {
  log.info("Feishu daemon 收到退出信号，正在停止");
  try {
    await clusterRuntime.stop();
  } catch {}
  stopFeishuBridge();
  try {
    closeAllIndexDbs();
  } catch {}
  await releaseWriterLease({
    owner: "daemon",
    pid: process.pid,
    workspaceDir: getWorkspaceDir(),
  }).catch(() => {});
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
