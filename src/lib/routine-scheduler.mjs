import path from "node:path";
import { getWorkspaceDir } from "./log.mjs";
import { atomicWriteJson, readJsonStrict, withFileLock } from "./storage.mjs";
import { getLocalDate, getLocalNow } from "./time.mjs";
import { isPidAlive } from "./writer-lease.mjs";

export const MAX_ROUTINE_AUTO_FAILURES = 3;
export const DEFAULT_ROUTINE_RETRY_MS = 15 * 60_000;

export function getRoutineLockPath(workspaceDir = getWorkspaceDir()) {
  return path.join(workspaceDir, "state", ".routine.lock");
}

export function getRoutinePrompt(bot) {
  const r = bot?.routine || {};
  if (r.prompt) return r.prompt;
  if (r.kind === "morning_brief") {
    return "现在是早间例行推送时间。请联网检索过去 24-48 小时的一手 AI 工具大模型与数码硬件资讯，严格按用户偏好规则输出完整今日《热点日报》并附带归档标签。";
  }
  return "现在是晚间例行问候时间。请结合最近一次记录的上下文，用 1~2 句自然轻松的话主动问候今天过得怎么样，并附一个轻巧的 `<geminibot-widget>` 快捷回复卡片（如：今天挺顺，聊两句|今天有点累，简短记两笔|先歇着改天再记）。";
}

/**
 * 判断某个 bot 是否应当在当前自动调度 tick 中触发例行任务（含启动防雪崩与当日失败熔断）。
 */
export function shouldAutoTriggerRoutine(
  bot,
  { date, hhmm, nowMs = Date.now(), startupDate = "", startupHhmm = "", retryAfterMs = 0, maxFailures = MAX_ROUTINE_AUTO_FAILURES }
) {
  if (!bot || bot.archived) return false;
  const r = bot.routine;
  if (!r?.enabled || !r.time) return false;
  if (r.lastRunDate === date) return false;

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
  nowFn = Date.now,
  retryDelayMs = DEFAULT_ROUTINE_RETRY_MS,
  maxAutoFailuresPerDay = MAX_ROUTINE_AUTO_FAILURES,
  startupNow = null,
}) {
  const startupTsMs = nowFn();
  const getEffectiveStartup = () => startupNow || getLocalNow(startupTsMs);

  const inFlightBots = new Set();
  const routineRetryAfter = new Map();

  async function triggerRoutine(bot, { auto = false } = {}) {
    if (!bot || !bot.id) return { ok: false, skipped: true, reason: "INVALID_BOT" };
    if (inFlightBots.has(bot.id) || activeJobs.has(bot.id)) {
      return { ok: false, skipped: true, reason: "ACTIVE_JOB_EXISTS" };
    }

    const nowMs = nowFn();
    const { date } = getLocalNow(nowMs);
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

      let okRun = false;
      let runErrMsg = "";
      try {
        const store = getStore();
        const secrets = getSecrets() || {};
        const res = await runBotDmTurnFn({
          store,
          threads: getThreads(),
          persistStore,
          persistThreadFn: persistThread,
          activeJobs,
          getViewingThreadId,
          botId: bot.id,
          userText: getRoutinePrompt(bot),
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
                await persistStore?.().catch(() => {});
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
          await persistStore?.().catch(() => {});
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
          await persistStore?.().catch(() => {});
        } else {
          bot.routine.lastError = runErrMsg;
          await persistStore?.().catch(() => {});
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
    getRetryAfter: (botId) => routineRetryAfter.get(botId) || 0,
  };
}
