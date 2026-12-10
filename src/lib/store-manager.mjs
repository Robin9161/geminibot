import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { getBridgeConfigPath, loadBridgeConfig } from "../bridge-config-store.mjs";
import {
  cleanTimelineHeadlines,
  getWorkspaceDir,
  loadTopicCards,
  safeResolve,
} from "../drawer-store.mjs";
import { loadPersonaAtlas } from "../persona-store.mjs";
import { loadSecrets, saveSecrets } from "../secrets-store.mjs";
import { loadAllThreads, saveThread } from "../thread-store.mjs";
import {
  applyLocalDeviceOverlay,
  extractLocalFieldsFromStore,
  loadLocalDeviceState,
  sanitizeStoreForSync,
  saveLocalDeviceState,
} from "./local-device-store.mjs";
import { DEFAULT_AI_WORK_REVIEW_CONFIG, normalizeAiWorkReviewConfig } from "./ai-work-collectors.mjs";
import { createLogger } from "./log.mjs";
import { needsV5ToV6Migration, runMigrations } from "./migrations/index.mjs";
import {
  atomicWriteJson,
  CorruptFileError,
  listBackups,
  readJsonStrict,
  rotateBackups,
  withFileLock,
} from "./storage.mjs";
import { isValidTimezone, setConfiguredTimezone } from "./time.mjs";

const log = createLogger("store-manager");
const TOMBSTONE_RETENTION_MS = 30 * 86_400_000;

export const DEFAULT_FEISHU_CFG_SHAPE = {
  enabled: false,
  appId: "",
  autoPushBriefs: true,
  defaultChatId: "",
  activeBotId: "",
  activeTargetDeviceId: "",
  ownerOpenIds: [],
  allowGroupChat: false,
  lastError: "",
};

export const DEFAULT_NAS_CFG_SHAPE = {
  enabled: false,
  mode: "webdav",
  syncMode: "backup",
  schedule: "manual",
  autoIntervalSec: 60,
  lazyAttachmentThresholdBytes: 1024 * 1024,
  webdavUrl: "",
  webdavUser: "",
  webdavPass: "",
  webdavRemoteDir: "/GeminiBot",
  allowSelfSigned: false,
  tlsCertFingerprint: "",
  mountPath: "",
  sshHost: "",
  sshUser: "",
  sshPort: 22,
  sshRemoteDir: "/volume1/GeminiBot",
  excludeThreads: false,
  lastSyncAt: null,
  lastStatus: "",
  lastFilesSynced: 0,
  lastError: "",
};

const isStoreShape = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));

function normalizeDeletedEntities(raw, nowMs = Date.now()) {
  const out = { bots: [], groups: [], sections: [] };
  if (!raw || typeof raw !== "object") return out;
  for (const key of ["bots", "groups", "sections"]) {
    const arr = Array.isArray(raw[key]) ? raw[key] : [];
    const byId = new Map();
    for (const item of arr) {
      if (!item || typeof item !== "object" || !item.id) continue;
      const deletedAt = Number(item.deletedAt || 0);
      if (deletedAt > 0 && nowMs - deletedAt > TOMBSTONE_RETENTION_MS) continue;
      const prev = byId.get(item.id);
      if (!prev || deletedAt >= prev.deletedAt) {
        byId.set(String(item.id), { id: String(item.id), deletedAt: deletedAt || nowMs });
      }
    }
    out[key] = [...byId.values()];
  }
  return out;
}

