import { openDrawer, renderDrawerInner, bindDrawerDOM } from "../drawer.js";
import { bindAtlasView, renderAtlasView } from "../view-atlas.js";
import { bindCalendarView, renderCalendarView } from "../view-calendar.js";
import { bindCanvasPane, initCanvasBaseline, isCanvasDirty, renderCanvasPane } from "../view-canvas.js";
import { bindDiyView, renderDiyView } from "../view-diy.js";
import { bindTodayView, renderTodayView } from "../view-today.js";
import { callTool } from "./api.js";
import { renderHeaderDOM, renderMessagesDOM, renderPipeRailDOM, renderPollBannerDOM } from "./chat.js";
import {
  applyStudioTheme,
  closeConfirmDialog,
  getActiveEntity,
  isNearBottom,
  openConfirmDialog,
  scrollToBottom,
  showToast,
  updateJumpBtn,
} from "./common.js";
import { renderFloatPop, renderInputDOM } from "./composer.js";
import { escapeHtml } from "./markdown.js";
import { bindOnboardingModal, dismissOnboarding, renderOnboardingModal, shouldShowOnboarding } from "./onboarding.js";

/**
 * 挂载应用顶层容器骨架（含侧栏、主舞台、抽屉、弹窗、首次引导与 aria-live Toast）。
 */
export function mountShell() {
  const root = document.getElementById("app");
  if (!root) return;
  root.innerHTML = `
    <div id="gb-top-progress" class="gb-top-progress" aria-hidden="true"><div class="gb-top-progress-bar"></div></div>
    <div class="gb-layout gb-shell">
      <div id="gb-sb-backdrop" class="gb-sb-backdrop" aria-hidden="true"></div>
      <aside class="gb-sidebar" id="gb-sidebar-host" aria-label="侧边栏导航"></aside>
      <main class="gb-main" id="gb-main-host"></main>
      <div id="gb-drawer-host" style="display:contents;"></div>
    </div>
    <div id="gb-modal-host"></div>
    <div id="gb-onboarding-host"></div>
    <div id="gb-toast" class="gb-toast" role="status" aria-live="polite" aria-atomic="true"></div>
  `;
}

export function renderOnboardingHost(ctx) {
  const host = document.getElementById("gb-onboarding-host");
  if (!host) return;
  const { app, state, renderAll, refreshBootstrap, showToast: notify = showToast } = ctx;
  host.innerHTML = renderOnboardingModal(state);
  bindOnboardingModal({
    app,
    state,
    renderAll: renderAll || (() => renderMainView(ctx)),
    refreshBootstrap,
    showToast: notify,
  });
}

function renderRecoveryBannerHtml(state) {
  if (!state.recoveryMode) return "";
  const fileName = state.recoveryInfo?.filePath
    ? String(state.recoveryInfo.filePath).split(/[\\/]/).pop()
    : "store.json";
  return `<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:10px 14px;background:rgba(239,68,68,0.14);border-bottom:1px solid rgba(239,68,68,0.45);color:#FCA5A5;font-size:12.5px;">
    <span>⚠️ 数据文件（<code>${escapeHtml(fileName)}</code>）解析异常，当前处于<strong>只读恢复模式</strong>（已保护损坏原件与历史备份）。</span>
    <button type="button" id="btn-open-recovery" class="gb-btn gb-btn-primary" style="flex-shrink:0;">🩺 打开备份恢复</button>
  </div>`;
}

function bindRecoveryBanner(host, state, renderModalHost) {
  host.querySelector("#btn-open-recovery")?.addEventListener("click", () => {
    state.modal = { kind: "health" };
    renderModalHost();
  });
}

/**
 * 协同画布打开主流程（带未保存脏状态确认、lastCanvasOpenOpts 记录与立即 Loading 渲染）。
 */
