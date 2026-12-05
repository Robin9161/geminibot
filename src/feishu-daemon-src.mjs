import fs from "node:fs/promises";
import path from "node:path";
import { BRIDGE_CONFIG_PATH, loadBridgeConfig, saveBridgeConfig } from "./bridge-config-store.mjs";
import { saveAttachment, getBeijingDate, WORKSPACE_DIR } from "./drawer-store.mjs";
import {
  dispatchFeishuMessage,
  handleFeishuCardAction,
  handleFeishuMenuEvent,
  pushToFeishu,
  startFeishuBridge,
  stopFeishuBridge,
  writeDaemonHeartbeat,
} from "./feishu-bridge.mjs";
import { syncToNas } from "./nas-sync.mjs";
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
let lastBridgeConfigMtime = 0;

function applyBridgeOverlay(targetStore, bridgeCfg) {
  targetStore.studio ||= {};
  if (bridgeCfg?.feishu) {
    targetStore.studio.feishu = { ...(targetStore.studio.feishu || {}), ...bridgeCfg.feishu };
    delete targetStore.studio.feishu.appSecret;
  }
  if (bridgeCfg?.nasBackup) {
    targetStore.studio.nasBackup = { ...(targetStore.studio.nasBackup || {}), ...bridgeCfg.nasBackup };
    delete targetStore.studio.nasBackup.webdavPass;
  }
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
  lastStoreMtime = st?.mtimeMs || Date.now();
  lastBridgeConfigMtime = bst?.mtimeMs || 0;
}

function persistStore() {
  writeChain = writeChain.then(async () => {
    await saveBridgeConfig({
      feishu: store.studio?.feishu,
      nasBackup: store.studio?.nasBackup,
    });
    const bst = await fs.stat(BRIDGE_CONFIG_PATH).catch(() => null);
    lastBridgeConfigMtime = bst?.mtimeMs || Date.now();

    let disk = null;
    try {
      disk = JSON.parse(await fs.readFile(STORE_PATH, "utf-8"));
    } catch {}
    const mergedBots = Array.isArray(disk?.bots)
      ? disk.bots.map((db) => {
          const local = (store.bots || []).find((b) => b.id === db.id);
          if (local && Number(local.updatedAt || 0) >= Number(db.updatedAt || 0)) return local;
          return db;
        })
      : store.bots || [];

    const clean = {
      version: 5,
      storageMode: "split_threads",
      studio: {
        ...(disk?.studio || {}),
        ...(store.studio || {}),
      },
      bots: mergedBots,
      groups: disk?.groups || store.groups || [],
      sections: disk?.sections || store.sections || [],
    };
    const tmp = `${STORE_PATH}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(clean, null, 2), "utf-8");
    await fs.rename(tmp, STORE_PATH);
    lastStoreMtime = (await fs.stat(STORE_PATH).catch(() => null))?.mtimeMs || Date.now();
  });
  return writeChain;
}

const persistThread = (tid) => saveThread(tid, threads[tid] || []);

async function bootBridge() {
  await reloadState();
  if (store.studio?.feishu?.enabled && store.studio?.feishu?.appId && secrets.feishuAppSecret) {
    await startFeishuBridge({
      store,
      appSecret: secrets.feishuAppSecret,
      persistStore,
      saveAttachmentFn: saveAttachment,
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
      onCardAction: async ({ val, chatId, openId }) =>
        handleFeishuCardAction({
          val,
          chatId,
          openId,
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
    const [bst, st] = await Promise.all([
      fs.stat(BRIDGE_CONFIG_PATH).catch(() => null),
      fs.stat(STORE_PATH).catch(() => null),
    ]);
    if (bst && bst.mtimeMs > lastBridgeConfigMtime + 500) {
      await bootBridge();
      return;
    }
    if (st && st.mtimeMs > lastStoreMtime + 500) {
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
