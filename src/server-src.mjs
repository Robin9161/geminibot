import crypto from "node:crypto";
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
  appendTimelineEntry,
  cleanTimelineHeadlines,
  deleteArtifact,
  fetchUrlSummary,
  getBeijingDate,
  getBeijingNow,
  getCalendarMonthData,
  getDrawerIndex,
  loadArtifacts,
  loadTimeline,
  loadTopicCards,
  markTimelineRead,
  readDrawerDoc,
  safeResolve,
  saveAttachment,
  saveDrawerDoc,
  saveTopicCards,
  searchReferenceSnippets,
  searchWorkspaceDocs,
  updateTopicCard,
  WORKSPACE_DIR,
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
  calibrateAtlasItem,
  computeMonthlyInsights,
  generateAtlasProposal,
  generateMonthlyNarrative,
  loadPersonaAtlas,
  savePersonaAtlas,
} from "./persona-store.mjs";
import { INDUSTRY_PACKS, MODEL_CATALOG, PRESET_TEMPLATES } from "./presets.mjs";
import {
  checkSystemHealth,
  fetchAgyUsage,
  generateCatchupDigest,
  resumeGroupPipeline,
  routeQuickCapture,
  runAgyStream,
  runAltModelCompare,
  runBotDmTurn,
  runCanvasRewrite,
  runGroupChatTurn,
  stopThreadJob,
} from "./runner.mjs";
import { BRIDGE_CONFIG_PATH, loadBridgeConfig, saveBridgeConfig } from "./bridge-config-store.mjs";
import { createLogger, installProcessErrorHandlers } from "./lib/log.mjs";
import { applyImportedPack, sanitizeMemories } from "./lib/pack-import.mjs";
import { validateToolArgs } from "./lib/tool-schema.mjs";
import { APP_URI, TOOLS_MANIFEST } from "./lib/tools-manifest.mjs";
import { APP_VERSION } from "./lib/version.mjs";
import { loadSecrets, saveSecrets } from "./secrets-store.mjs";
import { deleteThreadFile, loadAllThreads, saveThread } from "./thread-store.mjs";

installProcessErrorHandlers("server");
const log = createLogger("server");

const APP_HTML_PATH = process.env.GEMINIBOT_APP_HTML || path.join(__dirname, "app.html");
const STORE_PATH = path.join(WORKSPACE_DIR, "state/store.json");

let store = { version: 5, storageMode: "split_threads", studio: {}, bots: [], groups: [], sections: [] };
let threads = {};
let secrets = { feishuAppSecret: "", nasWebdavPass: "" };
const activeJobs = new Map();
let viewingThreadId = null;
let writeChain = Promise.resolve();
let lastStoreMtime = 0;
let lastStoreSize = 0;
let lastBridgeConfigMtime = 0;
let lastBridgeConfigSize = 0;
const persistThread = (tid) => saveThread(tid, threads[tid] || []);

function applyBridgeOverlay(targetStore, bridgeCfg) {
  targetStore.studio ||= {};
  if (bridgeCfg?.feishu) {
    targetStore.studio.feishu = { ...DEFAULT_FEISHU_CONFIG, ...(targetStore.studio.feishu || {}), ...bridgeCfg.feishu };
    delete targetStore.studio.feishu.appSecret;
  }
  if (bridgeCfg?.nasBackup) {
    targetStore.studio.nasBackup = { ...DEFAULT_NAS_CONFIG, ...(targetStore.studio.nasBackup || {}), ...bridgeCfg.nasBackup };
    delete targetStore.studio.nasBackup.webdavPass;
  }
}

