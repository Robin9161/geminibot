import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { BRIDGE_CONFIG_PATH, loadBridgeConfig, saveBridgeConfig } from "./bridge-config-store.mjs";
import { saveAttachment, getBeijingDate, WORKSPACE_DIR } from "./drawer-store.mjs";
import {
  DEFAULT_FEISHU_CONFIG,
  dispatchFeishuMessage,
  handleFeishuCardAction,
  handleFeishuMenuEvent,
  pushToFeishu,
  startFeishuBridge,
  stopFeishuBridge,
  writeDaemonHeartbeat,
} from "./feishu-bridge.mjs";
import { DEFAULT_NAS_CONFIG, syncToNas } from "./nas-sync.mjs";
import { createLogger, installProcessErrorHandlers } from "./lib/log.mjs";
import { loadSecrets } from "./secrets-store.mjs";
import { loadAllThreads, saveThread } from "./thread-store.mjs";

installProcessErrorHandlers("feishu-daemon");
const log = createLogger("feishu-daemon");

const STORE_PATH = path.join(WORKSPACE_DIR, "state/store.json");
let store = { version: 5, storageMode: "split_threads", studio: {}, bots: [], groups: [], sections: [] };
let threads = {};
let secrets = { feishuAppSecret: "", nasWebdavPass: "" };
const activeJobs = new Map();
let writeChain = Promise.resolve();
let lastStoreMtime = 0;
let lastStoreSize = 0;
let lastBridgeConfigMtime = 0;
let lastBridgeConfigSize = 0;
let lastConnectedBridgeFingerprint = "";
let lastSyncedFeishu = null;
let lastSyncedNas = null;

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
  lastSyncedFeishu = structuredClone(store.studio?.feishu || { ...DEFAULT_FEISHU_CONFIG });
  lastSyncedNas = structuredClone(store.studio?.nasBackup || { ...DEFAULT_NAS_CONFIG });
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
}

async function reloadState({ reloadThreads = true } = {}) {
  const [st, bst, rawStr, bridgeCfg, loadedSecrets] = await Promise.all([
    fs.stat(STORE_PATH).catch(() => null),
    fs.stat(BRIDGE_CONFIG_PATH).catch(() => null),
    fs.readFile(STORE_PATH, "utf-8"),
    loadBridgeConfig(),
    loadSecrets(),
  ]);
  const raw = JSON.parse(rawStr);
  const legacyMap = raw.threads;
  delete raw.threads;
  applyBridgeOverlay(raw, bridgeCfg);

  store.version = raw.version;
  store.storageMode = raw.storageMode;
  store.studio = raw.studio || {};
  store.bots = raw.bots || [];
  store.groups = raw.groups || [];
  store.sections = raw.sections || [];

  if (reloadThreads) threads = await loadAllThreads(legacyMap);
  secrets = loadedSecrets;
  recordSyncedBaseline();
  lastStoreMtime = st?.mtimeMs || Date.now();
  lastStoreSize = st?.size || 0;
  lastBridgeConfigMtime = bst?.mtimeMs || 0;
  lastBridgeConfigSize = bst?.size || 0;
}

async function syncBridgeConfigIfChanged() {
  const [bst, loadedSecrets] = await Promise.all([
    fs.stat(BRIDGE_CONFIG_PATH).catch(() => null),
    loadSecrets(),
  ]);
  secrets = loadedSecrets;
  const changed = Boolean(bst && (bst.mtimeMs !== lastBridgeConfigMtime || bst.size !== lastBridgeConfigSize));
  if (!changed) return false;
  const bridgeCfg = await loadBridgeConfig();
  applyBridgeOverlay(store, bridgeCfg);
  recordSyncedBaseline();
  lastBridgeConfigMtime = bst.mtimeMs;
  lastBridgeConfigSize = bst.size;
  return true;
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
  const op = async () => {
    const [diskBridge, rawDisk] = await Promise.all([
      loadBridgeConfig(),
      fs.readFile(STORE_PATH, "utf-8").then((s) => JSON.parse(s)).catch(() => null),
    ]);
    const disk = rawDisk;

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

    // 仅合并本 daemon 进程明确修改的字段（如本进程配对产生的 ownerOpenIds/defaultChatId、卡片切角 activeBotId 或 NAS 运行态），保留桌面端在磁盘上的外部更新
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
    const bst = await fs.stat(BRIDGE_CONFIG_PATH).catch(() => null);
    lastBridgeConfigMtime = bst?.mtimeMs || Date.now();
    lastBridgeConfigSize = bst?.size || 0;

    const mergedBots = Array.isArray(disk?.bots)
      ? disk.bots.map((db) => {
          const local = (store.bots || []).find((b) => b.id === db.id);
          if (local && Number(local.updatedAt || 0) >= Number(db.updatedAt || 0)) return local;
          return db;
        })
      : store.bots || [];

    const nextStudio = {
      ...(disk?.studio || {}),
      feishu: mergedFeishu,
      nasBackup: mergedNas,
    };
    store.studio = nextStudio;
    recordSyncedBaseline();

    const clean = {
      version: 5,
      storageMode: "split_threads",
      studio: nextStudio,
      bots: mergedBots,
      groups: disk?.groups || store.groups || [],
      sections: disk?.sections || store.sections || [],
    };
    const tmp = `${STORE_PATH}.tmp.${process.pid}.${Date.now()}`;
    try {
      await fs.writeFile(tmp, JSON.stringify(clean, null, 2), "utf-8");
      await fs.rename(tmp, STORE_PATH);
    } catch (err) {
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }
    const st = await fs.stat(STORE_PATH).catch(() => null);
    lastStoreMtime = st?.mtimeMs || Date.now();
    lastStoreSize = st?.size || 0;
  };
  const run = writeChain.then(op, op);
  writeChain = run.catch(() => {});
  return run;
}