export async function openCanvasDocFlow(ctx, opts = {}) {
  const {
    app,
    state,
    renderMain,
    renderAll = null,
    renderModalHost = null,
    openConfirm = null,
    selectThread = null,
    showToast: notify = showToast,
  } = ctx;
  const confirmAction = (confirmOpts) => {
    if (typeof openConfirm === "function") return openConfirm(confirmOpts);
    return openConfirmDialog(state, renderModalHost, confirmOpts);
  };

  const { force = false, ...toolOpts } = opts || {};
  if (!force && state.activeCanvasDoc && isCanvasDirty(state)) {
    const isSameDocOnly =
      Boolean(toolOpts.docId && toolOpts.docId === state.activeCanvasDoc.id) &&
      toolOpts.initialContent === undefined &&
      toolOpts.content === undefined;
    if (!isSameDocOnly) {
      confirmAction({
        title: "打开新画布文档",
        message: "当前画布有未保存的编辑或待确认 Diff，打开其他画布将覆盖未保存改动，确定继续吗？",
        confirmLabel: "丢弃并打开",
        danger: true,
        onConfirm: () => openCanvasDocFlow(ctx, { ...toolOpts, force: true }),
      });
      return { ok: false, pendingConfirm: true };
    }
  }

  const openSeq = (state.canvasOpenSeq = (state.canvasOpenSeq || 0) + 1);
  state.lastCanvasOpenOpts = toolOpts;
  state.canvasLoading = true;
  state.canvasError = "";
  if (force) {
    state.activeCanvasDoc = null;
    state.canvasDiff = null;
  }
  if (state.view === "chat") {
    renderMain?.();
  }

  const [res, listRes] = await Promise.all([
    callTool(app, "app_canvas", { action: "open", ...toolOpts }, { actionLabel: "打开协同画布", showToast: notify }),
    callTool(app, "app_canvas", { action: "list" }, { silent: true }),
  ]);
  if (openSeq !== state.canvasOpenSeq) {
    return { ok: false, cancelled: true };
  }
  state.canvasLoading = false;
  if (!res.ok) {
    if (state.view === "chat") {
      state.canvasError = res.error || "打开协同画布失败";
      renderMain?.();
    } else if (toolOpts.sourceThreadId) {
      state.canvasError = res.error || "打开协同画布失败";
      await selectThread?.(
        toolOpts.sourceThreadId,
        (state.groups || []).some((g) => g.id === toolOpts.sourceThreadId),
        false
      );
    } else {
      state.canvasError = "";
    }
    return res;
  }
  const doc = res.data?.doc;
  if (!doc) {
    if (state.view === "chat") renderMain?.();
    return res;
  }
  state.activeCanvasDoc = initCanvasBaseline(doc);
  state.canvasDocs = listRes.ok && listRes.data?.docs ? listRes.data.docs : [doc];
  state.canvasDiff = null;
  state.canvasPreview = false;
  state.canvasSelection = { start: 0, end: 0, text: "" };
  state.drawerOpen = false;
  if (state.view !== "chat" && toolOpts.sourceThreadId) {
    await selectThread?.(
      toolOpts.sourceThreadId,
      (state.groups || []).some((g) => g.id === toolOpts.sourceThreadId),
      false
    );
    return res;
  }
  const firstActiveBot = (state.bots || []).find((b) => !b.archived) || state.bots?.[0];
  if (state.view !== "chat" && firstActiveBot) {
    await selectThread?.(firstActiveBot.id, false, false);
    return res;
  }
  if (renderAll) renderAll();
  else renderMain?.();
  return res;
}

/**
 * 渲染主舞台（对话页 + 协同画布分栏，或 Today / Atlas / Calendar / DIY 阶段页）。
 */
