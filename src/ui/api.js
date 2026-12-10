import {
  beginGlobalActivity,
  endGlobalActivity,
  extractErrorMessage,
  showToast as defaultShowToast,
} from "./common.js";
import { shouldShowOnboarding } from "./onboarding.js";
import { setCachedThreadSnapshot } from "./state.js";

export const POLL_ACTIVE_MS = 600;
export const POLL_IDLE_MS = 1500;
export const POLL_ERROR_BACKOFF_MS = [1500, 3000, 6000, 10000];

/**
 * 启动后在空闲时间静默预热置顶与高频会话至内存 LRU 缓存，实现首次点击 0ms 秒切。
 */
export function warmTopThreadsInIdle({ app, state, delayMs = 120 } = {}) {
  if (!app || !state) return;
  const candidates = [
    ...(state.bots || [])
      .filter((b) => !b.archived)
      .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, 4)
      .map((b) => b.id),
    ...(state.groups || []).slice(0, 2).map((g) => g.id),
  ];
  if (!candidates.length) return;
  const runPrefetch = async () => {
    for (const tid of candidates) {
      if (!tid || state.threadCache?.has(tid) || state.activeThreadId === tid) continue;
      const res = await callTool(app, "app_get_thread", { threadId: tid, markRead: false }, { silent: true });
      if (!res.ok || state.threadCache?.has(tid) || state.activeThreadId === tid) continue;
      const d = res.data || {};
      setCachedThreadSnapshot(state, tid, {
        messages: d.messages || [],
        hasMore: Boolean(d.hasMore),
        totalCount: Number(d.totalCount ?? (d.messages || []).length),
        activeJob: d.activeJob || null,
      });
    }
  };
  setTimeout(() => void runPrefetch(), delayMs);
}

/**
 * 启动完成后处理首开「新功能播报（What's New）」及空闲后台轻量检查更新。
 */
export function initPostBootUpdates({ app, state, renderModalHost, renderSidebar, renderMain } = {}) {
  if (!app || !state) return;
  if (
    !state.whatsNewAutoChecked &&
    !state.recoveryMode &&
    !state.modal &&
    !shouldShowOnboarding(state) &&
    state.updateInfo?.shouldShowWhatsNew
  ) {
    state.whatsNewAutoChecked = true;
    state.modal = { kind: "update", mode: "whats_new" };
    renderModalHost?.();
  }
  if (state.updateInfo?.autoCheck !== false) {
    setTimeout(async () => {
      const res = await callTool(app, "app_studio_config", { action: "check_update", force: false }, { silent: true });
      if (res.ok && res.data?.updateInfo) {
        state.updateInfo = res.data.updateInfo;
        renderSidebar?.();
        if (state.view === "diy" && state.diyTab === "updates") renderMain?.();
      }
    }, 3_000);
  }
}

/**
 * 统一 MCP 工具调用封装：
 * - 捕获抛错与 res.isError / structuredContent.ok === false
 * - 非静默模式下弹出清晰中文错误 Toast（可选附带重试按钮）
 * - 返回标准化 { ok, data, raw, error }
 */
export async function callTool(
  app,
  name,
  args = {},
  {
    silent = false,
    trackActivity = !silent,
    actionLabel = "",
    onRetry = null,
    showToast = defaultShowToast,
  } = {}
) {
  if (!app || typeof app.callServerTool !== "function") {
    const errMsg = "MCP 客户端尚未就绪";
    if (!silent && typeof showToast === "function") {
      showToast(`⚠️ ${actionLabel ? `${actionLabel}失败：` : ""}${errMsg}`, {
        type: "error",
        actionLabel: onRetry ? "重试" : "",
        onAction: onRetry || null,
      });
    }
    return { ok: false, data: {}, raw: null, error: errMsg };
  }

  const actToken = trackActivity ? beginGlobalActivity(actionLabel || "正在请求") : null;
  try {
    const raw = await app.callServerTool({ name, arguments: args });
    const sc = raw?.structuredContent && typeof raw.structuredContent === "object" ? raw.structuredContent : {};
    if (raw?.isError === true || sc.ok === false) {
      const errMsg = extractErrorMessage(raw, `${actionLabel || name}失败`);
      if (!silent && typeof showToast === "function") {
        showToast(`⚠️ ${actionLabel ? `${actionLabel}失败：` : ""}${errMsg}`, {
          type: "error",
          actionLabel: onRetry ? "重试" : "",
          onAction: onRetry || null,
        });
      }
      return { ok: false, data: sc, raw, error: errMsg };
    }
    return { ok: true, data: sc, raw, error: "" };
  } catch (err) {
    const errMsg = extractErrorMessage(err, `${actionLabel || name}请求异常`);
    if (!silent && typeof showToast === "function") {
      showToast(`⚠️ ${actionLabel ? `${actionLabel}失败：` : ""}${errMsg}`, {
        type: "error",
        actionLabel: onRetry ? "重试" : "",
        onAction: onRetry || null,
      });
    }
    return { ok: false, data: {}, raw: null, error: errMsg };
  } finally {
    if (actToken !== null) endGlobalActivity(actToken);
  }
}

