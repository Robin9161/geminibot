import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  addArtifact,
  addTopicCard,
  appendCraftMemory,
  appendTimelineEntry,
  deleteArtifact,
  ensureSystemWorkDir,
  fetchUrlSummary,
  getCalendarMonthData,
  getCalendarYearData,
  getDrawerIndex,
  getPrivateDiaryRelPaths,
  getWorkspaceDir,
  isPrivateDiaryRef,
  loadArtifacts,
  loadTimeline,
  loadTopicCards,
  markTimelineRead,
  mutateTopicCards,
  readDrawerDoc,
  saveAttachment,
  saveDrawerDoc,
  searchReferenceSnippets,
  searchWorkspaceDocs,
  setDiaryMood,
  setDiaryPrivate,
  updateTopicCard,
} from "./drawer-store.mjs";
import {
  deleteCanvasDoc,
  loadCanvasDocs,
  openOrCreateCanvas,
  restoreCanvasVersion,
  saveCanvasDoc,
} from "./canvas-store.mjs";
import {
  clearFeishuPairCode,
  DEFAULT_FEISHU_CONFIG,
  dispatchFeishuMessage,
  generateFeishuPairCode,
  getDaemonStatus,
  getFeishuStatus,
  handleFeishuCardAction as bridgeHandleFeishuCardAction,
  handleFeishuMenuEvent,
  installFeishuDaemon,
  pushToFeishu,
  sendFeishuMessage,
  startFeishuBridge,
  stopFeishuBridge,
  testFeishuConnection,
  uninstallFeishuDaemon,
} from "./feishu-bridge.mjs";
import {
  DEFAULT_NAS_CONFIG,
  getNasEnvironmentInfo,
  getPlaintextWebdavWarning,
  normalizeTlsFingerprint,
  syncToNas,
  testNasConnection,
} from "./nas-sync.mjs";
import {
  applyAtlasProposal,
  ATLAS_TENDENCY_AXES,
  buildAtlasVisualCockpit,
  calibrateAtlasItem,
  compareMonthsInsights,
  computeAtlasEvolution,
  computeMonthlyInsights,
  detectMonthlyRecurringBlockers,
  generateAtlasProposal,
  generateMonthlyNarrative,
  getOnThisDayMemories,
  listAtlasSnapshots,
  loadPersonaAtlas,
  markAtlasAutoProposeDate,
  prewarmAtlasHostTelemetry,
  saveAtlasSnapshot,
  saveOnboardingInterviewToAtlas,
  savePersonaAtlas,
  updateAtlasTendencies,
} from "./persona-store.mjs";
import {
  checkAndPushDecisionReminders,
  computeCalibrationMetrics,
  computeCommitmentStats,
  computeWordsVsActions,
  createDecisionRecord,
  getDecisionRecord,
  getDueReviewItems,
  listDecisionRecords,
  reviewDecisionRecord,
} from "./decision-store.mjs";
import { generatePeriodDigest, listDigests, readDigest } from "./digest-store.mjs";
import {
  checkAndRunNightlyAiWorkReview,
  computeAiWorkTierCard,
  computeAiWorkTrend,
  exportLocalAiWorkSnapshot,
  exportRecentLocalAiWorkSnapshots,
  generateAiWorkReview,
  getAiWorkStatus,
  listAiWorkReviews,
  listAiWorkSnapshotDates,
  normalizeAiWorkReviewConfig,
  pruneOldSnapshots,
  pushAiWorkSummaryToFeishu,
  readAiWorkReview,
  summarizeAiWorkMonthByDate,
} from "./ai-work-review-store.mjs";
import {
  adoptRoleCardIntoStore,
  decodeRoleCard,
  encodeRoleCard,
  materializeArenaGroupPreset,
  normalizeBlindPkStats,
  recordBlindPkVote,
  synthesizePersonaFromWish,
} from "./lib/ai-playability.mjs";
import { ARENA_GROUP_PRESETS } from "./lib/arena-presets.mjs";
import { createClusterRuntime } from "./lib/cluster-runtime.mjs";
import { closeAllIndexDbs } from "./lib/index-db.mjs";
import { importMarkdownFolderReadOnly } from "./lib/markdown-import.mjs";
import {
  DEFAULT_BACKGROUND_MODEL,
  detectModelPool,
  getEffectiveModelCatalog,
  isLowTierModel,
  loadClusterDailyUsage,
  recordModelUsage,
  resolveBackgroundModel,
  summarizeQuotaBreakdown,
  syncBudgetPauseState,
} from "./lib/quota.mjs";
import { installRolePack, ROLE_PACKS } from "./lib/role-packs.mjs";
import { INDUSTRY_PACKS, PRESET_TEMPLATES, VALID_MODEL_ID_RE } from "./presets.mjs";
import {
  checkSystemHealth,
  fetchAgyUsage,
  generateCatchupDigest,
  resumeGroupPipeline,
  routeQuickCapture,
  runAgyStream,
  runAltModelCompare,
  runBlindPkCompare,
  runBotDmTurn,
  runCanvasRewrite,
  runGroupChatTurn,
  stopThreadJob,
} from "./runner.mjs";
import { getBridgeConfigPath, saveBridgeConfig } from "./bridge-config-store.mjs";
import { createLogger, installProcessErrorHandlers } from "./lib/log.mjs";
import { applyImportedPack, sanitizeMemories } from "./lib/pack-import.mjs";
import { createRoutineScheduler, getRoutinePrompt } from "./lib/routine-scheduler.mjs";
import { createStoreManager } from "./lib/store-manager.mjs";
import { getLocalDate, getLocalDayOfWeek, getLocalNow, isValidTimezone, setConfiguredTimezone } from "./lib/time.mjs";
import { validateToolArgs } from "./lib/tool-schema.mjs";
import { APP_URI, TOOLS_MANIFEST } from "./lib/tools-manifest.mjs";
import {
  ackWhatsNew,
  applyPluginUpdate,
  checkForUpdate,
  getCachedUpdateSummary,
  updatePreferences,
} from "./lib/update-manager.mjs";
import { APP_VERSION } from "./lib/version.mjs";
import {
  acquireWriterLease,
  clearServerHeartbeat,
  consumeInboxEvents,
  releaseWriterLease,
  renewWriterLease,
  writeServerHeartbeat,
} from "./lib/writer-lease.mjs";
import { loadSecrets, saveSecrets } from "./secrets-store.mjs";
import {
  appendThreadMessage,
  deleteThreadFile,
  deleteThreadMessage,
  patchThreadMessage,
  readThread,
  saveThread,
} from "./thread-store.mjs";

installProcessErrorHandlers("server");
const log = createLogger("server");

const SERVER_MODULE_DIR =
  typeof __dirname === "string" ? __dirname : path.dirname(fileURLToPath(import.meta.url));
const APP_HTML_PATH =
  process.env.GEMINIBOT_APP_HTML ||
  (fsSync.existsSync(path.join(SERVER_MODULE_DIR, "app.html"))
    ? path.join(SERVER_MODULE_DIR, "app.html")
    : path.resolve(SERVER_MODULE_DIR, "..", "bin", "app.html"));

const storeMgr = createStoreManager({
  defaultFeishuConfig: DEFAULT_FEISHU_CONFIG,
  defaultNasConfig: DEFAULT_NAS_CONFIG,
});
let store = storeMgr.getStore();
let threads = storeMgr.getThreads();
let secrets = storeMgr.getSecrets();
const activeJobs = new Map();
const aiWorkGenerateJobs = new Map();
let viewingThreadId = null;

function pruneAiWorkGenerateJobs() {
  if (aiWorkGenerateJobs.size <= 24) return;
  const entries = [...aiWorkGenerateJobs.entries()].sort((a, b) => (a[1].startedAt || 0) - (b[1].startedAt || 0));
  for (const [jid, j] of entries) {
    if (aiWorkGenerateJobs.size <= 24) break;
    if (j.status !== "running") aiWorkGenerateJobs.delete(jid);
  }
}

function syncRefs() {
  store = storeMgr.getStore();
  threads = storeMgr.getThreads();
  secrets = storeMgr.getSecrets();
  setConfiguredTimezone(store?.studio?.timezone);
}

async function buildDecisionSummary() {
  const records = await listDecisionRecords();
  const calibration = computeCalibrationMetrics(records);
  const commitmentStats = computeCommitmentStats(records);
  const due = getDueReviewItems(records);
  return {
    totalCount: records.length,
    dueCount: due.dueItems.length,
    eveCount: due.commitmentEveItems.length,
    upcomingCount: due.upcomingItems.length,
    dueItems: due.dueItems,
    commitmentEveItems: due.commitmentEveItems,
    upcomingItems: due.upcomingItems,
    calibration,
    commitmentStats,
  };
}

async function buildDecisionsOverviewPayload({ months = 2 } = {}) {
  const [records, atlas, topics] = await Promise.all([
    listDecisionRecords(),
    loadPersonaAtlas(store).catch(() => null),
    loadTopicCards().catch(() => []),
  ]);
  const calibration = computeCalibrationMetrics(records);
  const commitmentStats = computeCommitmentStats(records);
  const due = getDueReviewItems(records);
  const wordsVsActions = await computeWordsVsActions({
    atlas,
    records,
    topics,
    userProfile: store?.studio?.userProfile || null,
    months,
  });
  return {
    records,
    calibration,
    commitmentStats,
    due,
    wordsVsActions,
    decisionSummary: {
      totalCount: records.length,
      dueCount: due.dueItems.length,
      eveCount: due.commitmentEveItems.length,
      upcomingCount: due.upcomingItems.length,
      dueItems: due.dueItems,
      commitmentEveItems: due.commitmentEveItems,
      upcomingItems: due.upcomingItems,
      calibration,
      commitmentStats,
    },
  };
}

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPlainSafeObject(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return false;
  if (Object.prototype.hasOwnProperty.call(v, "__proto__")) return false;
  for (const k of Object.getOwnPropertyNames(v)) {
    if (FORBIDDEN_PROTO_KEYS.has(k)) return false;
  }
  return true;
}

function sanitizeTextField(raw, maxLen = 120) {
  return String(raw ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, maxLen);
}

function validateAndSanitizeStudioUpdate(data, curStudio = {}, tmpStoreForRouting = null) {
  if (!isPlainSafeObject(data)) {
    return { ok: false, error: "INVALID_STUDIO_PAYLOAD", message: "update_studio 参数必须为普通安全对象" };
  }

  let nextTimezone;
  if (data.timezone !== undefined) {
    const tzRaw = data.timezone === null ? "" : String(data.timezone).trim();
    if (tzRaw && !isValidTimezone(tzRaw)) {
      return { ok: false, error: "INVALID_TIMEZONE", message: `无效的 IANA 时区：${tzRaw}` };
    }
    nextTimezone = tzRaw;
  }

  let nextDefaultModel;
  if (Object.hasOwn(data, "defaultModel")) {
    const defRaw = data.defaultModel === null || data.defaultModel === undefined ? "" : String(data.defaultModel).trim();
    if (defRaw && !VALID_MODEL_ID_RE.test(defRaw)) {
      return { ok: false, error: "INVALID_MODEL_ID", message: `非法的默认模型 ID：${defRaw.slice(0, 40)}` };
    }
    nextDefaultModel = defRaw;
  }

  let nextUserProfile = null;
  if (data.userProfile !== undefined) {
    if (!isPlainSafeObject(data.userProfile)) {
      return { ok: false, error: "INVALID_USER_PROFILE", message: "userProfile 必须为普通对象" };
    }
    nextUserProfile = { ...(curStudio.userProfile || {}) };
    const profileCaps = { nickname: 64, role: 80, currentFocus: 200, globalRules: 400 };
    for (const [k, maxLen] of Object.entries(profileCaps)) {
      if (Object.hasOwn(data.userProfile, k)) {
        nextUserProfile[k] = sanitizeTextField(data.userProfile[k], maxLen);
      }
    }
  }

  let nextModules = null;
  if (data.modules !== undefined) {
    if (!isPlainSafeObject(data.modules)) {
      return { ok: false, error: "INVALID_MODULES", message: "modules 必须为普通对象" };
    }
    nextModules = { ...(curStudio.modules || {}) };
    for (const modKey of ["records", "board", "briefs", "reflect"]) {
      if (!Object.hasOwn(data.modules, modKey)) continue;
      const modVal = data.modules[modKey];
      if (!isPlainSafeObject(modVal)) {
        return { ok: false, error: "INVALID_MODULES", message: `modules.${modKey} 必须为普通对象` };
      }
      const prevMod = isPlainSafeObject(nextModules[modKey]) ? nextModules[modKey] : {};
      nextModules[modKey] = {
        ...prevMod,
        ...(Object.hasOwn(modVal, "icon") ? { icon: sanitizeTextField(modVal.icon, 16) } : {}),
        ...(Object.hasOwn(modVal, "name") ? { name: sanitizeTextField(modVal.name, 40) } : {}),
      };
    }
  }

  let nextTodayCards = null;
  if (data.todayCards !== undefined) {
    if (!isPlainSafeObject(data.todayCards)) {
      return { ok: false, error: "INVALID_TODAY_CARDS", message: "todayCards 必须为普通对象" };
    }
    nextTodayCards = { ...(curStudio.todayCards || {}) };
    for (const cardKey of ["briefing", "todo", "recent", "insights", "diary", "atlas", "decisions", "onThisDay", "aiWorkReview"]) {
      if (Object.hasOwn(data.todayCards, cardKey)) {
        nextTodayCards[cardKey] = Boolean(data.todayCards[cardKey]);
      }
    }
  }

  let nextCustomModels = null;
  if (data.customModels !== undefined) {
    if (!Array.isArray(data.customModels)) {
      return { ok: false, error: "INVALID_CUSTOM_MODELS", message: "customModels 必须为数组" };
    }
    if (data.customModels.length > 64) {
      return { ok: false, error: "TOO_MANY_CUSTOM_MODELS", message: "customModels 最多允许配置 64 个模型" };
    }
    const cleanedModels = [];
    const seenIds = new Set();
    for (const m of data.customModels) {
      if (!isPlainSafeObject(m)) {
        return { ok: false, error: "INVALID_CUSTOM_MODEL_ITEM", message: "自定义模型项必须为合法普通对象" };
      }
      const id = String(m.id ?? "").trim();
      if (!id || !VALID_MODEL_ID_RE.test(id)) {
        return { ok: false, error: "INVALID_MODEL_ID", message: `非法的模型 ID：${id.slice(0, 40)}` };
      }
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      const label = sanitizeTextField(m.label || id, 64) || id;
      const shortLabel = sanitizeTextField(m.shortLabel || label, 32) || label.slice(0, 32);
      cleanedModels.push({
        id,
        label,
        shortLabel,
        pool: ["gemini", "claude", "gpt", "other"].includes(m.pool) ? m.pool : detectModelPool(id),
        tier: ["low", "medium", "high", "xhigh"].includes(m.tier) ? m.tier : "medium",
        desc: sanitizeTextField(m.desc || "用户自定义模型", 120) || "用户自定义模型",
      });
    }
    nextCustomModels = cleanedModels;
  }

  let nextRouting = null;
  if (data.modelRouting !== undefined) {
    if (!isPlainSafeObject(data.modelRouting)) {
      return { ok: false, error: "INVALID_MODEL_ROUTING", message: "modelRouting 必须为普通对象" };
    }
    const prevRouting = curStudio.modelRouting || {};
    nextRouting = { ...prevRouting };
    if (Object.hasOwn(data.modelRouting, "autoFallback")) {
      nextRouting.autoFallback = Boolean(data.modelRouting.autoFallback);
    }
    if (Object.hasOwn(data.modelRouting, "geminiThreshold")) {
      const th = Number(data.modelRouting.geminiThreshold);
      if (Number.isFinite(th)) {
        nextRouting.geminiThreshold = Math.min(95, Math.max(5, Math.round(th)));
      }
    }
    for (const modKey of ["fallbackModel", "claudeFallbackModel"]) {
      if (Object.hasOwn(data.modelRouting, modKey)) {
        const mv = String(data.modelRouting[modKey] || "").trim();
        if (VALID_MODEL_ID_RE.test(mv)) {
          nextRouting[modKey] = mv;
        }
      }
    }
    if (Object.hasOwn(data.modelRouting, "backgroundModel")) {
      const bgCand = String(data.modelRouting.backgroundModel || "").trim();
      const effectiveCustomModels =
        nextCustomModels !== null ? nextCustomModels : Array.isArray(curStudio.customModels) ? curStudio.customModels : [];
      const mergedStoreForBg = {
        ...(tmpStoreForRouting || {}),
        studio: {
          ...curStudio,
          customModels: effectiveCustomModels,
        },
      };
      const resolvedFallback = resolveBackgroundModel(mergedStoreForBg, "");
      const safeFallback = VALID_MODEL_ID_RE.test(resolvedFallback) ? resolvedFallback : DEFAULT_BACKGROUND_MODEL;
      nextRouting.backgroundModel =
        bgCand && VALID_MODEL_ID_RE.test(bgCand) && isLowTierModel(bgCand, mergedStoreForBg)
          ? bgCand
          : safeFallback;
    }
    for (const capKey of ["dailyBudgetCap", "dailyBackgroundCap"]) {
      if (Object.hasOwn(data.modelRouting, capKey)) {
        const rawVal = data.modelRouting[capKey];
        const numVal = Number(rawVal);
        nextRouting[capKey] =
          rawVal === null || rawVal === undefined || rawVal === "" || !Number.isFinite(numVal) || numVal <= 0
            ? null
            : Math.floor(numVal);
      }
    }
  }

  let nextAiWorkReview = null;
  if (data.aiWorkReview !== undefined) {
    if (!isPlainSafeObject(data.aiWorkReview)) {
      return { ok: false, error: "INVALID_AI_WORK_REVIEW_CONFIG", message: "aiWorkReview 必须为普通对象" };
    }
    if (Object.hasOwn(data.aiWorkReview, "modelId")) {
      const m = String(data.aiWorkReview.modelId ?? "").trim();
      if (m && !VALID_MODEL_ID_RE.test(m)) {
        return { ok: false, error: "INVALID_MODEL_ID", message: `非法的复盘模型 ID：${m.slice(0, 40)}` };
      }
    }
    nextAiWorkReview = normalizeAiWorkReviewConfig(data.aiWorkReview, curStudio.aiWorkReview);
  }

  return {
    ok: true,
    nextTimezone,
    nextDefaultModel,
    nextUserProfile,
    nextModules,
    nextTodayCards,
    nextCustomModels,
    nextRouting,
    nextAiWorkReview,
  };
}