export function renderMainView(ctx) {
  const {
    app,
    state,
    setView,
    selectThread,
    refreshBootstrap,
    renderAll,
    renderMain,
    renderSidebarDOM,
    renderModalHost,
    openConfirm,
    openDrawerFor,
    openCanvasDoc,
    onRetryBoot,
    getChatCtx,
  } = ctx;
  const host = document.getElementById("gb-main-host");
  if (!host) return;
  const recBanner = renderRecoveryBannerHtml(state);

  if (state.view === "chat" && getActiveEntity(state)) {
    const hasCanvas = Boolean(state.activeCanvasDoc || state.canvasLoading || state.canvasError);
    const chatColHtml = `
      <div class="gb-chat-col">
        ${recBanner}
        <header class="gb-chat-header" id="gb-header-host"></header>
        <div id="gb-pipe-host"></div>
        <div id="gb-poll-host"></div>
        <div class="gb-messages" id="gb-messages"><div class="gb-messages-inner" id="gb-messages-inner"></div></div>
        <button type="button" id="gb-jump-btn" class="gb-new-jump" style="display:none;">↓ 查看最新回复</button>
        <div class="gb-input-wrap" id="gb-input-host"></div>
      </div>
    `;
    host.innerHTML = hasCanvas ? `<div class="gb-canvas-split">${chatColHtml}${renderCanvasPane(state)}</div>` : chatColHtml;
    bindRecoveryBanner(host, state, renderModalHost);

    const msgBox = host.querySelector("#gb-messages");
    msgBox?.addEventListener("scroll", () => {
      if (isNearBottom(msgBox)) {
        state.hasUnreadBelow = false;
        updateJumpBtn(state);
      }
    });
    host.querySelector("#gb-jump-btn")?.addEventListener("click", () => {
      state.hasUnreadBelow = false;
      updateJumpBtn(state);
      scrollToBottom(msgBox);
    });

    const chatCtx = getChatCtx?.() || ctx;
    renderHeaderDOM(chatCtx);
    renderPipeRailDOM(chatCtx);
    renderPollBannerDOM(chatCtx);
    renderMessagesDOM(chatCtx);
    renderInputDOM(chatCtx);
    if (hasCanvas) {
      bindCanvasPane({
        app,
        state,
        renderMain,
        renderModalHost,
        openConfirm,
        refreshBootstrap,
        onRetryOpen: (retryOpts) =>
          openCanvasDoc
            ? openCanvasDoc(retryOpts)
            : openCanvasDocFlow(
                { app, state, renderMain, renderAll, renderModalHost, openConfirm, selectThread, showToast },
                retryOpts
              ),
        showToast,
      });
    }
    return;
  }

  host.innerHTML = `${recBanner}<div class="gb-stage-scroll" id="gb-stage-scroll"></div>`;
  bindRecoveryBanner(host, state, renderModalHost);
  const sc = host.querySelector("#gb-stage-scroll");
  if (!sc) return;

  const openBotArchiveCard = (bid) => {
    state.modal = { kind: "bot", botId: bid };
    renderModalHost();
  };

  if (state.view === "today") {
    sc.innerHTML = renderTodayView(state);
    bindTodayView({
      app,
      state,
      setView,
      renderMain,
      renderModalHost,
      renderSidebarDOM,
      selectThread,
      showToast,
      refreshBootstrap,
      onRetryBoot,
      openBotArchiveCard,
      openNewBotModal: () => {
        state.modal = { kind: "bot", botId: null };
        renderModalHost();
      },
      openNewGroupModal: () => {
        state.modal = { kind: "group", groupId: null };
        renderModalHost();
      },
      openCmd: () => {
        state.modal = { kind: "cmd", query: "", selIdx: 0 };
        renderModalHost();
      },
      openDrawerFor,
    });
  } else if (state.view === "atlas") {
    sc.innerHTML = renderAtlasView(state);
    bindAtlasView({ app, state, renderMain, renderSidebarDOM, showToast, openDrawerFor, selectThread, refreshBootstrap });
  } else if (state.view === "calendar") {
    sc.innerHTML = renderCalendarView(state);
    bindCalendarView({ app, state, renderMain, renderModalHost, renderSidebarDOM, selectThread, showToast, refreshBootstrap, openDrawerFor });
  } else if (state.view === "diy") {
    sc.innerHTML = renderDiyView(state);
    bindDiyView({
      app,
      state,
      renderAll,
      renderMain,
      renderModalHost,
      renderSidebarDOM,
      openConfirm,
      refreshBootstrap,
      selectThread,
      showToast,
      openBotArchiveCard,
    });
  }
}

/**
 * 渲染右侧档案抽屉。
 */
