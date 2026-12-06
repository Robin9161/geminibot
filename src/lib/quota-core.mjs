import { MODEL_CATALOG } from "../presets.mjs";
import { getLocalDate } from "./time.mjs";

export const VALID_TASK_TYPES = ["chat", "routine", "digest", "atlas", "rewrite", "compare", "other"];

export const DEFAULT_BACKGROUND_MODEL = "gemini-4-neon-low";

export const LOW_TIER_MODELS = new Set([
  "gemini-4-neon-low",
  "gemini-4-carbon-low",
  "claude-sonnet-5-5-low",
]);

export function detectModelPool(modelId) {
  const s = String(modelId || "").toLowerCase();
  if (s.includes("gemini")) return "gemini";
  if (s.includes("claude")) return "claude";
  if (/(?:gpt|openai|\bo[134](?:$|[-_]))/.test(s)) return "gpt";
  return "other";
}

function normalizeTaskType(taskType) {
  const t = String(taskType || "chat").trim().toLowerCase();
  return VALID_TASK_TYPES.includes(t) ? t : "other";
}

function emptyTaskCounter() {
  return {
    chat: 0,
    routine: 0,
    digest: 0,
    atlas: 0,
    rewrite: 0,
    compare: 0,
    other: 0,
  };
}

function emptyPoolCounter() {
  return {
    gemini: 0,
    claude: 0,
    gpt: 0,
    other: 0,
  };
}