function createStarterStore() {
  const now = Date.now();
  return {
    version: 5,
    storageMode: "split_threads",
    studio: {
      userProfile: {
        nickname: "你",
        role: "个人工作室主理人",
        currentFocus: "建立每日记录、思考与创作复盘节奏",
        globalRules: "中文干练沟通，少空话废话，多一手事实、清晰判断与可执行动作。",
      },
      defaultModel: "gemini-4-neon-medium",
      activeIndustryPack: "creator",
      modules: INDUSTRY_PACKS.creator.modules,
      todayCards: { briefing: true, todo: true, recent: true, insights: true },
      feishu: { ...DEFAULT_FEISHU_CONFIG },
      nasBackup: { ...DEFAULT_NAS_CONFIG },
      modelRouting: { autoFallback: true, geminiThreshold: 20, fallbackModel: "claude-sonnet-5-5-medium", usageStats: {} },
    },
    sections: [
      { id: "sec-life", name: "✨ 个人日常" },
      { id: "sec-work", name: "🎬 内容与产出" },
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
        systemPrompt: "你是用户的专属「日记师」。擅长在完整保留用户原话质感的前提下，按「整理版」和「原话记录」双栏沉淀每日思考，严格区分已发生事实、猜测与计划。",
        styleSamples: [],
        kbDirs: [],
        craftMemories: [],
        updatedAt: now,
        lastPreview: "随时把零碎想法发给我，我会帮你原文留档并提炼要点。",
      },
      {
        id: "bot-topic",
        name: "选题师",
        avatarId: "topic",
        speciesLabel: "雷达猫头鹰策划",
        color: "#10B981",
        sectionId: "sec-work",
        drawerKind: "topic",
        modelId: "gemini-4-neon-high",
        permissionTier: "intel",
        tagline: "结合你的偏好追踪一手热点与切入点，沉淀待写选题看板",
        quickCapsules: ["📰 总结近 24 小时行业热点", "💡 把刚想到的点子拆成 3 个切入角度"],
        systemPrompt: "你是用户的专属「选题师」。擅长联网核验一手动态、结合用户审美边界提出反常识或高价值切入点，并协助录入选题看板。",
        styleSamples: [],
        kbDirs: [],
        craftMemories: [],
        updatedAt: now,
        lastPreview: "有新灵感或想调研的主题，随时丢给我帮你拆解。",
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
        systemPrompt: "你是用户的专属「反思师」。只陪用户做客观事实拆解、暴露隐含假设与盲区，不催进度、不灌鸡汤、不评判人格。",
        styleSamples: [],
        kbDirs: [],
        craftMemories: [],
        updatedAt: now,
        lastPreview: "遇到拿不准的决定或卡点，我们一起把变量摊开来看。",
      },
      {
        id: "bot-writer",
        name: "写作助手",
        avatarId: "zhihu",
        speciesLabel: "水獭撰稿师",
        color: "#3B82F6",
        sectionId: "sec-work",
        drawerKind: "none",
        modelId: "claude-sonnet-5-5-medium",
        permissionTier: "note",
        tagline: "串联选题与手记，在协同画布上共创大纲、长文与口播脚本",
        quickCapsules: ["✍️ 根据近期记录起一份长文大纲", "🎬 改写成节奏紧凑的 1 分钟口播稿"],
        systemPrompt: "你是用户的专属「写作助手」。擅长把散落的选题和手记组织成有钩子、有依据、去 AI 腔的成稿，并配合协同画布局部精修。",
        styleSamples: [],
        kbDirs: [],
        craftMemories: [],
        updatedAt: now,
        lastPreview: "定好选题后交给我，我们直接在协同画布上一起磨稿。",
      },
    ],
    groups: [
      {
        id: "group-core-studio",
        name: "核心智囊群（日记·选题·反思）",
        memberIds: ["bot-diary", "bot-topic", "bot-reflect"],
        pauseAfterBotIds: [],
        updatedAt: now,
        lastPreview: "随时在群里抛出想法，多角色接力或流水线协作。",
      },
    ],
  };
}

async function loadStore() {
  let migrated = false;
  try {
    const st = await fs.stat(STORE_PATH).catch(() => null);
    const raw = JSON.parse(await fs.readFile(STORE_PATH, "utf-8"));
    lastStoreMtime = st?.mtimeMs || Date.now();
    lastStoreSize = st?.size || 0;
    const legacyThreads = raw.threads;
    if (legacyThreads && typeof legacyThreads === "object" && Object.keys(legacyThreads).length) {
      migrated = true;
    }
    delete raw.threads;
    store = raw;
    store.version = 5;
    store.storageMode = "split_threads";
    store.bots ||= [];
    store.groups ||= [];
    store.sections ||= [];
    store.studio ||= {};

    const secretPatch = {};
    if (store.studio.feishu?.appSecret) {
      secretPatch.feishuAppSecret = store.studio.feishu.appSecret;
      delete store.studio.feishu.appSecret;
      migrated = true;
    }
    if (store.studio.nasBackup?.webdavPass) {
      secretPatch.nasWebdavPass = store.studio.nasBackup.webdavPass;
      delete store.studio.nasBackup.webdavPass;
      migrated = true;
    }
    if (Object.keys(secretPatch).length) await saveSecrets(secretPatch);
    secrets = await loadSecrets();

    store.studio.feishu = { ...DEFAULT_FEISHU_CONFIG, ...(store.studio.feishu || {}) };
    delete store.studio.feishu.appSecret;
    store.studio.nasBackup = { ...DEFAULT_NAS_CONFIG, ...(store.studio.nasBackup || {}) };
    delete store.studio.nasBackup.webdavPass;
    const [bridgeCfg, bst] = await Promise.all([loadBridgeConfig(), fs.stat(BRIDGE_CONFIG_PATH).catch(() => null)]);
    applyBridgeOverlay(store, bridgeCfg);
    lastBridgeConfigMtime = bst?.mtimeMs || 0;
    lastBridgeConfigSize = bst?.size || 0;

    store.studio.modelRouting = {
      autoFallback: true,
      geminiThreshold: 20,
      fallbackModel: "claude-sonnet-5-5-medium",
      usageStats: {},
      ...(store.studio.modelRouting || {}),
    };
    for (const b of store.bots) {
      b.styleSamples ||= [];
      b.kbDirs ||= [];
    }
    for (const g of store.groups) {
      g.pauseAfterBotIds ||= [];
    }
    threads = await loadAllThreads(legacyThreads);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      log.warn("加载 store.json 失败，已回退至初始工作区配置", { error: err });
    }
    store = createStarterStore();
    secrets = await loadSecrets();
    const [bridgeCfg, bst] = await Promise.all([loadBridgeConfig(), fs.stat(BRIDGE_CONFIG_PATH).catch(() => null)]);
    applyBridgeOverlay(store, bridgeCfg);
    lastBridgeConfigMtime = bst?.mtimeMs || 0;
    lastBridgeConfigSize = bst?.size || 0;
    threads = await loadAllThreads();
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
        await saveThread(b.id, threads[b.id]);
      }
    }
    await Promise.all([
      fs.mkdir(safeResolve("diaries/entries"), { recursive: true }),
      fs.mkdir(safeResolve("topics/daily"), { recursive: true }),
      loadTopicCards().catch(() => {}),
      loadPersonaAtlas(store).catch(() => {}),
    ]);
    migrated = true;
  }
  await cleanTimelineHeadlines().catch(() => {});
  if (migrated) await persistStore();
}