export function renderDrawerHost(ctx) {
  const { app, state, renderDrawerDOM, renderModalHost, renderMain, openConfirm, refreshBootstrap, openCanvasDoc, selectThread, sendText } = ctx;
  const host = document.getElementById("gb-drawer-host");
  if (!host) return;
  if (!state.drawerOpen) {
    host.innerHTML = "";
    return;
  }
  const activeBot = state.view === "chat" && !state.activeIsGroup ? getActiveEntity(state) : null;
  host.innerHTML = `<aside class="gb-drawer" aria-label="右侧档案抽屉">${renderDrawerInner(state, activeBot)}</aside>`;
  bindDrawerDOM({
    app,
    state,
    activeBot,
    renderDrawerDOM,
    renderModalHost,
    renderMain,
    openConfirm,
    refreshBootstrap,
    showToast,
    openCanvas: (opts) => openCanvasDoc(opts),
    dispatchToTarget: async (targetId, isGroup, text) => {
      await selectThread(targetId, isGroup, true);
      await sendText(text);
    },
  });
}

/**
 * 注册全局快捷键（隐私遮罩、Cmd/Ctrl+K 命令面板、Cmd/Ctrl+1~4 视图秒切、Cmd/Ctrl+B 侧栏收折、Escape 逐层关闭浮层）。
 */
export function bindGlobalShortcuts({
  app = null,
  state,
  setView = null,
  renderAll,
  renderModalHost,
  renderDrawerDOM,
  renderHeaderDOM,
  renderSidebarDOM,
  refreshBootstrap = null,
  getChatCtx,
}) {
  document.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "h") {
      e.preventDefault();
      state.privacyMode = !state.privacyMode;
      applyStudioTheme(state);
      renderAll();
      showToast(state.privacyMode ? "🔒 已开启防偷窥隐私遮罩" : "👁️ 已关闭隐私遮罩");
      return;
    }
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
      e.preventDefault();
      if (shouldShowOnboarding(state)) return;
      if (state.modal?.kind === "cmd") {
        state.modal = null;
      } else {
        state.modal = { kind: "cmd", query: "", selIdx: 0 };
      }
      renderModalHost();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "b") {
      if (shouldShowOnboarding(state) || state.modal || state.confirmDialog) return;
      e.preventDefault();
      state.sidebarCollapsed = !state.sidebarCollapsed;
      renderSidebarDOM?.();
      return;
    }
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && ["1", "2", "3", "4"].includes(e.key)) {
      if (shouldShowOnboarding(state) || state.modal || state.confirmDialog) return;
      if (typeof setView === "function") {
        e.preventDefault();
        const navMap = { "1": "today", "2": "atlas", "3": "calendar", "4": "diy" };
        setView(navMap[e.key]);
      }
      return;
    }
    if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === "/") {
      if (shouldShowOnboarding(state) || state.modal || state.confirmDialog) return;
      const targetInput =
        document.getElementById("gb-chat-input") || document.getElementById("today-quick-in");
      if (targetInput) {
        e.preventDefault();
        targetInput.focus();
      }
      return;
    }
    if (e.key === "Escape") {
      if (state.confirmDialog) {
        if (!state.confirmDialog.busy) {
          const onCancel = state.confirmDialog.onCancel;
          closeConfirmDialog(state, renderModalHost);
          onCancel?.();
        }
        return;
      }
      if (shouldShowOnboarding(state)) {
        e.preventDefault();
        void dismissOnboarding({ app, state, renderAll, refreshBootstrap, showToast });
        return;
      }
      if (state.modal) {
        state.modal = null;
        renderModalHost();
        return;
      }
      if (state.floatPop) {
        state.floatPop = null;
        renderFloatPop(state);
        return;
      }
      if (state.drawerOpen) {
        state.drawerOpen = false;
        renderDrawerDOM();
        renderHeaderDOM(getChatCtx());
        return;
      }
      if (state.mobileSidebarOpen) {
        state.mobileSidebarOpen = false;
        renderSidebarDOM();
      }
    }
  });
}

export { openDrawer };