function shiftIsoDate(dateStr, deltaDays) {
  const ms = Date.parse(`${dateStr}T00:00:00Z`);
  if (!Number.isFinite(ms)) return dateStr;
  return new Date(ms + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

/**
 * 合并内置模型与用户自定义模型列表，形成有效可用模型目录。
 */
export function getEffectiveModelCatalog(store = null) {
  const byId = new Map();
  for (const m of MODEL_CATALOG) {
    if (m?.id) byId.set(m.id, { ...m, custom: false });
  }
  const customList = Array.isArray(store?.studio?.customModels) ? store.studio.customModels : [];
  for (const raw of customList) {
    const id = String(raw?.id || "").trim();
    if (!id) continue;
    const label = String(raw?.label || id).trim();
    const shortLabel = String(raw?.shortLabel || label).trim();
    const pool = ["gemini", "claude", "gpt", "other"].includes(raw?.pool)
      ? raw.pool
      : detectModelPool(id);
    const tier = ["low", "medium", "high", "xhigh"].includes(raw?.tier)
      ? raw.tier
      : id.endsWith("-xhigh")
        ? "xhigh"
        : id.endsWith("-high")
          ? "high"
          : id.endsWith("-low")
            ? "low"
            : "medium";
    byId.set(id, {
      id,
      label,
      shortLabel,
      pool,
      tier,
      desc: String(raw?.desc || "用户自定义模型").trim(),
      custom: true,
    });
  }
  return Array.from(byId.values());
}

/**
 * 判断模型是否为允许后台自动调用的低档模型（严禁 -high / -xhigh / -medium）。
 */
export function isLowTierModel(modelId, store = null) {
  const id = String(modelId || "").trim();
  if (!id) return false;
  if (/-(?:high|xhigh|medium)$/i.test(id)) return false;
  if (LOW_TIER_MODELS.has(id)) return true;
  const customList = Array.isArray(store?.studio?.customModels) ? store.studio.customModels : [];
  const custom = customList.find((m) => m && String(m.id || "").trim() === id);
  if (custom?.tier === "low") return true;
  if (/-low$/i.test(id)) return true;
  return false;
}

/**
 * 后台任务强制低档模型收敛：
 * 所有自动例行/摘要/提案/叙事任务必须经过本函数，绝不使用高档/中档模型。
 */
export function resolveBackgroundModel(store = null, requestedModel = "") {
  const req = String(requestedModel || "").trim();
  if (isLowTierModel(req, store)) return req;
  const configuredBg = String(store?.studio?.modelRouting?.backgroundModel || "").trim();
  if (isLowTierModel(configuredBg, store)) return configuredBg;
  return DEFAULT_BACKGROUND_MODEL;
}

function pruneDailyUsage(dailyUsage, maxDays = 30) {
  if (!dailyUsage || typeof dailyUsage !== "object") return {};
  const validDates = Object.keys(dailyUsage)
    .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
    .sort();
  if (!validDates.length) return {};
  const anchor = validDates[validDates.length - 1];
  const anchorMs = Date.parse(`${anchor}T00:00:00Z`);
  const cutoffMs = Number.isFinite(anchorMs) ? anchorMs - (maxDays - 1) * 86_400_000 : -Infinity;
  const keptDates = validDates
    .filter((d) => {
      const ms = Date.parse(`${d}T00:00:00Z`);
      return Number.isFinite(ms) && ms >= cutoffMs;
    })
    .slice(-maxDays);
  const out = {};
  for (const d of keptDates) {
    out[d] = dailyUsage[d];
  }
  return out;
}

/**
 * 合并单机 dailyUsage 与按设备分桶汇总的 clusterDailyUsage（优先采用存在记录日期的跨设备分桶汇总）。
 */
export function resolveEffectiveDailyRow(routing = {}, dateStr = "", clusterDailyUsage = null) {
  const localRow = routing?.dailyUsage?.[dateStr] || {};
  const clusterRow = clusterDailyUsage?.[dateStr] || null;
  if (!clusterRow) return localRow;
  const clusterTotal = Number(clusterRow.totalCalls || 0);
  const clusterBg = Number(clusterRow.backgroundCalls || 0);
  const localTotal = Number(localRow.totalCalls || 0);
  const localBg = Number(localRow.backgroundCalls || 0);
  if (clusterTotal === 0) return localRow;
  const byDevice = clusterRow.byDevice && typeof clusterRow.byDevice === "object" ? clusterRow.byDevice : null;
  const deviceCount = byDevice ? Object.keys(byDevice).length : 0;
  // 同日从旧版单机计数升级到按设备分桶时，避免遗漏当日升版前已消耗次数
  if (deviceCount <= 1 && (localTotal > clusterTotal || localBg > clusterBg)) {
    return {
      ...clusterRow,
      totalCalls: Math.max(clusterTotal, localTotal),
      backgroundCalls: Math.max(clusterBg, localBg),
    };
  }
  return clusterRow;
}

/**
 * 检查每日调用预算上限（总调用上限 & 后台自动任务上限；支持传入跨设备分桶汇总）。
 */
export function checkDailyBudgetLimit(
  store,
  { isBackground = false, today = getLocalDate(), clusterDailyUsage = null } = {}
) {
  const routing = store?.studio?.modelRouting || {};
  const day = resolveEffectiveDailyRow(routing, today, clusterDailyUsage);
  const totalUsed = Number(day.totalCalls || 0);
  const bgUsed = Number(day.backgroundCalls || 0);

  const rawTotalCap = routing.dailyBudgetCap;
  const totalCap =
    rawTotalCap !== null &&
    rawTotalCap !== undefined &&
    rawTotalCap !== "" &&
    Number.isFinite(Number(rawTotalCap)) &&
    Number(rawTotalCap) > 0
      ? Math.floor(Number(rawTotalCap))
      : null;

  const rawBgCap = routing.dailyBackgroundCap;
  const bgCap =
    rawBgCap !== null &&
    rawBgCap !== undefined &&
    rawBgCap !== "" &&
    Number.isFinite(Number(rawBgCap)) &&
    Number(rawBgCap) > 0
      ? Math.floor(Number(rawBgCap))
      : null;

  if (totalCap !== null && totalUsed >= totalCap) {
    return {
      allowed: false,
      scope: "total",
      reason: `已达今日总调用预算上限（${totalUsed}/${totalCap}）：达到每日预算上限后自动暂停后台例行与自动提案（手动对话将展示提醒）`,
      usedToday: totalUsed,
      totalUsedToday: totalUsed,
      backgroundUsedToday: bgUsed,
      cap: totalCap,
      totalCap,
      backgroundCap: bgCap,
      date: today,
    };
  }

  if (isBackground && bgCap !== null && bgUsed >= bgCap) {
    return {
      allowed: false,
      scope: "background",
      reason: `已达今日后台自动任务预算上限（${bgUsed}/${bgCap}）：达到每日预算上限后自动暂停后台例行与自动提案（手动对话将展示提醒）`,
      usedToday: bgUsed,
      totalUsedToday: totalUsed,
      backgroundUsedToday: bgUsed,
      cap: bgCap,
      totalCap,
      backgroundCap: bgCap,
      date: today,
    };
  }

  return {
    allowed: true,
    scope: null,
    reason: "",
    usedToday: isBackground ? bgUsed : totalUsed,
    totalUsedToday: totalUsed,
    backgroundUsedToday: bgUsed,
    cap: isBackground ? bgCap : totalCap,
    totalCap,
    backgroundCap: bgCap,
    date: today,
  };
}

/**
 * 同步后台预算熔断状态：触顶记录 pausedByBudget，次日或提高预算后自动恢复。
 */
export function syncBudgetPauseState(
  store,
  { today = getLocalDate(), isBackground = true, clusterDailyUsage = null } = {}
) {
  if (!store?.studio) {
    return {
      changed: false,
      paused: false,
      reason: "",
      check: checkDailyBudgetLimit(store, { isBackground, today, clusterDailyUsage }),
    };
  }
  store.studio.modelRouting ||= {
    autoFallback: true,
    geminiThreshold: 20,
    fallbackModel: "claude-sonnet-5-5-medium",
    usageStats: {},
  };
  const routing = store.studio.modelRouting;
  const totalCheck = checkDailyBudgetLimit(store, { isBackground: false, today, clusterDailyUsage });
  const bgCheck = checkDailyBudgetLimit(store, { isBackground: true, today, clusterDailyUsage });
  const check = isBackground ? bgCheck : totalCheck;
  let changed = false;

  const isDateRolledOver = Boolean(routing.budgetPauseDate && routing.budgetPauseDate !== today);

  if (!check.allowed) {
    if (
      !routing.pausedByBudget ||
      routing.budgetPauseDate !== today ||
      routing.budgetPauseReason !== check.reason
    ) {
      routing.pausedByBudget = true;
      routing.budgetPauseDate = today;
      routing.budgetPauseReason = check.reason;
      changed = true;
    }
  } else if (isDateRolledOver || (totalCheck.allowed && bgCheck.allowed)) {
    // 仅当跨日或总预算与后台预算均已放开时才解除熔断；防止手动对话误清当日后台熔断
    if (routing.pausedByBudget || routing.budgetPauseDate || routing.budgetPauseReason) {
      routing.pausedByBudget = false;
      routing.budgetPauseDate = "";
      routing.budgetPauseReason = "";
      changed = true;
    }
  }

  return {
    changed,
    paused: Boolean(routing.pausedByBudget),
    reason: String(routing.budgetPauseReason || ""),
    check,
  };
}

/**
 * 精确按模型族、角色与任务类型记录多维用量统计，并维护最近 30 天按天流水。
 */
export function recordModelUsage({
  store,
  bot,
  modelId,
  taskType = "chat",
  isBackground = null,
  nowDate = getLocalDate(),
} = {}) {
  if (!store?.studio || !bot) return;
  const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(String(nowDate || "").trim())
    ? String(nowDate).trim()
    : getLocalDate();
  const normTask = normalizeTaskType(taskType);
  const bg =
    typeof isBackground === "boolean"
      ? isBackground
      : normTask === "routine" || normTask === "digest" || normTask === "atlas";

  store.studio.modelRouting ||= {
    autoFallback: true,
    geminiThreshold: 20,
    fallbackModel: "claude-sonnet-5-5-medium",
    usageStats: {},
  };
  store.studio.modelRouting.usageStats ||= {};
  const st = (store.studio.modelRouting.usageStats[bot.id] ||= {
    botName: bot.name,
    calls: 0,
    geminiCalls: 0,
    claudeCalls: 0,
    gptCalls: 0,
    otherCalls: 0,
    byTask: emptyTaskCounter(),
    lastModel: modelId || "",
    lastUsed: "",
  });

  st.botName = bot.name;
  st.calls = Number(st.calls || 0) + 1;
  st.geminiCalls = Number(st.geminiCalls || 0);
  st.claudeCalls = Number(st.claudeCalls || 0);
  st.gptCalls = Number(st.gptCalls || 0);
  st.otherCalls = Number(st.otherCalls || 0);
  st.byTask ||= emptyTaskCounter();
  for (const k of VALID_TASK_TYPES) {
    st.byTask[k] = Number(st.byTask[k] || 0);
  }
  st.byTask[normTask] += 1;

  const pool = detectModelPool(modelId);
  if (pool === "gemini") st.geminiCalls += 1;
  else if (pool === "claude") st.claudeCalls += 1;
  else if (pool === "gpt") st.gptCalls += 1;
  else st.otherCalls += 1;

  st.lastModel = modelId || "";
  st.lastUsed = dateStr;

  const dailyUsage = (store.studio.modelRouting.dailyUsage ||= {});
  const day = (dailyUsage[dateStr] ||= {
    totalCalls: 0,
    backgroundCalls: 0,
    byBot: {},
    byTask: emptyTaskCounter(),
    byPool: emptyPoolCounter(),
  });
  day.totalCalls = Number(day.totalCalls || 0) + 1;
  day.backgroundCalls = Number(day.backgroundCalls || 0) + (bg ? 1 : 0);
  day.byBot ||= {};
  day.byBot[bot.id] = Number(day.byBot[bot.id] || 0) + 1;
  day.byTask ||= emptyTaskCounter();
  day.byTask[normTask] = Number(day.byTask[normTask] || 0) + 1;
  day.byPool ||= emptyPoolCounter();
  day.byPool[pool] = Number(day.byPool[pool] || 0) + 1;

  store.studio.modelRouting.dailyUsage = pruneDailyUsage(dailyUsage, 30);
}

/**
 * 汇总「角色 × 任务类型 × 近 N 天趋势 × 设备分摊」多维额度透视表与预算状态。
 */
export function summarizeQuotaBreakdown(
  store,
  { days = 14, today = getLocalDate(), clusterDailyUsage = null } = {}
) {
  const nDays = Math.max(1, Math.min(30, Number(days) || 14));
  const routing = store?.studio?.modelRouting || {};
  const usageStats = routing.usageStats || {};
  const dailyUsage = routing.dailyUsage || {};

  const botNameMap = new Map();
  for (const b of store?.bots || []) {
    if (b?.id) botNameMap.set(b.id, b.name || b.id);
  }

  const bots = [];
  const totalByTask = emptyTaskCounter();
  const totals = {
    calls: 0,
    geminiCalls: 0,
    claudeCalls: 0,
    gptCalls: 0,
    otherCalls: 0,
    byTask: totalByTask,
  };

  const botIds = new Set([...Object.keys(usageStats)]);
  for (const d of [...Object.values(dailyUsage), ...(clusterDailyUsage ? Object.values(clusterDailyUsage) : [])]) {
    if (d?.byBot && typeof d.byBot === "object") {
      for (const bid of Object.keys(d.byBot)) botIds.add(bid);
    }
  }

  for (const botId of botIds) {
    const raw = usageStats[botId] || {};
    const byTask = emptyTaskCounter();
    for (const k of VALID_TASK_TYPES) {
      byTask[k] = Number(raw.byTask?.[k] || 0);
      totalByTask[k] += byTask[k];
    }
    const calls = Number(raw.calls || 0);
    const geminiCalls = Number(raw.geminiCalls || 0);
    const claudeCalls = Number(raw.claudeCalls || 0);
    const gptCalls = Number(raw.gptCalls || 0);
    const otherCalls = Number(raw.otherCalls || 0);

    const taskSum = Object.values(byTask).reduce((a, b) => a + b, 0);
    if (calls > taskSum) {
      byTask.other += calls - taskSum;
      totalByTask.other += calls - taskSum;
    }

    totals.calls += calls;
    totals.geminiCalls += geminiCalls;
    totals.claudeCalls += claudeCalls;
    totals.gptCalls += gptCalls;
    totals.otherCalls += otherCalls;

    bots.push({
      botId,
      botName: raw.botName || botNameMap.get(botId) || (botId === "_system" ? "系统后台任务" : botId),
      calls,
      byPool: {
        gemini: geminiCalls,
        claude: claudeCalls,
        gpt: gptCalls,
        other: otherCalls,
      },
      byTask,
      lastModel: raw.lastModel || "",
      lastUsed: raw.lastUsed || "",
    });
  }
  bots.sort((a, b) => b.calls - a.calls || a.botId.localeCompare(b.botId));

  const trend = [];
  for (let offset = -(nDays - 1); offset <= 0; offset += 1) {
    const date = shiftIsoDate(today, offset);
    const d = resolveEffectiveDailyRow(routing, date, clusterDailyUsage);
    const byTask = emptyTaskCounter();
    for (const k of VALID_TASK_TYPES) {
      byTask[k] = Number(d.byTask?.[k] || 0);
    }
    const byPool = {
      gemini: Number(d.byPool?.gemini || 0),
      claude: Number(d.byPool?.claude || 0),
      gpt: Number(d.byPool?.gpt || 0),
      other: Number(d.byPool?.other || 0),
    };
    trend.push({
      date,
      totalCalls: Number(d.totalCalls || 0),
      backgroundCalls: Number(d.backgroundCalls || 0),
      byPool,
      byTask,
      byBot: { ...(d.byBot || {}) },
      ...(d.byDevice ? { byDevice: d.byDevice } : {}),
    });
  }

  const todayRow = trend[trend.length - 1] || {
    date: today,
    totalCalls: 0,
    backgroundCalls: 0,
    byPool: emptyPoolCounter(),
    byTask: emptyTaskCounter(),
    byBot: {},
  };

  const totalCheck = checkDailyBudgetLimit(store, { isBackground: false, today, clusterDailyUsage });
  const backgroundCheck = checkDailyBudgetLimit(store, { isBackground: true, today, clusterDailyUsage });
  const stalePauseCleared = routing.pausedByBudget && routing.budgetPauseDate && routing.budgetPauseDate !== today;
  const pausedByBudget = Boolean(
    !stalePauseCleared && (!totalCheck.allowed || !backgroundCheck.allowed || (routing.pausedByBudget && routing.budgetPauseDate === today))
  );
  const pausedReason = !totalCheck.allowed
    ? totalCheck.reason
    : !backgroundCheck.allowed
      ? backgroundCheck.reason
      : pausedByBudget
        ? String(routing.budgetPauseReason || "")
        : "";

  return {
    today,
    days: nDays,
    taskTypes: [...VALID_TASK_TYPES],
    todayUsage: todayRow,
    totals,
    bots,
    trend,
    budget: {
      dailyBudgetCap: totalCheck.totalCap,
      dailyBackgroundCap: backgroundCheck.backgroundCap,
      totalCheck,
      backgroundCheck,
      pausedByBudget,
      pausedReason,
      pausedDate: pausedByBudget ? String(routing.budgetPauseDate || today) : "",
    },
  };
}