async function syncExternalStoreChanges({ includeThreads = true } = {}) {
  try {
    const [st, bst] = await Promise.all([
      fs.stat(STORE_PATH).catch(() => null),
      fs.stat(BRIDGE_CONFIG_PATH).catch(() => null),
    ]);
    const storeChanged = Boolean(st && (st.mtimeMs !== lastStoreMtime || st.size !== lastStoreSize));
    const bridgeChanged = Boolean(bst && (bst.mtimeMs !== lastBridgeConfigMtime || bst.size !== lastBridgeConfigSize));
    if (!storeChanged && !bridgeChanged) return false;

    secrets = await loadSecrets();
    if (storeChanged) {
      const disk = JSON.parse(await fs.readFile(STORE_PATH, "utf-8"));
      lastStoreMtime = st.mtimeMs;
      lastStoreSize = st.size;
      if (disk?.studio?.feishu) {
        store.studio ||= {};
        store.studio.feishu = { ...DEFAULT_FEISHU_CONFIG, ...disk.studio.feishu };
        delete store.studio.feishu.appSecret;
      }
      if (disk?.studio?.nasBackup) {
        store.studio ||= {};
        store.studio.nasBackup = { ...DEFAULT_NAS_CONFIG, ...disk.studio.nasBackup };
        delete store.studio.nasBackup.webdavPass;
      }
      if (Array.isArray(disk?.bots)) {
        for (const db of disk.bots) {
          const local = store.bots.find((b) => b.id === db.id);
          if (local && Number(db.updatedAt || 0) > Number(local.updatedAt || 0)) {
            local.updatedAt = db.updatedAt;
            if (db.lastPreview !== undefined) local.lastPreview = db.lastPreview;
          }
        }
      }
    }
    const bridgeCfg = await loadBridgeConfig();
    applyBridgeOverlay(store, bridgeCfg);
    if (bst) {
      lastBridgeConfigMtime = bst.mtimeMs;
      lastBridgeConfigSize = bst.size;
    }

    if (includeThreads && storeChanged) {
      threads = await loadAllThreads();
    }
    return true;
  } catch (err) {
    log.warn("同步外部 store/bridge 配置变更失败", { error: err });
    return false;
  }
}

async function persistBridgeConfig() {
  await saveBridgeConfig({
    feishu: store.studio?.feishu,
    nasBackup: store.studio?.nasBackup,
  });
  const bst = await fs.stat(BRIDGE_CONFIG_PATH).catch(() => null);
  lastBridgeConfigMtime = bst?.mtimeMs || Date.now();
  lastBridgeConfigSize = bst?.size || 0;
}

function persistStore() {
  const op = async () => {
    await syncExternalStoreChanges({ includeThreads: false });
    await fs.mkdir(path.dirname(STORE_PATH), { recursive: true });
    const clean = {
      version: 5,
      storageMode: "split_threads",
      studio: store.studio || {},
      bots: store.bots || [],
      groups: store.groups || [],
      sections: store.sections || [],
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

function getRoutinePrompt(bot) {
  const r = bot.routine || {};
  if (r.prompt) return r.prompt;
  if (r.kind === "morning_brief") {
    return "现在是早间例行推送时间。请联网检索过去 24-48 小时的一手 AI 工具大模型与数码硬件资讯，严格按用户偏好规则输出完整今日《热点日报》并附带归档标签。";
  }
  return "现在是晚间例行问候时间。请结合最近一次记录的上下文，用 1~2 句自然轻松的话主动问候今天过得怎么样，并附一个轻巧的 `<geminibot-widget>` 快捷回复卡片（如：今天挺顺，聊两句|今天有点累，简短记两笔|先歇着改天再记）。";
}

const routineRetryAfter = new Map();

function triggerRoutine(bot, { auto = false } = {}) {
  if (activeJobs.has(bot.id)) return;
  void runBotDmTurn({
    store,
    threads,
    persistStore,
    persistThreadFn: persistThread,
    activeJobs,
    getViewingThreadId: () => viewingThreadId,
    botId: bot.id,
    userText: getRoutinePrompt(bot),
    effort: bot.routine?.kind === "morning_brief" ? "medium" : "low",
    isRoutine: true,
    isAutoRoutine: auto,
    onReplyComplete: async (replyMsg, speaker) => {
      if (store.studio?.feishu?.autoPushBriefs && speaker.drawerKind === "topic" && !getDaemonStatus().running) {
        await pushToFeishu({
          store,
          appSecret: secrets.feishuAppSecret,
          title: `${getBeijingDate()} 热点与灵感早报`,
          markdown: replyMsg.text,
          roleName: speaker.name,
        });
      }
    },
  }).then((okRun) => {
    if (auto && !okRun) {
      routineRetryAfter.set(bot.id, Date.now() + 15 * 60_000);
    } else {
      routineRetryAfter.delete(bot.id);
    }
  });
}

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
    ...msg,
  });
}