export async function refreshBootstrap({ app, state, applyTheme = null, showToast = null } = {}) {
  const res = await callTool(app, "app_bootstrap", {}, { silent: !showToast, actionLabel: "刷新工作台", showToast });
  if (!res.ok) return res;
  const d = res.data || {};
  state.bots = d.bots || [];
  state.groups = d.groups || [];
  state.sections = d.sections || [];
  state.presets = d.presets || [];
  if (Array.isArray(d.arenaPresets)) state.arenaPresets = d.arenaPresets;
  state.industryPacks = d.industryPacks || {};
  if (Array.isArray(d.rolePacks)) state.rolePacks = d.rolePacks;
  state.models = d.models || [];
  if (d.quotaSummary !== undefined) state.quotaSummary = d.quotaSummary;
  if (d.blindPkStats !== undefined) state.blindPkStats = d.blindPkStats;
  state.studio = d.studio || {};
  state.activeJobs = d.activeJobs || {};
  if (d.counts) state.counts = d.counts;
  state.unreadTimelineCount = d.unreadTimelineCount || 0;
  state.pendingAtlasCount = d.pendingAtlasCount || 0;
  if (Array.isArray(d.onThisDay)) state.onThisDay = d.onThisDay;
  if (d.decisionSummary !== undefined) state.decisionSummary = d.decisionSummary;
  if (d.aiWorkSummary !== undefined) state.aiWorkSummary = d.aiWorkSummary;
  if (d.feishuStatus) state.feishuStatus = d.feishuStatus;
  if (d.daemonStatus) state.daemonStatus = d.daemonStatus;
  if (d.nasInfo) state.nasEnv = d.nasInfo;
  if (d.clusterSummary !== undefined) state.clusterSummary = d.clusterSummary;
  if (d.health) state.health = d.health;
  if (d.updateInfo !== undefined) state.updateInfo = d.updateInfo;
  state.recoveryMode = Boolean(d.recoveryMode || d.health?.recoveryMode);
  state.recoveryInfo = d.recoveryInfo || d.health?.recoveryInfo || null;
  state.bootError = "";
  if (typeof applyTheme === "function") applyTheme(state);
  return res;
}

export async function refreshDrawerIndex({
  app,
  state,
  showToast = null,
  renderDrawerDOM = null,
  renderMain = null,
} = {}) {
  state.drawerLoading = true;
  state.drawerIndexError = "";
  const res = await callTool(app, "app_drawer", { action: "index" }, { silent: true });
  state.drawerLoading = false;
  if (res.ok) {
    state.drawerIndex = res.data || { diaries: [], dailyReports: [], topicCards: [], artifacts: [] };
    state.drawerIndexError = "";
  } else {
    state.drawerIndex ||= { diaries: [], dailyReports: [], topicCards: [], artifacts: [] };
    state.drawerIndexError = res.error || "加载资料索引失败";
    if (typeof showToast === "function") {
      showToast(`⚠️ ${state.drawerIndexError}`);
    }
  }
  if (typeof renderDrawerDOM === "function" && state.drawerOpen) renderDrawerDOM();
  if (typeof renderMain === "function") renderMain();
  return res;
}

/**
 * 按消息 id 去重并原地合并增量消息列表。
 */
