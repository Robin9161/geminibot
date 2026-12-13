import { App, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { getLocalNow } from "./lib/time.mjs";
import { APP_VERSION } from "./lib/version.mjs";
import { bindModalDOM, renderModal } from "./modals.js";
import {
  callTool,
  createPollController,
  initPostBootUpdates,
  mergeMessagesById,
  refreshActiveViewAfterSync as apiRefreshActiveViewAfterSync,
  refreshBootstrap as apiRefreshBootstrap,
  refreshDrawerIndex as apiRefreshDrawerIndex,
  warmTopThreadsInIdle,
} from "./ui/api.js";
import { renderHeaderDOM, renderMessagesDOM, renderPipeRailDOM, renderPollBannerDOM } from "./ui/chat.js";
import {
  applyStudioTheme,
  getActiveEntity,
  getFrontendTz,
  isNearBottom,
  openConfirmDialog,
  scrollToBottom,
  showToast,
  updateJumpBtn,
} from "./ui/common.js";
import { sendText as composerSendText } from "./ui/composer.js";
import {
  bindGlobalShortcuts,
  mountShell,
  openCanvasDocFlow,
  openDrawer,
  renderDrawerHost,
  renderMainView,
  renderOnboardingHost,
} from "./ui/shell.js";
import { renderSidebarDOM } from "./ui/sidebar.js";
import {
  createInitialState,
  getCachedThreadSnapshot,
  setCachedThreadSnapshot,
  setThreadDraft,
} from "./ui/state.js";
import { loadAtlasData, loadAtlasDecisionsData } from "./view-atlas.js";
import { loadAiWorkReviewData, loadCalendarData } from "./view-calendar.js";
import { loadDiyTabData } from "./view-diy.js";

const app = new App({ name: "GeminiBot Studio", version: APP_VERSION }, {});
const state = createInitialState();

async function refreshBootstrap() {
  return apiRefreshBootstrap({ app, state, applyTheme: applyStudioTheme });
}

async function refreshDrawerIndex() {
  return apiRefreshDrawerIndex({ app, state, renderDrawerDOM, renderMain });
}

function renderModalHost() {
  const host = document.getElementById("gb-modal-host");
  if (!host) return;
  host.innerHTML = renderModal(state);
  bindModalDOM({ app, state, renderModalHost, renderAll, refreshBootstrap, selectThread, setView, showToast });
}

function openConfirm(opts) {
  openConfirmDialog(state, renderModalHost, opts);
}

function renderSidebar() {
  const onAfterManualSync = () =>
    apiRefreshActiveViewAfterSync({ app, state, renderAll, renderMain, showToast, loadCalendarData, loadAiWorkReviewData, loadAtlasData, loadAtlasDecisionsData, loadDiyTabData, pollController });
  renderSidebarDOM({ app, state, setView, selectThread, refreshBootstrap, renderAll, renderModalHost, onAfterManualSync });
}

function getChatCtx() {
  return {
    app,
    state,
    pollController,
    renderModalHost,
    renderDrawerDOM,
    refreshBootstrap,
    refreshDrawerIndex,
    selectThread,
    openDrawerFor,
    openCanvasDoc,
    sendText: (overrideText) => composerSendText(getChatCtx(), overrideText),
    schedulePoll: () => pollController.schedule(),
    resetPollActivity: () => pollController.resetActivity(),
    renderSidebarDOM: renderSidebar,
    renderMessagesDOM: () => renderMessagesDOM(getChatCtx()),
    renderPipeRailDOM: () => renderPipeRailDOM(getChatCtx()),
    renderHeaderDOM: () => renderHeaderDOM(getChatCtx()),
    renderPollBannerDOM: () => renderPollBannerDOM(getChatCtx()),
  };
}

const pollController = createPollController({
  app,
  state,
  onStatusChange: () => renderPollBannerDOM(getChatCtx()),
  onUpdate: async ({ wasRunning, prevCount, appendedNew }) => {
    const wasAtBottom = isNearBottom();

    if (wasRunning && (!state.activeJob || state.activeJob.status === "paused_approval")) {
      await refreshBootstrap();
      renderHeaderDOM(getChatCtx());
      if (state.drawerOpen && !state.activeJob) {
        await openDrawer(
          { app, state, renderDrawerDOM, showToast },
          { tab: state.drawerTab, relPath: state.drawerRelPath, forceRefreshIndex: true }
        );
      }
      const newest = state.messages[state.messages.length - 1];
      if (
        state.activeCanvasDoc &&
        newest?.sender === "bot" &&
        newest.canvasUpdate &&
        !state.appliedCanvasMsgIds.has(newest.id)
      ) {
        const curTitleInput = document.getElementById("cvs-title");
        if (curTitleInput) state.activeCanvasDoc.title = curTitleInput.value;
        state.appliedCanvasMsgIds.add(newest.id);
        state.canvasDiff = {
          isPartial: false,
          oldText: state.activeCanvasDoc.content || "",
          newText: newest.canvasUpdate,
          instruction: "对话联动改稿",
        };
        renderMain();
        showToast("✨ 已将对话修改推送到右侧画布，请查看按行 Diff！");
      }
    }

    if (state.activeThreadId) {
      setCachedThreadSnapshot(state, state.activeThreadId, {
        messages: state.messages,
        hasMore: state.threadHasMore,
        totalCount: state.threadTotalCount,
        activeJob: state.activeJob,
      });
    }

    renderSidebar();
    renderPollBannerDOM(getChatCtx());
    renderPipeRailDOM(getChatCtx());
    renderMessagesDOM(getChatCtx());

    if ((typeof appendedNew === "boolean" ? appendedNew : state.messages.length > prevCount) || state.activeJob?.streamText) {
      if (wasAtBottom) scrollToBottom();
      else {
        state.hasUnreadBelow = true;
        updateJumpBtn(state);
      }
    }
  },
});

function setView(v) {
  state.view = v;
  state.floatPop = null;
  if (v !== "chat") {
    state.drawerOpen = false;
    pollController.stop();
  }
  renderAll();
  if (v === "calendar") {
    if (state.calSubView === "ai_work") {
      void loadAiWorkReviewData({ app, state, renderMain });
    } else {
      void loadCalendarData({ app, state, renderMain });
    }
  }
  else if (v === "atlas") {
    void loadAtlasData({ app, state, renderMain }).then(() => {
      if (!state.decisionsOverview && !state.decisionsError && state.view === "atlas") {
        void loadAtlasDecisionsData({ app, state, renderMain });
      }
    });
  } else if (v === "diy") {
    void loadDiyTabData({ app, state, renderMain, showToast, tab: state.diyTab });
  }
}

async function openCanvasDoc(opts = {}) {
  return openCanvasDocFlow(
    { app, state, renderMain, renderAll, renderModalHost, openConfirm, selectThread, showToast },
    opts
  );
}

async function selectThread(threadId, isGroup, forceScroll = true) {
  const prevInput = document.getElementById("gb-chat-input");
  if (prevInput && state.activeThreadId) {
    setThreadDraft(state, state.activeThreadId, prevInput.value);
  }
  if (state.activeThreadId && state.messages?.length) {
    setCachedThreadSnapshot(state, state.activeThreadId, {
      messages: state.messages,
      hasMore: state.threadHasMore,
      totalCount: state.threadTotalCount,
      activeJob: state.activeJob,
    });
  }

  pollController.stop();
  const reqSeq = (state.selectThreadSeq = (state.selectThreadSeq || 0) + 1);
  const mustFull = Boolean(state.forceFullPoll);
  if (mustFull) state.forceFullPoll = false;

  state.view = "chat";
  state.activeThreadId = threadId;
  state.activeIsGroup = Boolean(isGroup);
  state.floatPop = null;
  state.hasUnreadBelow = false;
  state.pollErrorCount = 0;
  state.pollError = "";
  state.loadingOlderMessages = false;
  state.viewErrors.chat = "";

  const ent = getActiveEntity(state);
  if (ent && ent.unreadCount) ent.unreadCount = 0;

  const cached = !mustFull ? getCachedThreadSnapshot(state, threadId) : null;
  if (cached) {
    state.messages = cached.messages;
    state.threadHasMore = cached.hasMore;
    state.threadTotalCount = cached.totalCount;
    state.activeJob = state.activeJobs?.[threadId] || cached.activeJob || null;
    state.viewLoading.chat = false;
    renderAll();
    if (forceScroll) scrollToBottom();

    const lastRealMsg = [...state.messages].reverse().find((m) => m?.id && !m.optimistic);
    const sinceId = lastRealMsg?.id || null;
    let res = await callTool(
      app,
      "app_get_thread",
      { threadId, markRead: true, ...(sinceId ? { sinceId } : {}) },
      { silent: true }
    );
    if (state.selectThreadSeq !== reqSeq || state.activeThreadId !== threadId || state.view !== "chat") return;

    if (res.ok) {
      let d = res.data || {};
      const realPrevCount = state.messages.filter((m) => !m?.optimistic).length;
      let hadNew = false;

      if (sinceId && typeof d.totalCount === "number" && d.totalCount < realPrevCount) {
        const fullRes = await callTool(app, "app_get_thread", { threadId, markRead: true }, { silent: true });
        if (state.selectThreadSeq !== reqSeq || state.activeThreadId !== threadId || state.view !== "chat") return;
        if (fullRes.ok) {
          d = fullRes.data || {};
          const optPending = state.messages.filter((m) => m?.optimistic);
          state.messages = mergeMessagesById(d.messages || [], optPending);
          state.threadHasMore = Boolean(d.hasMore);
          hadNew = true;
        }
      } else if (!sinceId) {
        const optPending = state.messages.filter((m) => m?.optimistic);
        const incoming = d.messages || [];
        hadNew = incoming.length !== realPrevCount;
        state.messages = mergeMessagesById(incoming, optPending);
        state.threadHasMore = Boolean(d.hasMore);
      } else if (Array.isArray(d.messages) && d.messages.length > 0) {
        hadNew = true;
        state.messages = mergeMessagesById(state.messages, d.messages);
      }

      state.threadTotalCount = Number(d.totalCount ?? state.messages.length);
      const prevJobKey = `${state.activeJob?.jobId || ""}:${state.activeJob?.status || ""}:${state.activeJob?.streamText?.length || 0}`;
      state.activeJob = d.activeJob || null;
      if (d.activeJobs) state.activeJobs = d.activeJobs;
      const nextJobKey = `${state.activeJob?.jobId || ""}:${state.activeJob?.status || ""}:${state.activeJob?.streamText?.length || 0}`;

      setCachedThreadSnapshot(state, threadId, {
        messages: state.messages,
        hasMore: state.threadHasMore,
        totalCount: state.threadTotalCount,
        activeJob: state.activeJob,
      });

      renderSidebar();
      if (hadNew || prevJobKey !== nextJobKey) {
        renderHeaderDOM(getChatCtx());
        renderPipeRailDOM(getChatCtx());
        renderMessagesDOM(getChatCtx());
        if (hadNew && forceScroll) scrollToBottom();
      }
    }
    pollController.schedule();
    return;
  }

  state.messages = [];
  state.activeJob = state.activeJobs?.[threadId] || null;
  state.threadHasMore = false;
  state.threadTotalCount = 0;
  state.viewLoading.chat = true;
  renderAll();

  const res = await callTool(app, "app_get_thread", { threadId, markRead: true }, { actionLabel: "加载对话记录", showToast });
  if (state.selectThreadSeq !== reqSeq || state.activeThreadId !== threadId || state.view !== "chat") return;

  state.viewLoading.chat = false;
  if (!res.ok) {
    state.viewErrors.chat = res.error;
    state.messages = [];
    state.activeJob = null;
    renderAll();
    return;
  }

  const d = res.data || {};
  state.messages = d.messages || [];
  state.threadHasMore = Boolean(d.hasMore);
  state.threadTotalCount = Number(d.totalCount ?? state.messages.length);
  state.activeJob = d.activeJob || null;
  if (d.activeJobs) state.activeJobs = d.activeJobs;
  setCachedThreadSnapshot(state, threadId, {
    messages: state.messages,
    hasMore: state.threadHasMore,
    totalCount: state.threadTotalCount,
    activeJob: state.activeJob,
  });

  renderAll();
  if (forceScroll) scrollToBottom();
  pollController.schedule();
}

function openDrawerFor(opts) {
  void openDrawer({ app, state, renderDrawerDOM, showToast }, opts);
}

function renderMain() {
  renderMainView({
    app,
    state,
    setView,
    selectThread,
    refreshBootstrap,
    renderAll,
    renderMain,
    renderSidebarDOM: renderSidebar,
    renderModalHost,
    openConfirm,
    openDrawerFor,
    openCanvasDoc,
    onRetryBoot: () => void boot(null),
    getChatCtx,
  });
}

function renderDrawerDOM() {
  renderDrawerHost({
    app,
    state,
    renderDrawerDOM,
    renderModalHost,
    renderMain,
    openConfirm,
    refreshBootstrap,
    openCanvasDoc,
    selectThread,
    sendText: (text) => composerSendText(getChatCtx(), text),
  });
}

function renderAll() {
  renderSidebar();
  renderMain();
  renderDrawerDOM();
  renderModalHost();
  renderOnboardingHost({ app, state, renderAll, refreshBootstrap, showToast });
}

async function boot(initialThreadId) {
  mountShell();
  state.bootLoading = true;
  state.bootError = "";
  renderAll();

  const bootRes = await refreshBootstrap();
  if (!bootRes.ok) {
    state.bootLoading = false;
    state.bootError = bootRes.error || "初始化工作台失败";
    renderAll();
    return;
  }

  state.calMonth = getLocalNow(Date.now(), getFrontendTz(state)).yearMonth;
  await apiRefreshDrawerIndex({ app, state });
  state.bootLoading = false;

  if (initialThreadId) {
    await selectThread(initialThreadId, state.groups.some((g) => g.id === initialThreadId), true);
  } else {
    state.view = "today";
    renderAll();
  }
  warmTopThreadsInIdle({ app, state });
  initPostBootUpdates({ app, state, renderModalHost, renderSidebar, renderMain });
}

bindGlobalShortcuts({
  app,
  state,
  setView,
  renderAll,
  renderModalHost,
  renderDrawerDOM,
  renderHeaderDOM,
  renderSidebarDOM: renderSidebar,
  refreshBootstrap,
  getChatCtx,
});

app.ontoolresult = (r) => {
  const tid = r?.structuredContent?.initialThreadId;
  if (tid) void selectThread(tid, state.groups.some((g) => g.id === tid), true);
};
app.onhostcontextchanged = (ctx) => {
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

await app.connect();
const ctx = app.getHostContext();
if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
void boot(null);