async function handleFeishuCardAction(payload) {
  const evt = payload && typeof payload === "object" && "val" in payload ? payload : { val: payload };
  return bridgeHandleFeishuCardAction({
    ...evt,
    store,
    threads,
    persistStore: persistBridgeAndStore,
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
    loadSecretsFn: loadSecrets,
    secrets,
  });
}

setInterval(() => {
  if (store.studio?.vacationMode) return;
  const { date, hhmm } = getBeijingNow();
  const nowMs = Date.now();
  for (const bot of store.bots) {
    if (bot.archived) continue;
    const r = bot.routine;
    if (!r?.enabled || !r.time || r.lastRunDate === date) continue;
    if (nowMs < (routineRetryAfter.get(bot.id) || 0)) continue;
    if (hhmm >= r.time) triggerRoutine(bot, { auto: true });
  }
}, 30_000).unref();

// Weekly Sunday auto-reflection for Living Self-Atlas & Lightweight NAS mirror scheduler
let lastNasAutoCheckMs = 0;
let lastSundayCheckDate = "";
setInterval(async () => {
  const { date, hhmm } = getBeijingNow();
  const bjDay = new Date(Date.now() + 8 * 3600 * 1000).getUTCDay();
  if (!store.studio?.vacationMode && bjDay === 0 && hhmm >= "20:00" && lastSundayCheckDate !== date) {
    lastSundayCheckDate = date;
    try {
      const atlas = await loadPersonaAtlas(store);
      if (atlas.lastAutoProposeDate !== date && !atlas.pendingProposal) {
        const nextAtlas = await generateAtlasProposal({ store, threads, runAgyStream });
        nextAtlas.lastAutoProposeDate = date;
        await savePersonaAtlas(nextAtlas);
      }
    } catch (err) {
      log.warn("周日人物志自动洞察提案生成失败", { error: err });
    }
  }

  if (getDaemonStatus().running) return; // LaunchAgent daemon handles unattended NAS sync when installed
  const cfg = store.studio?.nasBackup;
  if (!cfg?.enabled || !cfg.schedule || cfg.schedule === "manual") return;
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
  void syncExternalStoreChanges({ includeThreads: true });
}, 12_000).unref();