async function buildHealthReport({ forceRefreshUsage = false, feishuStatus: preFeishu = null, nasInfo: preNas = null } = {}) {
  const feishuStatus = preFeishu || getFeishuStatus(store.studio?.feishu);
  const nasInfo = preNas || getNasEnvironmentInfo();
  const base = await checkSystemHealth({
    store,
    feishuStatus,
    nasInfo,
    forceRefreshUsage,
  }).catch((err) => {
    log.warn("系统体检 checkSystemHealth 失败", { error: err });
    return { overall: "warn", checks: [], missedRoutines: [], usage: null };
  });
  const recoveryInfo = await storeMgr.getRecoveryInfo();
  const threadWarnings = storeMgr.getThreadWarnings();
  const isRec = storeMgr.isRecoveryMode();
  const checks = Array.isArray(base?.checks) ? [...base.checks] : [];
  if (threadWarnings.length > 0) {
    checks.unshift({
      id: "threads",
      label: "对话记录完整性预警",
      ok: true,
      warn: true,
      detail: `检测到 ${threadWarnings.length} 个对话记录损坏已隔离降级（${threadWarnings.map((w) => w.threadId).join("、")}），未影响工作台启动`,
    });
  }
  if (isRec && recoveryInfo) {
    checks.unshift({
      id: "recovery",
      label: "数据存储恢复模式（只读保护）",
      ok: false,
      warn: true,
      detail: `${path.basename(recoveryInfo.filePath || "store.json")} 解析失败，已隔离为 ${path.basename(recoveryInfo.quarantinePath || "")}，请从历史备份恢复。`,
    });
    return {
      ...base,
      overall: "error",
      checks,
      recoveryMode: true,
      recoveryInfo,
      threadWarnings,
    };
  }
  return {
    ...base,
    overall: threadWarnings.length > 0 && base?.overall === "ok" ? "warn" : base?.overall || "ok",
    checks,
    recoveryMode: false,
    recoveryInfo: null,
    threadWarnings,
  };
}

let inboxBusy = false;
async function processServerInbox() {
  if (inboxBusy || storeMgr.isRecoveryMode()) return;
  inboxBusy = true;
  try {
    await consumeInboxEvents({
      handler: async (evt) => {
        await syncExternalStoreChanges({ includeThreads: false });
        secrets = await loadSecrets();
        storeMgr.setSecrets(secrets);
        if (evt.kind === "message") {
          await handleFeishuIncoming(evt);
        } else if (evt.kind === "card_action") {
          const cardRes = await handleFeishuCardAction(evt);
          if (cardRes?.card?.data) {
            await sendFeishuMessage({
              chatId: evt.chatId || store.studio?.feishu?.defaultChatId || "",
              openId: evt.openId || "",
              appId: store.studio?.feishu?.appId || "",
              appSecret: secrets.feishuAppSecret || "",
              card: cardRes.card.data,
            });
          }
        } else if (evt.kind === "bot_menu") {
          await handleFeishuBotMenu(evt);
        } else {
          log.warn("忽略未知 inbox 事件类型", { kind: evt?.kind });
        }
      },
    });
  } catch (err) {
    log.error("消费飞书 inbox 事件失败", { error: err });
  } finally {
    inboxBusy = false;
  }
}

async function ensureServerLeaseAndInbox() {
  if (storeMgr.isRecoveryMode()) return;
  await writeServerHeartbeat().catch((err) => log.warn("写入 server 状态失败", { error: err }));
  const leaseRes = await acquireWriterLease({ owner: "server", pid: process.pid }).catch((err) => {
    log.warn("获取 server 写入租约失败", { error: err });
    return { ok: false, error: err?.message || "LEASE_ERROR" };
  });
  if (!leaseRes?.ok) {
    log.warn("未能持有 server 写入租约，跳过本轮 inbox 消费", {
      reason: leaseRes?.reason || null,
      holder: leaseRes?.lease?.owner || null,
      error: leaseRes?.error || "LEASE_BUSY",
    });
    return;
  }
  await processServerInbox();
}

function assertWritableMode() {
  if (storeMgr.isRecoveryMode()) {
    throw new Error("RECOVERY_MODE_READONLY");
  }
}

let shuttingDown = false;
async function cleanupServerLease() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await clusterRuntime?.stop?.();
  } catch {}
  stopFeishuBridge();
  closeAllIndexDbs();
  await Promise.allSettled([
    releaseWriterLease({ owner: "server", pid: process.pid }),
    clearServerHeartbeat({ pid: process.pid }),
  ]);
}
process.on("SIGTERM", () => void cleanupServerLease().finally(() => process.exit(0)));
process.on("SIGINT", () => void cleanupServerLease().finally(() => process.exit(0)));
process.stdin?.on("end", () => {
  void cleanupServerLease();
});

const persistThread = (tid) =>
  saveThread(tid, threads[tid] || []).then((res) => {
    clusterRuntime?.markDirtyRelPaths?.(["state/store.json", `state/threads/${tid}.jsonl`]);
    return res;
  });

async function loadStore() {
  const res = await storeMgr.loadStore();
  syncRefs();
  return res;
}

function persistStore() {
  return storeMgr.persistStore().then((res) => {
    clusterRuntime?.markDirtyRelPaths?.(["state/store.json"]);
    return res;
  });
}

async function syncExternalStoreChanges(opts) {
  const changed = await storeMgr.syncExternalStoreChanges(opts);
  syncRefs();
  return changed;
}

async function restoreStoreBackup(backupName) {
  const res = await storeMgr.restoreBackup(backupName);
  syncRefs();
  return res;
}

async function persistBridgeConfig() {
  if (storeMgr.isRecoveryMode()) {
    throw new Error("RECOVERY_MODE_READONLY");
  }
  await saveBridgeConfig({
    feishu: store.studio?.feishu,
    nasBackup: store.studio?.nasBackup,
  });
  const bst = await fs.stat(getBridgeConfigPath()).catch(() => null);
  storeMgr.updateBridgeStat(bst);
}

async function ensureServerFeishuBridgeIfHost() {
  if (storeMgr.isRecoveryMode()) return getFeishuStatus(store.studio?.feishu);
  if (
    store.studio?.feishu?.enabled &&
    store.studio?.feishu?.appId &&
    secrets.feishuAppSecret &&
    !getDaemonStatus().running
  ) {
    return startFeishuBridge({
      store,
      appSecret: secrets.feishuAppSecret,
      persistStore: persistBridgeAndStore,
      saveAttachmentFn: saveAttachment,
      syncBeforeAuthFn: () => syncExternalStoreChanges({ includeThreads: false }),
      clusterRuntime,
      onIncomingMessage: handleFeishuIncoming,
      onCardAction: handleFeishuCardAction,
      onBotMenu: handleFeishuBotMenu,
    }).catch((err) => {
      log.error("启动飞书长连接失败", { error: err });
      return getFeishuStatus(store.studio?.feishu);
    });
  }
  stopFeishuBridge();
  return getFeishuStatus(store.studio?.feishu);
}

