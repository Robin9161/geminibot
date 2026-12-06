import { execFile } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { buildAgySpawnSpec, getAgyEnv, resolveAgyBin } from "./agy.mjs";
import { getWorkspaceDir } from "./log.mjs";
import { detectModelPool, VALID_TASK_TYPES } from "./quota-core.mjs";
import { atomicWriteJson, readJsonStrict, withFileLock } from "./storage.mjs";
import { getLocalDate } from "./time.mjs";

export {
  checkDailyBudgetLimit,
  DEFAULT_BACKGROUND_MODEL,
  detectModelPool,
  getEffectiveModelCatalog,
  isLowTierModel,
  LOW_TIER_MODELS,
  recordModelUsage,
  resolveBackgroundModel,
  resolveEffectiveDailyRow,
  summarizeQuotaBreakdown,
  syncBudgetPauseState,
  VALID_TASK_TYPES,
} from "./quota-core.mjs";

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

function getDeviceUsageFilePath(workspaceDir, dateStr, deviceId) {
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || "")) ? String(dateStr) : getLocalDate();
  const safeDev = String(deviceId || "local").replace(/[^a-zA-Z0-9._-]/g, "_") || "local";
  return path.join(workspaceDir, "state", "sync", "usage", safeDate, `${safeDev}.json`);
}

/**
 * 按当前设备分桶写入当日额度调用流水（state/sync/usage/<YYYY-MM-DD>/<deviceId>.json），
 * 多台电脑各写各自文件零冲突，随双向同步自动汇总。
 */
export async function recordDeviceDailyUsage({
  workspaceDir = getWorkspaceDir(),
  deviceId = "local",
  deviceName = "",
  botId = "_system",
  modelId = "",
  taskType = "chat",
  isBackground = null,
  nowDate = getLocalDate(),
} = {}) {
  if (!workspaceDir || !deviceId) return null;
  const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(String(nowDate || "").trim())
    ? String(nowDate).trim()
    : getLocalDate();
  const normTask = VALID_TASK_TYPES.includes(String(taskType || "").toLowerCase())
    ? String(taskType).toLowerCase()
    : "other";
  const bg =
    typeof isBackground === "boolean"
      ? isBackground
      : normTask === "routine" || normTask === "digest" || normTask === "atlas";
  const pool = detectModelPool(modelId);
  const filePath = getDeviceUsageFilePath(workspaceDir, dateStr, deviceId);

  return withFileLock(filePath, async () => {
    const doc = await readJsonStrict(filePath, {
      fallback: () => ({
        date: dateStr,
        deviceId: String(deviceId),
        deviceName: String(deviceName || deviceId),
        totalCalls: 0,
        backgroundCalls: 0,
        byBot: {},
        byTask: {},
        byPool: {},
        updatedAt: Date.now(),
      }),
    }).catch(() => ({
      date: dateStr,
      deviceId: String(deviceId),
      deviceName: String(deviceName || deviceId),
      totalCalls: 0,
      backgroundCalls: 0,
      byBot: {},
      byTask: {},
      byPool: {},
      updatedAt: Date.now(),
    }));

    if (deviceName) doc.deviceName = String(deviceName);
    doc.totalCalls = Number(doc.totalCalls || 0) + 1;
    doc.backgroundCalls = Number(doc.backgroundCalls || 0) + (bg ? 1 : 0);
    doc.byBot ||= {};
    doc.byBot[botId] = Number(doc.byBot[botId] || 0) + 1;
    doc.byTask ||= {};
    doc.byTask[normTask] = Number(doc.byTask[normTask] || 0) + 1;
    doc.byPool ||= {};
    doc.byPool[pool] = Number(doc.byPool[pool] || 0) + 1;
    doc.updatedAt = Date.now();

    await atomicWriteJson(filePath, doc);
    return doc;
  });
}

/**
 * 读取并汇总最近 N 天内所有已同步设备的每日额度分桶文件，供预算熔断与额度透视使用。
 */
export async function loadClusterDailyUsage({
  workspaceDir = getWorkspaceDir(),
  days = 30,
  today = getLocalDate(),
} = {}) {
  const usageRoot = path.join(workspaceDir, "state", "sync", "usage");
  if (!fsSync.existsSync(usageRoot)) return {};

  const anchorMs = Date.parse(`${today}T00:00:00Z`);
  const cutoffMs = Number.isFinite(anchorMs) ? anchorMs - Math.max(1, days) * 86_400_000 : -Infinity;
  const dateDirs = await fs.readdir(usageRoot, { withFileTypes: true }).catch(() => []);
  const out = {};

  for (const dEnt of dateDirs) {
    if (!dEnt.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(dEnt.name)) continue;
    const dMs = Date.parse(`${dEnt.name}T00:00:00Z`);
    if (Number.isFinite(dMs) && dMs < cutoffMs) continue;

    const dayDir = path.join(usageRoot, dEnt.name);
    const files = await fs.readdir(dayDir, { withFileTypes: true }).catch(() => []);
    const row = {
      totalCalls: 0,
      backgroundCalls: 0,
      byBot: {},
      byTask: {},
      byPool: {},
      byDevice: {},
    };

    for (const fEnt of files) {
      if (!fEnt.isFile() || !fEnt.name.endsWith(".json")) continue;
      const fp = path.join(dayDir, fEnt.name);
      const doc = await readJsonStrict(fp, { fallback: () => null }).catch(() => null);
      if (!doc || typeof doc !== "object") continue;
      const devId = String(doc.deviceId || fEnt.name.slice(0, -5));
      const devName = String(doc.deviceName || devId);
      const calls = Number(doc.totalCalls || 0);
      const bgCalls = Number(doc.backgroundCalls || 0);

      row.totalCalls += calls;
      row.backgroundCalls += bgCalls;
      row.byDevice[devId] = {
        deviceId: devId,
        deviceName: devName,
        calls: Number(row.byDevice[devId]?.calls || 0) + calls,
        backgroundCalls: Number(row.byDevice[devId]?.backgroundCalls || 0) + bgCalls,
      };
      for (const [bid, cnt] of Object.entries(doc.byBot || {})) {
        row.byBot[bid] = Number(row.byBot[bid] || 0) + Number(cnt || 0);
      }
      for (const [tk, cnt] of Object.entries(doc.byTask || {})) {
        row.byTask[tk] = Number(row.byTask[tk] || 0) + Number(cnt || 0);
      }
      for (const [pk, cnt] of Object.entries(doc.byPool || {})) {
        row.byPool[pk] = Number(row.byPool[pk] || 0) + Number(cnt || 0);
      }
    }

    if (row.totalCalls > 0) {
      out[dEnt.name] = row;
    }
  }

  return out;
}