export function createStarterStore({
  defaultFeishuConfig = DEFAULT_FEISHU_CFG_SHAPE,
  defaultNasConfig = DEFAULT_NAS_CFG_SHAPE,
} = {}) {
  const now = Date.now();
  return {
    version: 6,
    storageMode: "v6_jsonl",
    studio: {
      clusterId: crypto.randomUUID(),
      userProfile: {
        nickname: "你",
        role: "个人成长与思考用户",
        currentFocus: "建立每日记录、思考与复盘节奏",
        globalRules: "中文干练沟通，少空话废话，多一手事实、清晰判断与可执行动作。",
      },
      defaultModel: "gemini-4-neon-medium",
      activeIndustryPack: null,
      modules: {
        records: { icon: "📓", name: "记录与日记" },
        board: { icon: "🗂️", name: "卡片看板" },
        briefs: { icon: "📰", name: "简报" },
        reflect: { icon: "🧭", name: "复盘" },
      },
      briefFocus: "",
      customModels: [],
      onboardingCompleted: false,
      onboardingDismissed: false,
      todayCards: { briefing: true, todo: true, recent: true, insights: true, aiWorkReview: true },
      aiWorkReview: { ...DEFAULT_AI_WORK_REVIEW_CONFIG, sources: { ...DEFAULT_AI_WORK_REVIEW_CONFIG.sources } },
      feishu: { ...defaultFeishuConfig },
      nasBackup: { ...defaultNasConfig },
      modelRouting: {
        autoFallback: true,
        geminiThreshold: 20,
        fallbackModel: "claude-sonnet-5-5-medium",
        backgroundModel: "gemini-4-neon-low",
        dailyBudgetCap: null,
        dailyBackgroundCap: 20,
        usageStats: {},
        dailyUsage: {},
        pausedByBudget: false,
        budgetPauseDate: "",
        budgetPauseReason: "",
      },
    },
    sections: [
      { id: "sec-life", name: "✨ 个人日常", icon: "✨", collapsed: false, botIds: ["bot-diary", "bot-reflect"] },
    ],
    bots: [
      {
        id: "bot-diary",
        name: "日记师",
        avatarId: "diary",
        speciesLabel: "小狐狸记录官",
        color: "#E87D3E",
        sectionId: "sec-life",
        drawerKind: "diary",
        modelId: "claude-sonnet-5-5-medium",
        permissionTier: "note",
        tagline: "保留你的口语原话，梳理清晰时间线与事实边界",
        quickCapsules: ["🎙️ 记一句今天的碎片想法", "📓 帮我整理今天的复盘日记"],
        systemPrompt:
          "你是用户的专属「日记师」。擅长在完整保留用户原话质感的前提下，按「整理版」和「原话记录」双栏沉淀每日思考，严格区分已发生事实、猜测与计划。",
        styleSamples: [],
        kbDirs: [],
        memories: [],
        updatedAt: now,
        lastPreview: "随时把零碎想法发给我，我会帮你原文留档并提炼要点。",
      },
      {
        id: "bot-reflect",
        name: "反思师",
        avatarId: "reflect",
        speciesLabel: "墨镜黑猫复盘官",
        color: "#8B5CF6",
        sectionId: "sec-life",
        drawerKind: "reflect",
        modelId: "claude-opus-5-5-high",
        permissionTier: "note",
        tagline: "客观拆解卡点、取舍与认知偏差，不催促不灌鸡汤",
        quickCapsules: ["🪞 帮我拆解今天卡住我的事", "⚖️ 对比这两个方案的真实代价"],
        systemPrompt:
          "你是用户的专属「反思师」。专注基于客观事实与预期对照拆解决策偏差、认知盲区与重复卡点（信息盲区、乐观偏误、精力约束等），不催进度、不灌鸡汤、不评判人格。严禁贴任何医学或精神疾病诊断标签；若察觉用户流露自伤、轻生或急性心理危机信号，立即暂停常规剖析，优先温柔稳定回应并引导联系信任亲友或拨打专业心理危机干预热线与就医。",
        styleSamples: [],
        kbDirs: [],
        memories: [],
        updatedAt: now,
        lastPreview: "遇到拿不准的决定或卡点，我们一起把变量摊开来看。",
      },
    ],
    groups: [],
  };
}