const clusterRuntime = createClusterRuntime({
  getStore: () => store,
  getThreads: () => threads,
  getSecrets: () => secrets,
  reloadSecretsFn: async () => {
    secrets = await loadSecrets();
    storeMgr.setSecrets(secrets);
    return secrets;
  },
  getStoreMgrFn: () => storeMgr,
  persistStoreFn: persistStore,
  getWorkspaceDirFn: getWorkspaceDir,
  canRunClusterTasksFn: () => !storeMgr.isRecoveryMode(),
  onBecomeFeishuHost: async () => {
    await ensureServerFeishuBridgeIfHost();
  },
  onLoseFeishuHost: async () => {
    stopFeishuBridge();
  },
  pushToFeishuFn: pushToFeishu,
  sendFeishuMessageFn: sendFeishuMessage,
  beforeSyncExportFn: async ({ workspaceDir: wsDir, deviceIdentity }) => {
    if (store.studio?.aiWorkReview?.enabled === false) return;
    await exportRecentLocalAiWorkSnapshots({
      days: 7,
      workspaceDir: wsDir,
      store,
      deviceIdentity,
      force: false,
    }).catch(() => null);
  },
  onExecuteDispatchTaskFn: async (task, { selfDevice, deliverLaterFn }) => {
    if (storeMgr.isRecoveryMode()) return { silent: true };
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
      persistStore: persistBridgeAndStore,
      persistThread,
      activeJobs,
      getViewingThreadId: () => viewingThreadId,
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

function serializeJob(job) {
  if (!job) return null;
  return {
    jobId: job.jobId,
    status: job.status,
    botId: job.botId,
    botName: job.botName,
    avatarId: job.avatarId || "diary",
    avatarDataUrl: job.avatarDataUrl || null,
    avatarShape: job.avatarShape || "blob",
    color: job.color || "#E87D3E",
    modelId: job.modelId || "",
    phaseLabel: job.phaseLabel || "💭 正在思考…",
    streamText: job.streamText || "",
    screenPreview: job.screenPreview || null,
    queueNames: job.queueNames || [],
    pipelineSteps: job.pipelineSteps || [],
    pausedState: job.pausedState
      ? {
          pausedAfterBotName: job.pausedState.pausedAfterBotName,
          nextBotName: job.pausedState.nextBotName,
        }
      : null,
    queuedCount: (job.followupQueue || []).length,
  };
}

function serializeActiveJobs() {
  const out = {};
  for (const [tid, j] of activeJobs.entries()) out[tid] = serializeJob(j);
  return out;
}

const routineScheduler = createRoutineScheduler({
  getStore: () => store,
  getThreads: () => threads,
  persistStore,
  persistThread,
  activeJobs,
  getViewingThreadId: () => viewingThreadId,
  runBotDmTurnFn: runBotDmTurn,
  pushToFeishuFn: pushToFeishu,
  getSecrets: () => secrets,
  getWorkspaceDirFn: getWorkspaceDir,
  isRecoveryModeFn: () => storeMgr.isRecoveryMode(),
  canExecuteAutoRoutineFn: () => !clusterRuntime.isBidirectionalActive() || clusterRuntime.isHoldingFeishuHost(),
  claimClusterRunFn: (p) => clusterRuntime.claimClusterRun(p),
  completeClusterRunFn: (p) => clusterRuntime.completeClusterRun(p),
  getClusterDailyUsageFn: () => loadClusterDailyUsage(),
});

async function persistBridgeAndStore() {
  await persistBridgeConfig();
  await persistStore();
}

async function handleFeishuIncoming(msg) {
  await dispatchFeishuMessage({
    store,
    threads,
    persistStore: persistBridgeAndStore,
    persistThread,
    activeJobs,
    getViewingThreadId: () => viewingThreadId,
    loadSecretsFn: loadSecrets,
    secrets,
    clusterRuntime,
    ...msg,
    replyFn:
      msg.replyFn ||
      ((opts) =>
        sendFeishuMessage({
          chatId: msg.chatId || store.studio?.feishu?.defaultChatId || "",
          openId: msg.openId || msg.senderOpenId || msg.senderId || "",
          appId: store.studio?.feishu?.appId || "",
          appSecret: secrets.feishuAppSecret || "",
          ...opts,
        })),
  });
}

async function handleFeishuCardAction(payload) {
  const evt = payload && typeof payload === "object" && "val" in payload ? payload : { val: payload };
  return bridgeHandleFeishuCardAction({
    ...evt,
    store,
    threads,
    persistStore: persistBridgeAndStore,
    persistThread,
    activeJobs,
    getViewingThreadId: () => viewingThreadId,
    clusterRuntime,
    loadSecretsFn: loadSecrets,
    secrets,
  });
}

async function handleFeishuBotMenu(payload) {
  return handleFeishuMenuEvent({
    ...payload,
    store,
    threads,
    persistStore: persistBridgeAndStore,
    clusterRuntime,
    loadSecretsFn: loadSecrets,
    secrets,
  });
}

setInterval(() => {
  routineScheduler.tickAutoRoutines();
}, 30_000).unref();

// Weekly Sunday auto-reflection for Living Self-Atlas & Lightweight NAS mirror scheduler
const serverStartupNow = getLocalNow();
let lastNasAutoCheckMs = 0;
let lastSundayCheckDate = "";
let decisionReminderBusy = false;
let lastAiWorkSnapshotExportMs = 0;
let lastAiWorkPruneDate = "";
let aiWorkNightlyBusy = false;

setTimeout(() => {
  if (process.env.GEMINIBOT_DISABLE_UPDATE_CHECK === "1") return;
  void checkForUpdate({ force: false }).catch(() => {});
}, 5_000).unref();

setTimeout(() => {
  if (storeMgr.isRecoveryMode()) return;
  if (process.env.GEMINIBOT_DISABLE_HOST_LOG_SCAN === "1") return;
  if (store.studio?.aiWorkReview?.enabled === false) return;
  void computeAiWorkTierCard({ days: 7, store }).catch(() => {});
  void prewarmAtlasHostTelemetry({ store, threads }).catch(() => {});
}, 1_200).unref();

setTimeout(async () => {
  if (storeMgr.isRecoveryMode()) return;
  if (process.env.GEMINIBOT_DISABLE_HOST_LOG_SCAN === "1") return;
  if (store.studio?.aiWorkReview?.enabled === false) return;
  try {
    const devIdent = await clusterRuntime.getDeviceIdentity().catch(() => null);
    const exp = await exportRecentLocalAiWorkSnapshots({ days: 7, store, deviceIdentity: devIdent }).catch(() => null);
    if (exp?.changedRelPaths?.length) clusterRuntime.markDirtyRelPaths(exp.changedRelPaths);
    lastAiWorkSnapshotExportMs = Date.now();
  } catch {}
}, 15_000).unref();

setInterval(async () => {
  if (storeMgr.isRecoveryMode()) return;
  const checkNowMs = Date.now();
  const { date, hhmm } = getLocalNow(checkNowMs);
  const localDay = getLocalDayOfWeek(checkNowMs);

  // 1) 定期静默导出本机当日 AI 协作轻量快照（仅变化时写盘并同步），每日清理过期快照
  if (store.studio?.aiWorkReview?.enabled !== false && checkNowMs - lastAiWorkSnapshotExportMs >= 15 * 60_000) {
    lastAiWorkSnapshotExportMs = checkNowMs;
    try {
      const devIdent = await clusterRuntime.getDeviceIdentity().catch(() => null);
      const exp = await exportLocalAiWorkSnapshot({ date, store, deviceIdentity: devIdent }).catch(() => null);
      if (exp?.changed && exp?.relPath) clusterRuntime.markDirtyRelPaths(exp.relPath);
      if (lastAiWorkPruneDate !== date) {
        lastAiWorkPruneDate = date;
        await pruneOldSnapshots({
          retentionDays: store.studio?.aiWorkReview?.snapshotRetentionDays || 90,
          today: date,
        }).catch(() => {});
      }
    } catch {}
  }

  // 2) 每晚（默认 22:30）全集群幂等触发 AI 协作复盘并推送精简飞书摘要
  const isAiWorkAuthority =
    !clusterRuntime.isBidirectionalActive() ||
    clusterRuntime.isHoldingFeishuHost() ||
    !store.studio?.feishu?.enabled;
  if (!aiWorkNightlyBusy && !store.studio?.vacationMode && isAiWorkAuthority) {
    aiWorkNightlyBusy = true;
    try {
      const leaseRes = await acquireWriterLease({ owner: "server", pid: process.pid }).catch(() => ({ ok: false }));
      if (leaseRes?.ok) {
        const devIdent = await clusterRuntime.getDeviceIdentity().catch(() => null);
        const nightRes = await checkAndRunNightlyAiWorkReview({
          store,
          secrets,
          pushToFeishuFn: pushToFeishu,
          claimClusterRunFn: (p) => clusterRuntime.claimClusterRun(p),
          completeClusterRunFn: (p) => clusterRuntime.completeClusterRun(p),
          startupDate: serverStartupNow.date,
          startupHhmm: serverStartupNow.hhmm,
          nowMs: checkNowMs,
          runAgyStreamFn: runAgyStream,
          persistStoreFn: persistStore,
          deviceIdentity: devIdent,
        });
        if (nightRes?.relPath) {
          clusterRuntime.markDirtyRelPaths([
            nightRes.relPath,
            ...(nightRes.exportedSnapshotRelPath ? [nightRes.exportedSnapshotRelPath] : []),
            "state/store.json",
          ]);
        }
      }
    } catch (err) {
      log.warn("每晚 AI 协作复盘检查异常", { error: err?.message });
    } finally {
      aiWorkNightlyBusy = false;
    }
  }

  if (
    !decisionReminderBusy &&
    store.studio?.feishu?.enabled &&
    !store.studio?.vacationMode &&
    (!clusterRuntime.isBidirectionalActive() || clusterRuntime.isHoldingFeishuHost())
  ) {
    decisionReminderBusy = true;
    try {
      const leaseRes = await acquireWriterLease({ owner: "server", pid: process.pid }).catch((err) => {
        log.warn("检查决策/承诺到期提醒前获取写入租约异常", { error: err });
        return { ok: false, error: err?.message || "LEASE_ERROR" };
      });
      if (leaseRes?.ok) {
        await checkAndPushDecisionReminders({
          store,
          secrets,
          pushToFeishuFn: pushToFeishu,
          today: date,
          claimClusterRunFn: (p) => clusterRuntime.claimClusterRun(p),
          completeClusterRunFn: (p) => clusterRuntime.completeClusterRun(p),
        });
      } else {
        log.warn("未持有 server 写入租约，跳过本轮决策/承诺提醒推送", {
          reason: leaseRes?.reason || null,
          holder: leaseRes?.lease?.owner || null,
        });
      }
    } catch (err) {
      log.warn("决策/承诺到期提醒推送检查异常", { error: err });
    } finally {
      decisionReminderBusy = false;
    }
  }
  if (!store.studio?.vacationMode && localDay === 0 && hhmm >= "20:00" && lastSundayCheckDate !== date) {
    lastSundayCheckDate = date;
    try {
      const clusterDailyUsage = await loadClusterDailyUsage({ today: date }).catch(() => null);
      const budgetSync = syncBudgetPauseState(store, { today: date, isBackground: true, clusterDailyUsage });
      if (budgetSync.changed) {
        await persistStore().catch(() => {});
      }
      if (!budgetSync.check.allowed) {
        log.warn("触发每日调用预算上限，已自动暂停周日人物志自动洞察提案", {
          date,
          reason: budgetSync.check.reason,
        });
      } else {
        const atlas = await loadPersonaAtlas(store);
        if (atlas.lastAutoProposeDate !== date && !atlas.pendingProposal) {
          const atlasClaim = clusterRuntime.isBidirectionalActive()
            ? await clusterRuntime.claimClusterRun({ kind: "atlas_proposal", key: "sunday", date })
            : { claimed: true };
          if (atlasClaim?.claimed) {
            try {
              const propRes = await generateAtlasProposal({ store, threads, isAuto: true, runAgyStream });
              if (propRes?.ok) {
                await persistStore().catch(() => {});
                await markAtlasAutoProposeDate(store, date);
                clusterRuntime.markDirtyRelPaths(["state/persona-atlas.json", "state/store.json"]);
                await clusterRuntime.completeClusterRun({ kind: "atlas_proposal", key: "sunday", date, status: "done" });
              } else {
                log.warn("周日人物志自动洞察提案生成降级，跳过更新 lastAutoProposeDate", { error: propRes?.error });
                await clusterRuntime.completeClusterRun({ kind: "atlas_proposal", key: "sunday", date, status: "failed" });
              }
            } catch (propErr) {
              await clusterRuntime.completeClusterRun({ kind: "atlas_proposal", key: "sunday", date, status: "failed", error: propErr?.message });
              throw propErr;
            }
          }
        }
      }
    } catch (err) {
      log.warn("周日人物志自动洞察提案生成失败", { error: err });
    }
  }

  const cfg = store.studio?.nasBackup;
  if (!cfg?.enabled || cfg.syncMode === "bidirectional" || !cfg.schedule || cfg.schedule === "manual") return;
  const intervalMs = cfg.schedule === "6h" ? 6 * 3600_000 : 24 * 3600_000;
  if (Date.now() - lastNasAutoCheckMs < Math.min(intervalMs, 30 * 60_000)) return;
  lastNasAutoCheckMs = Date.now();
  try {
    const res = await syncToNas({ ...cfg, webdavPass: secrets.nasWebdavPass || "" });
    cfg.lastSyncAt = res.syncedAt;
    cfg.lastStatus = res.message;
    cfg.lastFilesSynced = res.filesSynced;
    cfg.lastError = "";
    await persistStore();
  } catch (e) {
    cfg.lastError = e.message;
    log.error("NAS 自动镜像同步失败", { error: e });
    await persistStore();
  }
}, 60_000).unref();

setInterval(() => {
  if (storeMgr.isRecoveryMode()) return;
  void syncExternalStoreChanges({ includeThreads: true });
}, 12_000).unref();

setInterval(() => {
  if (storeMgr.isRecoveryMode()) return;
  void writeServerHeartbeat().catch((err) => log.warn("写入 server 状态失败", { error: err }));
  void renewWriterLease({ owner: "server", pid: process.pid }).catch((err) =>
    log.warn("续期 server 写入租约失败", { error: err })
  );
}, 15_000).unref();

setInterval(() => {
  void processServerInbox();
}, 2_000).unref();

await loadStore();
await ensureServerLeaseAndInbox();
log.info("GeminiBot MCP Server 初始化完成", { version: APP_VERSION, recoveryMode: storeMgr.isRecoveryMode() });
clusterRuntime.start();
if (!storeMgr.isRecoveryMode() && !clusterRuntime.isBidirectionalActive() && store.studio?.feishu?.enabled && store.studio?.feishu?.appId && secrets.feishuAppSecret && !getDaemonStatus().running) {
  void startFeishuBridge({
    store,
    appSecret: secrets.feishuAppSecret,
    persistStore: persistBridgeAndStore,
    saveAttachmentFn: saveAttachment,
    syncBeforeAuthFn: () => syncExternalStoreChanges({ includeThreads: false }),
    clusterRuntime,
    onIncomingMessage: handleFeishuIncoming,
    onCardAction: handleFeishuCardAction,
    onBotMenu: handleFeishuBotMenu,
  }).catch((err) => {
    log.error("启动飞书长连接桥接失败", { error: err });
  });
}

const server = new Server(
  { name: "geminibot-studio", version: APP_VERSION },
  { capabilities: { tools: {}, resources: {} } }
);

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: APP_URI,
      name: "GeminiBot Studio",
      mimeType: "text/html;profile=mcp-app",
      _meta: { ui: { prefersBorder: false } },
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  if (req.params.uri !== APP_URI) throw new Error("Unknown URI");
  const html = await fs.readFile(APP_HTML_PATH, "utf-8");
  return {
    contents: [{ uri: APP_URI, mimeType: "text/html;profile=mcp-app", text: html, _meta: { ui: { prefersBorder: false } } }],
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS_MANIFEST,
}));

const ok = (structuredContent, text = "ok") => ({ content: [{ type: "text", text }], structuredContent });

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: rawArgs = {} } = req.params;
  const validation = validateToolArgs(name, rawArgs);
  if (!validation.ok) {
    log.warn("MCP 工具参数校验失败", { tool: name, error: validation.error, details: validation.details });
    return ok({ ok: false, error: validation.error, details: validation.details }, "参数校验失败");
  }
  const args = validation.data;

  try {
  if (name === "open_geminibot") {
    const idx = await getDrawerIndex();
    return ok({ initialThreadId: args.threadId || null, counts: idx.counts }, `已打开 GeminiBot v${APP_VERSION}`);
  }

  if (name === "app_bootstrap") {
    if (!storeMgr.isRecoveryMode()) {
      await syncExternalStoreChanges({ includeThreads: false });
    }
    const [idx, canvasDocs, atlas, onThisDay, decisionSummary, aiWorkSummary] = await Promise.all([
      getDrawerIndex().catch((err) => {
        log.warn("读取抽屉索引失败", { error: err });
        return { counts: {}, topics: [], docs: [] };
      }),
      loadCanvasDocs().catch((err) => {
        log.warn("读取画布文档失败", { error: err });
        return [];
      }),
      loadPersonaAtlas(store).catch((err) => {
        log.warn("读取人物志失败", { error: err });
        return {};
      }),
      getOnThisDayMemories().catch((err) => {
        log.warn("读取历史记忆回响失败", { error: err });
        return [];
      }),
      buildDecisionSummary().catch((err) => {
        log.warn("读取复盘账本摘要失败", { error: err });
        return null;
      }),
      getAiWorkStatus({ store }).catch((err) => {
        log.warn("读取每日 AI 协作复盘摘要失败", { error: err });
        return null;
      }),
    ]);
    const feishuStatus = getFeishuStatus(store.studio?.feishu);
    const nasInfo = getNasEnvironmentInfo();
    const health = await buildHealthReport({ forceRefreshUsage: false, feishuStatus, nasInfo });
    const [clusterDailyUsage, updateInfo] = await Promise.all([
      loadClusterDailyUsage({ days: 14 }).catch(() => null),
      getCachedUpdateSummary().catch(() => null),
    ]);
    return ok({
      bots: store.bots,
      groups: store.groups,
      sections: store.sections,
      presets: PRESET_TEMPLATES,
      arenaPresets: ARENA_GROUP_PRESETS,
      industryPacks: INDUSTRY_PACKS,
      rolePacks: ROLE_PACKS,
      models: getEffectiveModelCatalog(store),
      quotaSummary: summarizeQuotaBreakdown(store, { days: 14, clusterDailyUsage }),
      blindPkStats: normalizeBlindPkStats(store.studio?.modelRouting?.blindPkStats),
      studio: store.studio || {},
      activeJobs: serializeActiveJobs(),
      counts: { ...(idx.counts || {}), canvasDocs: canvasDocs.length },
      unreadTimelineCount: idx.counts?.unreadTimeline || 0,
      pendingAtlasCount: atlas?.pendingProposal?.changes?.length || 0,
      onThisDay,
      decisionSummary,
      aiWorkSummary,
      feishuStatus,
      daemonStatus: getDaemonStatus(),
      nasInfo,
      clusterSummary: clusterRuntime.getStatus(),
      health,
      updateInfo,
      recoveryMode: Boolean(health?.recoveryMode),
      recoveryInfo: health?.recoveryInfo || null,
    });
  }

  if (name === "app_get_thread") {
    const tid = args.threadId;
    if (args.markRead !== false) {
      viewingThreadId = tid;
      if (!storeMgr.isRecoveryMode()) {
        const b = store.bots.find((x) => x.id === tid);
        const g = store.groups.find((x) => x.id === tid);
        if (b && b.unreadCount) { b.unreadCount = 0; void persistStore().catch(() => {}); }
        if (g && g.unreadCount) { g.unreadCount = 0; void persistStore().catch(() => {}); }
      }
    }
    const res = await readThread(tid, {
      beforeId: args.beforeId || null,
      sinceId: args.sinceId || null,
      limit: args.limit ?? 160,
      hydrate: true,
    });
    if (!args.beforeId && !args.sinceId && (!args.limit || args.limit >= 160) && res.totalCount <= 160) {
      threads[tid] = res.messages;
    }
    return ok({
      threadId: tid,
      messages: res.messages,
      totalCount: res.totalCount,
      hasMore: res.hasMore,
      activeJob: serializeJob(activeJobs.get(tid)),
      activeJobs: serializeActiveJobs(),
    });
  }

  if (name === "app_chat_send") {
    assertWritableMode();
    const { threadId, isGroup = false, text = "", effort = "medium", modelOverride = null, refs = [], attachments = [], activeCanvas = null, forceOverride = false } = args;
    const clean = String(text).trim();
    if (!clean && !attachments?.length) return ok({ ok: false });
    const effText = clean || "请分析我发来的附件内容。";

    const existingJob = activeJobs.get(threadId);
    if ((!existingJob || existingJob.cancelled) && !forceOverride && clusterRuntime.isBidirectionalActive()) {
      const remoteLock = await clusterRuntime.getRemoteJobLock(threadId).catch(() => null);
      if (remoteLock) {
        return ok({
          ok: false,
          error: "REMOTE_DEVICE_BUSY",
          busyDevice: remoteLock,
          message: `该会话当前正在设备「${remoteLock.deviceName}」运行中，可稍候再试或点击「强行接管」抢占发送锁（原设备当轮后台进程不会中止，回复后仍可能写回会话）。`,
        });
      }
    }

    const selfDevMeta = clusterRuntime.isBidirectionalActive()
      ? await clusterRuntime.getDeviceIdentity().catch(() => null)
      : null;
    const nick = store.studio?.userProfile?.nickname || "你";
    const userMsg = {
      id: `u-${Date.now()}-${crypto.randomUUID().slice(0, 5)}`,
      sender: "user",
      senderName: nick,
      text: effText,
      ...(selfDevMeta?.deviceId ? { deviceId: selfDevMeta.deviceId } : {}),
      ...(selfDevMeta?.name ? { deviceName: selfDevMeta.name } : {}),
      ...(refs?.length ? { refLabels: refs.map((r) => `${r.kind}:${r.label}`) } : {}),
      ...(attachments?.length ? { attachments: attachments.map((a) => ({ id: a.id, kind: a.kind, name: a.name, isImage: a.isImage, relPath: a.relPath, previewDataUrl: a.previewDataUrl || null, url: a.url || "" })) } : {}),
      ts: Date.now(),
    };
    threads[threadId] ||= [];
    threads[threadId].push(userMsg);

    if (existingJob && !existingJob.cancelled) {
      existingJob.followupQueue ||= [];
      existingJob.followupQueue.push({
        text: effText,
        userMsgId: userMsg.id,
        modelOverride: modelOverride ?? null,
        effort,
        refs,
        attachments,
        activeCanvas,
        isRoutine: false,
        isAutoRoutine: false,
        isUntrustedInput: false,
        untrustedSource: "feishu",
        onReplyComplete: null,
      });
      await appendThreadMessage(threadId, userMsg);
      clusterRuntime.markDirtyRelPaths(["state/store.json", `state/threads/${threadId}.jsonl`]);
      await persistStore();
      return ok({ ok: true, queued: true, userMsg, activeJob: serializeJob(existingJob) });
    }

    const runWithRemoteLock = async (fn, lockBotName = "") => {
      let lockTimer = null;
      if (clusterRuntime.isBidirectionalActive()) {
        await clusterRuntime.acquireRemoteJobLock({ threadId, botName: lockBotName }).catch(() => {});
        lockTimer = setInterval(() => {
          void clusterRuntime.renewRemoteJobLock(threadId).catch(() => {});
        }, 60_000);
        lockTimer?.unref?.();
      }
      try {
        await fn();
      } finally {
        if (lockTimer !== null) clearInterval(lockTimer);
        if (clusterRuntime.isBidirectionalActive()) {
          await clusterRuntime.releaseRemoteJobLock(threadId).catch(() => {});
        }
      }
    };

    if (isGroup) {
      const g = store.groups.find((x) => x.id === threadId);
      if (g) { g.updatedAt = userMsg.ts; g.lastPreview = `${nick}: ${effText.slice(0, 48)}`; }
      await appendThreadMessage(threadId, userMsg);
      clusterRuntime.markDirtyRelPaths(["state/store.json", `state/threads/${threadId}.jsonl`]);
      await persistStore();
      void runWithRemoteLock(
        () => runGroupChatTurn({ store, threads, persistStore, persistThreadFn: persistThread, activeJobs, getViewingThreadId: () => viewingThreadId, groupId: threadId, userText: effText, effort, modelOverride, refs, attachments, deviceContext: selfDevMeta ? { deviceId: selfDevMeta.deviceId, deviceName: selfDevMeta.name, platform: selfDevMeta.platform } : null }),
        g?.name || ""
      );
    } else {
      const b = store.bots.find((x) => x.id === threadId);
      if (b) { b.updatedAt = userMsg.ts; b.lastPreview = effText.slice(0, 52); }
      await appendThreadMessage(threadId, userMsg);
      clusterRuntime.markDirtyRelPaths(["state/store.json", `state/threads/${threadId}.jsonl`]);
      await persistStore();
      void runWithRemoteLock(
        () => runBotDmTurn({ store, threads, persistStore, persistThreadFn: persistThread, activeJobs, getViewingThreadId: () => viewingThreadId, botId: threadId, userText: effText, userMsgId: userMsg.id, effort, modelOverride, refs, attachments, activeCanvas, deviceContext: selfDevMeta ? { deviceId: selfDevMeta.deviceId, deviceName: selfDevMeta.name, platform: selfDevMeta.platform } : null }),
        b?.name || ""
      );
    }
    return ok({ ok: true, userMsg, activeJob: serializeJob(activeJobs.get(threadId)) });
  }

  if (name === "app_msg_action") {
    const { action, threadId, isGroup, msgId, altModelId, feedback, targetId, targetIsGroup, text, title, category, sourceRoleId, sourceRoleName } = args;
    if (action === "pin_topic") {
      assertWritableMode();
      const card = await addTopicCard({ title: title || String(text || "").slice(0, 46), category: category || "核心议题", note: String(text || "").slice(0, 180) });
      return ok({ ok: true, card });
    }
    if (action === "save_artifact") {
      assertWritableMode();
      const art = await addArtifact({
        title: title || String(text || "").split(/\n+/)[0].replace(/[#*`>]/g, "").slice(0, 48),
        category: category || "成稿沉淀",
        content: text || "",
        sourceRoleId: sourceRoleId || "",
        sourceRoleName: sourceRoleName || "",
        sourceThreadId: threadId || "",
      });
      return ok({ ok: true, artifact: art });
    }
    if (action === "insert_divider") {
      assertWritableMode();
      stopThreadJob(activeJobs, threadId);
      const b = store.bots.find((x) => x.id === threadId);
      if (b) b.agySessionId = null;
      const divMsg = {
        id: `div-${Date.now()}`,
        kind: "topic_divider",
        sender: "system",
        text: "新话题起点 · 以上历史可继续查阅，上下文已重置为轻装状态",
        ts: Date.now(),
      };
      threads[threadId] ||= [];
      threads[threadId].push(divMsg);
      await appendThreadMessage(threadId, divMsg);
      await persistStore();
      return ok({ ok: true, divider: divMsg });
    }
    if (action === "forward") {
      assertWritableMode();
      stopThreadJob(activeJobs, targetId);
      const uMsg = { id: `u-${Date.now()}`, sender: "user", senderName: store.studio?.userProfile?.nickname || "你", text: String(text || "").trim(), ts: Date.now() };
      threads[targetId] ||= [];
      threads[targetId].push(uMsg);
      await appendThreadMessage(targetId, uMsg);
      await persistStore();
      if (targetIsGroup) {
        void runGroupChatTurn({ store, threads, persistStore, persistThreadFn: persistThread, activeJobs, getViewingThreadId: () => viewingThreadId, groupId: targetId, userText: uMsg.text });
      } else {
        void runBotDmTurn({ store, threads, persistStore, persistThreadFn: persistThread, activeJobs, getViewingThreadId: () => viewingThreadId, botId: targetId, userText: uMsg.text, userMsgId: uMsg.id });
      }
      return ok({ ok: true, targetId, targetIsGroup: Boolean(targetIsGroup) });
    }
    if (action === "regenerate") {
      assertWritableMode();
      stopThreadJob(activeJobs, threadId);
      const list = threads[threadId] || [];
      const removedIds = [];
      while (list.length && list[list.length - 1].sender !== "user") {
        const popped = list.pop();
        if (popped?.id) removedIds.push(popped.id);
      }
      const lastUser = list[list.length - 1];
      if (!lastUser) return ok({ ok: false });
      for (const rid of removedIds) {
        await deleteThreadMessage(threadId, rid);
      }
      await persistStore();
      if (isGroup) {
        void runGroupChatTurn({ store, threads, persistStore, persistThreadFn: persistThread, activeJobs, getViewingThreadId: () => viewingThreadId, groupId: threadId, userText: lastUser.text });
      } else {
        const b = store.bots.find((x) => x.id === threadId);
        if (b) b.agySessionId = null;
        void runBotDmTurn({ store, threads, persistStore, persistThreadFn: persistThread, activeJobs, getViewingThreadId: () => viewingThreadId, botId: threadId, userText: lastUser.text, userMsgId: lastUser.id });
      }
      return ok({ ok: true, activeJob: serializeJob(activeJobs.get(threadId)) });
    }
    if (action === "alt_compare") {
      assertWritableMode();
      const altReply = await runAltModelCompare({ store, threads, persistStore, persistThreadFn: persistThread, threadId, msgId, altModelId });
      return ok({ ok: true, altReply });
    }
    if (action === "adopt_alt") {
      assertWritableMode();
      const list = threads[threadId] || [];
      const m = list.find((x) => x.id === msgId);
      if (!m?.altReply) return ok({ ok: false });
      m.text = m.altReply.text;
      m.modelUsed = m.altReply.modelId;
      m.badge = "✅ 已采纳对比版";
      delete m.altReply;
      await persistThread(threadId);
      await persistStore();
      return ok({ ok: true, msg: m });
    }
    if (action === "blind_pk_start") {
      assertWritableMode();
      if (!Array.isArray(threads[threadId]) || !threads[threadId].some((x) => x && x.id === msgId)) {
        const loaded = await readThread(threadId, { limit: 300 }).catch(() => ({ messages: [] }));
        if (Array.isArray(loaded.messages) && loaded.messages.length) {
          threads[threadId] = loaded.messages;
        }
      }
      const blindPk = await runBlindPkCompare({
        store,
        threads,
        persistStore,
        persistThreadFn: persistThread,
        threadId,
        msgId,
        altModelId,
      });
      clusterRuntime.markDirtyRelPaths(["state/store.json", `state/threads/${threadId}.jsonl`]);
      return ok({ ok: true, blindPk });
    }
    if (action === "blind_pk_vote") {
      assertWritableMode();
      if (!Array.isArray(threads[threadId]) || !threads[threadId].some((x) => x && x.id === msgId)) {
        const loaded = await readThread(threadId, { limit: 300 }).catch(() => ({ messages: [] }));
        if (Array.isArray(loaded.messages) && loaded.messages.length) {
          threads[threadId] = loaded.messages;
        }
      }
      const list = threads[threadId] || [];
      const m = list.find((x) => x && x.id === msgId);
      if (!m?.blindPk) {
        return ok({ ok: false, error: "BLIND_PK_NOT_FOUND", message: "未找到对应的盲盒擂台记录" });
      }
      if (m.blindPk.status === "revealed") {
        return ok({
          ok: true,
          alreadyVoted: true,
          blindPk: m.blindPk,
          blindPkStats: normalizeBlindPkStats(store.studio?.modelRouting?.blindPkStats),
          msg: m,
        });
      }
      const voteRes = recordBlindPkVote(store, {
        slotOrder: m.blindPk.slotOrder,
        origModelId: m.blindPk.origModelId,
        altModelId: m.blindPk.altModelId,
        vote: args.vote,
      });
      m.blindPk = {
        ...m.blindPk,
        status: "revealed",
        voted: voteRes.voted,
        winnerSlot: voteRes.winnerSlot,
        winnerSide: voteRes.winnerSide,
        winnerModelId: voteRes.winnerModelId,
        winnerPool: voteRes.winnerPool,
        revealed: voteRes.revealed,
        votedAt: Date.now(),
      };
      await patchThreadMessage(threadId, msgId, { blindPk: m.blindPk });
      await persistStore();
      clusterRuntime.markDirtyRelPaths(["state/store.json", `state/threads/${threadId}.jsonl`]);
      return ok({ ok: true, blindPk: m.blindPk, blindPkStats: voteRes.stats, msg: m });
    }
    if (action === "adopt_blind_pk") {
      assertWritableMode();
      const list = threads[threadId] || [];
      const m = list.find((x) => x && x.id === msgId);
      if (!m?.blindPk?.altText) return ok({ ok: false });
      m.text = m.blindPk.altText;
      m.modelUsed = m.blindPk.altModelId || m.modelUsed;
      m.badge = "🏆 盲测胜出采纳";
      m.blindPk = { ...m.blindPk, adoptedAlt: true };
      await persistThread(threadId);
      await persistStore();
      clusterRuntime.markDirtyRelPaths(["state/store.json", `state/threads/${threadId}.jsonl`]);
      return ok({ ok: true, msg: m });
    }
    if (action === "craft_feedback") {
      assertWritableMode();
      const b = store.bots.find((x) => x.id === (sourceRoleId || threadId));
      if (!b) return ok({ ok: false });
      const snippet = String(text || "").split(/\n+/).find(Boolean)?.replace(/^[#>*\s]+/, "").slice(0, 32) || "此类内容";
      const prefix = feedback === "negative" ? "避雷偏好（用户点踩跳过）" : "喜好偏好（用户点赞认可）";
      const entry = `${prefix}：${snippet}`;
      appendCraftMemory(b, entry, { source: "feedback", limit: 40 });
      const list = threads[threadId] || [];
      const msg = list.find((x) => x.id === msgId);
      if (msg) {
        msg.craftFeedback = feedback;
        await patchThreadMessage(threadId, msgId, { craftFeedback: feedback });
      }
      await persistStore();
      return ok({ ok: true, entry, memories: b.memories });
    }
    if (action === "confirm_decision" || action === "dismiss_decision") {
      assertWritableMode();
      let list = threads[threadId];
      if (!Array.isArray(list) || !list.some((x) => x && x.id === msgId)) {
        const loaded = await readThread(threadId, { limit: 300 }).catch(() => ({ messages: [] }));
        if (Array.isArray(loaded.messages) && loaded.messages.length) {
          threads[threadId] = loaded.messages;
          list = loaded.messages;
        }
      }
      const msg = (list || []).find((x) => x && x.id === msgId);
      const pendingList = Array.isArray(msg?.pendingDecisions) ? msg.pendingDecisions : [];
      const pd = pendingList.find((d) => d && d.id === args.decisionId);
      if (!msg || !pd) {
        return ok({ ok: false, error: "DECISION_NOT_FOUND", message: "未找到对应的待确认决策/承诺卡片" });
      }
      if (action === "dismiss_decision") {
        pd.status = "dismissed";
        await patchThreadMessage(threadId, msgId, { pendingDecisions: msg.pendingDecisions });
        return ok({ ok: true, pendingDecision: pd, msg });
      }
      if (pd.status === "confirmed") {
        const existingRec = await getDecisionRecord(pd.decisionRecordId || pd.relPath).catch(() => null);
        return ok({ ok: true, alreadyConfirmed: true, record: existingRec, pendingDecision: pd, msg });
      }
      try {
        const record = await createDecisionRecord({
          kind: args.kind || pd.kind || "decision",
          title: args.title || pd.title,
          confidencePct: args.confidencePct !== undefined && args.confidencePct !== null ? args.confidencePct : pd.confidencePct,
          reviewAt: args.reviewAt || pd.reviewAt,
          body: args.rationale !== undefined && args.rationale !== null ? args.rationale : pd.rationale || "",
          sourceThreadId: threadId,
          sourceMsgId: msgId,
        });
        pd.status = "confirmed";
        pd.relPath = record.relPath;
        pd.decisionRecordId = record.id;
        pd.kind = record.kind;
        pd.title = record.title;
        pd.confidencePct = record.confidencePct;
        pd.reviewAt = record.reviewAt;
        await patchThreadMessage(threadId, msgId, { pendingDecisions: msg.pendingDecisions });
        return ok({ ok: true, record, pendingDecision: pd, msg });
      } catch (err) {
        return ok({ ok: false, error: "INVALID_DECISION_INPUT", message: err?.message || "记入复盘账本失败" });
      }
    }
  }

  if (name === "app_stop_job") {
    return ok({ ok: true, stopped: stopThreadJob(activeJobs, args.threadId) });
  }

  if (name === "app_manage_bot") {
    const { action, botId, data = {} } = args;
    if (action !== "export_card") assertWritableMode();
    if (action === "export_card") {
      const target = store.bots.find((b) => b.id === botId);
      if (!target) throw new Error("Bot not found");
      const exported = encodeRoleCard(target, {
        authorNickname: store.studio?.userProfile?.nickname || "",
        includeStyleSamples: Boolean(args.includeStyleSamples),
      });
      return ok({ ok: true, ...exported });
    }
    if (action === "import_card") {
      let decoded;
      try {
        decoded = decodeRoleCard(args.cardToken, {
          defaultModelId: store.studio?.defaultModel || "gemini-4-neon-medium",
        });
      } catch (err) {
        return {
          content: [{ type: "text", text: err.message }],
          structuredContent: { ok: false, error: "INVALID_ROLE_CARD", message: err.message },
          isError: true,
        };
      }
      const adopted = adoptRoleCardIntoStore(store, decoded, {
        sectionId: String(args.sectionId || data.sectionId || ""),
      });
      threads[adopted.bot.id] = [adopted.welcomeMsg];
      await persistThread(adopted.bot.id);
      await persistStore();
      clusterRuntime.markDirtyRelPaths(["state/store.json", `state/threads/${adopted.bot.id}.jsonl`]);
      return ok({ ok: true, bot: adopted.bot, sharedBy: decoded.sharedBy || "" });
    }
    if (action === "generate_persona") {
      const sysCwd = await ensureSystemWorkDir();
      const gen = await synthesizePersonaFromWish({
        wish: args.wish || "",
        mode: args.mode || "create",
        instruction: args.instruction || "",
        currentDraft: args.currentDraft || null,
        store,
        runAgyStreamFn: runAgyStream,
        cwd: sysCwd,
      });
      if (!gen.fallback && gen.modelUsed) {
        recordModelUsage(store, {
          botId: "_system",
          botName: args.mode === "refine" ? "AI人设精修" : "AI捏人抽卡",
          modelId: gen.modelUsed,
          taskType: "other",
          isBackground: false,
        });
        await persistStore().catch(() => {});
      }
      return ok({
        ok: true,
        mode: gen.mode || (args.mode === "refine" ? "refine" : "create"),
        draft: gen.draft,
        fallback: Boolean(gen.fallback),
        fallbackReason: gen.fallbackReason || "",
        modelUsed: gen.modelUsed || "",
        durationMs: Number(gen.durationMs || 0),
      });
    }
    if (action === "create") {
      const id = `bot-${crypto.randomUUID().slice(0, 8)}`;
      const now = Date.now();
      const customWelcome = String(data.welcomeMessage || "").trim().slice(0, 600);
      const welcomeText = customWelcome || `你好，我是「${String(data.name || "新 AI 伙伴").trim()}」。${String(data.tagline || "自定义职能角色").trim()}，直接跟我聊就行。`;
      const newBot = {
        id,
        name: String(data.name || "新 AI 伙伴").trim(),
        avatarId: data.avatarId || "gal_coder",
        avatarDataUrl: data.avatarDataUrl || null,
        speciesLabel: data.speciesLabel || "AI 伙伴",
        statusQuote: data.statusQuote || "「随时在工位待命，把你想推进的事务丢过来吧。」",
        avatarShape: data.avatarShape || "blob",
        avatarEmoji: String(data.avatarEmoji || "").trim(),
        color: data.color || "#E87D3E",
        drawerKind: data.drawerKind || "none",
        modelId: data.modelId || store.studio?.defaultModel || "gemini-4-neon-medium",
        permissionTier: data.permissionTier || "note",
        mountedDirs: Array.isArray(data.mountedDirs) ? data.mountedDirs : [],
        styleSamples: Array.isArray(data.styleSamples) ? data.styleSamples : [],
        kbDirs: Array.isArray(data.kbDirs) ? data.kbDirs : [],
        shareGlobalProfile: data.shareGlobalProfile !== false,
        styleSliders: data.styleSliders || { concise: 60, blunt: 55 },
        quickCapsules: Array.isArray(data.quickCapsules) && data.quickCapsules.length ? data.quickCapsules : ["✨ 从核心问题出发聊聊", "📋 输出3行行动建议"],
        tagline: String(data.tagline || "自定义职能角色").trim(),
        systemPrompt: String(data.systemPrompt || "你是用户的专属 AI 同事。").trim(),
        memories: sanitizeMemories(data.memories, 40),
        routine: data.routine || null,
        pinned: Boolean(data.pinned),
        archived: false,
        unreadCount: 0,
        agySessionId: null,
        updatedAt: now,
        lastPreview: (customWelcome || String(data.tagline || "随时待命")).replace(/\s+/g, " ").slice(0, 50),
      };
      store.bots.unshift(newBot);
      if (data.sectionId) {
        const sec = store.sections.find((s) => s.id === data.sectionId);
        if (sec) {
          sec.botIds ||= [];
          if (!sec.botIds.includes(id)) sec.botIds.push(id);
        }
      }
      threads[id] = [{
        id: `welcome-${id}`,
        sender: "bot",
        botId: id,
        senderName: newBot.name,
        text: welcomeText,
        ts: now,
      }];
      await persistThread(id);
      await persistStore();
      return ok({ ok: true, bot: newBot });
    }

    const idx = store.bots.findIndex((b) => b.id === botId);
    if (idx === -1) throw new Error("Bot not found");
    const bot = store.bots[idx];

    if (action === "update") {
      const pChanged = typeof data.systemPrompt === "string" && data.systemPrompt.trim() !== bot.systemPrompt;
      const fields = [
        "name", "avatarId", "avatarDataUrl", "speciesLabel", "statusQuote",
        "avatarShape", "avatarEmoji", "color", "tagline", "drawerKind", "systemPrompt",
        "modelId", "permissionTier", "mountedDirs", "styleSamples", "kbDirs", "shareGlobalProfile", "styleSliders", "quickCapsules",
      ];
      for (const k of fields) {
        if (data[k] !== undefined) bot[k] = typeof data[k] === "string" ? data[k].trim() : data[k];
      }
      if (data.routine !== undefined) bot.routine = data.routine;
      if (data.sectionId !== undefined) {
        for (const s of store.sections) s.botIds = (s.botIds || []).filter((x) => x !== botId);
        if (data.sectionId) {
          const sec = store.sections.find((s) => s.id === data.sectionId);
          if (sec) {
            sec.botIds ||= [];
            if (!sec.botIds.includes(botId)) sec.botIds.push(botId);
          }
        }
      }
      if (pChanged) bot.agySessionId = null;
      await persistStore();
      return ok({ ok: true, bot });
    }
    if (action === "toggle_pin") { bot.pinned = !bot.pinned; bot.updatedAt = Date.now(); await persistStore(); return ok({ ok: true, bot }); }
    if (action === "toggle_archive") { bot.archived = !bot.archived; bot.updatedAt = Date.now(); await persistStore(); return ok({ ok: true, bot }); }
    if (action === "reset_session") { bot.agySessionId = null; bot.updatedAt = Date.now(); await persistStore(); return ok({ ok: true, bot }); }
    if (action === "update_memories") { bot.memories = sanitizeMemories(data.memories, 40); bot.updatedAt = Date.now(); await persistStore(); return ok({ ok: true, bot }); }
    if (action === "approve_memory" || action === "reject_memory") {
      bot.pendingMemories ||= [];
      bot.memories ||= [];
      const targetId = String(args.memoryId || data.memoryId || "").trim();
      const targetText = String(args.text || data.text || "").trim();
      const matchIdx = bot.pendingMemories.findIndex((pm) => {
        if (typeof pm === "object" && pm) {
          if (targetId && pm.id === targetId) return true;
          if (targetText && pm.text === targetText) return true;
          return false;
        }
        return targetText && String(pm) === targetText;
      });
      if (matchIdx === -1) {
        return ok({ ok: false, error: "PENDING_MEMORY_NOT_FOUND", message: "未找到指定的待确认记忆" });
      }
      const [item] = bot.pendingMemories.splice(matchIdx, 1);
      const memText = typeof item === "object" && item ? String(item.text || "").trim() : String(item || "").trim();
      if (action === "approve_memory" && memText) {
        appendCraftMemory(bot, memText, { source: "approved", limit: 40 });
      }
      bot.updatedAt = Date.now();
      await persistStore();
      return ok({ ok: true, bot, memories: bot.memories, pendingMemories: bot.pendingMemories });
    }
    if (action === "update_routine") { bot.routine = data.routine; bot.updatedAt = Date.now(); await persistStore(); return ok({ ok: true, bot }); }
    if (action === "run_routine_now") {
      const trigPromise = routineScheduler.triggerRoutine(bot, { auto: false });
      const earlyRes = await Promise.race([
        trigPromise,
        new Promise((r) => setTimeout(() => r(null), 40)),
      ]);
      if (earlyRes && earlyRes.ok === false && earlyRes.skipped) {
        return ok(earlyRes);
      }
      return ok({ ok: true, activeJob: serializeJob(activeJobs.get(botId)) });
    }
    if (action === "delete") {
      stopThreadJob(activeJobs, botId);
      storeMgr.markEntityDeleted("bots", botId);
      store.bots.splice(idx, 1);
      for (const g of store.groups) g.memberIds = (g.memberIds || []).filter((x) => x !== botId);
      for (const s of store.sections) s.botIds = (s.botIds || []).filter((x) => x !== botId);
      delete threads[botId];
      await deleteThreadFile(botId);
      await clusterRuntime.recordSoftDelete(`state/threads/${botId}.jsonl`).catch(() => {});
      await persistStore();
      return ok({ ok: true });
    }
  }

  if (name === "app_manage_group") {
    assertWritableMode();
    const { action, groupId, data = {} } = args;
    if (action === "create_preset") {
      const res = materializeArenaGroupPreset(store, args.presetId);
      const dirtyPaths = ["state/store.json", `state/threads/${res.group.id}.jsonl`];
      for (const cb of res.createdBots) {
        threads[cb.id] = [{
          id: `welcome-${cb.id}`,
          sender: "bot",
          botId: cb.id,
          senderName: cb.name,
          text: `你好，我是「${cb.name}」（${cb.speciesLabel}）。${cb.tagline}。`,
          ts: Date.now(),
        }];
        await persistThread(cb.id);
        dirtyPaths.push(`state/threads/${cb.id}.jsonl`);
      }
      threads[res.group.id] = [res.welcomeMsg];
      await persistThread(res.group.id);
      await persistStore();
      clusterRuntime.markDirtyRelPaths(dirtyPaths);
      return ok({
        ok: true,
        group: res.group,
        createdBots: res.createdBots,
        starterPrompt: res.starterPrompt,
      });
    }
    if (action === "create") {
      const id = `group-${crypto.randomUUID().slice(0, 8)}`;
      const now = Date.now();
      const memberIds = Array.isArray(data.memberIds) ? data.memberIds : [];
      const mNames = memberIds.map((m) => store.bots.find((b) => b.id === m)?.name).filter(Boolean);
      const grpMode = ["pipeline", "arena", "discuss"].includes(data.mode) ? data.mode : "discuss";
      const grpModeLabel =
        grpMode === "pipeline" ? "⛓️ 流水线接力" : grpMode === "arena" ? "🔥 红蓝修罗场攻防" : "💬 自由讨论";
      const grp = {
        id,
        name: String(data.name || "协作群聊").trim(),
        avatarId: data.avatarId || "topic",
        avatarShape: data.avatarShape || "sparkle",
        color: data.color || "#8b5cf6",
        mode: grpMode,
        pinned: Boolean(data.pinned),
        unreadCount: 0,
        description: String(data.description || "").trim(),
        memberIds,
        pauseAfterBotIds: Array.isArray(data.pauseAfterBotIds) ? data.pauseAfterBotIds : [],
        archived: false,
        updatedAt: now,
        lastPreview: `成员：${mNames.join("、")}`,
      };
      store.groups.unshift(grp);
      threads[id] = [{
        id: `welcome-${id}`,
        sender: "bot",
        botId: memberIds[0] || null,
        senderName: mNames[0] || grp.name,
        text: `群聊「${grp.name}」已建好（当前模式：${grpModeLabel}），成员：${mNames.join("、")}。`,
        ts: now,
      }];
      await persistThread(id);
      await persistStore();
      return ok({ ok: true, group: grp });
    }
    const idx = store.groups.findIndex((g) => g.id === groupId);
    if (idx === -1) throw new Error("Group not found");
    const grp = store.groups[idx];
    if (action === "update") {
      for (const k of ["name", "avatarId", "avatarShape", "color", "description", "mode"]) {
        if (data[k] !== undefined) grp[k] = data[k];
      }
      if (Array.isArray(data.memberIds)) grp.memberIds = data.memberIds;
      if (Array.isArray(data.pauseAfterBotIds)) grp.pauseAfterBotIds = data.pauseAfterBotIds;
      grp.updatedAt = Date.now();
      await persistStore();
      return ok({ ok: true, group: grp });
    }
    if (action === "toggle_pause_node") {
      grp.pauseAfterBotIds ||= [];
      const targetBotId = args.botId || data.botId;
      if (targetBotId) {
        if (grp.pauseAfterBotIds.includes(targetBotId)) {
          grp.pauseAfterBotIds = grp.pauseAfterBotIds.filter((x) => x !== targetBotId);
        } else {
          grp.pauseAfterBotIds.push(targetBotId);
        }
        grp.updatedAt = Date.now();
        await persistStore();
      }
      return ok({ ok: true, group: grp });
    }
    if (action === "toggle_mode") {
      grp.mode = grp.mode === "discuss" ? "pipeline" : grp.mode === "pipeline" ? "arena" : "discuss";
      grp.updatedAt = Date.now();
      await persistStore();
      return ok({ ok: true, group: grp });
    }
    if (action === "toggle_pin") { grp.pinned = !grp.pinned; grp.updatedAt = Date.now(); await persistStore(); return ok({ ok: true, group: grp }); }
    if (action === "delete") {
      stopThreadJob(activeJobs, groupId);
      storeMgr.markEntityDeleted("groups", groupId);
      store.groups.splice(idx, 1);
      delete threads[groupId];
      await deleteThreadFile(groupId);
      await clusterRuntime.recordSoftDelete(`state/threads/${groupId}.jsonl`).catch(() => {});
      await persistStore();
      return ok({ ok: true });
    }
  }

  if (name === "app_manage_section") {
    assertWritableMode();
    const { action, sectionId, data = {} } = args;
    if (action === "create") {
      const sec = {
        id: `sec-${crypto.randomUUID().slice(0, 6)}`,
        name: String(data.name || "新板块").trim(),
        icon: String(data.icon || "📁").trim(),
        collapsed: false,
        botIds: data.botIds || [],
        updatedAt: Date.now(),
      };
      store.sections.push(sec);
      await persistStore();
      return ok({ ok: true, section: sec });
    }
    const idx = store.sections.findIndex((s) => s.id === sectionId);
    if (idx === -1) return ok({ ok: false });
    if (action === "rename") {
      if (data.name) store.sections[idx].name = String(data.name).trim();
      if (data.icon) store.sections[idx].icon = String(data.icon).trim();
      store.sections[idx].updatedAt = Date.now();
      await persistStore();
      return ok({ ok: true, section: store.sections[idx] });
    }
    if (action === "toggle_collapse") { store.sections[idx].collapsed = !store.sections[idx].collapsed; store.sections[idx].updatedAt = Date.now(); await persistStore(); return ok({ ok: true }); }
    if (action === "delete") {
      storeMgr.markEntityDeleted("sections", sectionId);
      store.sections.splice(idx, 1);
      await persistStore();
      return ok({ ok: true });
    }
  }

  if (name === "app_drawer") {
    const { action, relPath, date, mood, content, query, topicId, artifactId, status, data = {} } = args;
    if (!["index", "read", "search", "ref_search", "artifacts_list"].includes(action)) {
      assertWritableMode();
    }
    if (action === "index") return ok(await getDrawerIndex());
    if (action === "read") {
      try {
        return ok(await readDrawerDoc(relPath));
      } catch (err) {
        return {
          content: [{ type: "text", text: err.message }],
          structuredContent: { ok: false, error: "FORBIDDEN_PATH", message: err.message },
          isError: true,
        };
      }
    }
    if (action === "save") {
      try {
        const res = await saveDrawerDoc(relPath, content);
        clusterRuntime.markDirtyRelPaths(relPath);
        return ok(res);
      } catch (err) {
        return {
          content: [{ type: "text", text: err.message }],
          structuredContent: { ok: false, error: err?.code === "READ_ONLY" ? "READ_ONLY" : "FORBIDDEN_PATH", message: err.message },
          isError: true,
        };
      }
    }
    if (action === "set_diary_mood") {
      try {
        const res = await setDiaryMood({ relPath, date, mood });
        if (res?.relPath) clusterRuntime.markDirtyRelPaths(res.relPath);
        return ok(res);
      } catch (err) {
        return {
          content: [{ type: "text", text: err.message }],
          structuredContent: { ok: false, error: "SET_MOOD_FAILED", message: err.message },
          isError: true,
        };
      }
    }
    if (action === "set_diary_private") {
      try {
        const privRes = await setDiaryPrivate({ relPath, date, isPrivate: Boolean(args.private) });
        if (privRes?.private === true) {
          let clearedSession = false;
          for (const b of store.bots || []) {
            if (b?.drawerKind === "diary" && b.agySessionId) {
              b.agySessionId = null;
              clearedSession = true;
            }
          }
          if (clearedSession) await persistStore();
        }
        const idx = await getDrawerIndex().catch(() => null);
        if (privRes?.relPath) clusterRuntime.markDirtyRelPaths(privRes.relPath);
        return ok({
          ...privRes,
          ...(idx ? { counts: idx.counts } : {}),
        });
      } catch (err) {
        return {
          content: [{ type: "text", text: err.message }],
          structuredContent: { ok: false, error: "SET_PRIVATE_FAILED", message: err.message },
          isError: true,
        };
      }
    }
    if (action === "search") {
      return ok({
        results: await searchWorkspaceDocs(query, {
          kinds: args.kinds || null,
          dateFrom: args.dateFrom || null,
          dateTo: args.dateTo || null,
          limit: args.limit || 36,
        }),
      });
    }
    if (action === "ref_search") return ok({ refs: await searchReferenceSnippets(query) });
    if (action === "topic_add") {
      const card = await addTopicCard(data);
      clusterRuntime.markDirtyRelPaths("state/topics.json");
      return ok({ ok: true, card });
    }
    if (action === "topic_status") {
      const cards = await mutateTopicCards((list) => {
        const c = list.find((x) => x.id === topicId);
        if (c) c.status = status;
        return { cards: list, returnValue: list };
      });
      clusterRuntime.markDirtyRelPaths("state/topics.json");
      return ok({ ok: true, topicCards: cards });
    }
    if (action === "topic_delete") {
      const cards = await mutateTopicCards((list) => {
        const next = list.filter((x) => x.id !== topicId);
        return { cards: next, returnValue: next };
      });
      clusterRuntime.markDirtyRelPaths("state/topics.json");
      return ok({ ok: true, topicCards: cards });
    }
    if (action === "topic_update") {
      const out = await updateTopicCard(topicId, data);
      if (data.feedbackToBots && data.metrics) {
        const m = data.metrics;
        const summary = `已发布复盘《${out.card.title}》：阅读/播放 ${m.views || 0}，点赞 ${m.likes || 0}，总结：${m.reflection || "无补充"}`;
        const topicBot = store.bots.find((b) => !b.archived && b.drawerKind === "topic");
        const reflectBot = store.bots.find((b) => !b.archived && b.drawerKind === "reflect");
        for (const tb of [topicBot, reflectBot].filter(Boolean)) {
          appendCraftMemory(tb, summary, { source: "topic_metrics", limit: 40 });
        }
        await appendTimelineEntry({
          date: getLocalDate(),
          domain: "board",
          roleName: "发布复盘闭环",
          headline: summary.slice(0, 46),
          bullets: [summary],
          unread: false,
        });
        await persistStore();
      }
      return ok({ ok: true, card: out.card, topicCards: out.topicCards });
    }
    if (action === "artifacts_list") return ok({ artifacts: await loadArtifacts() });
    if (action === "artifact_add") {
      const artifact = await addArtifact(data);
      clusterRuntime.markDirtyRelPaths("state/artifacts.json");
      return ok({ ok: true, artifact });
    }
    if (action === "artifact_delete") {
      const artifacts = await deleteArtifact(artifactId);
      clusterRuntime.markDirtyRelPaths("state/artifacts.json");
      return ok({ ok: true, artifacts });
    }
  }

  if (name === "app_calendar") {
    const { action, yearMonth, year, monthA, monthB, domain, date, ids, items, rangeLabel, level, period, relPath } = args;
    if (["mark_read", "digest_generate"].includes(action)) assertWritableMode();
    if (action === "month" || action === "year") {
      try {
        if (action === "month") {
          const monthData = await getCalendarMonthData({ yearMonth, domain });
          const [aiWorkByDate, allSnapshotDates] = await Promise.all([
            summarizeAiWorkMonthByDate({ yearMonth: monthData.yearMonth }).catch(() => ({})),
            listAiWorkSnapshotDates({ limit: 365 }).catch(() => []),
          ]);
          const monthsSet = new Set(monthData.availableMonths || []);
          for (const s of allSnapshotDates) {
            const ym = String(s?.date || "").slice(0, 7);
            if (/^\d{4}-(0[1-9]|1[0-2])$/.test(ym)) monthsSet.add(ym);
          }
          const availableMonths = [...monthsSet].sort((a, b) => b.localeCompare(a));
          return ok({ ...monthData, availableMonths, aiWorkByDate });
        }
        return ok({ ok: true, ...(await getCalendarYearData({ year, domain })) });
      } catch (err) {
        return {
          content: [{ type: "text", text: err.message }],
          structuredContent: { ok: false, error: "INVALID_CALENDAR_PARAM", message: err.message },
          isError: true,
        };
      }
    }
    if (action === "compare") {
      const ymRe = /^\d{4}-(0[1-9]|1[0-2])$/;
      if ((monthA && !ymRe.test(String(monthA).trim())) || (monthB && !ymRe.test(String(monthB).trim()))) {
        const msg = "对比月份参数需为 YYYY-MM 格式";
        return {
          content: [{ type: "text", text: msg }],
          structuredContent: { ok: false, error: "INVALID_CALENDAR_PARAM", message: msg },
          isError: true,
        };
      }
      return ok({ ok: true, comparison: await compareMonthsInsights({ monthA, monthB, store }) });
    }
    if (action === "on_this_day") {
      return ok({ ok: true, onThisDay: await getOnThisDayMemories({ baseDate: date || getLocalDate() }) });
    }
    if (action === "digest_list") {
      return ok({ ok: true, digests: await listDigests({ level, period }) });
    }
    if (action === "digest_read") {
      try {
        return ok({ ok: true, digest: await readDigest({ level, period, relPath }) });
      } catch (err) {
        return {
          content: [{ type: "text", text: err.message }],
          structuredContent: { ok: false, error: "DIGEST_READ_FAILED", message: err.message },
          isError: true,
        };
      }
    }
    if (action === "digest_generate") {
      const dgRes = await generatePeriodDigest({ level, period, store, runAgyStreamFn: runAgyStream });
      if (dgRes?.ok || dgRes?.degraded || dgRes?.reason === "BUDGET_LIMIT_REACHED") await persistStore();
      return ok(dgRes);
    }
    if (action === "mark_read") return ok(await markTimelineRead({ yearMonth, date, ids }));
    if (action === "catchup_digest") {
      const privateSet = await getPrivateDiaryRelPaths().catch(() => new Set());
      const hasExplicitItems = Array.isArray(items) && items.length > 0;
      const rawCandidates = hasExplicitItems
        ? items.filter((x) => x && typeof x === "object" && x.unread === true)
        : (await loadTimeline()).filter((x) => x && x.unread === true);
      const srcItems = rawCandidates
        .filter((x) => !isPrivateDiaryRef(x, privateSet))
        .slice(0, hasExplicitItems ? 24 : 20);
      if (!srcItems.length) {
        return ok({
          ok: true,
          empty: true,
          unreadCount: 0,
          digest: null,
          message: "当前没有可公开汇总的未读条目",
        });
      }
      const digestRes = await generateCatchupDigest({
        items: srcItems,
        rangeLabel: rangeLabel || "近期未读汇总",
        store,
      });
      if (digestRes?.ok || digestRes?.degraded || digestRes?.reason === "BUDGET_LIMIT_REACHED") await persistStore();
      if (digestRes?.ok === false || digestRes?.degraded) {
        return ok({
          ok: false,
          degraded: true,
          error: digestRes.error || "跨天总结生成失败",
          digest: null,
        });
      }
      if (digestRes?.empty) {
        return ok({
          ok: true,
          empty: true,
          unreadCount: 0,
          digest: null,
          message: "当前没有可公开汇总的未读条目",
        });
      }
      const coveredItems = srcItems.map((x) => ({ id: x.id || null, date: x.date || "" }));
      const coveredIds = srcItems.map((x) => x.id).filter(Boolean);
      return ok({
        ok: true,
        unreadCount: srcItems.length,
        digest: {
          ...digestRes,
          coveredIds,
          coveredItems,
        },
      });
    }
  }

  if (name === "app_studio_config") {
    const { action, data = {}, packId, packJson } = args;
    const readOrLocalActions = new Set([
      "export_pack",
      "get_usage",
      "check_update",
      "apply_update",
      "update_prefs",
      "ack_whats_new",
    ]);
    if (!readOrLocalActions.has(action)) assertWritableMode();
    store.studio ||= {};
    if (action === "update_studio") {
      const validated = validateAndSanitizeStudioUpdate(data, store.studio, store);
      if (!validated.ok) {
        return ok({ ok: false, error: validated.error, message: validated.message });
      }

      for (const k of [
        "theme",
        "accent",
        "industryPreset",
        "briefFocus",
      ]) {
        if (Object.hasOwn(data, k)) {
          if (data[k] === null || data[k] === undefined) {
            if (k === "industryPreset") store.studio[k] = null;
          } else {
            store.studio[k] = sanitizeTextField(data[k], k === "briefFocus" ? 160 : 96);
          }
        }
      }
      if (validated.nextDefaultModel !== undefined) {
        store.studio.defaultModel = validated.nextDefaultModel;
      }
      for (const bk of ["vacationMode", "onboardingCompleted", "onboardingDismissed"]) {
        if (Object.hasOwn(data, bk)) {
          store.studio[bk] = Boolean(data[bk]);
        }
      }
      if (validated.nextTimezone !== undefined) {
        if (!validated.nextTimezone) {
          delete store.studio.timezone;
          setConfiguredTimezone("");
        } else {
          store.studio.timezone = validated.nextTimezone;
          setConfiguredTimezone(validated.nextTimezone);
        }
      }
      if (validated.nextUserProfile) store.studio.userProfile = validated.nextUserProfile;
      if (validated.nextModules) store.studio.modules = validated.nextModules;
      if (validated.nextTodayCards) store.studio.todayCards = validated.nextTodayCards;
      if (validated.nextCustomModels !== null) store.studio.customModels = validated.nextCustomModels;
      if (validated.nextRouting) {
        store.studio.modelRouting = validated.nextRouting;
        const clusterDailyUsage = await loadClusterDailyUsage({ days: 14, today: getLocalDate() }).catch(() => null);
        syncBudgetPauseState(store, { today: getLocalDate(), isBackground: true, clusterDailyUsage });
      }
      if (validated.nextAiWorkReview) {
        store.studio.aiWorkReview = validated.nextAiWorkReview;
      }
      await persistStore();
      const clusterDailyUsage = await loadClusterDailyUsage({ days: 14 }).catch(() => null);
      return ok({
        ok: true,
        studio: store.studio,
        models: getEffectiveModelCatalog(store),
        quotaSummary: summarizeQuotaBreakdown(store, { days: 14, clusterDailyUsage }),
      });
    }
    if (action === "apply_industry_pack") {
      const pack = INDUSTRY_PACKS[packId];
      if (!pack) throw new Error("Unknown industry pack");
      store.studio.industryPreset = packId;
      store.studio.modules = JSON.parse(JSON.stringify(pack.modules));
      await persistStore();
      return ok({ ok: true, studio: store.studio });
    }
    if (action === "install_role_pack") {
      const packRes = installRolePack(store, packId, { applyModules: Boolean(args.applyModules) });
      if (!packRes.ok) return ok(packRes);
      const now = Date.now();
      for (const b of packRes.addedBots) {
        const botObj = store.bots.find((x) => x.id === b.id);
        if (!threads[b.id]) {
          threads[b.id] = [{
            id: `welcome-${b.id}`,
            sender: "bot",
            botId: b.id,
            senderName: b.name,
            text: `你好，我是「${b.name}」。${botObj?.tagline || "随时待命"}，直接跟我聊就行。`,
            ts: now,
          }];
          await persistThread(b.id);
        }
      }
      for (const g of packRes.addedGroups) {
        if (!threads[g.id]) {
          threads[g.id] = [{
            id: `welcome-${g.id}`,
            sender: "system",
            text: `已创建协作群「${g.name}」，在群里说出想法或 @ 任意伙伴即可开聊。`,
            ts: now,
          }];
          await persistThread(g.id);
        }
      }
      await persistStore();
      return ok({
        ...packRes,
        studio: store.studio,
        bots: store.bots,
        groups: store.groups,
        sections: store.sections,
      });
    }
    if (action === "import_markdown") {
      const impRes = await importMarkdownFolderReadOnly({
        sourceDir: args.sourceDir,
        botId: args.botId || null,
        store,
        workspaceDir: getWorkspaceDir(),
        maxFiles: args.maxFiles || 200,
      });
      if (!impRes.ok) return ok(impRes);
      if (impRes.registeredKbDir) {
        await persistStore();
      }
      return ok({ ...impRes, bots: store.bots });
    }
    if (action === "export_pack") {
      const cleanBots = store.bots
        .filter((b) => !b.archived)
        .map(({ agySessionId, unreadCount, avatarDataUrl, ...rest }) => rest);
      const { feishu, nasBackup, ...safeStudio } = store.studio || {};
      const payload = {
        version: 5,
        exportedAt: getLocalDate(),
        studio: safeStudio,
        sections: store.sections,
        bots: cleanBots,
        groups: store.groups.map(({ unreadCount, ...g }) => g),
      };
      return ok({ ok: true, packJson: JSON.stringify(payload, null, 2) });
    }
    if (action === "import_pack") {
      applyImportedPack(store, packJson);
      await persistStore();
      return ok({ ok: true, studio: store.studio, bots: store.bots, groups: store.groups, sections: store.sections });
    }
    if (action === "get_usage") {
      const usage = await fetchAgyUsage({ force: Boolean(args.force) });
      const today = getLocalDate();
      const clusterDailyUsage = await loadClusterDailyUsage({ days: args.days || 14, today }).catch(() => null);
      syncBudgetPauseState(store, { today, isBackground: true, clusterDailyUsage });
      const breakdown = summarizeQuotaBreakdown(store, { days: args.days || 14, today, clusterDailyUsage });
      return ok({
        ...usage,
        breakdown,
        budget: breakdown.budget,
        blindPkStats: normalizeBlindPkStats(store.studio?.modelRouting?.blindPkStats),
        customModels: Array.isArray(store.studio?.customModels) ? store.studio.customModels : [],
        models: getEffectiveModelCatalog(store),
      });
    }
    if (action === "check_update") {
      const res = await checkForUpdate({ force: Boolean(args.force) });
      return ok({ ...res, updateInfo: res.summary });
    }
    if (action === "apply_update") {
      const res = await applyPluginUpdate({});
      return ok({ ...res, updateInfo: res.summary });
    }
    if (action === "update_prefs") {
      const res = await updatePreferences({
        dismissVersion: args.dismissVersion !== undefined ? args.dismissVersion : undefined,
        mirrorManifestUrl: args.mirrorManifestUrl !== undefined ? args.mirrorManifestUrl : undefined,
        autoCheck: args.autoCheck !== undefined ? args.autoCheck : undefined,
      });
      return ok({ ...res, updateInfo: res.summary });
    }
    if (action === "ack_whats_new") {
      const res = await ackWhatsNew({ version: args.version || APP_VERSION });
      return ok({ ...res, updateInfo: res.summary });
    }
  }

  if (name === "app_quick_capture") {
    assertWritableMode();
    const out = await routeQuickCapture({
      store,
      threads,
      persistStore,
      persistThreadFn: persistThread,
      activeJobs,
      getViewingThreadId: () => viewingThreadId,
      text: args.text,
      targetBotId: args.targetBotId || null,
    });
    return ok({ ok: true, ...out });
  }

  if (name === "app_routine_center") {
    const { action, botId } = args;
    if (action !== "status") assertWritableMode();
    if (action === "status") {
      const routines = store.bots
        .filter((b) => !b.archived && b.routine)
        .map((b) => ({
          botId: b.id,
          name: b.name,
          avatarId: b.avatarId,
          routine: b.routine,
        }));
      return ok({ vacationMode: Boolean(store.studio?.vacationMode), routines });
    }
    if (action === "toggle_vacation") {
      store.studio ||= {};
      store.studio.vacationMode = !store.studio.vacationMode;
      await persistStore();
      return ok({ ok: true, vacationMode: store.studio.vacationMode });
    }
    if (action === "run_now") {
      const b = store.bots.find((x) => x.id === botId);
      if (!b) throw new Error("Bot not found");
      const trigPromise = routineScheduler.triggerRoutine(b, { auto: false });
      const earlyRes = await Promise.race([
        trigPromise,
        new Promise((r) => setTimeout(() => r(null), 40)),
      ]);
      if (earlyRes && earlyRes.ok === false && earlyRes.skipped) {
        return ok(earlyRes);
      }
      return ok({ ok: true, activeJob: serializeJob(activeJobs.get(botId)) });
    }
  }

  if (name === "app_upload_attachment") {
    assertWritableMode();
    const att = await saveAttachment(args);
    return ok({ ok: true, attachment: att });
  }

  if (name === "app_fetch_url") {
    const attachment = await fetchUrlSummary(args.url);
    return ok({ ok: true, attachment });
  }

  if (name === "app_persona") {
    const { action } = args;
    if (!["get", "snapshots"].includes(action)) assertWritableMode();
    if (action === "get") {
      const [atlas, snapshots, decOverview] = await Promise.all([
        loadPersonaAtlas(store),
        listAtlasSnapshots(),
        buildDecisionsOverviewPayload({ months: 2 }).catch(() => null),
      ]);
      const visualCockpit = await buildAtlasVisualCockpit({ store, atlas, threads }).catch(() => null);
      return ok({
        ok: true,
        atlas,
        snapshots,
        evolution: computeAtlasEvolution(snapshots),
        ...(visualCockpit ? { visualCockpit } : {}),
        ...(decOverview ? { decisionsOverview: decOverview } : {}),
      });
    }
    if (action === "set_tendencies" || action === "reset_tendencies") {
      const atlas = await updateAtlasTendencies(store, {
        tendencies: args.tendencies || {},
        reset: action === "reset_tendencies",
      });
      clusterRuntime.markDirtyRelPaths("state/persona-atlas.json");
      const visualCockpit = await buildAtlasVisualCockpit({ store, atlas, threads, hostScanWaitMs: 0 }).catch(() => null);
      return ok({
        ok: true,
        atlas,
        tendencyAxes: ATLAS_TENDENCY_AXES,
        ...(visualCockpit ? { visualCockpit } : {}),
      });
    }
    if (action === "snapshots") {
      const snapshots = await listAtlasSnapshots();
      return ok({ ok: true, snapshots, evolution: computeAtlasEvolution(snapshots) });
    }
    if (action === "snapshot") {
      const snapshot = await saveAtlasSnapshot(store, { yearMonth: args.yearMonth || getLocalNow().yearMonth });
      const [atlas, snapshots] = await Promise.all([loadPersonaAtlas(store), listAtlasSnapshots()]);
      return ok({ ok: true, snapshot, atlas, snapshots, evolution: computeAtlasEvolution(snapshots) });
    }
    if (action === "propose") {
      const propRes = await generateAtlasProposal({ store, threads, isAuto: false, runAgyStream });
      await persistStore();
      const visualCockpit = propRes?.atlas
        ? await buildAtlasVisualCockpit({ store, atlas: propRes.atlas, threads }).catch(() => null)
        : null;
      return ok({ ...propRes, ...(visualCockpit ? { visualCockpit } : {}) });
    }
    if (action === "onboarding_interview") {
      const ivRes = await saveOnboardingInterviewToAtlas(store, { answers: args.answers });
      const snapshots = await listAtlasSnapshots();
      return ok({ ...ivRes, snapshots, evolution: computeAtlasEvolution(snapshots) });
    }
    if (action === "detect_patterns") {
      const patRes = await detectMonthlyRecurringBlockers({
        store,
        threads,
        yearMonth: args.yearMonth || getLocalNow().yearMonth,
        minCount: args.minCount ?? 3,
      });
      const snapshots = await listAtlasSnapshots();
      return ok({ ...patRes, snapshots, evolution: computeAtlasEvolution(snapshots) });
    }
    if (action === "apply") {
      const atlas = await applyAtlasProposal(store, args);
      const [snapshots, visualCockpit] = await Promise.all([
        listAtlasSnapshots(),
        buildAtlasVisualCockpit({ store, atlas, threads, hostScanWaitMs: 0 }).catch(() => null),
      ]);
      return ok({ ok: true, atlas, snapshots, evolution: computeAtlasEvolution(snapshots), ...(visualCockpit ? { visualCockpit } : {}) });
    }
    const atlas = await calibrateAtlasItem(store, args);
    const [snapshots, visualCockpit] = await Promise.all([
      listAtlasSnapshots(),
      buildAtlasVisualCockpit({ store, atlas, threads, hostScanWaitMs: 0 }).catch(() => null),
    ]);
    return ok({ ok: true, atlas, snapshots, evolution: computeAtlasEvolution(snapshots), ...(visualCockpit ? { visualCockpit } : {}) });
  }

  if (name === "app_canvas") {
    const { action } = args;
    if (!["list", "rewrite"].includes(action)) assertWritableMode();
    if (action === "list") return ok({ docs: await loadCanvasDocs() });
    if (action === "open") return ok({ ok: true, ...(await openOrCreateCanvas(args)) });
    if (action === "save") return ok({ ok: true, ...(await saveCanvasDoc(args)) });
    if (action === "restore") return ok({ ok: true, ...(await restoreCanvasVersion(args)) });
    if (action === "delete") return ok({ ok: true, docs: await deleteCanvasDoc(args.docId) });
    if (action === "rewrite") {
      const out = await runCanvasRewrite({
        docTitle: args.title || "",
        fullContent: args.content || "",
        selectedText: args.selectedText || "",
        instruction: args.instruction || "润色得更自然凝练",
        modelId: args.modelId || "gemini-4-neon-low",
        store,
      });
      await persistStore();
      return ok({ ok: true, ...out });
    }
  }

  if (name === "app_pipeline_control") {
    assertWritableMode();
    return ok(
      await resumeGroupPipeline({
        store,
        threads,
        persistStore,
        persistThreadFn: persistThread,
        activeJobs,
        getViewingThreadId: () => viewingThreadId,
        groupId: args.groupId,
        action: args.action,
        feedbackText: args.feedbackText || "",
      })
    );
  }

  if (name === "app_insights") {
    const { action, yearMonth, year, monthA, monthB, domain, date, level, period, relPath } = args;
    if (action === "ai_work_status") {
      return ok({ ok: true, status: await getAiWorkStatus({ date: date || null, store }) });
    }
    if (action === "ai_work_sync_snapshot") {
      assertWritableMode();
      const devIdent = await clusterRuntime.getDeviceIdentity().catch(() => null);
      const exp = await exportLocalAiWorkSnapshot({
        date: date || null,
        store,
        deviceIdentity: devIdent,
        force: Boolean(args.force),
      });
      const recentExp = await exportRecentLocalAiWorkSnapshots({
        days: 7,
        store,
        deviceIdentity: devIdent,
        force: false,
      }).catch(() => null);
      const dirtyPaths = [
        ...new Set([
          ...(exp?.changed && exp?.relPath ? [exp.relPath] : []),
          ...(Array.isArray(recentExp?.changedRelPaths) ? recentExp.changedRelPaths : []),
        ]),
      ];
      let clusterSync = null;
      if (clusterRuntime.isBidirectionalActive()) {
        clusterSync = await clusterRuntime.syncNow({ includeLocalSnapshotExport: false }).catch((err) => ({
          ok: false,
          error: "SYNC_FAILED",
          message: err?.message || "共享库双向同步失败",
        }));
        syncRefs();
      } else if (dirtyPaths.length) {
        clusterRuntime.markDirtyRelPaths(dirtyPaths);
      }
      const status = await getAiWorkStatus({ date: date || exp?.date || null, store });
      return ok({
        ...exp,
        backfilledCount: Number(recentExp?.changedCount || 0),
        changedRelPaths: dirtyPaths,
        ...(clusterSync ? { clusterSync } : {}),
        status,
      });
    }
    if (action === "ai_work_list") {
      const limit = args.limit || 60;
      const [reviews, snapshotDates] = await Promise.all([
        listAiWorkReviews({ limit }),
        listAiWorkSnapshotDates({ limit }),
      ]);
      return ok({ ok: true, reviews, snapshotDates });
    }
    if (action === "ai_work_read") {
      try {
        return ok({ ok: true, review: await readAiWorkReview({ date: date || null, relPath: relPath || null, store }) });
      } catch (err) {
        return {
          content: [{ type: "text", text: err.message }],
          structuredContent: { ok: false, error: "AI_WORK_REVIEW_READ_FAILED", message: err.message },
          isError: true,
        };
      }
    }
    if (action === "ai_work_generate_status") {
      const reqJobId = String(args.jobId || "").trim();
      let job = reqJobId ? aiWorkGenerateJobs.get(reqJobId) || null : null;
      if (!job && date) {
        const target = String(date).trim();
        for (const cand of [...aiWorkGenerateJobs.values()].reverse()) {
          if (cand.date === target) {
            job = cand;
            break;
          }
        }
      }
      if (!job) {
        return ok({ ok: true, found: false, job: null });
      }
      return ok({
        ok: true,
        found: true,
        job: {
          jobId: job.jobId,
          date: job.date,
          modelId: job.modelId,
          status: job.status,
          phase: job.phase,
          startedAt: job.startedAt,
          finishedAt: job.finishedAt,
          error: job.error,
          result: job.status === "running" ? null : job.result,
        },
      });
    }
    if (action === "ai_work_generate") {
      assertWritableMode();
      const tz = store?.studio?.timezone || undefined;
      const targetDate = String(date || "").trim() || getLocalDate(Date.now(), tz);

      const executeAiWorkGenerate = async (onPhase = () => {}) => {
        const devIdent = await clusterRuntime.getDeviceIdentity().catch(() => null);
        if (clusterRuntime.isBidirectionalActive() && !args.skipLocalExport) {
          onPhase("正在同步双端数据…");
          await clusterRuntime.syncNow({ includeLocalSnapshotExport: false }).catch(() => null);
          syncRefs();
        }
        onPhase("正在调用模型生成复盘…");
        const genRes = await generateAiWorkReview({
          date: targetDate,
          store,
          modelId: args.modelId || null,
          isAuto: false,
          skipLocalExport: Boolean(args.skipLocalExport),
          runAgyStreamFn: runAgyStream,
          deviceIdentity: devIdent,
        });
        const dirtyToPush = [];
        if (genRes?.exportedSnapshotRelPath) {
          dirtyToPush.push(genRes.exportedSnapshotRelPath);
        }
        if (genRes?.ok && !genRes?.empty && genRes?.relPath) {
          dirtyToPush.push(genRes.relPath);
        }
        if (genRes?.ok || genRes?.degraded || genRes?.reason === "BUDGET_LIMIT_REACHED") {
          await persistStore().catch(() => {});
          if (clusterRuntime.isBidirectionalActive()) dirtyToPush.push("state/store.json");
        }
        if (dirtyToPush.length) {
          clusterRuntime.markDirtyRelPaths(dirtyToPush);
          if (clusterRuntime.isBidirectionalActive()) {
            onPhase("正在推送到共享库…");
            await clusterRuntime.flushDirtyPaths().catch(() => null);
          }
        }
        let feishuPush = null;
        if (args.pushFeishu && genRes?.ok && !genRes?.empty && genRes?.review) {
          onPhase("正在推送飞书摘要…");
          feishuPush = await pushAiWorkSummaryToFeishu({
            review: genRes.review,
            store,
            secrets,
            pushToFeishuFn: pushToFeishu,
          }).catch((e) => ({ ok: false, error: e?.message || "PUSH_FAILED" }));
        }
        const status = await getAiWorkStatus({ date: targetDate || genRes?.date || null, store }).catch(() => null);
        return { ...genRes, status, ...(feishuPush ? { feishuPush } : {}) };
      };

      if (args.async === true) {
        for (const existingJob of aiWorkGenerateJobs.values()) {
          if (existingJob.status === "running" && existingJob.date === targetDate) {
            return ok({
              ok: true,
              async: true,
              alreadyRunning: true,
              jobId: existingJob.jobId,
              date: existingJob.date,
              jobStatus: existingJob.status,
              phase: existingJob.phase,
            });
          }
        }
        const jobId = `aiw-${crypto.randomUUID().slice(0, 12)}`;
        const job = {
          jobId,
          date: targetDate,
          modelId: args.modelId || store?.studio?.aiWorkReview?.modelId || "",
          status: "running",
          phase: "正在准备生成…",
          startedAt: Date.now(),
          finishedAt: null,
          result: null,
          error: "",
        };
        aiWorkGenerateJobs.set(jobId, job);
        pruneAiWorkGenerateJobs();

        void (async () => {
          try {
            const payload = await executeAiWorkGenerate((phase) => {
              job.phase = phase;
            });
            job.result = payload;
            job.finishedAt = Date.now();
            if (payload?.empty) {
              job.status = "empty";
              job.phase = "该日暂无日志";
            } else if (payload?.ok === false || payload?.degraded) {
              job.status = "error";
              job.error = payload?.error || "生成每日 AI 协作复盘失败";
              job.phase = "生成失败";
            } else {
              job.status = "done";
              job.phase = "已完成";
            }
          } catch (err) {
            job.status = "error";
            job.error = err?.message || "生成每日 AI 协作复盘失败";
            job.phase = "生成失败";
            job.finishedAt = Date.now();
          }
        })();

        return ok({
          ok: true,
          async: true,
          alreadyRunning: false,
          jobId,
          date: targetDate,
          jobStatus: "running",
          phase: job.phase,
        });
      }

      const syncPayload = await executeAiWorkGenerate();
      return ok(syncPayload);
    }
    if (action === "ai_work_trend") {
      return ok({ ok: true, trend: await computeAiWorkTrend({ days: args.days || 30 }) });
    }
    if (action === "ai_work_tier_card") {
      const tierCard = await computeAiWorkTierCard({
        days: args.days || 7,
        date: date || null,
        store,
        skipLocalScan: Boolean(args.skipLocalExport),
      });
      return ok({ ok: true, tierCard });
    }
    if (action === "ai_work_push_feishu") {
      try {
        const review = await readAiWorkReview({ date: date || null, relPath: relPath || null, store });
        const pushRes = await pushAiWorkSummaryToFeishu({
          review,
          store,
          secrets,
          pushToFeishuFn: pushToFeishu,
        });
        return ok(pushRes);
      } catch (err) {
        return ok({ ok: false, error: "AI_WORK_PUSH_FAILED", message: err?.message || "推送飞书失败" });
      }
    }
    if (action === "digest_generate") {
      assertWritableMode();
      const dgRes = await generatePeriodDigest({ level, period, store, runAgyStreamFn: runAgyStream });
      if (dgRes?.ok || dgRes?.degraded || dgRes?.reason === "BUDGET_LIMIT_REACHED") await persistStore();
      return ok(dgRes);
    }
    if (action === "digest_list") {
      return ok({ ok: true, digests: await listDigests({ level, period }) });
    }
    if (action === "digest_read") {
      try {
        return ok({ ok: true, digest: await readDigest({ level, period, relPath }) });
      } catch (err) {
        return {
          content: [{ type: "text", text: err.message }],
          structuredContent: { ok: false, error: "DIGEST_READ_FAILED", message: err.message },
          isError: true,
        };
      }
    }
    if (action === "year") {
      try {
        return ok({ ok: true, yearData: await getCalendarYearData({ year, domain }) });
      } catch (err) {
        return {
          content: [{ type: "text", text: err.message }],
          structuredContent: { ok: false, error: "INVALID_CALENDAR_PARAM", message: err.message },
          isError: true,
        };
      }
    }
    if (action === "compare") {
      const ymRe = /^\d{4}-(0[1-9]|1[0-2])$/;
      if ((monthA && !ymRe.test(String(monthA).trim())) || (monthB && !ymRe.test(String(monthB).trim()))) {
        const msg = "对比月份参数需为 YYYY-MM 格式";
        return {
          content: [{ type: "text", text: msg }],
          structuredContent: { ok: false, error: "INVALID_CALENDAR_PARAM", message: msg },
          isError: true,
        };
      }
      return ok({ ok: true, comparison: await compareMonthsInsights({ monthA, monthB, store }) });
    }
    if (action === "on_this_day") {
      return ok({ ok: true, onThisDay: await getOnThisDayMemories({ baseDate: date || getLocalDate() }) });
    }
    if (action === "decisions_overview") {
      return ok({ ok: true, ...(await buildDecisionsOverviewPayload({ months: args.months ?? 2 })) });
    }
    if (action === "words_vs_actions") {
      const [atlas, topics] = await Promise.all([
        loadPersonaAtlas(store).catch(() => null),
        loadTopicCards().catch(() => []),
      ]);
      const wordsVsActions = await computeWordsVsActions({
        atlas,
        topics,
        userProfile: store?.studio?.userProfile || null,
        months: args.months ?? 2,
      });
      return ok({ ok: true, wordsVsActions });
    }
    if (action === "decision_create") {
      assertWritableMode();
      try {
        const record = await createDecisionRecord({
          kind: args.kind || "decision",
          title: args.title,
          confidencePct: args.confidencePct,
          reviewAt: args.reviewAt,
          body: args.body ?? args.rationale ?? "",
          tags: args.tags || [],
        });
        if (record?.relPath) clusterRuntime.markDirtyRelPaths(record.relPath);
        return ok({ ok: true, record, ...(await buildDecisionsOverviewPayload({ months: args.months ?? 2 })) });
      } catch (err) {
        return ok({ ok: false, error: "INVALID_DECISION_INPUT", message: err?.message || "创建复盘记录失败" });
      }
    }
    if (action === "decision_review") {
      assertWritableMode();
      try {
        const record = await reviewDecisionRecord(args.decisionId || args.relPath, {
          ...(args.status !== undefined && args.status !== null ? { status: args.status } : {}),
          ...(args.outcome !== undefined ? { outcome: args.outcome } : {}),
          ...(args.outcomeNote !== undefined && args.outcomeNote !== null ? { outcomeNote: args.outcomeNote } : {}),
          ...(args.deviationNote !== undefined && args.deviationNote !== null ? { deviationNote: args.deviationNote } : {}),
          ...(args.reviewedAt !== undefined && args.reviewedAt !== null ? { reviewedAt: args.reviewedAt } : {}),
        });
        if (record?.relPath) clusterRuntime.markDirtyRelPaths(record.relPath);
        return ok({ ok: true, record, ...(await buildDecisionsOverviewPayload({ months: args.months ?? 2 })) });
      } catch (err) {
        return ok({ ok: false, error: "DECISION_REVIEW_FAILED", message: err?.message || "复盘更新失败" });
      }
    }
    const insights = await computeMonthlyInsights({ yearMonth, store });
    if (action === "narrative") {
      const safeInsights = await computeMonthlyInsights({ yearMonth, store, excludePrivate: true });
      const narRes = await generateMonthlyNarrative({ insights: safeInsights, store, isAuto: false, runAgyStream });
      if (narRes?.ok || narRes?.degraded || narRes?.reason === "BUDGET_LIMIT_REACHED") await persistStore();
      if (narRes && typeof narRes === "object") {
        return ok({
          ok: Boolean(narRes.ok),
          ...(narRes.degraded ? { degraded: true } : {}),
          ...(narRes.error ? { error: narRes.error } : {}),
          insights,
          narrative: narRes.narrative ?? null,
        });
      }
      return ok({ ok: Boolean(narRes), insights, narrative: narRes || null });
    }
    return ok({ ok: true, insights });
  }

  if (name === "app_health") {
    if (args.action === "restore_backup") {
      const res = await restoreStoreBackup(args.backupName);
      if (res.ok) {
        await ensureServerLeaseAndInbox();
      }
      const health = await buildHealthReport({ forceRefreshUsage: false });
      return ok({ ...res, health });
    }
    if (args.action === "run_missed_routines") {
      assertWritableMode();
      const { date, hhmm } = getLocalNow();
      const started = [];
      for (const b of store.bots) {
        if (!b.archived && b.routine?.enabled && b.routine.time && b.routine.lastRunDate !== date && hhmm >= b.routine.time) {
          if (!getRoutinePrompt(b, store.studio)) continue;
          void routineScheduler.triggerRoutine(b, { auto: false });
          started.push(b.name);
        }
      }
      return ok({ ok: true, started });
    }
    const health = await buildHealthReport({ forceRefreshUsage: Boolean(args.forceRefresh) });
    return ok({ ok: true, health });
  }

  if (name === "app_feishu") {
    const { action, data = {}, text } = args;
    if (!["status", "test", "push_test"].includes(action)) assertWritableMode();
    if (!storeMgr.isRecoveryMode()) {
      await syncExternalStoreChanges({ includeThreads: false });
    }
    secrets = await loadSecrets();
    storeMgr.setSecrets(secrets);
    if (action === "status") {
      return ok({
        ok: true,
        status: getFeishuStatus(store.studio?.feishu),
        daemonStatus: getDaemonStatus(),
        config: { ...store.studio?.feishu, appSecret: secrets.feishuAppSecret ? "••••••" : "" },
      });
    }
    if (action === "test") {
      const appSecret = data.appSecret && !String(data.appSecret).startsWith("••••") ? data.appSecret : secrets.feishuAppSecret;
      return ok(await testFeishuConnection({ appId: data.appId || store.studio?.feishu?.appId, appSecret }));
    }
    if (action === "generate_pair_code") {
      const owners = Array.isArray(store.studio?.feishu?.ownerOpenIds)
        ? store.studio.feishu.ownerOpenIds.filter(Boolean)
        : [];
      if (owners.length > 0) {
        return ok({ ok: false, error: "ALREADY_BOUND", message: "当前已绑定主人账号，如需重新配对请先解除绑定。" });
      }
      const pair = await generateFeishuPairCode();
      return ok({
        ok: true,
        ...pair,
        message: `配对码已生成：${pair.code}（10 分钟内有效，请在飞书私聊发送 /绑定 ${pair.code}）`,
      });
    }
    if (action === "unbind_owner") {
      store.studio.feishu ||= { ...DEFAULT_FEISHU_CONFIG };
      store.studio.feishu.ownerOpenIds = [];
      store.studio.feishu.defaultChatId = "";
      await clearFeishuPairCode();
      await persistBridgeConfig();
      await persistStore();
      return ok({
        ok: true,
        status: getFeishuStatus(store.studio.feishu),
        config: { ...store.studio.feishu, appSecret: secrets.feishuAppSecret ? "••••••" : "" },
      });
    }
    if (action === "push_test") {
      return ok(
        await pushToFeishu({
          store,
          appSecret: secrets.feishuAppSecret,
          title: "GeminiBot 飞书连通测试",
          markdown: text || "🎉 这是一条来自你电脑端 GeminiBot 的测试卡片（点下方按钮可收入本地看板）！",
          roleName: "主控助手",
        })
      );
    }
    if (action === "daemon_start") {
      stopFeishuBridge();
      store.studio.feishu ||= { ...DEFAULT_FEISHU_CONFIG };
      store.studio.feishu.enabled = true;
      await persistBridgeConfig();
      await persistStore();
      const daemonStatus = await installFeishuDaemon();
      return ok({ ok: true, daemonStatus, status: getFeishuStatus(store.studio.feishu) });
    }
    if (action === "daemon_stop") {
      const daemonStatus = await uninstallFeishuDaemon();
      if (store.studio?.feishu?.enabled && store.studio?.feishu?.appId && secrets.feishuAppSecret) {
        if (clusterRuntime.isBidirectionalActive()) {
          const hb = await clusterRuntime.tickHeartbeatAndLease({ waitIfBusy: true }).catch(() => null);
          if (hb?.holdingFeishuHost || clusterRuntime.isHoldingFeishuHost()) {
            await ensureServerFeishuBridgeIfHost();
          }
        } else {
          await ensureServerFeishuBridgeIfHost();
        }
      }
      return ok({ ok: true, daemonStatus, status: getFeishuStatus(store.studio.feishu) });
    }
    if (action === "save" || action === "reconnect") {
      store.studio.feishu ||= { ...DEFAULT_FEISHU_CONFIG };
      for (const k of ["enabled", "appId", "autoPushBriefs", "defaultChatId"]) {
        if (data[k] !== undefined) store.studio.feishu[k] = data[k];
      }
      if (data.allowGroupChat !== undefined) {
        store.studio.feishu.allowGroupChat = Boolean(data.allowGroupChat);
      }
      delete store.studio.feishu.appSecret;
      if (data.appSecret && !String(data.appSecret).startsWith("••••")) {
        secrets = await saveSecrets({ feishuAppSecret: String(data.appSecret).trim() });
        storeMgr.setSecrets(secrets);
      }
      await persistBridgeConfig();
      await persistStore();
      if (getDaemonStatus().running) {
        stopFeishuBridge();
        await new Promise((r) => setTimeout(r, 600));
        return ok({ ok: true, status: getFeishuStatus(store.studio.feishu), daemonStatus: getDaemonStatus() });
      }
      if (store.studio.feishu.enabled) {
        if (clusterRuntime.isBidirectionalActive()) {
          const hb = await clusterRuntime.tickHeartbeatAndLease({ waitIfBusy: true }).catch(() => null);
          const status =
            hb?.holdingFeishuHost || clusterRuntime.isHoldingFeishuHost()
              ? await ensureServerFeishuBridgeIfHost()
              : (stopFeishuBridge(), getFeishuStatus(store.studio.feishu));
          return ok({
            ok: true,
            status,
            daemonStatus: getDaemonStatus(),
            clusterStatus: clusterRuntime.getStatus(),
          });
        }
        const status = await ensureServerFeishuBridgeIfHost();
        return ok({ ok: true, status, daemonStatus: getDaemonStatus() });
      }
      stopFeishuBridge();
      return ok({ ok: true, status: getFeishuStatus(store.studio.feishu), daemonStatus: getDaemonStatus() });
    }
  }

  if (name === "app_nas_backup") {
    const { action, data = {} } = args;
    if (["save", "sync_now", "resolve_conflict", "force_join_cluster"].includes(action)) assertWritableMode();
    if (!storeMgr.isRecoveryMode()) {
      await syncExternalStoreChanges({ includeThreads: false });
    }
    store.studio.nasBackup ||= { ...DEFAULT_NAS_CONFIG };
    secrets = await loadSecrets();
    storeMgr.setSecrets(secrets);
    if (action === "status") {
      const warning = getPlaintextWebdavWarning({ ...store.studio.nasBackup, webdavPass: secrets.nasWebdavPass });
      const conflicts = await clusterRuntime.listConflicts().catch(() => []);
      return ok({
        ok: true,
        config: { ...store.studio.nasBackup, webdavPass: secrets.nasWebdavPass ? "••••••" : "" },
        env: getNasEnvironmentInfo(),
        clusterStatus: clusterRuntime.getStatus(),
        conflicts,
        ...(warning ? { warning } : {}),
      });
    }
    if (action === "list_conflicts") {
      return ok({ ok: true, conflicts: await clusterRuntime.listConflicts() });
    }
    if (action === "resolve_conflict") {
      const r = await clusterRuntime.resolveConflict(args.conflictRelPath, args.resolution || "keep_remote");
      if (r?.ok && args.resolution !== "keep_remote" && r.resolvedRelPath) {
        clusterRuntime.markDirtyRelPaths(r.resolvedRelPath);
      }
      return ok(r);
    }
    if (action === "materialize_attachment") {
      return ok(await clusterRuntime.materializeAttachment(args.relPath));
    }
    if (action === "save") {
      if (data.tlsCertFingerprint !== undefined) {
        normalizeTlsFingerprint(data.tlsCertFingerprint);
      }
      for (const k of [
        "enabled",
        "mode",
        "syncMode",
        "autoIntervalSec",
        "lazyAttachmentThresholdBytes",
        "schedule",
        "webdavUrl",
        "webdavUser",
        "webdavRemoteDir",
        "allowSelfSigned",
        "tlsCertFingerprint",
        "mountPath",
        "sshHost",
        "sshUser",
        "sshPort",
        "sshRemoteDir",
        "excludeThreads",
      ]) {
        if (data[k] !== undefined) store.studio.nasBackup[k] = data[k];
      }
      delete store.studio.nasBackup.webdavPass;
      if (data.webdavPass !== undefined && !String(data.webdavPass).startsWith("••••")) {
        secrets = await saveSecrets({ nasWebdavPass: String(data.webdavPass) });
        storeMgr.setSecrets(secrets);
      }
      await persistBridgeConfig();
      await persistStore();
      if (store.studio.nasBackup.enabled && store.studio.nasBackup.syncMode === "bidirectional") {
        void clusterRuntime.tickHeartbeatAndLease().catch(() => {});
      }
      const warning = getPlaintextWebdavWarning({ ...store.studio.nasBackup, webdavPass: secrets.nasWebdavPass });
      return ok({
        ok: true,
        config: { ...store.studio.nasBackup, webdavPass: secrets.nasWebdavPass ? "••••••" : "" },
        clusterStatus: clusterRuntime.getStatus(),
        ...(warning ? { warning } : {}),
      });
    }

    const NAS_OVERRIDE_FIELDS = [
      "mode",
      "webdavUrl",
      "webdavUser",
      "webdavPass",
      "webdavRemoteDir",
      "allowSelfSigned",
      "tlsCertFingerprint",
      "mountPath",
      "sshHost",
      "sshUser",
      "sshPort",
      "sshRemoteDir",
    ];
    if (
      (action === "test" || action === "sync_now") &&
      data &&
      typeof data === "object" &&
      NAS_OVERRIDE_FIELDS.some((k) => Object.hasOwn(data, k) && data[k] !== undefined)
    ) {
      return ok({
        ok: false,
        error: "TARGET_OVERRIDE_NOT_ALLOWED",
        message: "出于安全限制，测试与同步仅使用已保存的配置，请先保存配置。",
      });
    }

    if (action === "test") {
      const cfg = {
        ...DEFAULT_NAS_CONFIG,
        ...store.studio.nasBackup,
        webdavPass: secrets.nasWebdavPass || "",
      };
      return ok(await testNasConnection(cfg));
    }
    if (action === "sync_now" || action === "force_join_cluster") {
      const cfg = {
        ...DEFAULT_NAS_CONFIG,
        ...store.studio.nasBackup,
        webdavPass: secrets.nasWebdavPass || "",
      };
      if (cfg.syncMode === "bidirectional" || action === "force_join_cluster") {
        const res = await clusterRuntime.syncNow({
          forceJoinCluster: action === "force_join_cluster",
          includeLocalSnapshotExport: true,
        });
        syncRefs();
        await persistBridgeConfig().catch(() => {});
        return ok({
          ...res,
          config: { ...store.studio.nasBackup, webdavPass: secrets.nasWebdavPass ? "••••••" : "" },
          clusterStatus: clusterRuntime.getStatus(),
        });
      }
      try {
        const res = await syncToNas(cfg);
        store.studio.nasBackup.lastSyncAt = res.syncedAt;
        store.studio.nasBackup.lastStatus = res.message;
        store.studio.nasBackup.lastFilesSynced = res.filesSynced;
        store.studio.nasBackup.lastError = "";
        await persistBridgeConfig();
        await persistStore();
        return ok({ ...res, config: { ...store.studio.nasBackup, webdavPass: secrets.nasWebdavPass ? "••••••" : "" } });
      } catch (e) {
        store.studio.nasBackup.lastError = e.message;
        log.error("NAS 立即同步失败", { error: e });
        await persistBridgeConfig();
        await persistStore();
        return ok({ ok: false, message: e.message, config: store.studio.nasBackup });
      }
    }
  }

  if (name === "app_devices") {
    const { action } = args;
    if (["rename", "set_feishu_role", "takeover_feishu_host", "revoke", "import_pairing_bundle"].includes(action)) {
      assertWritableMode();
    }
    if (!storeMgr.isRecoveryMode()) {
      await syncExternalStoreChanges({ includeThreads: false });
    }
    secrets = await loadSecrets();
    storeMgr.setSecrets(secrets);

    if (action === "list") {
      return ok({ ...(await clusterRuntime.listDevices()), status: clusterRuntime.getStatus() });
    }
    if (action === "rename") {
      return ok(await clusterRuntime.renameDevice({ name: args.name, aliases: args.aliases || [] }));
    }
    if (action === "set_feishu_role") {
      return ok(await clusterRuntime.setDeviceFeishuRole({ targetDeviceId: args.targetDeviceId || "", feishuRole: args.feishuRole || "standby" }));
    }
    if (action === "takeover_feishu_host") {
      return ok(await clusterRuntime.takeoverFeishuHost());
    }
    if (action === "revoke") {
      return ok(await clusterRuntime.revokeDevice(args.targetDeviceId));
    }
    if (action === "export_pairing_bundle") {
      return ok(await clusterRuntime.exportPairingBundle({ passphrase: args.passphrase }));
    }
    if (action === "import_pairing_bundle") {
      const impRes = await clusterRuntime.importPairingBundle({ bundle: args.bundle, passphrase: args.passphrase });
      if (impRes?.ok) {
        secrets = await loadSecrets();
        storeMgr.setSecrets(secrets);
        await persistBridgeConfig().catch(() => {});
        await persistStore().catch(() => {});
        void clusterRuntime.tickHeartbeatAndLease().catch(() => {});
      }
      return ok({ ...impRes, status: clusterRuntime.getStatus() });
    }
  }

  throw new Error(`Unknown tool: ${name}`);
  } catch (err) {
    if (err?.message === "RECOVERY_MODE_READONLY") {
      const recoveryInfo = await storeMgr.getRecoveryInfo().catch(() => null);
      log.warn("恢复模式只读保护拦截了写入请求", { tool: name });
      return {
        content: [{ type: "text", text: "当前处于只读恢复模式，已拒绝写入；请在系统体检中从备份恢复。" }],
        structuredContent: {
          ok: false,
          error: "RECOVERY_MODE_READONLY",
          recoveryMode: true,
          recoveryInfo,
          message: "当前处于只读恢复模式，已拒绝写入操作；请先通过健康检查恢复备份。",
        },
        isError: true,
      };
    }
    log.error("MCP 工具执行异常", { tool: name, error: err });
    throw err;
  }
});

await server.connect(new StdioServerTransport());