export function mergeMessagesById(existing = [], incoming = []) {
  const result = [];
  const indexById = new Map();

  for (const m of existing || []) {
    if (!m || typeof m !== "object") continue;
    const id = m.id ? String(m.id) : "";
    if (id && indexById.has(id)) {
      result[indexById.get(id)] = { ...result[indexById.get(id)], ...m };
    } else {
      if (id) indexById.set(id, result.length);
      result.push(m);
    }
  }

  for (const m of incoming || []) {
    if (!m || typeof m !== "object") continue;
    const id = m.id ? String(m.id) : "";
    if (id && indexById.has(id)) {
      const idx = indexById.get(id);
      result[idx] = { ...result[idx], ...m };
    } else {
      if (id) indexById.set(id, result.length);
      result.push(m);
    }
  }

  return result;
}

export function computePollDelay({ anyRunning, unchangedCount = 0, errorCount = 0 } = {}) {
  if (errorCount > 0) {
    return POLL_ERROR_BACKOFF_MS[Math.min(errorCount - 1, POLL_ERROR_BACKOFF_MS.length - 1)];
  }
  if (!anyRunning) return POLL_IDLE_MS;
  if (unchangedCount >= 2) return POLL_IDLE_MS;
  if (unchangedCount === 1) return 1000;
  return POLL_ACTIVE_MS;
}

/**
 * 创建单飞增量轮询控制器：
 * - 有活跃任务 600ms -> 连续无变化/空闲退避至 1500ms
 * - 错误指数退避 1500 -> 3000 -> 6000 -> 10000ms，禁止叠发定时器
 * - 支持 sinceId 增量拉取及 totalCount 回退/强制全量重置
 */