export function createStoreManager({
  getWorkspaceDirFn = getWorkspaceDir,
  getBridgeConfigPathFn = getBridgeConfigPath,
  loadBridgeConfigFn = loadBridgeConfig,
  saveSecretsFn = saveSecrets,
  loadSecretsFn = loadSecrets,
  loadLocalDeviceStateFn = loadLocalDeviceState,
  saveLocalDeviceStateFn = saveLocalDeviceState,
  extractLocalFieldsFromStoreFn = extractLocalFieldsFromStore,
  applyLocalDeviceOverlayFn = applyLocalDeviceOverlay,
  sanitizeStoreForSyncFn = sanitizeStoreForSync,
  atomicWriteJsonFn = atomicWriteJson,
  rotateBackupsFn = rotateBackups,
  readJsonStrictFn = readJsonStrict,
  listBackupsFn = listBackups,
  runMigrationsFn = runMigrations,
  loadAllThreadsFn = loadAllThreads,
  saveThreadFn = saveThread,
  cleanTimelineHeadlinesFn = cleanTimelineHeadlines,
  loadTopicCardsFn = loadTopicCards,
  loadPersonaAtlasFn = loadPersonaAtlas,
  defaultFeishuConfig = DEFAULT_FEISHU_CFG_SHAPE,
  defaultNasConfig = DEFAULT_NAS_CFG_SHAPE,
} = {}) {
  let store = {
    version: 6,
    storageMode: "v6_jsonl",
    studio: { feishu: { ...defaultFeishuConfig }, nasBackup: { ...defaultNasConfig } },
    bots: [],
    groups: [],
    sections: [],
    deletedEntities: { bots: [], groups: [], sections: [] },
  };
  let threads = {};
  let secrets = { feishuAppSecret: "", nasWebdavPass: "" };
  let localDeviceState = null;
  let writeChain = Promise.resolve();
  let lastStoreMtime = 0;
  let lastStoreSize = 0;
  let lastBridgeConfigMtime = 0;
  let lastBridgeConfigSize = 0;
  let lastCorruptBridgeSig = null;
  let threadWarnings = [];
  let recoveryMode = false;
  let recoveryInfo = null;

  const getStorePath = () => path.join(getWorkspaceDirFn(), "state", "store.json");

  function applyBridgeOverlay(targetStore, bridgeCfg) {
    targetStore.studio ||= {};
    if (bridgeCfg?.feishu) {
      targetStore.studio.feishu = {
        ...defaultFeishuConfig,
        ...(targetStore.studio.feishu || {}),
        ...bridgeCfg.feishu,
      };
      delete targetStore.studio.feishu.appSecret;
    }
    if (bridgeCfg?.nasBackup) {
      targetStore.studio.nasBackup = {
        ...defaultNasConfig,
        ...(targetStore.studio.nasBackup || {}),
        ...bridgeCfg.nasBackup,
      };
      delete targetStore.studio.nasBackup.webdavPass;
    }
  }

  async function enterRecoveryMode(err, storePath) {
    const actualFilePath = err instanceof CorruptFileError && err.filePath ? err.filePath : storePath;
    recoveryMode = true;
    const backups = await listBackupsFn(actualFilePath).catch(() => []);
    recoveryInfo = {
      active: true,
      filePath: actualFilePath,
      quarantinePath: err instanceof CorruptFileError ? err.quarantinePath : null,
      error: err?.message || String(err),
      code: err?.code || "STORE_LOAD_ERROR",
      backups,
      threadWarnings: [...threadWarnings],
      detectedAt: Date.now(),
    };
    log.error("主存储或迁移数据读取异常，已进入只读恢复模式（禁止任何写盘覆盖）", recoveryInfo);
  }

  function normalizeLoadedStore(raw) {
    store = raw;
    store.version = 6;
    store.storageMode = "v6_jsonl";
    store.bots ||= [];
    store.groups ||= [];
    store.sections ||= [];
    store.deletedEntities = normalizeDeletedEntities(store.deletedEntities);
    store.studio ||= {};
    let clusterAssigned = false;
    if (!store.studio.clusterId || typeof store.studio.clusterId !== "string") {
      store.studio.clusterId = crypto.randomUUID();
      clusterAssigned = true;
    }
    const loadedTz = typeof store.studio.timezone === "string" ? store.studio.timezone.trim() : "";
    if (loadedTz && isValidTimezone(loadedTz)) {
      store.studio.timezone = loadedTz;
      setConfiguredTimezone(loadedTz);
    } else {
      delete store.studio.timezone;
      setConfiguredTimezone("");
    }
    store.studio.feishu = { ...defaultFeishuConfig, ...(store.studio.feishu || {}) };
    delete store.studio.feishu.appSecret;
    store.studio.nasBackup = { ...defaultNasConfig, ...(store.studio.nasBackup || {}) };
    delete store.studio.nasBackup.webdavPass;
    store.studio.modelRouting = {
      autoFallback: true,
      geminiThreshold: 20,
      fallbackModel: "claude-sonnet-5-5-medium",
      backgroundModel: "gemini-4-neon-low",
      usageStats: {},
      dailyUsage: {},
      ...(store.studio.modelRouting || {}),
    };
    store.studio.aiWorkReview = normalizeAiWorkReviewConfig(store.studio.aiWorkReview || {});
    for (const s of store.sections) {
      if (s && typeof s === "object") s.botIds ||= [];
    }
    for (const b of store.bots) {
      b.styleSamples ||= [];
      b.kbDirs ||= [];
      b.mountedDirs ||= [];
    }
    for (const g of store.groups) {
      g.pauseAfterBotIds ||= [];
    }
    return { clusterAssigned };
  }

  async function syncExternalStoreChangesUnlocked({ includeThreads = true } = {}) {
    if (recoveryMode) return false;
    const wsDir = getWorkspaceDirFn();
    const storePath = getStorePath();
    const bridgePath = getBridgeConfigPathFn();
    try {
      const [st, bst] = await Promise.all([
        fs.stat(storePath).catch(() => null),
        fs.stat(bridgePath).catch(() => null),
      ]);
      const storeChanged = Boolean(st && (st.mtimeMs !== lastStoreMtime || st.size !== lastStoreSize));
      const bridgeChanged = Boolean(bst && (bst.mtimeMs !== lastBridgeConfigMtime || bst.size !== lastBridgeConfigSize));
      if (!storeChanged && !bridgeChanged) return false;

      secrets = await loadSecretsFn();
      if (storeChanged) {
        const disk = await readJsonStrictFn(storePath, { validate: isStoreShape });
        lastStoreMtime = st.mtimeMs;
        lastStoreSize = st.size;
        store.studio ||= {};
        const diskClusterId = typeof disk?.studio?.clusterId === "string" ? disk.studio.clusterId.trim() : "";
        if (diskClusterId && diskClusterId !== store.studio.clusterId) {
          store.studio.clusterId = diskClusterId;
        }
        const diskTz = typeof disk?.studio?.timezone === "string" ? disk.studio.timezone.trim() : "";
        if (diskTz && isValidTimezone(diskTz)) {
          store.studio.timezone = diskTz;
          setConfiguredTimezone(diskTz);
        } else {
          delete store.studio.timezone;
          setConfiguredTimezone("");
        }
        if (disk?.studio?.feishu) {
          store.studio ||= {};
          const prevEnabled = store.studio.feishu?.enabled;
          store.studio.feishu = { ...defaultFeishuConfig, ...disk.studio.feishu };
          if (disk.studio.feishu.enabled === undefined && typeof prevEnabled === "boolean") {
            store.studio.feishu.enabled = prevEnabled;
          }
          delete store.studio.feishu.appSecret;
        }
        if (disk?.studio?.nasBackup) {
          store.studio ||= {};
          const prevNas = store.studio.nasBackup || {};
          store.studio.nasBackup = { ...defaultNasConfig, ...prevNas, ...disk.studio.nasBackup };
          delete store.studio.nasBackup.webdavPass;
        }
        if (disk?.studio?.aiWorkReview && typeof disk.studio.aiWorkReview === "object") {
          store.studio ||= {};
          store.studio.aiWorkReview = normalizeAiWorkReviewConfig(
            disk.studio.aiWorkReview,
            store.studio.aiWorkReview
          );
        }
        const mergedDel = normalizeDeletedEntities(
          {
            bots: [...(store.deletedEntities?.bots || []), ...(disk?.deletedEntities?.bots || [])],
            groups: [...(store.deletedEntities?.groups || []), ...(disk?.deletedEntities?.groups || [])],
            sections: [...(store.deletedEntities?.sections || []), ...(disk?.deletedEntities?.sections || [])],
          },
          Date.now()
        );
        store.deletedEntities = mergedDel;

        const mergeEntityListByTs = (kind, diskArr) => {
          if (!Array.isArray(diskArr)) return;
          const delMap = new Map((mergedDel[kind] || []).map((x) => [x.id, Number(x.deletedAt || 0)]));
          const curArr = Array.isArray(store[kind]) ? [...store[kind]] : [];
          const curMap = new Map(curArr.map((x, idx) => [x?.id, idx]));
          for (const dItem of diskArr) {
            if (!dItem?.id) continue;
            const dTs = Number(dItem.updatedAt || 0);
            const delAt = delMap.get(dItem.id) || 0;
            if (delAt && delAt >= dTs) continue;
            if (curMap.has(dItem.id)) {
              const idx = curMap.get(dItem.id);
              const lItem = curArr[idx];
              if (dTs > Number(lItem?.updatedAt || 0)) {
                curArr[idx] = { ...dItem };
              }
            } else {
              curArr.push({ ...dItem });
            }
          }
          store[kind] = curArr.filter((x) => {
            if (!x?.id) return false;
            const delAt = delMap.get(x.id) || 0;
            return !delAt || Number(x.updatedAt || 0) > delAt;
          });
        };

        mergeEntityListByTs("bots", disk?.bots);
        mergeEntityListByTs("groups", disk?.groups);
        mergeEntityListByTs("sections", disk?.sections);
        for (const s of store.sections) {
          if (s && typeof s === "object") s.botIds ||= [];
        }
        for (const b of store.bots) {
          b.styleSamples ||= [];
          b.kbDirs ||= [];
          b.mountedDirs ||= [];
        }
        for (const g of store.groups) {
          g.pauseAfterBotIds ||= [];
        }
        if (localDeviceState) {
          applyLocalDeviceOverlayFn(store, localDeviceState);
        }
        if (disk?.studio?.modelRouting && typeof disk.studio.modelRouting === "object") {
          store.studio.modelRouting ||= {};
          const lDaily = store.studio.modelRouting.dailyUsage || {};
          const dDaily = disk.studio.modelRouting.dailyUsage || {};
          const nextDaily = { ...lDaily };
          for (const [dt, dRow] of Object.entries(dDaily)) {
            const lRow = nextDaily[dt];
            if (!lRow || Number(dRow?.totalCalls || 0) > Number(lRow?.totalCalls || 0)) {
              nextDaily[dt] = { ...dRow };
            }
          }
          store.studio.modelRouting.dailyUsage = nextDaily;
          if (disk.studio.modelRouting.pausedByBudget !== undefined) {
            store.studio.modelRouting.pausedByBudget = Boolean(disk.studio.modelRouting.pausedByBudget);
            store.studio.modelRouting.budgetPauseDate = String(disk.studio.modelRouting.budgetPauseDate || "");
            store.studio.modelRouting.budgetPauseReason = String(disk.studio.modelRouting.budgetPauseReason || "");
          }
        }
      }
      const skipBridgeDueToCorrupt = Boolean(
        bst &&
          lastCorruptBridgeSig &&
          bst.mtimeMs === lastCorruptBridgeSig.mtimeMs &&
          bst.size === lastCorruptBridgeSig.size
      );
      if (!skipBridgeDueToCorrupt && (bridgeChanged || storeChanged)) {
        try {
          const bridgeCfg = await loadBridgeConfigFn();
          lastCorruptBridgeSig = null;
          applyBridgeOverlay(store, bridgeCfg);
          if (bridgeChanged) {
            localDeviceState = extractLocalFieldsFromStoreFn(store, localDeviceState);
            await saveLocalDeviceStateFn(wsDir, localDeviceState).catch(() => {});
          }
          if (bst) {
            lastBridgeConfigMtime = bst.mtimeMs;
            lastBridgeConfigSize = bst.size;
          }
        } catch (bridgeErr) {
          if (bridgeErr instanceof CorruptFileError) {
            lastCorruptBridgeSig = bst ? { mtimeMs: bst.mtimeMs, size: bst.size } : { mtimeMs: -1, size: -1 };
            log.warn("bridge-config.json 损坏并已隔离，跳过重复读取直至文件更新", {
              filePath: bridgeErr.filePath,
              quarantinePath: bridgeErr.quarantinePath,
            });
          } else {
            throw bridgeErr;
          }
        }
      }
      if (bridgeChanged && localDeviceState) {
        applyLocalDeviceOverlayFn(store, localDeviceState);
      } else if (!bridgeChanged && localDeviceState) {
        applyLocalDeviceOverlayFn(store, localDeviceState);
      }

      if (includeThreads && storeChanged) {
        threadWarnings = [];
        threads = await loadAllThreadsFn(null, {
          onCorruptThread: (w) => threadWarnings.push(w),
        });
      }
      return true;
    } catch (err) {
      if (err instanceof CorruptFileError && err.filePath === storePath) {
        await enterRecoveryMode(err, storePath);
        return false;
      }
      log.warn("同步外部 store/bridge 配置变更失败", { error: err });
      return false;
    }
  }

  async function safeLoadBridgeOverlay(bridgePath) {
    const bst = await fs.stat(bridgePath).catch(() => null);
    if (
      bst &&
      lastCorruptBridgeSig &&
      bst.mtimeMs === lastCorruptBridgeSig.mtimeMs &&
      bst.size === lastCorruptBridgeSig.size
    ) {
      return { bridgeCfg: { feishu: null, nasBackup: null }, bst };
    }
    try {
      const bridgeCfg = await loadBridgeConfigFn();
      lastCorruptBridgeSig = null;
      return { bridgeCfg, bst };
    } catch (err) {
      if (err instanceof CorruptFileError) {
        lastCorruptBridgeSig = bst ? { mtimeMs: bst.mtimeMs, size: bst.size } : { mtimeMs: -1, size: -1 };
        log.warn("启动加载 bridge-config.json 损坏，已隔离并继续使用当前配置", {
          filePath: err.filePath,
          quarantinePath: err.quarantinePath,
        });
        return { bridgeCfg: { feishu: null, nasBackup: null }, bst };
      }
      throw err;
    }
  }

  async function loadStore() {
    threadWarnings = [];
    const wsDir = getWorkspaceDirFn();
    const storePath = getStorePath();
    const bridgePath = getBridgeConfigPathFn();
    let needsPersist = false;
    let isMissing = false;
    let raw = null;

    try {
      raw = await readJsonStrictFn(storePath, {
        validate: isStoreShape,
        fallback: () => {
          isMissing = true;
          return null;
        },
      });
    } catch (err) {
      await enterRecoveryMode(err, storePath);
      store = {
        version: 6,
        storageMode: "v6_jsonl",
        studio: { feishu: { ...defaultFeishuConfig }, nasBackup: { ...defaultNasConfig } },
        bots: [],
        groups: [],
        sections: [],
        deletedEntities: { bots: [], groups: [], sections: [] },
      };
      threads = {};
      secrets = await loadSecretsFn().catch(() => ({ feishuAppSecret: "", nasWebdavPass: "" }));
      return { ok: false, recoveryMode: true, recoveryInfo };
    }

    localDeviceState = await loadLocalDeviceStateFn(wsDir).catch(() => null);

    if (isMissing) {
      store = createStarterStore({ defaultFeishuConfig, defaultNasConfig });
      secrets = await loadSecretsFn();
      const { bridgeCfg, bst } = await safeLoadBridgeOverlay(bridgePath);
      applyBridgeOverlay(store, bridgeCfg);
      if (localDeviceState) applyLocalDeviceOverlayFn(store, localDeviceState);
      lastBridgeConfigMtime = bst?.mtimeMs || 0;
      lastBridgeConfigSize = bst?.size || 0;
      threads = await loadAllThreadsFn(null, {
        onCorruptThread: (w) => threadWarnings.push(w),
      });
      for (const b of store.bots) {
        if (!threads[b.id]?.length) {
          threads[b.id] = [
            {
              id: `seed-${b.id}`,
              sender: "bot",
              botId: b.id,
              senderName: b.name,
              text: `你好！我是你的「**${b.name}**」——${b.tagline}。\n\n你可以直接在下面输入想法，或在右上角「DIY」里调整我的模型、权限和记忆。`,
              ts: Date.now(),
            },
          ];
          await saveThreadFn(b.id, threads[b.id]);
        }
      }
      await Promise.all([
        fs.mkdir(safeResolve("diaries/entries", wsDir), { recursive: true }),
        fs.mkdir(safeResolve("topics/daily", wsDir), { recursive: true }),
        loadTopicCardsFn().catch(() => {}),
        loadPersonaAtlasFn(store).catch(() => {}),
      ]);
      needsPersist = true;
    } else {
      const secretPatch = {};
      if (raw.studio?.feishu?.appSecret) {
        secretPatch.feishuAppSecret = raw.studio.feishu.appSecret;
        delete raw.studio.feishu.appSecret;
        needsPersist = true;
      }
      if (raw.studio?.nasBackup?.webdavPass) {
        secretPatch.nasWebdavPass = raw.studio.nasBackup.webdavPass;
        delete raw.studio.nasBackup.webdavPass;
        needsPersist = true;
      }
      if (Object.keys(secretPatch).length) {
        await saveSecretsFn(secretPatch);
      }
      secrets = await loadSecretsFn();

      const legacyThreads = raw.threads;
      let storeAfterMigration = raw;
      if (needsV5ToV6Migration(raw)) {
        try {
          const migRes = await runMigrationsFn({ workspaceDir: wsDir, storeData: raw });
          if (migRes?.store) storeAfterMigration = migRes.store;
        } catch (err) {
          await enterRecoveryMode(err, storePath);
          store = {
            version: 6,
            storageMode: "v6_jsonl",
            studio: { feishu: { ...defaultFeishuConfig }, nasBackup: { ...defaultNasConfig } },
            bots: [],
            groups: [],
            sections: [],
            deletedEntities: { bots: [], groups: [], sections: [] },
          };
          threads = {};
          return { ok: false, recoveryMode: true, recoveryInfo };
        }
      }

      delete storeAfterMigration.threads;
      normalizeLoadedStore(storeAfterMigration);

      const [{ bridgeCfg, bst }, st] = await Promise.all([
        safeLoadBridgeOverlay(bridgePath),
        fs.stat(storePath).catch(() => null),
      ]);
      applyBridgeOverlay(store, bridgeCfg);
      if (localDeviceState) applyLocalDeviceOverlayFn(store, localDeviceState);
      lastBridgeConfigMtime = bst?.mtimeMs || 0;
      lastBridgeConfigSize = bst?.size || 0;
      lastStoreMtime = st?.mtimeMs || Date.now();
      lastStoreSize = st?.size || 0;

      threads = await loadAllThreadsFn(legacyThreads, {
        onCorruptThread: (w) => threadWarnings.push(w),
      });
    }

    localDeviceState = extractLocalFieldsFromStoreFn(store, localDeviceState);
    await saveLocalDeviceStateFn(wsDir, localDeviceState).catch(() => {});

    recoveryMode = false;
    recoveryInfo = null;
    await cleanTimelineHeadlinesFn().catch(() => {});
    if (needsPersist) await persistStore();
    return { ok: true, recoveryMode: false };
  }

  function persistStore() {
    if (recoveryMode) {
      return Promise.reject(new Error("RECOVERY_MODE_READONLY"));
    }
    const op = async () => {
      if (recoveryMode) {
        throw new Error("RECOVERY_MODE_READONLY");
      }
      const wsDir = getWorkspaceDirFn();
      const storePath = getStorePath();
      // 先读取磁盘最新 local-device.json 防止覆盖 cluster-runtime/daemon 异步写入的 role/holdingFeishuHost，再抽取落盘
      const diskLocal = await loadLocalDeviceStateFn(wsDir).catch(() => localDeviceState);
      const baseLocal = diskLocal || localDeviceState;
      if (
        store?.studio?.feishu &&
        baseLocal?.feishuLocal?.role &&
        store.studio.feishu.localRole === localDeviceState?.feishuLocal?.role &&
        baseLocal.feishuLocal.role !== localDeviceState?.feishuLocal?.role
      ) {
        store.studio.feishu.localRole = baseLocal.feishuLocal.role;
      }
      const nextLocal = extractLocalFieldsFromStoreFn(store, baseLocal);
      localDeviceState = nextLocal;
      await saveLocalDeviceStateFn(wsDir, nextLocal).catch((err) => {
        log.warn("写入 local-device.json 失败", { error: err });
      });

      await withFileLock(storePath, async () => {
        await syncExternalStoreChangesUnlocked({ includeThreads: false });
        if (recoveryMode) throw new Error("RECOVERY_MODE_READONLY");
        store.deletedEntities = normalizeDeletedEntities(store.deletedEntities);
        const clean = {
          version: 6,
          storageMode: "v6_jsonl",
          studio: store.studio || {},
          bots: store.bots || [],
          groups: store.groups || [],
          sections: store.sections || [],
          deletedEntities: store.deletedEntities,
        };
        const isBidirectional =
          store.studio?.nasBackup?.syncMode === "bidirectional" || nextLocal?.syncState?.syncMode === "bidirectional";
        const diskPayload = isBidirectional ? sanitizeStoreForSyncFn(clean, { stripMachineOnly: true }) : clean;
        const nextDiskJson = JSON.stringify(diskPayload, null, 2);

        if (fsSync.existsSync(storePath)) {
          try {
            await readJsonStrictFn(storePath, { validate: isStoreShape });
            const rawExisting = await fs.readFile(storePath, "utf-8").catch(() => "");
            if (rawExisting && rawExisting.trim() === nextDiskJson.trim()) {
              const st = await fs.stat(storePath).catch(() => null);
              lastStoreMtime = st?.mtimeMs || Date.now();
              lastStoreSize = st?.size || 0;
              return;
            }
            await rotateBackupsFn(storePath, 3);
          } catch (err) {
            if (err instanceof CorruptFileError) {
              await enterRecoveryMode(err, storePath);
              throw new Error("RECOVERY_MODE_READONLY");
            }
            if (err?.code !== "ENOENT") throw err;
          }
        }

        await atomicWriteJsonFn(storePath, diskPayload);
        const st = await fs.stat(storePath).catch(() => null);
        lastStoreMtime = st?.mtimeMs || Date.now();
        lastStoreSize = st?.size || 0;
      });
    };
    const run = writeChain.then(op, op);
    writeChain = run.catch(() => {});
    return run;
  }

  /**
   * 双向同步从 NAS 拉取/合并完磁盘文件后，串行排入 writeChain 安全重加载 store 与 threads 并重新叠加本机 local-device.json。
   */
  function reloadAfterSync({ reloadThreads = true } = {}) {
    if (recoveryMode) return Promise.resolve({ ok: false, recoveryMode: true });
    const op = async () => {
      if (recoveryMode) return { ok: false, recoveryMode: true };
      const wsDir = getWorkspaceDirFn();
      const storePath = getStorePath();
      const bridgePath = getBridgeConfigPathFn();
      return withFileLock(storePath, async () => {
        let disk = null;
        try {
          disk = await readJsonStrictFn(storePath, {
            validate: isStoreShape,
            fallback: () => null,
          });
        } catch (err) {
          if (err instanceof CorruptFileError) {
            await enterRecoveryMode(err, storePath);
            return { ok: false, recoveryMode: true };
          }
          throw err;
        }

        if (disk) {
          normalizeLoadedStore(disk);
        }
        secrets = await loadSecretsFn().catch(() => secrets);
        localDeviceState = await loadLocalDeviceStateFn(wsDir).catch(() => localDeviceState);
        const { bridgeCfg, bst } = await safeLoadBridgeOverlay(bridgePath);
        applyBridgeOverlay(store, bridgeCfg);
        if (localDeviceState) applyLocalDeviceOverlayFn(store, localDeviceState);

        const st = await fs.stat(storePath).catch(() => null);
        if (st) {
          lastStoreMtime = st.mtimeMs;
          lastStoreSize = st.size;
        }
        if (bst) {
          lastBridgeConfigMtime = bst.mtimeMs;
          lastBridgeConfigSize = bst.size;
        }
        if (reloadThreads) {
          threadWarnings = [];
          threads = await loadAllThreadsFn(null, {
            onCorruptThread: (w) => threadWarnings.push(w),
          });
        }
        return { ok: true, recoveryMode: false };
      });
    };
    const run = writeChain.then(op, op);
    writeChain = run.catch(() => {});
    return run;
  }

  function markEntityDeleted(kind, entityId, deletedAt = Date.now()) {
    if (!["bots", "groups", "sections"].includes(kind) || !entityId) return;
    store.deletedEntities = normalizeDeletedEntities(store.deletedEntities, deletedAt);
    const arr = store.deletedEntities[kind].filter((x) => x.id !== entityId);
    arr.push({ id: String(entityId), deletedAt });
    store.deletedEntities[kind] = arr;
  }

  async function restoreBackup(backupName) {
    const storePath = getStorePath();
    const trimmed = String(backupName || "").trim();
    if (!/^store\.json\.bak\.[1-3]$/.test(trimmed)) {
      return {
        ok: false,
        error: "INVALID_BACKUP_NAME",
        message: `非法备份文件名（仅允许 store.json.bak.1 ~ store.json.bak.3）：${trimmed}`,
      };
    }

    const chosenPath = path.join(path.dirname(storePath), trimmed);
    if (!fsSync.existsSync(chosenPath)) {
      const backups = await listBackupsFn(storePath);
      return {
        ok: false,
        error: "BACKUP_NOT_FOUND",
        message: `未找到指定备份文件：${trimmed}`,
        backups,
      };
    }

    let parsed;
    try {
      const rawText = await fs.readFile(chosenPath, "utf-8");
      parsed = JSON.parse(rawText);
      if (!isStoreShape(parsed)) {
        throw new Error("Backup JSON schema invalid");
      }
    } catch (err) {
      return {
        ok: false,
        error: "CORRUPT_BACKUP",
        message: `备份文件已损坏，无法恢复：${err?.message || trimmed}`,
      };
    }

    await withFileLock(storePath, async () => {
      await atomicWriteJsonFn(storePath, parsed);
    });

    recoveryMode = false;
    recoveryInfo = null;
    const loadRes = await loadStore();
    return {
      ok: loadRes.ok !== false,
      restoredFrom: trimmed,
      recoveryMode,
      recoveryInfo,
      storeVersion: store.version,
    };
  }

  return {
    getStore: () => store,
    getThreads: () => threads,
    setThreads: (t) => {
      threads = t;
    },
    getSecrets: () => secrets,
    setSecrets: (s) => {
      secrets = s;
    },
    getLocalDeviceState: () => localDeviceState,
    setLocalDeviceState: (s) => {
      localDeviceState = s;
    },
    isRecoveryMode: () => recoveryMode,
    getThreadWarnings: () => [...threadWarnings],
    getRecoveryInfo: async () => {
      if (!recoveryMode) return null;
      const targetForBaks = recoveryInfo?.filePath || getStorePath();
      const backups = await listBackupsFn(targetForBaks).catch(() => []);
      return { ...recoveryInfo, backups, threadWarnings: [...threadWarnings] };
    },
    getStoreMeta: () => ({
      lastStoreMtime,
      lastStoreSize,
      lastBridgeConfigMtime,
      lastBridgeConfigSize,
    }),
    updateBridgeStat: (bst) => {
      lastBridgeConfigMtime = bst?.mtimeMs || Date.now();
      lastBridgeConfigSize = bst?.size || 0;
    },
    loadStore,
    persistStore,
    reloadAfterSync,
    markEntityDeleted,
    restoreBackup,
    syncExternalStoreChanges: (opts) => withFileLock(getStorePath(), () => syncExternalStoreChangesUnlocked(opts)),
  };
}
