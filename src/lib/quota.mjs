import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { buildAgySpawnSpec, getAgyEnv, resolveAgyBin } from "./agy.mjs";
import { getLocalDate } from "./time.mjs";

const execFileAsync = promisify(execFile);

export const USAGE_TTL_MS = 180_000;

let usageCache = { ts: 0, data: null };

/**
 * 重置配额缓存（主要用于单元测试隔离）。
 */
export function resetUsageCache() {
  usageCache = { ts: 0, data: null };
}

/**
 * 获取尚未过期的配额缓存快照；超过 3 分钟 TTL 立即返回 null，绝不伪装有效。
 * @param {number} [nowMs]
 */
export function getUsageSnapshot(nowMs = Date.now()) {
  if (!usageCache.data || !usageCache.ts) return null;
  if (nowMs - usageCache.ts >= USAGE_TTL_MS || nowMs < usageCache.ts) {
    return null;
  }
  return usageCache.data;
}

/**
 * 调用 Antigravity CLI 获取配额余量：
 * - 严格 3 分钟 TTL 缓存；
 * - CLI 输出为空或未匹配到百分比时，降级返回 mode: "local_counter", quotaKnown: false；
 * - 进程报错或未授权时返回 ok: false, mode: "local_counter", quotaKnown: false。
 */
