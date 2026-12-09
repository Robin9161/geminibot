import path from "node:path";
import { getWorkspaceDir } from "./log.mjs";
import { checkDailyBudgetLimit, resolveBackgroundModel, syncBudgetPauseState } from "./quota.mjs";
import { atomicWriteJson, readJsonStrict, withFileLock } from "./storage.mjs";
import { getLocalDate, getLocalNow } from "./time.mjs";
import { isPidAlive } from "./writer-lease.mjs";

export const MAX_ROUTINE_AUTO_FAILURES = 3;
export const DEFAULT_ROUTINE_RETRY_MS = 15 * 60_000;

function safeCallAsync(fn, ...args) {
  if (typeof fn !== "function") return Promise.resolve(undefined);
  try {
    return Promise.resolve(fn(...args));
  } catch (err) {
    return Promise.reject(err);
  }
}

export function getRoutineLockPath(workspaceDir = getWorkspaceDir()) {
  return path.join(workspaceDir, "state", ".routine.lock");
}

export function getRoutinePrompt(bot, studio = null) {
  const r = bot?.routine || {};
  const customPrompt = String(r.prompt || "").trim();
  if (customPrompt) return customPrompt;
  if (r.kind === "morning_brief") {
    const focus = String(studio?.briefFocus || "").trim();
    if (!focus) return null;
    return `现在是早间例行推送时间。请联网检索过去 24-48 小时关于「${focus}」的一手动态与关键进展，严格按用户偏好规则输出完整今日《热点日报》并附带归档标签。`;
  }
  return "现在是晚间例行问候时间。请结合最近一次公开记录的上下文，用 1~2 句自然轻松的话主动问候今天过得怎么样，并附一个轻巧的 `<geminibot-widget>` 快捷回复卡片（如：今天挺顺，聊两句|今天有点累，简短记两笔|先歇着改天再记）。";
}

/**
 * 判断某个 bot 是否应当在当前自动调度 tick 中触发例行任务（含启动防雪崩、早报主题校验、预算检查与当日失败熔断）。
 */
export function shouldAutoTriggerRoutine(
  bot,
  {
    date,
    hhmm,
    nowMs = Date.now(),
    startupDate = "",
    startupHhmm = "",
    retryAfterMs = 0,
    maxFailures = MAX_ROUTINE_AUTO_FAILURES,
    studio = null,
    checkBudget = true,
  }
) {
  if (!bot || bot.archived) return false;
  const r = bot.routine;
  if (!r?.enabled || !r.time) return false;
  if (r.lastRunDate === date) return false;
  if (!getRoutinePrompt(bot, studio)) return false;

  if (checkBudget && studio) {
    const budget = checkDailyBudgetLimit({ studio }, { isBackground: true, today: date });
    if (!budget.allowed) return false;
  }

  if (r.failDate === date && (r.failedToday || Number(r.failCountToday || 0) >= maxFailures)) {
    return false;
  }
  if (nowMs < Number(retryAfterMs || 0)) {
    return false;
  }
  // 启动防雪崩：启动当天早于 startupHhmm 的历史错过例行不自动补跑，留待 Today 视图由用户自主补跑
  if (startupDate && startupHhmm && date === startupDate && r.time < startupHhmm) {
    return false;
  }

  return hhmm >= r.time;
}

/**
 * 创建带单实例文件锁、失败重试上限与启动防雪崩保护的例行任务调度器。
 */