export function createPollController({
  app,
  state,
  onUpdate = null,
  onStatusChange = null,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
} = {}) {
  let pollTimer = null;
  let inFlight = false;
  let epoch = 0;
  let flightSeq = 0;
  let activeFlightId = 0;
  let pendingReconnect = false;
  let unchangedCount = 0;

  const stop = () => {
    if (pollTimer !== null) {
      clearTimer(pollTimer);
      pollTimer = null;
    }
    epoch++;
    inFlight = false;
    activeFlightId = 0;
    pendingReconnect = false;
    unchangedCount = 0;
  };

  const pollOnce = async () => {
    if (inFlight) return { ok: true, skipped: true };
    if (state.view !== "chat" || !state.activeThreadId) return { ok: true, skipped: true };

    const tid = state.activeThreadId;
    const callEpoch = epoch;
    const fid = ++flightSeq;
    activeFlightId = fid;
    const prevList = Array.isArray(state.messages) ? state.messages : [];
    const prevLen = prevList.length;
    const prevLast = prevLen ? prevList[prevLen - 1] : null;
    const prevJob = state.activeJob;
    const wasRunning = Boolean(prevJob && prevJob.status !== "paused_approval");

    const useFull = Boolean(state.forceFullPoll) || prevLen === 0;
    const sinceId = useFull ? null : prevLast?.id || null;
    if (useFull) state.forceFullPoll = false;

    inFlight = true;
    try {
      const reqArgs = { threadId: tid, markRead: true, ...(sinceId ? { sinceId } : {}) };
      let res = await callTool(app, "app_get_thread", reqArgs, { silent: true });

      if (state.activeThreadId !== tid || state.view !== "chat" || callEpoch !== epoch) {
        return { ok: true, stale: true };
      }

      if (!res.ok) {
        state.pollErrorCount = (state.pollErrorCount || 0) + 1;
        state.pollError = res.error || "连接暂时断开，正在尝试重连…";
        unchangedCount = 0;
        onStatusChange?.({ error: state.pollError, errorCount: state.pollErrorCount });
        return { ok: false, error: state.pollError };
      }

      let d = res.data || {};
      let fullReset = false;

      if (sinceId && typeof d.totalCount === "number" && d.totalCount < prevLen) {
        fullReset = true;
        if ((d.messages || []).length < d.totalCount) {
          const fullRes = await callTool(app, "app_get_thread", { threadId: tid, markRead: true }, { silent: true });
          if (state.activeThreadId !== tid || state.view !== "chat" || callEpoch !== epoch) {
            return { ok: true, stale: true };
          }
          if (fullRes.ok) {
            res = fullRes;
            d = fullRes.data || {};
          }
        }
        state.messages = mergeMessagesById([], d.messages || []);
        state.threadHasMore = Boolean(d.hasMore);
        if (typeof d.totalCount === "number") state.threadTotalCount = d.totalCount;
      } else if (useFull) {
        fullReset = prevLen > 0;
        state.messages = mergeMessagesById([], d.messages || []);
        state.threadHasMore = Boolean(d.hasMore);
        if (typeof d.totalCount === "number") state.threadTotalCount = d.totalCount;
      } else {
        const latestList = Array.isArray(state.messages) ? state.messages : prevList;
        state.messages = mergeMessagesById(latestList, d.messages || []);
        if (typeof d.totalCount === "number") state.threadTotalCount = d.totalCount;
      }

      const hadPollErr = Boolean(state.pollError);
      state.pollErrorCount = 0;
      state.pollError = "";

      state.activeJob = d.activeJob || null;
      if (d.activeJobs) state.activeJobs = d.activeJobs;

      const curLen = state.messages.length;
      const curLast = curLen ? state.messages[curLen - 1] : null;
      const curJob = state.activeJob;
      const appendedNew =
        fullReset ||
        (Array.isArray(d.messages) && d.messages.length > 0) ||
        curLast?.id !== prevLast?.id;
      const changed =
        fullReset ||
        hadPollErr ||
        curLen !== prevLen ||
        (d.messages && d.messages.length > 0) ||
        curLast?.id !== prevLast?.id ||
        curLast?.text !== prevLast?.text ||
        curJob?.status !== prevJob?.status ||
        curJob?.streamText !== prevJob?.streamText ||
        curJob?.phaseLabel !== prevJob?.phaseLabel ||
        curJob?.screenPreview !== prevJob?.screenPreview;

      unchangedCount = changed ? 0 : unchangedCount + 1;

      if (hadPollErr) {
        onStatusChange?.({ error: "", errorCount: 0 });
      }
      await onUpdate?.({
        changed,
        appendedNew,
        fullReset,
        wasRunning,
        prevCount: prevLen,
        hadPollErr,
        data: d,
      });
      return { ok: true, changed, fullReset };
    } finally {
      const isCurrentFlight = fid === activeFlightId;
      if (isCurrentFlight) {
        inFlight = false;
        activeFlightId = 0;
      }
      if (isCurrentFlight && pendingReconnect && callEpoch === epoch && state.view === "chat" && state.activeThreadId) {
        pendingReconnect = false;
        state.pollErrorCount = 0;
        state.forceFullPoll = true;
        unchangedCount = 0;
        Promise.resolve().then(async () => {
          if (callEpoch !== epoch || state.view !== "chat" || !state.activeThreadId) return;
          const followRes = await pollOnce();
          if (!followRes.skipped && followRes.ok && state.pollError) {
            state.pollError = "";
            onStatusChange?.({ error: "", errorCount: 0 });
          }
          if (!followRes.stale) schedule();
        });
      }
    }
  };

  const schedule = () => {
    if (pollTimer !== null) {
      clearTimer(pollTimer);
      pollTimer = null;
    }
    if (state.view !== "chat" || !state.activeThreadId) return;
    const anyRunning = Boolean(state.activeJob && state.activeJob.status !== "paused_approval");
    const delay = computePollDelay({
      anyRunning,
      unchangedCount,
      errorCount: state.pollErrorCount || 0,
    });
    const scheduledEpoch = epoch;
    const tid = state.activeThreadId;
    pollTimer = setTimer(async () => {
      pollTimer = null;
      if (state.view !== "chat" || state.activeThreadId !== tid || scheduledEpoch !== epoch) return;
      await pollOnce();
      if (state.view === "chat" && state.activeThreadId === tid && scheduledEpoch === epoch) {
        schedule();
      }
    }, delay);
  };

  const reconnectNow = async () => {
    if (pollTimer !== null) {
      clearTimer(pollTimer);
      pollTimer = null;
    }
    state.pollErrorCount = 0;
    state.forceFullPoll = true;
    unchangedCount = 0;
    const res = await pollOnce();
    if (res.skipped) {
      if (state.view === "chat" && state.activeThreadId) {
        pendingReconnect = true;
      }
      return res;
    }
    if (res.ok && state.pollError) {
      state.pollError = "";
      onStatusChange?.({ error: "", errorCount: 0 });
    }
    if (!res.stale) schedule();
    return res;
  };

  const resetActivity = () => {
    unchangedCount = 0;
  };

  return {
    pollOnce,
    schedule,
    stop,
    reconnectNow,
    resetActivity,
    getState: () => ({
      hasTimer: pollTimer !== null,
      inFlight,
      activeFlightId,
      pendingReconnect,
      unchangedCount,
      epoch,
    }),
  };
}