const persistThread = (tid) => saveThread(tid, threads[tid] || []);

async function bootBridge() {
  await reloadState();
  lastConnectedBridgeFingerprint = computeBridgeConnectFingerprint(store.studio?.feishu, secrets.feishuAppSecret);
  if (store.studio?.feishu?.enabled && store.studio?.feishu?.appId && secrets.feishuAppSecret) {
    await startFeishuBridge({
      store,
      appSecret: secrets.feishuAppSecret,
      persistStore,
      saveAttachmentFn: saveAttachment,
      syncBeforeAuthFn: syncBridgeConfigIfChanged,
      onIncomingMessage: async (msg) => {
        await dispatchFeishuMessage({
          store,
          threads,
          persistStore,
          persistThread,
          activeJobs,
          getViewingThreadId: () => null,
          loadSecretsFn: loadSecrets,
          secrets,
          ...msg,
        });
      },
      onCardAction: async ({ val, chatId, openId, chatType }) =>
        handleFeishuCardAction({
          val,
          chatId,
          openId,
          chatType,
          store,
          threads,
          persistStore,
          loadSecretsFn: loadSecrets,
          secrets,
        }),
      onBotMenu: async ({ eventKey, chatId, openId }) =>
        handleFeishuMenuEvent({
          eventKey,
          chatId,
          openId,
          store,
          threads,
          persistStore,
          loadSecretsFn: loadSecrets,
          secrets,
        }),
    });
  } else {
    stopFeishuBridge();
  }
  await writeDaemonHeartbeat();
}

await bootBridge();
log.info("Feishu daemon 启动完成");

// Watch bridge-config changes for reconnects; reload store metadata silently without dropping WS
setInterval(async () => {
  try {
    await syncBridgeConfigIfChanged();
    const nextFp = computeBridgeConnectFingerprint(store.studio?.feishu, secrets.feishuAppSecret);
    if (nextFp !== lastConnectedBridgeFingerprint) {
      await bootBridge();
      return;
    }
    const st = await fs.stat(STORE_PATH).catch(() => null);
    if (st && (st.mtimeMs !== lastStoreMtime || st.size !== lastStoreSize)) {
      await reloadState({ reloadThreads: false });
    }
    await writeDaemonHeartbeat();
  } catch (err) {
    log.warn("Daemon 监控状态刷新异常", { error: err });
  }
}, 15_000).unref();

// Lightweight NAS mirror auto-sync even when IDE is closed
let lastNasCheckMs = 0;
setInterval(async () => {
  try {
    const cfg = store.studio?.nasBackup;
    if (!cfg?.enabled || !cfg.schedule || cfg.schedule === "manual") return;
    const intervalMs = cfg.schedule === "6h" ? 6 * 3600_000 : 24 * 3600_000;
    if (Date.now() - lastNasCheckMs < Math.min(intervalMs, 30 * 60_000)) return;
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
      await persistStore();
    }
  }
}, 60_000).unref();

// Morning brief helper when daemon runs unattended
let lastBriefDate = null;
setInterval(async () => {
  if (store.studio?.vacationMode || !store.studio?.feishu?.autoPushBriefs) return;
  const today = getBeijingDate();
  if (lastBriefDate === today) return;
  lastBriefDate = today;
  const tp = (store.bots || []).find((b) => !b.archived && b.drawerKind === "topic");
  if (tp?.routine?.lastRunDate === today && threads[tp.id]?.length) {
    const latest = threads[tp.id][threads[tp.id].length - 1];
    if (latest?.sender === "bot" && latest.badge?.includes("自动例行")) {
      await pushToFeishu({ store, appSecret: secrets.feishuAppSecret, title: `${today} 早报提醒`, markdown: latest.text, roleName: tp.name });
    }
  }
}, 120_000).unref();

const shutdown = () => {
  log.info("Feishu daemon 收到退出信号，正在停止");
  stopFeishuBridge();
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