await loadStore();
log.info("GeminiBot MCP Server 初始化完成", { version: APP_VERSION });
if (store.studio?.feishu?.enabled && store.studio?.feishu?.appId && secrets.feishuAppSecret && !getDaemonStatus().running) {
  void startFeishuBridge({
    store,
    appSecret: secrets.feishuAppSecret,
    persistStore: persistBridgeAndStore,
    saveAttachmentFn: saveAttachment,
    syncBeforeAuthFn: () => syncExternalStoreChanges({ includeThreads: false }),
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
    await syncExternalStoreChanges({ includeThreads: false });
    const [idx, canvasDocs, atlas] = await Promise.all([getDrawerIndex(), loadCanvasDocs(), loadPersonaAtlas(store)]);
    const feishuStatus = getFeishuStatus(store.studio?.feishu);
    const nasInfo = getNasEnvironmentInfo();
    const health = await checkSystemHealth({
      store,
      feishuStatus,
      nasInfo,
      forceRefreshUsage: false,
    }).catch((err) => {
      log.warn("启动体检 checkSystemHealth 失败", { error: err });
      return null;
    });
    return ok({
      bots: store.bots,
      groups: store.groups,
      sections: store.sections,
      presets: PRESET_TEMPLATES,
      industryPacks: INDUSTRY_PACKS,
      models: MODEL_CATALOG,
      studio: store.studio || {},
      activeJobs: serializeActiveJobs(),
      counts: { ...idx.counts, canvasDocs: canvasDocs.length },
      unreadTimelineCount: idx.counts.unreadTimeline || 0,
      pendingAtlasCount: atlas?.pendingProposal?.changes?.length || 0,
      feishuStatus,
      daemonStatus: getDaemonStatus(),
      nasInfo,
      health,
    });
  }

  if (name === "app_get_thread") {
    const tid = args.threadId;
    if (args.markRead !== false) {
      viewingThreadId = tid;
      const b = store.bots.find((x) => x.id === tid);
      const g = store.groups.find((x) => x.id === tid);
      if (b && b.unreadCount) { b.unreadCount = 0; void persistStore(); }
      if (g && g.unreadCount) { g.unreadCount = 0; void persistStore(); }
    }
    const all = threads[tid] || [];
    return ok({
      threadId: tid,
      messages: all.slice(-160),
      totalCount: all.length,
      activeJob: serializeJob(activeJobs.get(tid)),
      activeJobs: serializeActiveJobs(),
    });
  }

  if (name === "app_chat_send") {
    const { threadId, isGroup = false, text = "", effort = "medium", modelOverride = null, refs = [], attachments = [], activeCanvas = null } = args;
    const clean = String(text).trim();
    if (!clean && !attachments?.length) return ok({ ok: false });
    const effText = clean || "请分析我发来的附件内容。";

    const nick = store.studio?.userProfile?.nickname || "你";
    const userMsg = {
      id: `u-${Date.now()}-${crypto.randomUUID().slice(0, 5)}`,
      sender: "user",
      senderName: nick,
      text: effText,
      ...(refs?.length ? { refLabels: refs.map((r) => `${r.kind}:${r.label}`) } : {}),
      ...(attachments?.length ? { attachments: attachments.map((a) => ({ id: a.id, kind: a.kind, name: a.name, isImage: a.isImage, relPath: a.relPath, previewDataUrl: a.previewDataUrl || null, url: a.url || "" })) } : {}),
      ts: Date.now(),
    };
    threads[threadId] ||= [];
    threads[threadId].push(userMsg);

    const existingJob = activeJobs.get(threadId);
    if (existingJob) {
      existingJob.followupQueue.push({ text: effText, modelId: modelOverride, refs, attachments, activeCanvas });
      await persistThread(threadId);
      await persistStore();
      return ok({ ok: true, queued: true, userMsg, activeJob: serializeJob(existingJob) });
    }

    if (isGroup) {
      const g = store.groups.find((x) => x.id === threadId);
      if (g) { g.updatedAt = userMsg.ts; g.lastPreview = `${nick}: ${effText.slice(0, 48)}`; }
      await persistThread(threadId);
      await persistStore();
      void runGroupChatTurn({ store, threads, persistStore, persistThreadFn: persistThread, activeJobs, getViewingThreadId: () => viewingThreadId, groupId: threadId, userText: effText, effort, modelOverride, refs, attachments });
    } else {
      const b = store.bots.find((x) => x.id === threadId);
      if (b) { b.updatedAt = userMsg.ts; b.lastPreview = effText.slice(0, 52); }
      await persistThread(threadId);
      await persistStore();
      void runBotDmTurn({ store, threads, persistStore, persistThreadFn: persistThread, activeJobs, getViewingThreadId: () => viewingThreadId, botId: threadId, userText: effText, effort, modelOverride, refs, attachments, activeCanvas });
    }
    return ok({ ok: true, userMsg, activeJob: serializeJob(activeJobs.get(threadId)) });
  }

  if (name === "app_msg_action") {
    const { action, threadId, isGroup, msgId, altModelId, feedback, targetId, targetIsGroup, text, title, category, sourceRoleId, sourceRoleName } = args;
    if (action === "pin_topic") {
      const card = await addTopicCard({ title: title || String(text || "").slice(0, 46), category: category || "核心议题", note: String(text || "").slice(0, 180) });
      return ok({ ok: true, card });
    }
    if (action === "save_artifact") {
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
      await persistThread(threadId);
      await persistStore();
      return ok({ ok: true, divider: divMsg });
    }
    if (action === "forward") {
      stopThreadJob(activeJobs, targetId);
      const uMsg = { id: `u-${Date.now()}`, sender: "user", senderName: store.studio?.userProfile?.nickname || "你", text: String(text || "").trim(), ts: Date.now() };
      threads[targetId] ||= [];
      threads[targetId].push(uMsg);
      await persistThread(targetId);
      await persistStore();
      if (targetIsGroup) {
        void runGroupChatTurn({ store, threads, persistStore, persistThreadFn: persistThread, activeJobs, getViewingThreadId: () => viewingThreadId, groupId: targetId, userText: uMsg.text });
      } else {
        void runBotDmTurn({ store, threads, persistStore, persistThreadFn: persistThread, activeJobs, getViewingThreadId: () => viewingThreadId, botId: targetId, userText: uMsg.text });
      }
      return ok({ ok: true, targetId, targetIsGroup: Boolean(targetIsGroup) });
    }
    if (action === "regenerate") {
      stopThreadJob(activeJobs, threadId);
      const list = threads[threadId] || [];
      while (list.length && list[list.length - 1].sender !== "user") list.pop();
      const lastUser = list[list.length - 1];
      if (!lastUser) return ok({ ok: false });
      await persistThread(threadId);
      await persistStore();
      if (isGroup) {
        void runGroupChatTurn({ store, threads, persistStore, persistThreadFn: persistThread, activeJobs, getViewingThreadId: () => viewingThreadId, groupId: threadId, userText: lastUser.text });
      } else {
        const b = store.bots.find((x) => x.id === threadId);
        if (b) b.agySessionId = null;
        void runBotDmTurn({ store, threads, persistStore, persistThreadFn: persistThread, activeJobs, getViewingThreadId: () => viewingThreadId, botId: threadId, userText: lastUser.text });
      }
      return ok({ ok: true, activeJob: serializeJob(activeJobs.get(threadId)) });
    }
    if (action === "alt_compare") {
      const altReply = await runAltModelCompare({ store, threads, persistStore, persistThreadFn: persistThread, threadId, msgId, altModelId });
      return ok({ ok: true, altReply });
    }
    if (action === "adopt_alt") {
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
    if (action === "craft_feedback") {
      const b = store.bots.find((x) => x.id === (sourceRoleId || threadId));
      if (!b) return ok({ ok: false });
      const snippet = String(text || "").split(/\n+/).find(Boolean)?.replace(/^[#>*\s]+/, "").slice(0, 32) || "此类内容";
      const prefix = feedback === "negative" ? "避雷偏好（用户点踩跳过）" : "喜好偏好（用户点赞认可）";
      const entry = `${prefix}：${snippet}`;
      b.memories ||= [];
      const exists = b.memories.some((x) => (typeof x === "string" ? x : x?.text) === entry);
      if (!exists) b.memories.unshift(entry);
      if (b.memories.length > 24) b.memories = b.memories.slice(0, 24);
      const list = threads[threadId] || [];
      const msg = list.find((x) => x.id === msgId);
      if (msg) msg.craftFeedback = feedback;
      await persistThread(threadId);
      await persistStore();
      return ok({ ok: true, entry, memories: b.memories });
    }
  }

  if (name === "app_stop_job") {
    return ok({ ok: true, stopped: stopThreadJob(activeJobs, args.threadId) });
  }

  if (name === "app_manage_bot") {
    const { action, botId, data = {} } = args;
    if (action === "create") {
      const id = `bot-${crypto.randomUUID().slice(0, 8)}`;
      const now = Date.now();
      const newBot = {
        id,
        name: String(data.name || "新 AI 伙伴").trim(),
        avatarId: data.avatarId || "gal_coder",
        avatarDataUrl: data.avatarDataUrl || null,
        speciesLabel: data.speciesLabel || "潮玩新伙伴",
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
        lastPreview: String(data.tagline || "随时待命").slice(0, 50),
      };
      store.bots.unshift(newBot);
      if (data.sectionId) {
        const sec = store.sections.find((s) => s.id === data.sectionId);
        if (sec && !sec.botIds.includes(id)) sec.botIds.push(id);
      }
      threads[id] = [{
        id: `welcome-${id}`,
        sender: "bot",
        botId: id,
        senderName: newBot.name,
        text: `你好，我是「${newBot.name}」。${newBot.tagline}，直接跟我聊就行。`,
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
          if (sec) sec.botIds.push(botId);
        }
      }
      if (pChanged) bot.agySessionId = null;
      await persistStore();
      return ok({ ok: true, bot });
    }
    if (action === "toggle_pin") { bot.pinned = !bot.pinned; await persistStore(); return ok({ ok: true, bot }); }
    if (action === "toggle_archive") { bot.archived = !bot.archived; await persistStore(); return ok({ ok: true, bot }); }
    if (action === "reset_session") { bot.agySessionId = null; await persistStore(); return ok({ ok: true, bot }); }
    if (action === "update_memories") { bot.memories = sanitizeMemories(data.memories, 40); await persistStore(); return ok({ ok: true, bot }); }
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
        const exists = bot.memories.some((x) => (typeof x === "string" ? x : x?.text) === memText);
        if (!exists) bot.memories.unshift(memText);
        if (bot.memories.length > 40) bot.memories = bot.memories.slice(0, 40);
      }
      await persistStore();
      return ok({ ok: true, bot, memories: bot.memories, pendingMemories: bot.pendingMemories });
    }
    if (action === "update_routine") { bot.routine = data.routine; await persistStore(); return ok({ ok: true, bot }); }
    if (action === "run_routine_now") { triggerRoutine(bot, { auto: false }); return ok({ ok: true, activeJob: serializeJob(activeJobs.get(botId)) }); }
    if (action === "delete") {
      stopThreadJob(activeJobs, botId);
      store.bots.splice(idx, 1);
      for (const g of store.groups) g.memberIds = (g.memberIds || []).filter((x) => x !== botId);
      for (const s of store.sections) s.botIds = (s.botIds || []).filter((x) => x !== botId);
      delete threads[botId];
      await deleteThreadFile(botId);
      await persistStore();
      return ok({ ok: true });
    }
  }

  if (name === "app_manage_group") {
    const { action, groupId, data = {} } = args;
    if (action === "create") {
      const id = `group-${crypto.randomUUID().slice(0, 8)}`;
      const now = Date.now();
      const memberIds = Array.isArray(data.memberIds) ? data.memberIds : [];
      const mNames = memberIds.map((m) => store.bots.find((b) => b.id === m)?.name).filter(Boolean);
      const grp = {
        id,
        name: String(data.name || "协作群聊").trim(),
        avatarId: data.avatarId || "topic",
        avatarShape: data.avatarShape || "sparkle",
        color: data.color || "#8b5cf6",
        mode: data.mode || "discuss",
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
        text: `群聊「${grp.name}」已建好（当前模式：${grp.mode === "pipeline" ? "⛓️ 流水线接力" : "💬 自由讨论"}），成员：${mNames.join("、")}。`,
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
        await persistStore();
      }
      return ok({ ok: true, group: grp });
    }
    if (action === "toggle_mode") { grp.mode = grp.mode === "pipeline" ? "discuss" : "pipeline"; await persistStore(); return ok({ ok: true, group: grp }); }
    if (action === "toggle_pin") { grp.pinned = !grp.pinned; await persistStore(); return ok({ ok: true, group: grp }); }
    if (action === "delete") {
      stopThreadJob(activeJobs, groupId);
      store.groups.splice(idx, 1);
      delete threads[groupId];
      await deleteThreadFile(groupId);
      await persistStore();
      return ok({ ok: true });
    }
  }

  if (name === "app_manage_section") {
    const { action, sectionId, data = {} } = args;
    if (action === "create") {
      const sec = {
        id: `sec-${crypto.randomUUID().slice(0, 6)}`,
        name: String(data.name || "新板块").trim(),
        icon: String(data.icon || "📁").trim(),
        collapsed: false,
        botIds: data.botIds || [],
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
      await persistStore();
      return ok({ ok: true, section: store.sections[idx] });
    }
    if (action === "toggle_collapse") { store.sections[idx].collapsed = !store.sections[idx].collapsed; await persistStore(); return ok({ ok: true }); }
    if (action === "delete") { store.sections.splice(idx, 1); await persistStore(); return ok({ ok: true }); }
  }

  if (name === "app_drawer") {
    const { action, relPath, content, query, topicId, artifactId, status, data = {} } = args;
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
        return ok(await saveDrawerDoc(relPath, content));
      } catch (err) {
        return {
          content: [{ type: "text", text: err.message }],
          structuredContent: { ok: false, error: "FORBIDDEN_PATH", message: err.message },
          isError: true,
        };
      }
    }
    if (action === "search") return ok({ results: await searchWorkspaceDocs(query) });
    if (action === "ref_search") return ok({ refs: await searchReferenceSnippets(query) });
    if (action === "topic_add") return ok({ ok: true, card: await addTopicCard(data) });
    if (action === "topic_status") {
      const cards = await loadTopicCards();
      const c = cards.find((x) => x.id === topicId);
      if (c) { c.status = status; await saveTopicCards(cards); }
      return ok({ ok: true, topicCards: cards });
    }
    if (action === "topic_delete") {
      const cards = (await loadTopicCards()).filter((x) => x.id !== topicId);
      await saveTopicCards(cards);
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
          tb.memories ||= [];
          if (!tb.memories.includes(summary)) tb.memories.unshift(summary);
          if (tb.memories.length > 24) tb.memories = tb.memories.slice(0, 24);
        }
        await appendTimelineEntry({
          date: getBeijingDate(),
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
    if (action === "artifact_add") return ok({ ok: true, artifact: await addArtifact(data) });
    if (action === "artifact_delete") return ok({ ok: true, artifacts: await deleteArtifact(artifactId) });
  }

  if (name === "app_calendar") {
    const { action, yearMonth, domain, date, ids, items, rangeLabel } = args;
    if (action === "month") return ok(await getCalendarMonthData({ yearMonth, domain }));
    if (action === "mark_read") return ok(await markTimelineRead({ yearMonth, date, ids }));
    if (action === "catchup_digest") {
      const srcItems = Array.isArray(items) && items.length
        ? items
        : (await loadTimeline()).filter((x) => x.unread).slice(0, 20);
      const fallbackItems = srcItems.length ? srcItems : (await loadTimeline()).slice(0, 12);
      const digest = await generateCatchupDigest({ items: fallbackItems, rangeLabel: rangeLabel || "近期精选汇总" });
      return ok({ ok: true, digest });
    }
  }

  if (name === "app_studio_config") {
    const { action, data = {}, packId, packJson } = args;
    store.studio ||= {};
    if (action === "update_studio") {
      for (const k of ["theme", "accent", "industryPreset", "vacationMode", "defaultModel"]) {
        if (data[k] !== undefined) store.studio[k] = data[k];
      }
      if (data.userProfile) store.studio.userProfile = { ...(store.studio.userProfile || {}), ...data.userProfile };
      if (data.modules) store.studio.modules = { ...(store.studio.modules || {}), ...data.modules };
      if (data.todayCards) store.studio.todayCards = { ...(store.studio.todayCards || {}), ...data.todayCards };
      if (data.modelRouting) store.studio.modelRouting = { ...(store.studio.modelRouting || {}), ...data.modelRouting };
      await persistStore();
      return ok({ ok: true, studio: store.studio });
    }
    if (action === "apply_industry_pack") {
      const pack = INDUSTRY_PACKS[packId];
      if (!pack) throw new Error("Unknown industry pack");
      store.studio.industryPreset = packId;
      store.studio.modules = JSON.parse(JSON.stringify(pack.modules));
      await persistStore();
      return ok({ ok: true, studio: store.studio });
    }
    if (action === "export_pack") {
      const cleanBots = store.bots
        .filter((b) => !b.archived)
        .map(({ agySessionId, unreadCount, avatarDataUrl, ...rest }) => rest);
      const { feishu, nasBackup, ...safeStudio } = store.studio || {};
      const payload = {
        version: 5,
        exportedAt: getBeijingNow().date,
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
      return ok(await fetchAgyUsage());
    }
  }

  if (name === "app_quick_capture") {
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
      triggerRoutine(b, { auto: false });
      return ok({ ok: true, activeJob: serializeJob(activeJobs.get(botId)) });
    }
  }

  if (name === "app_upload_attachment") {
    const att = await saveAttachment(args);
    return ok({ ok: true, attachment: att });
  }

  if (name === "app_fetch_url") {
    const attachment = await fetchUrlSummary(args.url);
    return ok({ ok: true, attachment });
  }

  if (name === "app_persona") {
    const { action } = args;
    if (action === "get") {
      return ok({ ok: true, atlas: await loadPersonaAtlas(store) });
    }
    if (action === "propose") {
      return ok({ ok: true, atlas: await generateAtlasProposal({ store, threads, runAgyStream }) });
    }
    if (action === "apply") {
      return ok({ ok: true, atlas: await applyAtlasProposal(store, args) });
    }
    return ok({ ok: true, atlas: await calibrateAtlasItem(store, args) });
  }

  if (name === "app_canvas") {
    const { action } = args;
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
      });
      return ok({ ok: true, ...out });
    }
  }

  if (name === "app_pipeline_control") {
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
    const insights = await computeMonthlyInsights({ yearMonth: args.yearMonth, store });
    if (args.action === "narrative") {
      const narrative = await generateMonthlyNarrative({ insights, runAgyStream });
      return ok({ ok: true, insights, narrative });
    }
    return ok({ ok: true, insights });
  }

  if (name === "app_health") {
    if (args.action === "run_missed_routines") {
      const { date, hhmm } = getBeijingNow();
      const started = [];
      for (const b of store.bots) {
        if (!b.archived && b.routine?.enabled && b.routine.time && b.routine.lastRunDate !== date && hhmm >= b.routine.time) {
          triggerRoutine(b, { auto: false });
          started.push(b.name);
        }
      }
      return ok({ ok: true, started });
    }
    const health = await checkSystemHealth({
      store,
      feishuStatus: getFeishuStatus(store.studio?.feishu),
      nasInfo: getNasEnvironmentInfo(),
      forceRefreshUsage: Boolean(args.forceRefresh),
    });
    return ok({ ok: true, health });
  }

  if (name === "app_feishu") {
    const { action, data = {}, text } = args;
    await syncExternalStoreChanges({ includeThreads: false });
    secrets = await loadSecrets();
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
        await startFeishuBridge({
          store,
          appSecret: secrets.feishuAppSecret,
          persistStore: persistBridgeAndStore,
          saveAttachmentFn: saveAttachment,
          syncBeforeAuthFn: () => syncExternalStoreChanges({ includeThreads: false }),
          onIncomingMessage: handleFeishuIncoming,
          onCardAction: handleFeishuCardAction,
          onBotMenu: handleFeishuBotMenu,
        });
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
      }
      await persistBridgeConfig();
      await persistStore();
      if (getDaemonStatus().running) {
        stopFeishuBridge();
        await new Promise((r) => setTimeout(r, 600));
        return ok({ ok: true, status: getFeishuStatus(store.studio.feishu), daemonStatus: getDaemonStatus() });
      }
      if (store.studio.feishu.enabled) {
        const status = await startFeishuBridge({
          store,
          appSecret: secrets.feishuAppSecret,
          persistStore: persistBridgeAndStore,
          saveAttachmentFn: saveAttachment,
          syncBeforeAuthFn: () => syncExternalStoreChanges({ includeThreads: false }),
          onIncomingMessage: handleFeishuIncoming,
          onCardAction: handleFeishuCardAction,
          onBotMenu: handleFeishuBotMenu,
        });
        return ok({ ok: true, status, daemonStatus: getDaemonStatus() });
      }
      stopFeishuBridge();
      return ok({ ok: true, status: getFeishuStatus(store.studio.feishu), daemonStatus: getDaemonStatus() });
    }
  }

  if (name === "app_nas_backup") {
    const { action, data = {} } = args;
    await syncExternalStoreChanges({ includeThreads: false });
    store.studio.nasBackup ||= { ...DEFAULT_NAS_CONFIG };
    secrets = await loadSecrets();
    if (action === "status") {
      const warning = getPlaintextWebdavWarning({ ...store.studio.nasBackup, webdavPass: secrets.nasWebdavPass });
      return ok({
        ok: true,
        config: { ...store.studio.nasBackup, webdavPass: secrets.nasWebdavPass ? "••••••" : "" },
        env: getNasEnvironmentInfo(),
        ...(warning ? { warning } : {}),
      });
    }
    if (action === "save") {
      if (data.tlsCertFingerprint !== undefined) {
        normalizeTlsFingerprint(data.tlsCertFingerprint);
      }
      for (const k of [
        "enabled",
        "mode",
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
      ]) {
        if (data[k] !== undefined) store.studio.nasBackup[k] = data[k];
      }
      delete store.studio.nasBackup.webdavPass;
      if (data.webdavPass !== undefined && !String(data.webdavPass).startsWith("••••")) {
        secrets = await saveSecrets({ nasWebdavPass: String(data.webdavPass) });
      }
      await persistBridgeConfig();
      await persistStore();
      const warning = getPlaintextWebdavWarning({ ...store.studio.nasBackup, webdavPass: secrets.nasWebdavPass });
      return ok({
        ok: true,
        config: { ...store.studio.nasBackup, webdavPass: secrets.nasWebdavPass ? "••••••" : "" },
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
    if (action === "sync_now") {
      const cfg = {
        ...DEFAULT_NAS_CONFIG,
        ...store.studio.nasBackup,
        webdavPass: secrets.nasWebdavPass || "",
      };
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

  throw new Error(`Unknown tool: ${name}`);
  } catch (err) {
    log.error("MCP 工具执行异常", { tool: name, error: err });
    throw err;
  }
});

await server.connect(new StdioServerTransport());