export async function fetchAgyUsage({
  force = false,
  bin = null,
  env = process.env,
  platform = process.platform,
  timeoutMs = 22_000,
  execFileFn = execFileAsync,
  nowFn = Date.now,
} = {}) {
  const now = nowFn();
  if (!force) {
    const cached = getUsageSnapshot(now);
    if (cached) return cached;
  }

  try {
    const resolvedBin = bin || resolveAgyBin({ env, platform });
    const spec = buildAgySpawnSpec(resolvedBin, ["usage"], { platform });
    const res = await execFileFn(spec.command, spec.args, {
      ...spec.options,
      env: getAgyEnv({ env, platform }),
      timeout: timeoutMs,
    });
    const cleanOut = String(res?.stdout || "").replace(/\x1b\[[0-9;]*m/g, "");
    const gWeek = cleanOut.match(/Gemini Models\s+Weekly Limit Remaining\s+(\d+)%/i)?.[1];
    const g5h = cleanOut.match(/Gemini Models\s+Five Hour Limit Remaining\s+(\d+)%/i)?.[1];
    const cWeek = cleanOut.match(/Claude and GPT models\s+Weekly Limit Remaining\s+(\d+)%/i)?.[1];
    const c5h = cleanOut.match(/Claude and GPT models\s+Five Hour Limit Remaining\s+(\d+)%/i)?.[1];

    const hasAnyQuota = [gWeek, g5h, cWeek, c5h].some((v) => v !== undefined);
    const fetchedAt = nowFn();

    if (!cleanOut.trim() || !hasAnyQuota) {
      const data = {
        ok: true,
        mode: "local_counter",
        quotaKnown: false,
        geminiWeekly: null,
        geminiFiveHour: null,
        claudeWeekly: null,
        claudeFiveHour: null,
        note: "CLI 未返回远端配额明细，已切换本地计数模式",
        fetchedAt,
      };
      usageCache = { ts: fetchedAt, data };
      return data;
    }

    const data = {
      ok: true,
      mode: "cli_quota",
      quotaKnown: true,
      geminiWeekly: gWeek !== undefined ? Number(gWeek) : null,
      geminiFiveHour: g5h !== undefined ? Number(g5h) : null,
      claudeWeekly: cWeek !== undefined ? Number(cWeek) : null,
      claudeFiveHour: c5h !== undefined ? Number(c5h) : null,
      fetchedAt,
    };
    usageCache = { ts: fetchedAt, data };
    return data;
  } catch (e) {
    return {
      ok: false,
      mode: "local_counter",
      quotaKnown: false,
      geminiWeekly: null,
      geminiFiveHour: null,
      claudeWeekly: null,
      claudeFiveHour: null,
      error: e?.message || "读取 CLI 配额失败",
    };
  }
}

function isPoolLow(weekly, fiveHour, threshold) {
  return (
    (typeof weekly === "number" && weekly < threshold) ||
    (typeof fiveHour === "number" && fiveHour < threshold)
  );
}

function isPoolExhausted(weekly, fiveHour) {
  return (
    (typeof weekly === "number" && weekly === 0) ||
    (typeof fiveHour === "number" && fiveHour === 0)
  );
}

function detectModelPool(modelId) {
  const s = String(modelId || "").toLowerCase();
  if (s.includes("gemini")) return "gemini";
  if (s.includes("claude")) return "claude";
  if (/(?:gpt|openai|\bo[134](?:$|[-_]))/.test(s)) return "gpt";
  return "other";
}

/**
 * 双池智能路由决策：
 * - 仅在 autoFallback 开启、quotaKnown === true 且快照未过期（< 180s）时才会自动切换；
 * - 同时检查 5 小时与周余量（任一低于阈值均视作低配额）；
 * - 若目标兜底池同样低于阈值或已耗尽，绝不盲切，返回 quotaExhaustedWarning: true。
 */
export function resolveEffectiveModel({
  store,
  bot,
  modelOverride = null,
  usageSnapshot = undefined,
  nowMs = Date.now(),
} = {}) {
  const requested = modelOverride || bot?.modelId || store?.studio?.defaultModel || "gemini-4-neon-medium";
  if (modelOverride) {
    return { modelId: modelOverride, autoSwitched: false };
  }

  const routing = store?.studio?.modelRouting || {};
  if (!routing.autoFallback) {
    return { modelId: requested, autoSwitched: false };
  }

  const usage = usageSnapshot !== undefined ? usageSnapshot : getUsageSnapshot(nowMs);
  const isFresh = Boolean(
    usage &&
      usage.ok === true &&
      usage.quotaKnown === true &&
      typeof usage.fetchedAt === "number" &&
      nowMs >= usage.fetchedAt &&
      nowMs - usage.fetchedAt < USAGE_TTL_MS
  );
  if (!isFresh) {
    return { modelId: requested, autoSwitched: false };
  }

  const threshold = Number(routing.geminiThreshold ?? 20);
  const pool = detectModelPool(requested);
  const geminiLow = isPoolLow(usage.geminiWeekly, usage.geminiFiveHour, threshold);
  const geminiZero = isPoolExhausted(usage.geminiWeekly, usage.geminiFiveHour);
  const claudeLow = isPoolLow(usage.claudeWeekly, usage.claudeFiveHour, threshold);
  const claudeZero = isPoolExhausted(usage.claudeWeekly, usage.claudeFiveHour);

  if (pool === "gemini") {
    if (!geminiLow) {
      return { modelId: requested, autoSwitched: false };
    }
    const fallbackModel = routing.fallbackModel || "claude-sonnet-5-5-medium";
    const fbPool = detectModelPool(fallbackModel);
    if (fbPool === "gemini" || (fbPool === "claude" && (claudeLow || claudeZero))) {
      return { modelId: requested, autoSwitched: false, quotaExhaustedWarning: true };
    }
    return {
      modelId: fallbackModel,
      autoSwitched: true,
      switchedFrom: requested,
    };
  }

  if (pool === "claude") {
    if (!claudeLow) {
      return { modelId: requested, autoSwitched: false };
    }
    if (geminiLow || geminiZero) {
      return { modelId: requested, autoSwitched: false, quotaExhaustedWarning: true };
    }
    const defaultMod = store?.studio?.defaultModel || "";
    const altGemini =
      (routing.claudeFallbackModel && detectModelPool(routing.claudeFallbackModel) === "gemini" && routing.claudeFallbackModel) ||
      (detectModelPool(defaultMod) === "gemini" ? defaultMod : "gemini-4-neon-medium");
    return {
      modelId: altGemini,
      autoSwitched: true,
      switchedFrom: requested,
    };
  }

  return { modelId: requested, autoSwitched: false };
}

/**
 * 精确按模型族分类记录调用统计（gemini / claude / gpt / other）。
 */
export function recordModelUsage({ store, bot, modelId } = {}) {
  if (!store?.studio || !bot) return;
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
    lastModel: modelId || "",
    lastUsed: "",
  });

  st.botName = bot.name;
  st.calls = Number(st.calls || 0) + 1;
  st.geminiCalls = Number(st.geminiCalls || 0);
  st.claudeCalls = Number(st.claudeCalls || 0);
  st.gptCalls = Number(st.gptCalls || 0);
  st.otherCalls = Number(st.otherCalls || 0);

  const pool = detectModelPool(modelId);
  if (pool === "gemini") st.geminiCalls += 1;
  else if (pool === "claude") st.claudeCalls += 1;
  else if (pool === "gpt") st.gptCalls += 1;
  else st.otherCalls += 1;

  st.lastModel = modelId || "";
  st.lastUsed = getLocalDate();
}