export function createRoutineScheduler({
  getStore,
  getThreads,
  persistStore,
  persistThread,
  activeJobs,
  getViewingThreadId,
  runBotDmTurnFn,
  pushToFeishuFn = null,
  getSecrets = () => ({}),
  getWorkspaceDirFn = getWorkspaceDir,
  isRecoveryModeFn = () => false,
  canExecuteAutoRoutineFn = null,
  claimClusterRunFn = null,
  completeClusterRunFn = null,
  getClusterDailyUsageFn = null,
  nowFn = Date.now,
  retryDelayMs = DEFAULT_ROUTINE_RETRY_MS,
  maxAutoFailuresPerDay = MAX_ROUTINE_AUTO_FAILURES,
  startupNow = null,
}) {
  const startupTsMs = nowFn();
  const getEffectiveStartup = () => startupNow || getLocalNow(startupTsMs);

  const inFlightBots = new Set();
  const routineRetryAfter = new Map();
  let cachedClusterDailyUsage = null;
  let cachedClusterUsageAtMs = 0;

  async function refreshClusterDailyUsage() {
    if (typeof getClusterDailyUsageFn !== "function") return null;
    try {
      const usage = await getClusterDailyUsageFn();
      if (usage && typeof usage === "object") {
        cachedClusterDailyUsage = usage;
      }
      cachedClusterUsageAtMs = nowFn();
      return cachedClusterDailyUsage;
    } catch {
      return cachedClusterDailyUsage;
    }
  }

  async function triggerRoutine(bot, { auto = false } = {}) {
    if (!bot || !bot.id) return { ok: false, skipped: true, reason: "INVALID_BOT" };
    if (inFlightBots.has(bot.id) || activeJobs.has(bot.id)) {
      return { ok: false, skipped: true, reason: "ACTIVE_JOB_EXISTS" };
    }

    const nowMs = nowFn();
    const { date } = getLocalNow(nowMs);
    const storePre = getStore();
    const promptText = getRoutinePrompt(bot, storePre?.studio);
    if (!promptText) {
      return {
        ok: false,
        skipped: true,
        reason: "NO_BRIEF_FOCUS_CONFIGURED",
        message: "尚未配置早报关注主题（studio.briefFocus）或自定义早报指令，已自动跳过早报推送。",
      };
    }

    const clusterDailyUsage =
      typeof getClusterDailyUsageFn === "function" ? await refreshClusterDailyUsage() : null;
    const budgetSync = syncBudgetPauseState(storePre, {
      today: date,
      isBackground: Boolean(auto),
      clusterDailyUsage,
    });
    if (budgetSync.changed) {
      await safeCallAsync(persistStore).catch(() => {});
    }
    if (!budgetSync.check.allowed) {
      return {
        ok: false,
        skipped: true,
        reason: "BUDGET_LIMIT_REACHED",
        pausedByBudget: Boolean(budgetSync.paused),
        message: budgetSync.check.reason,
      };
    }

    if (auto && typeof canExecuteAutoRoutineFn === "function") {
      const allowedHost = Boolean(await safeCallAsync(canExecuteAutoRoutineFn, bot, { date }).catch(() => false));
      if (!allowedHost) {
        return { ok: false, skipped: true, reason: "NOT_CLUSTER_HOST" };
      }
    }

    if (bot.routine) {
      if (bot.routine.failDate && bot.routine.failDate !== date) {
        bot.routine.failDate = date;
        bot.routine.failCountToday = 0;
        bot.routine.failedToday = false;
        bot.routine.lastError = "";
      }
      if (
        auto &&
        bot.routine.failDate === date &&
        (bot.routine.failedToday || Number(bot.routine.failCountToday || 0) >= maxAutoFailuresPerDay)
      ) {
        return { ok: false, skipped: true, reason: "DAILY_FAIL_LIMIT" };
      }
    }

    inFlightBots.add(bot.id);
    const lockPath = getRoutineLockPath(getWorkspaceDirFn());
    let lockAcquired = false;
    let skipReason = null;

    try {
      await withFileLock(lockPath, async () => {
        const lockDoc = await readJsonStrict(lockPath, {
          fallback: () => ({ runs: {} }),
          validate: (v) => Boolean(v && typeof v === "object" && !Array.isArray(v)),
        }).catch(() => ({ runs: {} }));
        lockDoc.runs ||= {};
        const rec = lockDoc.runs[bot.id];
        if (rec && rec.date === date) {
          if (auto && rec.status === "done") {
            if (bot.routine) bot.routine.lastRunDate = date;
            skipReason = "ALREADY_RAN_TODAY";
            return;
          }
          if (
            rec.status === "running" &&
            isPidAlive(rec.pid) &&
            nowMs - Number(rec.startedAt || 0) < 10 * 60_000
          ) {
            skipReason = "LOCK_IN_PROGRESS";
            return;
          }
        }
        lockDoc.runs[bot.id] = {
          date,
          pid: process.pid,
          status: "running",
          startedAt: nowMs,
          updatedAt: nowMs,
        };
        await atomicWriteJson(lockPath, lockDoc);
        lockAcquired = true;
      });

      if (!lockAcquired) {
        return { ok: false, skipped: true, reason: skipReason || "LOCKED" };
      }

      if (auto && typeof claimClusterRunFn === "function") {
        const clusterClaim = await safeCallAsync(claimClusterRunFn, { kind: "routine", key: bot.id, date }).catch(() => ({
          claimed: false,
          reason: "CLAIM_ERROR",
        }));
        if (!clusterClaim?.claimed) {
          await withFileLock(lockPath, async () => {
            const lockDoc = await readJsonStrict(lockPath, { fallback: () => ({ runs: {} }) }).catch(() => ({ runs: {} }));
            if (clusterClaim?.reason === "ALREADY_DONE" && bot.routine) {
              bot.routine.lastRunDate = date;
              lockDoc.runs ||= {};
              lockDoc.runs[bot.id] = { date, pid: process.pid, status: "done", finishedAt: nowFn() };
              await atomicWriteJson(lockPath, lockDoc);
            } else if (lockDoc.runs?.[bot.id]?.status === "running") {
              delete lockDoc.runs[bot.id];
              await atomicWriteJson(lockPath, lockDoc);
            }
          }).catch(() => {});
          return { ok: false, skipped: true, reason: clusterClaim?.reason || "CLUSTER_ALREADY_CLAIMED" };
        }
      }

      let okRun = false;
      let runErrMsg = "";
      try {
        const store = getStore();
        const secrets = getSecrets() || {};
        const bgModel = resolveBackgroundModel(store, bot.modelId);
        const res = await runBotDmTurnFn({
          store,
          threads: getThreads(),
          persistStore,
          persistThreadFn: persistThread,
          activeJobs,
          getViewingThreadId,
          botId: bot.id,
          userText: promptText,
          modelOverride: bgModel,
          effort: bot.routine?.kind === "morning_brief" ? "medium" : "low",
          isRoutine: true,
          isAutoRoutine: auto,
          onReplyComplete: async (replyMsg, speaker) => {
            if (store.studio?.feishu?.autoPushBriefs && speaker.drawerKind === "topic" && pushToFeishuFn) {
              const pushRes = await pushToFeishuFn({
                store,
                appSecret: secrets.feishuAppSecret,
                title: `${date} 热点与灵感早报`,
                markdown: replyMsg.text,
                roleName: speaker.name,
              });
              if (pushRes?.ok === true && speaker.routine) {
                speaker.routine.lastBriefPushedDate = date;
                await safeCallAsync(persistStore).catch(() => {});
              }
            }
          },
        });
        okRun = Boolean(res);
        if (!okRun) runErrMsg = "例行任务执行失败";
      } catch (err) {
        okRun = false;
        runErrMsg = err?.message || "例行任务执行异常";
      }

      const endMs = nowFn();
      if (auto && typeof completeClusterRunFn === "function") {
        await safeCallAsync(completeClusterRunFn, {
          kind: "routine",
          key: bot.id,
          date,
          status: okRun ? "done" : "failed",
          error: runErrMsg,
        }).catch(() => {});
      }
      await withFileLock(lockPath, async () => {
        const lockDoc = await readJsonStrict(lockPath, {
          fallback: () => ({ runs: {} }),
          validate: (v) => Boolean(v && typeof v === "object" && !Array.isArray(v)),
        }).catch(() => ({ runs: {} }));
        lockDoc.runs ||= {};
        lockDoc.runs[bot.id] = okRun
          ? {
              date,
              pid: process.pid,
              status: "done",
              startedAt: nowMs,
              finishedAt: endMs,
            }
          : {
              date,
              pid: process.pid,
              status: "failed",
              startedAt: nowMs,
              finishedAt: endMs,
              error: runErrMsg,
            };
        await atomicWriteJson(lockPath, lockDoc);
      }).catch(() => {});

      if (bot.routine) {
        if (okRun) {
          bot.routine.lastRunDate = date;
          bot.routine.failDate = date;
          bot.routine.failCountToday = 0;
          bot.routine.failedToday = false;
          bot.routine.lastError = "";
          routineRetryAfter.delete(bot.id);
          await safeCallAsync(persistStore).catch(() => {});
        } else if (auto) {
          if (bot.routine.failDate !== date) {
            bot.routine.failCountToday = 0;
            bot.routine.failedToday = false;
          }
          bot.routine.failDate = date;
          bot.routine.failCountToday = Number(bot.routine.failCountToday || 0) + 1;
          bot.routine.lastError = runErrMsg;
          if (bot.routine.failCountToday >= maxAutoFailuresPerDay) {
            bot.routine.failedToday = true;
            routineRetryAfter.delete(bot.id);
          } else {
            routineRetryAfter.set(bot.id, endMs + retryDelayMs);
          }
          await safeCallAsync(persistStore).catch(() => {});
        } else {
          bot.routine.lastError = runErrMsg;
          await safeCallAsync(persistStore).catch(() => {});
        }
      }

      return { ok: okRun, ...(okRun ? {} : { error: runErrMsg }) };
    } finally {
      inFlightBots.delete(bot.id);
    }
  }

  function tickAutoRoutines() {
    if (isRecoveryModeFn()) return [];
    const store = getStore();
    if (store?.studio?.vacationMode) return [];
    const nowMs = nowFn();
    const { date, hhmm } = getLocalNow(nowMs);
    if (typeof getClusterDailyUsageFn === "function") {
      const cacheStale = !cachedClusterUsageAtMs || nowMs - cachedClusterUsageAtMs >= 30_000;
      if (cacheStale) {
        refreshClusterDailyUsage().catch(() => {});
        // 缓存未就绪或过期时，若当前已处于预算熔断，不凭旧缓存误解除熔断
        if (store?.studio?.modelRouting?.pausedByBudget) {
          return [];
        }
      }
    }
    const budgetSync = syncBudgetPauseState(store, {
      today: date,
      isBackground: true,
      clusterDailyUsage: cachedClusterDailyUsage,
    });
    if (budgetSync.changed) {
      safeCallAsync(persistStore).catch(() => {});
    }
    if (!budgetSync.check.allowed) {
      return [];
    }
    const { date: startupDate, hhmm: startupHhmm } = getEffectiveStartup();
    const tasks = [];
    for (const bot of store?.bots || []) {
      const retryAt = routineRetryAfter.get(bot.id) || 0;
      if (
        shouldAutoTriggerRoutine(bot, {
          date,
          hhmm,
          nowMs,
          startupDate,
          startupHhmm,
          retryAfterMs: retryAt,
          maxFailures: maxAutoFailuresPerDay,
          studio: store?.studio,
          checkBudget: false,
        })
      ) {
        tasks.push(triggerRoutine(bot, { auto: true }));
      }
    }
    return tasks;
  }

  return {
    get startupDate() {
      return getEffectiveStartup().date;
    },
    get startupHhmm() {
      return getEffectiveStartup().hhmm;
    },
    triggerRoutine,
    tickAutoRoutines,
    refreshClusterDailyUsage,
    getRetryAfter: (botId) => routineRetryAfter.get(botId) || 0,
  };
}
