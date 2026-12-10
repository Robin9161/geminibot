import { renderAvatarHtml } from "../avatars-data.js";
import { icon } from "../icons.js";
import { callTool, mergeMessagesById } from "./api.js";
import {
  botById,
  fmtDateKey,
  fmtHM,
  getActiveEntity,
  isTopicEntity,
  openConfirmDialog,
  renderViewFeedback,
  scrollToBottom,
  showToast,
  withButtonBusy,
} from "./common.js";
import { bindRemoteImageButtons, escapeHtml, renderMdCached, sanitizeImageSrc } from "./markdown.js";
import { setCachedThreadSnapshot } from "./state.js";

function buildCommittedSig(state) {
  const msgs = state.messages || [];
  const parts = [
    state.activeThreadId || "",
    state.activeIsGroup ? "1" : "0",
    state.privacyMode ? "P1" : "P0",
    state.studio?.userProfile?.nickname || "",
    state.threadHasMore ? "M1" : "M0",
    state.loadingOlderMessages ? "L1" : "L0",
    String(msgs.length),
  ];
  for (let i = 0; i < msgs.length; i++) {
    const m = msgs[i];
    const sBot = m.botId ? botById(state, m.botId) : null;
    const pmCount = Array.isArray(sBot?.pendingMemories) ? sBot.pendingMemories.length : 0;
    const decSig = Array.isArray(m.pendingDecisions)
      ? m.pendingDecisions
          .map((d) => `${d?.id || ""}:${d?.status || "pending"}:${d?.confidencePct ?? ""}:${d?.reviewAt || ""}:${d?.relPath || ""}`)
          .join(",")
      : "";
    parts.push(
      [
        m.id || i,
        (m.text || "").length,
        m.text ? m.text.slice(-24) : "",
        m.badge || "",
        m.craftFeedback || "",
        m.altReply ? `${m.altReply.modelId}:${(m.altReply.text || "").length}` : "",
        m.blindPk ? `${m.blindPk.status}:${m.blindPk.voted || ""}:${m.blindPk.adoptedAlt ? "1" : "0"}:${(m.blindPk.altText || "").length}` : "",
        m.screenPreview || "",
        state.expandedMagIds?.has(m.id) ? "E" : "",
        state.altComparingIds?.has(m.id) ? "C" : "",
        state.blindPkRunningIds?.has(m.id) ? "BPK" : "",
        pmCount,
        decSig,
        i >= msgs.length - 2 ? "R" : "",
      ].join(":")
    );
  }
  return parts.join("|");
}

function formatElapsedSec(startedAtMs) {
  const sec = Math.max(0, Math.floor((Date.now() - Number(startedAtMs || Date.now())) / 1000));
  if (sec < 60) return `已等待 ${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `已等待 ${m}m ${s}s`;
}

let streamElapsedTimer = null;

function stopStreamElapsedTicker() {
  if (streamElapsedTimer !== null) {
    clearInterval(streamElapsedTimer);
    streamElapsedTimer = null;
  }
}

function ensureStreamElapsedTicker() {
  if (typeof document === "undefined") return;
  if (streamElapsedTimer !== null) return;
  const tick = () => {
    if (typeof document === "undefined") {
      stopStreamElapsedTicker();
      return;
    }
    const el = document.querySelector("[data-streaming-bubble]");
    if (!el || !el.isConnected) {
      stopStreamElapsedTicker();
      return;
    }
    const startMs = Number(el.dataset.startedAt || 0);
    const out = el.querySelector("[data-stream-elapsed]");
    if (out && startMs > 0) {
      out.textContent = formatElapsedSec(startMs);
    }
  };
  streamElapsedTimer = setInterval(tick, 1000);
  if (typeof streamElapsedTimer?.unref === "function") streamElapsedTimer.unref();
}

function buildStreamingInnerHtml(j, ent, state) {
  const safeJobScreen = sanitizeImageSrc(j.screenPreview);
  const streamHtml = j.streamText
    ? renderMdCached(`stream:${j.jobId || state.activeThreadId || "job"}`, j.streamText, globalThis.window, {
        loadedRemoteUrls: state.loadedRemoteImages,
      })
    : "";
  const modelTag = j.modelId || j.modelUsed || "";
  const startedAt = Number(j.startedAt || j.createdAt || Date.now());
  return `
    <div class="gb-avatar-slot" data-stream-avatar="1">${renderAvatarHtml(j, 30, true)}</div>
    <div class="gb-msg-content">
      <div class="gb-msg-meta">
        <strong data-stream-bot-name="1" style="color:var(--fg-0);">${escapeHtml(j.botName || ent.name)}</strong>
        ${modelTag ? `<span class="gb-badge-sm" data-stream-model="1">${escapeHtml(modelTag)}</span>` : ""}
        <span data-stream-phase="1" class="gb-row-inline" style="gap:5px;color:var(--accent);"><span class="gb-spinner" aria-hidden="true"></span><span>${escapeHtml(j.phaseLabel || "正在思考…")}</span></span>
        <span class="gb-thinking-elapsed" data-stream-elapsed="1">${escapeHtml(formatElapsedSec(startedAt))}</span>
        <span data-stream-queued="1">${j.queuedCount ? `· 队列待答 +${j.queuedCount}` : ""}</span>
        <button type="button" id="btn-stop-live" class="gb-mini-btn">停止</button>
      </div>
      <div class="gb-shimmer"></div>
      <div data-stream-screen="1" class="gb-screen-card" style="display:${safeJobScreen ? "block" : "none"};">
        ${safeJobScreen ? `<img src="${escapeHtml(safeJobScreen)}" alt="实时画面" />` : ""}
      </div>
      <div data-stream-text="1" class="gb-bubble" style="display:${streamHtml ? "block" : "none"};">${streamHtml}</div>
    </div>
  `;
}

function bindLinksAndImages(container, app, state) {
  if (!container) return;
  container.querySelectorAll("a").forEach((a) => {
    if (a.dataset.boundLink === "1") return;
    a.dataset.boundLink = "1";
    a.addEventListener("click", (e) => {
      const href = a.getAttribute("href") || "";
      if (href.startsWith("http://") || href.startsWith("https://")) {
        e.preventDefault();
        app?.openLink?.({ url: href }).catch(() => {});
      }
    });
  });
  bindRemoteImageButtons(container, (safeUrl) => {
    state.loadedRemoteImages?.add(safeUrl);
  });
}

function bindStopButton(streamEl, ctx) {
  const { app, state } = ctx;
  const stopBtn = streamEl?.querySelector("#btn-stop-live");
  stopBtn?.addEventListener("click", () =>
    void withButtonBusy(stopBtn, "停止中…", async () => {
      const res = await callTool(
        app,
        "app_stop_job",
        { threadId: state.activeThreadId },
        { actionLabel: "停止生成", showToast }
      );
      if (!res.ok) return;
      state.activeJob = null;
      stopStreamElapsedTicker();
      renderMessagesDOM(ctx);
      renderPipeRailDOM(ctx);
      renderHeaderDOM(ctx);
      showToast("⏹ 已停止本轮生成");
    })
  );
}

export function updateStreamingBubbleDOM(streamEl, j, ent, ctx) {
  const { app, state } = ctx;
  const nextBotName = j.botName || ent.name || "";
  const nextBotKey = `${j.botId || ""}:${nextBotName}`;
  if (streamEl.dataset.streamBotKey !== nextBotKey) {
    streamEl.dataset.streamBotKey = nextBotKey;
    const nameEl = streamEl.querySelector("[data-stream-bot-name]");
    if (nameEl) nameEl.textContent = nextBotName;
    const avEl = streamEl.querySelector("[data-stream-avatar]");
    if (avEl) avEl.innerHTML = renderAvatarHtml(j, 30, true);
  }

  const phaseEl = streamEl.querySelector("[data-stream-phase]");
  const nextPhase = j.phaseLabel || "正在思考…";
  if (phaseEl && phaseEl.dataset.phaseText !== nextPhase) {
    phaseEl.dataset.phaseText = nextPhase;
    phaseEl.innerHTML = `<span class="gb-spinner" aria-hidden="true"></span><span>${escapeHtml(nextPhase)}</span>`;
  }
  const startMs = Number(j.startedAt || j.createdAt || streamEl.dataset.startedAt || Date.now());
  streamEl.dataset.startedAt = String(startMs);
  const elapsedEl = streamEl.querySelector("[data-stream-elapsed]");
  if (elapsedEl) elapsedEl.textContent = formatElapsedSec(startMs);
  ensureStreamElapsedTicker();

  const queuedEl = streamEl.querySelector("[data-stream-queued]");
  const nextQueued = j.queuedCount ? `· 队列待答 +${j.queuedCount}` : "";
  if (queuedEl && queuedEl.textContent !== nextQueued) {
    queuedEl.textContent = nextQueued;
  }

  const screenEl = streamEl.querySelector("[data-stream-screen]");
  const safeJobScreen = sanitizeImageSrc(j.screenPreview);
  if (screenEl) {
    if (safeJobScreen) {
      screenEl.style.display = "block";
      const existingImg = screenEl.querySelector("img");
      if (!existingImg) {
        screenEl.innerHTML = `<img src="${escapeHtml(safeJobScreen)}" alt="实时画面" />`;
      } else if (existingImg.getAttribute("src") !== safeJobScreen) {
        existingImg.setAttribute("src", safeJobScreen);
      }
    } else {
      screenEl.style.display = "none";
      if (screenEl.innerHTML) screenEl.innerHTML = "";
    }
  }

  const textEl = streamEl.querySelector("[data-stream-text]");
  const nextStreamText = String(j.streamText || "");
  if (textEl && streamEl.dataset.lastStreamText !== nextStreamText) {
    streamEl.dataset.lastStreamText = nextStreamText;
    if (nextStreamText) {
      textEl.style.display = "block";
      textEl.innerHTML = renderMdCached(
        `stream:${j.jobId || state.activeThreadId || "job"}`,
        nextStreamText,
        globalThis.window,
        { loadedRemoteUrls: state.loadedRemoteImages }
      );
      bindLinksAndImages(textEl, app, state);
    } else {
      textEl.style.display = "none";
      textEl.innerHTML = "";
    }
  }
}

export function renderPollBannerDOM(ctx) {
  const { state, pollController } = ctx;
  const host = document.getElementById("gb-poll-host");
  if (!host) return;
  if (!state.pollError) {
    if (host.innerHTML) host.innerHTML = "";
    return;
  }
  host.innerHTML = `<div id="gb-poll-banner" class="gb-poll-banner" role="status" aria-live="polite">
    <span>⚠️ 同步连接异常：${escapeHtml(state.pollError)}（正在自动重试）</span>
    <button type="button" id="btn-poll-reconnect" class="gb-mini-btn">立即重连</button>
  </div>`;
  host.querySelector("#btn-poll-reconnect")?.addEventListener("click", () => {
    pollController?.reconnectNow?.();
  });
}

export function renderHeaderDOM(ctx) {
  const { app, state, renderModalHost, refreshBootstrap, selectThread, openDrawerFor, renderSidebarDOM } = ctx;
  const host = document.getElementById("gb-header-host");
  const ent = getActiveEntity(state);
  if (!host || !ent) return;

  const isRunning = Boolean(state.activeJob);
  const memberBots = state.activeIsGroup ? (ent.memberIds || []).map((id) => botById(state, id)).filter(Boolean) : [];
  const mods = state.studio?.modules || {};
  const leadBot = state.activeIsGroup ? memberBots[0] || { avatarId: ent.avatarId || "topic", color: ent.color } : ent;
  const topicMode = isTopicEntity(ent, state);

  host.innerHTML = `
    <div class="gb-chat-title-wrap">
      <button type="button" id="btn-mobile-sb-open" class="gb-icon-btn gb-mobile-menu-btn" title="打开侧边栏" aria-label="打开侧边栏">${icon("panelOpen", 16)}</button>
      <button type="button" id="hdr-av-click" class="gb-avatar-btn" title="角色设定" aria-label="打开${state.activeIsGroup ? "群聊" : "角色"}设定">${renderAvatarHtml(leadBot, 36, isRunning)}</button>
      <div style="min-width:0;">
        <div class="gb-chat-name">
          <span>${escapeHtml(ent.name)}</span>
          ${
            state.activeIsGroup
              ? `<button type="button" id="btn-grp-mode" class="gb-routine-pill ${ent.mode === "pipeline" || ent.mode === "arena" ? "on" : ""}"><span class="gb-row-inline">${icon(ent.mode === "pipeline" ? "gitBranch" : ent.mode === "arena" ? "zap" : "message", 12)}<span>${ent.mode === "pipeline" ? "按顺序接力" : ent.mode === "arena" ? "🔥 红蓝修罗场" : "自由讨论"}</span></span></button>`
              : `${ent.speciesLabel ? `<span class="gb-badge-sm">${escapeHtml(ent.speciesLabel)}</span>` : ""}
                 ${ent.routine ? `<button type="button" id="btn-rt-quick" class="gb-routine-pill ${ent.routine.enabled ? "on" : ""}"><span class="gb-row-inline">${icon("clock", 12)}<span>${ent.routine.enabled ? escapeHtml(ent.routine.time) : "定时关"}</span></span></button>` : ""}`
          }
        </div>
        <div class="gb-chat-desc">${state.activeIsGroup ? memberBots.map((m) => escapeHtml(m.name)).join(" · ") : escapeHtml(ent.tagline || "")}</div>
      </div>
    </div>
    <div class="gb-chat-actions">
      ${!state.activeIsGroup ? `<button type="button" id="btn-topic-div" class="gb-btn" title="另起一个新话题，保留之前的聊天记录">${icon("leaf", 14)}<span>新话题</span></button>` : ""}
      ${!state.activeIsGroup ? `<button type="button" id="btn-open-mem" class="gb-btn" aria-label="查看角色记忆">${icon("brain", 14)}<span>${(ent.memories || []).length}</span></button>` : ""}
      <button type="button" id="btn-edit-ent" class="gb-btn">${icon(state.activeIsGroup ? "users" : "settings", 14)}<span>${state.activeIsGroup ? "群设置" : "设定"}</span></button>
      <button type="button" id="btn-tog-drawer" class="gb-btn ${state.drawerOpen ? "active" : ""}" aria-expanded="${state.drawerOpen ? "true" : "false"}">${icon(topicMode ? "kanban" : "bookOpen", 14)}<span>${escapeHtml(topicMode ? mods.board?.name || "看板" : mods.records?.name || "资料")}</span></button>
    </div>
  `;

  host.querySelector("#btn-mobile-sb-open")?.addEventListener("click", () => {
    state.mobileSidebarOpen = true;
    renderSidebarDOM?.();
  });
  host.querySelector("#hdr-av-click")?.addEventListener("click", () => {
    state.modal = state.activeIsGroup ? { kind: "group", groupId: ent.id } : { kind: "bot", botId: ent.id };
    renderModalHost();
  });
  host.querySelector("#btn-edit-ent")?.addEventListener("click", () => {
    state.modal = state.activeIsGroup ? { kind: "group", groupId: ent.id } : { kind: "bot", botId: ent.id };
    renderModalHost();
  });
  host.querySelector("#btn-grp-mode")?.addEventListener("click", async () => {
    const prevMode = ent.mode || "discuss";
    const nextMode = prevMode === "discuss" ? "pipeline" : prevMode === "pipeline" ? "arena" : "discuss";
    ent.mode = nextMode;
    renderHeaderDOM(ctx);
    renderPipeRailDOM(ctx);
    renderSidebarDOM?.();
    const res = await callTool(
      app,
      "app_manage_group",
      { action: "toggle_mode", groupId: ent.id },
      { actionLabel: "切换群聊模式", showToast }
    );
    if (!res.ok) {
      ent.mode = prevMode;
      renderHeaderDOM(ctx);
      renderPipeRailDOM(ctx);
      renderSidebarDOM?.();
      return;
    }
    if (res.data?.group?.mode) ent.mode = res.data.group.mode;
    renderHeaderDOM(ctx);
    renderPipeRailDOM(ctx);
    renderSidebarDOM?.();
  });
  host.querySelector("#btn-rt-quick")?.addEventListener("click", () => {
    state.modal = { kind: "bot", botId: ent.id };
    renderModalHost();
  });
  host.querySelector("#btn-open-mem")?.addEventListener("click", () => {
    openDrawerFor({ tab: "memories" });
    renderHeaderDOM(ctx);
  });
  host.querySelector("#btn-topic-div")?.addEventListener("click", (ev) => {
    void withButtonBusy(ev.currentTarget, "开启中…", async () => {
      const res = await callTool(
        app,
        "app_msg_action",
        { action: "insert_divider", threadId: ent.id },
        { actionLabel: "开启新话题", showToast }
      );
      if (!res.ok) return;
      state.forceFullPoll = true;
      await selectThread(ent.id, false, true);
      showToast("🌿 已开启新话题起点（历史可查阅，上下文已重置）");
    });
  });
  host.querySelector("#btn-tog-drawer")?.addEventListener("click", () => {
    if (state.drawerOpen) {
      state.drawerOpen = false;
      ctx.renderDrawerDOM();
    } else {
      openDrawerFor({ tab: topicMode ? "board" : "records" });
    }
    renderHeaderDOM(ctx);
  });
}

export function renderPipeRailDOM(ctx) {
  const { app, state, refreshBootstrap, schedulePoll } = ctx;
  const host = document.getElementById("gb-pipe-host");
  const ent = getActiveEntity(state);
  if (!host || !ent) return;
  if (!state.activeIsGroup || (ent.mode !== "pipeline" && ent.mode !== "arena")) {
    host.innerHTML = "";
    return;
  }
  const isArenaMode = ent.mode === "arena";
  const steps = state.activeJob?.pipelineSteps?.length
    ? state.activeJob.pipelineSteps
    : (ent.memberIds || []).map((id, i) => {
        const b = botById(state, id) || {};
        return {
          step: i + 1,
          botId: id,
          botName: b.name || "成员",
          avatarId: b.avatarId,
          color: b.color,
          status: "pending",
        };
      });
  const pauseSet = new Set(ent.pauseAfterBotIds || []);
  const paused = !isArenaMode && state.activeJob?.status === "paused_approval" ? state.activeJob.pausedState : null;

  host.innerHTML = `<div class="gb-pipe-rail"><div class="gb-pipe-track">
    ${steps
      .map((st, idx) => {
        const isLast = idx === steps.length - 1;
        const hasBp = pauseSet.has(st.botId);
        return `<div class="gb-pipe-step ${st.status}">
          ${renderAvatarHtml({ avatarId: st.avatarId, color: st.color, id: st.botId }, 24, st.status === "running")}
          <div style="min-width:0;flex:1;">
            <div style="font-weight:700;font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${st.status === "done" ? "✓" : st.status === "running" ? (isArenaMode ? "🔥" : "●") : st.status === "paused" ? "✋" : "○"} ${st.step}. ${escapeHtml(st.botName)}</div>
          </div>
          ${!isArenaMode && !isLast ? `<button type="button" class="gb-mini-btn" style="padding:1px 5px;font-size:10px;opacity:${hasBp ? 1 : 0.4};${hasBp ? "border-color:var(--accent);color:var(--accent);" : ""}" data-pipe-bp="${escapeHtml(st.botId)}" title="点击设置/取消：本棒结束后暂停待我拍板">${hasBp ? "✋断点" : "⏸"}</button>` : ""}
        </div>`;
      })
      .join("")}
  </div></div>
  ${
    paused
      ? `<div class="gb-pipe-pause">
          <div style="font-weight:700;font-size:12.5px;">✋ 「${escapeHtml(paused.pausedAfterBotName)}」已交出方案，等待你拍板后再交给「${escapeHtml(paused.nextBotName)}」</div>
          <div style="display:flex;gap:7px;flex-wrap:wrap;">
            <input id="inp-pipe-fb" class="gb-input" style="flex:1;min-width:0;padding:5px 9px;font-size:12px;" placeholder="可选：附一句指示给下一棒（留空则直接通过）…" />
            <button type="button" id="btn-pipe-go" class="gb-btn gb-btn-primary">✅ 通过并继续</button>
            <button type="button" id="btn-pipe-stop" class="gb-btn">🛑 在此结束</button>
          </div>
        </div>`
      : ""
  }`;

  host.querySelectorAll("[data-pipe-bp]").forEach((b) =>
    b.addEventListener("click", () =>
      void withButtonBusy(b, "…", async () => {
        const res = await callTool(
          app,
          "app_manage_group",
          { action: "toggle_pause_node", groupId: ent.id, botId: b.dataset.pipeBp },
          { actionLabel: "切换流水线断点", showToast }
        );
        if (!res.ok) return;
        await refreshBootstrap();
        renderPipeRailDOM(ctx);
        showToast("已切换流水线拍板断点");
      })
    )
  );
  host.querySelector("#btn-pipe-go")?.addEventListener("click", (ev) =>
    void withButtonBusy(ev.currentTarget, "继续中…", async () => {
      const fb = host.querySelector("#inp-pipe-fb")?.value.trim() || "";
      const res = await callTool(
        app,
        "app_pipeline_control",
        { groupId: ent.id, action: "approve", feedbackText: fb },
        { actionLabel: "继续流水线", showToast }
      );
      if (!res.ok) return;
      if (state.activeJob) {
        state.activeJob.status = "running";
        state.activeJob.pausedState = null;
      }
      renderPipeRailDOM(ctx);
      renderMessagesDOM(ctx);
      schedulePoll?.();
      showToast("✅ 已通过并交给下一棒处理");
    })
  );
  host.querySelector("#btn-pipe-stop")?.addEventListener("click", (ev) =>
    void withButtonBusy(ev.currentTarget, "结束中…", async () => {
      const res = await callTool(
        app,
        "app_pipeline_control",
        { groupId: ent.id, action: "cancel" },
        { actionLabel: "结束流水线", showToast }
      );
      if (!res.ok) return;
      state.activeJob = null;
      renderPipeRailDOM(ctx);
      renderMessagesDOM(ctx);
      showToast("已在当前节点结束本轮流水线");
    })
  );
}

export async function loadOlderMessages(ctx) {
  const { app, state } = ctx;
  if (state.loadingOlderMessages || !state.threadHasMore || !state.activeThreadId) return false;
  const oldestMsg = (state.messages || [])[0];
  if (!oldestMsg?.id) return false;

  const tid = state.activeThreadId;
  const msgBox = document.getElementById("gb-messages");
  const prevDistFromBottom = msgBox ? Math.max(0, msgBox.scrollHeight - msgBox.scrollTop) : null;

  state.loadingOlderMessages = true;
  renderMessagesDOM(ctx);

  try {
    const res = await callTool(
      app,
      "app_get_thread",
      { threadId: tid, beforeId: oldestMsg.id, limit: 80, markRead: false },
      { actionLabel: "加载更早消息", showToast }
    );
    if (state.activeThreadId !== tid) return false;
    if (!res.ok) return false;

    const d = res.data || {};
    const older = Array.isArray(d.messages) ? d.messages : [];
    state.messages = mergeMessagesById(older, state.messages || []);
    state.threadHasMore = Boolean(d.hasMore);
    if (typeof d.totalCount === "number") state.threadTotalCount = d.totalCount;
    setCachedThreadSnapshot(state, tid, {
      messages: state.messages,
      hasMore: state.threadHasMore,
      totalCount: state.threadTotalCount,
      activeJob: state.activeJob,
    });
    return true;
  } finally {
    if (state.activeThreadId === tid) {
      state.loadingOlderMessages = false;
      renderMessagesDOM(ctx);
      const latestBox = document.getElementById("gb-messages");
      if (latestBox && prevDistFromBottom !== null) {
        latestBox.scrollTop = Math.max(0, latestBox.scrollHeight - prevDistFromBottom);
      }
    }
  }
}

export function renderMessagesDOM(ctx) {
  const { app, state, renderModalHost, refreshBootstrap, refreshDrawerIndex, openDrawerFor, openCanvasDoc, sendText, schedulePoll } = ctx;
  const inner = document.getElementById("gb-messages-inner");
  const ent = getActiveEntity(state);
  if (!inner || !ent) return;

  if (state.viewLoading?.chat && !(state.messages || []).length) {
    inner.dataset.renderedThread = "";
    inner.dataset.committedSig = "";
    inner.innerHTML = renderViewFeedback({ loading: true, loadingText: "正在加载对话记录…" });
    return;
  }

  if (state.viewErrors?.chat && !(state.messages || []).length) {
    inner.dataset.renderedThread = "";
    inner.dataset.committedSig = "";
    inner.innerHTML = renderViewFeedback({
      error: state.viewErrors.chat,
      errorTitle: "加载对话失败",
      retryId: "btn-chat-retry",
    });
    inner.querySelector("#btn-chat-retry")?.addEventListener("click", () => {
      ctx.selectThread(state.activeThreadId, state.activeIsGroup, true);
    });
    return;
  }

  const committedSig = buildCommittedSig(state);
  const sameThread = inner.dataset.renderedThread === String(state.activeThreadId || "");
  const sameCommitted = sameThread && inner.dataset.committedSig === committedSig;

  const showSendingPlaceholder = Boolean(
    !state.activeJob && state.chatSending && state.chatSendingThreadId === state.activeThreadId
  );

  // 局部流式气泡增量 DOM 更新：不销毁历史消息节点，也不重建流式气泡容器本身
  if (sameCommitted) {
    const existingSending = inner.querySelector("[data-sending-bubble]");
    if (!showSendingPlaceholder && existingSending) existingSending.remove();

    const existingStream = inner.querySelector("[data-streaming-bubble]");
    if (!state.activeJob) {
      if (existingStream) {
        existingStream.remove();
        stopStreamElapsedTicker();
      }
      if (showSendingPlaceholder && !existingSending) {
        const sDiv = document.createElement("div");
        sDiv.className = "gb-msg bot";
        sDiv.style.marginTop = "12px";
        sDiv.setAttribute("data-sending-bubble", "1");
        sDiv.innerHTML = `<div class="gb-avatar-slot">${renderAvatarHtml(ent, 30, true)}</div>
          <div class="gb-msg-content">
            <div class="gb-msg-meta">
              <strong style="color:var(--fg-0);">${escapeHtml(ent.name)}</strong>
              <span class="gb-row-inline" style="gap:5px;color:var(--accent);"><span class="gb-spinner" aria-hidden="true"></span><span>正在提交并连接伙伴…</span></span>
            </div>
            <div class="gb-shimmer"></div>
          </div>`;
        inner.appendChild(sDiv);
      }
      return;
    }
    if (existingStream) {
      updateStreamingBubbleDOM(existingStream, state.activeJob, ent, ctx);
      return;
    }
    const streamDiv = document.createElement("div");
    streamDiv.className = "gb-msg bot";
    streamDiv.style.marginTop = "12px";
    streamDiv.setAttribute("data-streaming-bubble", "1");
    streamDiv.dataset.lastStreamText = String(state.activeJob.streamText || "");
    streamDiv.dataset.startedAt = String(state.activeJob.startedAt || state.activeJob.createdAt || Date.now());
    streamDiv.innerHTML = buildStreamingInnerHtml(state.activeJob, ent, state);
    inner.appendChild(streamDiv);
    bindStopButton(streamDiv, ctx);
    bindLinksAndImages(streamDiv, app, state);
    ensureStreamElapsedTicker();
    return;
  }

  let prevDate = "";
  let prevSpeakerKey = "";
  let prevTs = 0;

  const msgs = state.messages || [];
  const htmlParts = msgs.length
    ? msgs.map((m, i) => {
        if (m.kind === "topic_divider") {
          prevSpeakerKey = "";
          return `<div class="gb-topic-divider" data-msg-id="${escapeHtml(m.id || `div-${i}`)}"><span>🌿 ${escapeHtml(m.text)}</span></div>`;
        }
        const isUser = m.sender === "user";
        const dKey = fmtDateKey(m.ts, state);
        const showDate = dKey && dKey !== prevDate;
        if (dKey) prevDate = dKey;

        const spKey = isUser ? "__user__" : `${m.botId || ""}:${m.senderName || ""}:${m.badge || ""}`;
        const grouped = !showDate && spKey === prevSpeakerKey && m.ts - prevTs < 300_000;
        prevSpeakerKey = spKey;
        prevTs = m.ts || 0;

        const sBot = m.botId ? botById(state, m.botId) : !state.activeIsGroup ? ent : null;
        const cards = Array.isArray(m.cards) ? m.cards : [];
        const memPills = Array.isArray(m.learnedMemories) ? m.learnedMemories : [];
        const botPendingList = Array.isArray(sBot?.pendingMemories) ? sBot.pendingMemories : [];
        const activePmIds = new Set(botPendingList.map((pm) => (typeof pm === "object" && pm ? pm.id : pm)));
        const activePmTexts = new Set(botPendingList.map((pm) => (typeof pm === "object" && pm ? pm.text : pm)));
        const pendingMemPills = (Array.isArray(m.pendingMemories) ? m.pendingMemories : []).filter((pm) => {
          const pid = typeof pm === "object" && pm ? pm.id : pm;
          const ptxt = typeof pm === "object" && pm ? pm.text : pm;
          return activePmIds.has(pid) || activePmTexts.has(ptxt);
        });
        const targetPmBotId = m.botId || sBot?.id || (!state.activeIsGroup ? ent.id : "");
        const msgAtts = Array.isArray(m.attachments) ? m.attachments : [];
        const isMag = Boolean(m.magazine) && !state.expandedMagIds?.has(m.id);
        const isTopicBot = isTopicEntity(sBot || ent, state);
        const isComparing = state.altComparingIds?.has(m.id);
        const isBlindPkRunning = state.blindPkRunningIds?.has(m.id);
        const pk = m.blindPk && typeof m.blindPk === "object" ? m.blindPk : null;
        const isBlindVoting = Boolean(pk && pk.status === "voting");

        const attHtml = msgAtts.length
          ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:4px;">${msgAtts
              .map((a) => {
                const safeAttUrl = sanitizeImageSrc(a.previewDataUrl);
                return safeAttUrl
                  ? `<span class="gb-att-chip"><img src="${escapeHtml(safeAttUrl)}" alt="${escapeHtml(a.name)}" />${escapeHtml(a.name)}</span>`
                  : `<span class="gb-att-chip">${icon(a.kind === "url" ? "link" : "paperclip", 12)}<span>${escapeHtml(a.name)}</span></span>`;
              })
              .join("")}</div>`
          : "";

        let contentBox = "";
        if (isMag) {
          const mg = m.magazine;
          contentBox = `<div class="gb-mag-card">
            <div class="gb-mag-tag gb-row-inline">${icon("newspaper", 13)}<span>长文折叠摘要卡 · ${mg.charCount} 字</span></div>
            <div class="gb-mag-title">${escapeHtml(mg.title)}</div>
            ${mg.bullets?.length ? `<ul class="gb-mag-list">${mg.bullets.map((b) => `<li>${escapeHtml(b)}</li>`).join("")}</ul>` : ""}
            <div style="display:flex;gap:7px;flex-wrap:wrap;">
              <button type="button" class="gb-btn gb-btn-primary" data-mag-read="${i}">${icon("bookOpen", 14)}<span>在右侧打开全文</span>${icon("arrowRight", 13)}</button>
              <button type="button" class="gb-btn" data-mag-exp="${escapeHtml(m.id)}">在对话内展开</button>
            </div>
          </div>`;
        } else {
          const renderedHtml = renderMdCached(
            `msg:${m.id || i}`,
            m.text || "",
            globalThis.window,
            { loadedRemoteUrls: state.loadedRemoteImages }
          );
          contentBox = `<div class="gb-bubble ${m.isDeliverable ? "deliverable" : ""}">${attHtml}${renderedHtml}</div>`;
        }

        const altHtml = isComparing
          ? `<div class="gb-alt-compare" style="font-size:12px;color:var(--accent);">正在用另一模型池平行重答对比中…</div>`
          : m.altReply
          ? `<div class="gb-alt-compare">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap;">
                <span class="gb-badge-sm" style="color:var(--accent);">${icon("brain", 12)}<span>对比版（${escapeHtml(m.altReply.modelId)}）</span></span>
                <button type="button" class="gb-mini-btn" style="color:#10B981;font-weight:700;" data-adopt-alt="${i}">${icon("check", 12)}<span>采纳此版替换</span></button>
              </div>
              <div class="gb-bubble" style="max-width:none;background:var(--bg-2);">${renderMdCached(
                `alt:${m.id || i}:${m.altReply.modelId || ""}`,
                m.altReply.text || "",
                globalThis.window,
                { loadedRemoteUrls: state.loadedRemoteImages }
              )}</div>
            </div>`
          : "";

        const craftFbHtml =
          !isUser && isTopicBot
            ? `<div style="display:flex;gap:5px;align-items:center;margin-top:2px;">
                <button type="button" class="gb-mini-btn" data-craft-fb="${i}" data-fb="positive" style="${m.craftFeedback === "positive" ? "border-color:#10B981;color:#10B981;" : ""}">${icon("thumbsUp", 13)}<span>对胃口</span></button>
                <button type="button" class="gb-mini-btn" data-craft-fb="${i}" data-fb="negative" style="${m.craftFeedback === "negative" ? "border-color:#EF4444;color:#EF4444;" : ""}">${icon("thumbsDown", 13)}<span>跳过此类</span></button>
              </div>`
            : "";

        const widgetHtml = m.widget?.options?.length
          ? `<div class="gb-widget-box">${m.widget.options.map((o) => `<button type="button" class="gb-widget-opt" data-wval="${escapeHtml(o.value)}">${escapeHtml(o.label)}</button>`).join("")}</div>`
          : "";

        const blindPkHtml = (() => {
          if (isBlindPkRunning) {
            return `<div class="gb-alt-compare" style="font-size:12px;color:var(--accent);">🎲 正在召唤另一模型池的神秘挑战者匿名同台作答，准备开启盲盒擂台…</div>`;
          }
          if (!pk) return "";
          const slotOrder = Array.isArray(pk.slotOrder) && pk.slotOrder.length === 2 ? pk.slotOrder : ["orig", "alt"];
          const textA = slotOrder[0] === "alt" ? pk.altText || "" : m.text || "";
          const textB = slotOrder[1] === "alt" ? pk.altText || "" : m.text || "";
          const modelA = slotOrder[0] === "alt" ? pk.altModelId || "挑战模型" : pk.origModelId || m.modelUsed || "当前模型";
          const modelB = slotOrder[1] === "alt" ? pk.altModelId || "挑战模型" : pk.origModelId || m.modelUsed || "当前模型";

          if (isBlindVoting) {
            return `<div class="gb-alt-compare" data-blind-pk-box="${escapeHtml(m.id || "")}" style="border-color:var(--accent);background:var(--bg-1);display:flex;flex-direction:column;gap:10px;">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                <span class="gb-badge-sm" style="color:var(--accent);font-weight:800;">🎲 双模型匿名盲盒擂台 · 盲选谁更对胃口再揭晓真身</span>
                <span style="font-size:11px;color:var(--fg-3);">左右顺序已随机打乱，消除先入为主偏见</span>
              </div>
              <div class="gb-form-2col" style="align-items:stretch;gap:10px;">
                <div style="padding:10px 12px;border-radius:11px;background:var(--bg-2);border:1px solid var(--bd);display:flex;flex-direction:column;gap:8px;">
                  <div style="font-weight:800;font-size:12px;color:var(--accent);">🅰️ 神秘选手甲</div>
                  <div class="gb-bubble" style="max-width:none;padding:0;border:none;background:transparent;">${renderMdCached(
                    `pkA:${m.id || i}:${textA.length}`,
                    textA,
                    globalThis.window,
                    { loadedRemoteUrls: state.loadedRemoteImages }
                  )}</div>
                </div>
                <div style="padding:10px 12px;border-radius:11px;background:var(--bg-2);border:1px solid var(--bd);display:flex;flex-direction:column;gap:8px;">
                  <div style="font-weight:800;font-size:12px;color:#8B5CF6;">🅱️ 神秘选手乙</div>
                  <div class="gb-bubble" style="max-width:none;padding:0;border:none;background:transparent;">${renderMdCached(
                    `pkB:${m.id || i}:${textB.length}`,
                    textB,
                    globalThis.window,
                    { loadedRemoteUrls: state.loadedRemoteImages }
                  )}</div>
                </div>
              </div>
              <div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap;padding-top:4px;">
                <button type="button" class="gb-btn gb-btn-primary" data-blind-vote="${i}" data-vote="A">🏆 投给选手甲</button>
                <button type="button" class="gb-btn" data-blind-vote="${i}" data-vote="tie">🤝 旗鼓相当</button>
                <button type="button" class="gb-btn gb-btn-primary" style="background:#8B5CF6;border-color:#8B5CF6;" data-blind-vote="${i}" data-vote="B">🏆 投给选手乙</button>
              </div>
            </div>`;
          }

          const pkStats = state.blindPkStats || state.studio?.modelRouting?.blindPkStats || null;
          const statsNote =
            pkStats && pkStats.totalBattles > 0
              ? `你的盲测口味累计（${pkStats.totalBattles} 场）：Claude 胜 ${pkStats.winsByPool?.claude || 0} · Gemini 胜 ${pkStats.winsByPool?.gemini || 0} · 平局 ${pkStats.tieCount || 0}`
              : "";
          return `<div class="gb-alt-compare" data-blind-pk-revealed="${escapeHtml(m.id || "")}" style="display:flex;flex-direction:column;gap:8px;">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
              <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
                <span class="gb-badge-sm" style="color:#10B981;font-weight:700;">🎉 盲盒已揭晓</span>
                <span class="gb-badge-sm" style="${pk.voted === "A" ? "border-color:var(--accent);color:var(--accent);font-weight:700;" : ""}">🅰️ 甲 = ${escapeHtml(modelA)}${pk.voted === "A" ? " 🏆胜" : ""}</span>
                <span class="gb-badge-sm" style="${pk.voted === "B" ? "border-color:#8B5CF6;color:#8B5CF6;font-weight:700;" : ""}">🅱️ 乙 = ${escapeHtml(modelB)}${pk.voted === "B" ? " 🏆胜" : ""}</span>
                ${pk.voted === "tie" ? `<span class="gb-badge-sm">🤝 平局</span>` : ""}
              </div>
              ${
                !pk.adoptedAlt && pk.altText
                  ? `<button type="button" class="gb-mini-btn" style="color:#10B981;font-weight:700;" data-adopt-blind="${i}">${icon("check", 12)}<span>采纳挑战版 (${escapeHtml(pk.altModelId || "")}) 替换正文</span></button>`
                  : ""
              }
            </div>
            ${statsNote ? `<div style="font-size:11.5px;color:var(--fg-2);">📊 ${escapeHtml(statsNote)}</div>` : ""}
            ${
              !pk.adoptedAlt && pk.altText
                ? `<details style="font-size:12px;color:var(--fg-2);">
                    <summary style="cursor:pointer;font-weight:600;">展开查看挑战模型（${escapeHtml(pk.altModelId || "")}）完整作答</summary>
                    <div class="gb-bubble" style="max-width:none;margin-top:6px;background:var(--bg-2);">${renderMdCached(
                      `pkAltRev:${m.id || i}:${pk.altModelId || ""}`,
                      pk.altText,
                      globalThis.window,
                      { loadedRemoteUrls: state.loadedRemoteImages }
                    )}</div>
                  </details>`
                : ""
            }
          </div>`;
        })();

        return `
          ${showDate ? `<div class="gb-date-sep"><span>${escapeHtml(dKey)}</span></div>` : ""}
          <div class="gb-msg ${isUser ? "user" : "bot"} ${grouped ? "grouped" : ""} ${m.optimistic ? "optimistic" : ""}" data-msg-id="${escapeHtml(m.id || `m-${i}`)}">
            ${!isUser ? `<div class="gb-avatar-slot">${grouped ? "" : renderAvatarHtml(sBot || { avatarId: "topic", color: "#10B981" }, 30)}</div>` : ""}
            <div class="gb-msg-content">
              ${
                grouped
                  ? ""
                  : `<div class="gb-msg-meta">
                      <strong style="color:var(--fg-0);">${escapeHtml(isUser ? state.studio?.userProfile?.nickname || "你" : m.senderName || ent.name)}</strong>
                      ${m.badge ? `<span class="gb-badge-sm">${escapeHtml(m.badge)}</span>` : ""}
                      ${!isBlindVoting && m.autoSwitchedFrom ? `<span class="gb-badge-sm" title="由于主池配额低于阈值自动平移">${icon("zap", 11)}<span>自动兜底至 ${escapeHtml(m.modelUsed)}</span></span>` : ""}
                      <span>${fmtHM(m.ts, state)}</span>
                    </div>`
              }
              <div style="position:relative;">
                <div class="gb-hover-bar gb-msg-actions" role="toolbar" aria-label="消息操作">
                  <button type="button" class="gb-hbar-btn gb-row-inline" style="gap:4px;" data-act-fwd="${i}">${icon("arrowRight", 11)}<span>转发</span></button>
                  <button type="button" class="gb-hbar-btn gb-row-inline" style="gap:4px;" data-act-pin="${i}">${icon("pin", 11)}<span>看板</span></button>
                  ${!isUser ? `<button type="button" class="gb-hbar-btn gb-row-inline" style="gap:4px;" data-act-cvs="${i}">${icon("fileText", 11)}<span>画布</span></button>` : ""}
                  ${!isUser ? `<button type="button" class="gb-hbar-btn gb-row-inline" style="gap:4px;" data-act-alt="${i}" ${isComparing ? "disabled" : ""}>${icon("brain", 11)}<span>${isComparing ? "对比中…" : "对比"}</span></button>` : ""}
                  ${!isUser ? `<button type="button" class="gb-hbar-btn gb-row-inline" style="gap:4px;color:var(--accent);" data-act-blind="${i}" ${isBlindPkRunning ? "disabled" : ""}>${icon("sparkles", 11)}<span>${isBlindPkRunning ? "召唤中…" : "盲盒PK"}</span></button>` : ""}
                  ${!isUser ? `<button type="button" class="gb-hbar-btn gb-row-inline" style="gap:4px;" data-act-art="${i}">${icon("star", 11)}<span>存成品</span></button>` : ""}
                  <button type="button" class="gb-hbar-btn gb-row-inline" style="gap:4px;" data-act-copy="${i}">${icon("copy", 11)}<span>复制</span></button>
                  ${i >= msgs.length - 2 ? `<button type="button" class="gb-hbar-btn gb-row-inline" style="gap:4px;" data-act-regen="${i}">${icon("refresh", 11)}<span>重说</span></button>` : ""}
                </div>
                ${isBlindVoting ? "" : contentBox}
              </div>
              ${blindPkHtml}
              ${altHtml}
              ${craftFbHtml}
              ${m.isDeliverable ? `<div><button type="button" class="gb-btn gb-btn-primary" data-act-art="${i}">${icon("check", 14)}<span>一键采纳存入成品库</span></button></div>` : ""}
              ${widgetHtml}
              ${(() => {
                const safeScreenUrl = sanitizeImageSrc(m.screenPreview);
                return safeScreenUrl ? `<div class="gb-screen-card"><img src="${escapeHtml(safeScreenUrl)}" alt="实时画面" /></div>` : "";
              })()}
              ${cards.map((c) => `<button type="button" class="gb-card-pill" data-open-doc="${escapeHtml(c.relPath)}">${escapeHtml(c.label)}</button>`).join("")}
              ${memPills.map((mp) => `<div class="gb-row-inline" style="font-size:11px;color:var(--accent);">${icon("brain", 12)}<span>已自动记住：${escapeHtml(mp)}</span></div>`).join("")}
              ${pendingMemPills
                .map((pm) => {
                  const pid = typeof pm === "object" && pm ? pm.id || "" : "";
                  const ptxt = typeof pm === "object" && pm ? pm.text || "" : String(pm || "");
                  return `<div class="gb-pending-mem">
                    <span class="gb-row-inline" style="gap:4px;">${icon("brain", 12)}<span>待确认记忆（含外部资料）：${escapeHtml(ptxt)}</span></span>
                    <span style="display:inline-flex;gap:4px;flex-shrink:0;">
                      <button type="button" class="gb-mini-btn" data-msg-pm-act="approve_memory" data-msg-pm-bot="${escapeHtml(targetPmBotId)}" data-msg-pm-id="${escapeHtml(pid)}" data-msg-pm-text="${escapeHtml(ptxt)}" style="color:#10B981;">✓ 确认记住</button>
                      <button type="button" class="gb-mini-btn" data-msg-pm-act="reject_memory" data-msg-pm-bot="${escapeHtml(targetPmBotId)}" data-msg-pm-id="${escapeHtml(pid)}" data-msg-pm-text="${escapeHtml(ptxt)}">× 忽略</button>
                    </span>
                  </div>`;
                })
                .join("")}
              ${(Array.isArray(m.pendingDecisions) ? m.pendingDecisions : [])
                .map((pd) => {
                  if (!pd || typeof pd !== "object") return "";
                  const decKindLabels = { decision: "决策", prediction: "预测", commitment: "承诺" };
                  const kBadge = decKindLabels[pd.kind] || "决策";
                  const did = pd.id || "";
                  if (pd.status === "confirmed") {
                    return `<div class="gb-decision-card confirmed" data-dec-card="${escapeHtml(did)}">
                      <div class="gb-decision-head">
                        <span class="gb-badge-sm" style="color:#10B981;border-color:rgba(16,185,129,0.4);">✅ 已记入复盘账本 · ${escapeHtml(kBadge)}</span>
                        <span style="font-size:11.5px;color:var(--fg-3);">置信 ${escapeHtml(String(pd.confidencePct ?? 70))}% · 复盘 ${escapeHtml(pd.reviewAt || "")}</span>
                      </div>
                      <div style="font-weight:600;font-size:13px;">${escapeHtml(pd.title || "")}</div>
                      ${pd.relPath ? `<div><button type="button" class="gb-mini-btn" data-open-doc="${escapeHtml(pd.relPath)}">${icon("fileText", 12)}<span>查看账本原件</span></button></div>` : ""}
                    </div>`;
                  }
                  if (pd.status === "dismissed") {
                    return `<div class="gb-decision-card dismissed" data-dec-card="${escapeHtml(did)}">
                      <span style="font-size:11.5px;color:var(--fg-3);">已忽略${escapeHtml(kBadge)}识别：${escapeHtml(pd.title || "")}</span>
                    </div>`;
                  }
                  return `<div class="gb-decision-card" data-dec-card="${escapeHtml(did)}">
                    <div class="gb-decision-head">
                      <span class="gb-badge-sm" style="color:var(--accent);border-color:color-mix(in srgb,var(--accent) 45%,transparent);">${icon("compass", 11)}<span>识别到${escapeHtml(kBadge)} · 待确认</span></span>
                    </div>
                    <div style="font-weight:700;font-size:13px;line-height:1.45;">${escapeHtml(pd.title || "")}</div>
                    ${pd.rationale ? `<div style="font-size:12px;color:var(--fg-2);line-height:1.5;">${escapeHtml(pd.rationale)}</div>` : ""}
                    <div class="gb-decision-controls">
                      <label class="gb-decision-field">
                        <span>置信度</span>
                        <input type="number" min="0" max="100" class="gb-input gb-dec-mini-in" data-dec-conf="${escapeHtml(did)}" value="${escapeHtml(String(pd.confidencePct ?? 70))}" aria-label="调整置信度百分比" />%
                      </label>
                      <label class="gb-decision-field">
                        <span>拟定复盘日</span>
                        <input type="date" class="gb-input gb-dec-mini-in" data-dec-date="${escapeHtml(did)}" value="${escapeHtml(pd.reviewAt || "")}" aria-label="调整复盘日期" />
                      </label>
                    </div>
                    <div style="display:flex;gap:7px;flex-wrap:wrap;align-items:center;">
                      <button type="button" class="gb-btn gb-btn-primary" data-dec-confirm="${escapeHtml(did)}" data-dec-msg="${escapeHtml(m.id || "")}">✅ 确认记入复盘账本</button>
                      <button type="button" class="gb-mini-btn" data-dec-dismiss="${escapeHtml(did)}" data-dec-msg="${escapeHtml(m.id || "")}">忽略</button>
                    </div>
                  </div>`;
                })
                .join("")}
            </div>
          </div>
        `;
      })
    : [
        renderViewFeedback({
          empty: true,
          emptyTitle: `开始和「${ent.name}」聊聊`,
          emptyDesc: ent.tagline || "直接在下方输入框发消息，或使用快捷胶囊开始。",
        }),
      ];

  if (state.threadHasMore && msgs.length) {
    htmlParts.unshift(`
      <div style="display:flex;justify-content:center;padding:4px 0 12px;">
        <button type="button" id="btn-load-older" class="gb-btn" ${state.loadingOlderMessages ? "disabled" : ""}>
          ${icon("clock", 13)}<span>${state.loadingOlderMessages ? "正在加载更早消息…" : "⬆️ 加载更早消息"}</span>
        </button>
      </div>
    `);
  }

  if (state.activeJob) {
    const j = state.activeJob;
    const startedAt = Number(j.startedAt || j.createdAt || Date.now());
    htmlParts.push(`
      <div class="gb-msg bot" style="margin-top:12px;" data-streaming-bubble="1" data-started-at="${startedAt}" data-last-stream-text="${escapeHtml(j.streamText || "")}">
        ${buildStreamingInnerHtml(j, ent, state)}
      </div>
    `);
  } else if (showSendingPlaceholder) {
    htmlParts.push(`
      <div class="gb-msg bot" style="margin-top:12px;" data-sending-bubble="1">
        <div class="gb-avatar-slot">${renderAvatarHtml(ent, 30, true)}</div>
        <div class="gb-msg-content">
          <div class="gb-msg-meta">
            <strong style="color:var(--fg-0);">${escapeHtml(ent.name)}</strong>
            <span class="gb-row-inline" style="gap:5px;color:var(--accent);"><span class="gb-spinner" aria-hidden="true"></span><span>正在提交并连接伙伴…</span></span>
          </div>
          <div class="gb-shimmer"></div>
        </div>
      </div>
    `);
  }

  inner.innerHTML = htmlParts.join("");
  inner.dataset.renderedThread = String(state.activeThreadId || "");
  inner.dataset.committedSig = committedSig;
  if (state.activeJob) ensureStreamElapsedTicker();
  else stopStreamElapsedTicker();

  inner.querySelector("#btn-load-older")?.addEventListener("click", () => {
    void loadOlderMessages(ctx);
  });
  bindStopButton(inner.querySelector("[data-streaming-bubble]"), ctx);
  inner.querySelectorAll("[data-mag-read]").forEach((b) =>
    b.addEventListener("click", () => {
      const m = msgs[Number(b.dataset.magRead)];
      if (m) openDrawerFor({ rawOverride: m.text });
    })
  );
  inner.querySelectorAll("[data-mag-exp]").forEach((b) =>
    b.addEventListener("click", () => {
      state.expandedMagIds.add(b.dataset.magExp);
      renderMessagesDOM(ctx);
    })
  );
  inner.querySelectorAll("[data-wval]").forEach((b) =>
    b.addEventListener("click", () => void withButtonBusy(b, "发送中…", () => sendText(b.dataset.wval)))
  );
  inner.querySelectorAll("[data-open-doc]").forEach((b) =>
    b.addEventListener("click", () => openDrawerFor({ relPath: b.dataset.openDoc }))
  );
  inner.querySelectorAll("[data-act-copy]").forEach((b) =>
    b.addEventListener("click", async () => {
      const m = msgs[Number(b.dataset.actCopy)];
      if (!m) return;
      try {
        await navigator.clipboard?.writeText(m.text);
        showToast("已复制文本");
      } catch {
        showToast("⚠️ 剪贴板写入失败");
      }
    })
  );
  inner.querySelectorAll("[data-act-pin]").forEach((b) =>
    b.addEventListener("click", () =>
      void withButtonBusy(b, "存入中…", async () => {
        const m = msgs[Number(b.dataset.actPin)];
        if (!m) return;
        const res = await callTool(
          app,
          "app_msg_action",
          {
            action: "pin_topic",
            title: m.text.split(/\n+/)[0].replace(/[#*>]/g, "").slice(0, 44),
            text: m.text,
          },
          { actionLabel: "存入看板", showToast }
        );
        if (!res.ok) return;
        await Promise.all([refreshDrawerIndex(), refreshBootstrap()]);
        showToast("📌 已存入看板！");
      })
    )
  );
  inner.querySelectorAll("[data-act-art]").forEach((b) =>
    b.addEventListener("click", () =>
      void withButtonBusy(b, "保存中…", async () => {
        const m = msgs[Number(b.dataset.actArt)];
        if (!m) return;
        const res = await callTool(
          app,
          "app_msg_action",
          {
            action: "save_artifact",
            threadId: state.activeThreadId,
            sourceRoleId: m.botId || "",
            sourceRoleName: m.senderName || ent.name,
            text: m.text,
          },
          { actionLabel: "存成品", showToast }
        );
        if (!res.ok) return;
        await Promise.all([refreshDrawerIndex(), refreshBootstrap()]);
        if (state.drawerOpen) openDrawerFor({ tab: "artifacts" });
        showToast("⭐ 已采纳存入「成品库」！");
      })
    )
  );
  inner.querySelectorAll("[data-act-fwd]").forEach((b) =>
    b.addEventListener("click", () => {
      const m = msgs[Number(b.dataset.actFwd)];
      if (m) {
        state.modal = { kind: "forward", text: m.text };
        renderModalHost();
      }
    })
  );
  inner.querySelectorAll("[data-act-cvs]").forEach((b) =>
    b.addEventListener("click", () => {
      const m = msgs[Number(b.dataset.actCvs)];
      if (m) {
        openCanvasDoc({
          sourceThreadId: state.activeThreadId,
          sourceMsgId: m.id,
          sourceRoleName: m.senderName || ent.name,
          content: m.text,
        });
      }
    })
  );
  inner.querySelectorAll("[data-act-alt]").forEach((b) =>
    b.addEventListener("click", async () => {
      const m = msgs[Number(b.dataset.actAlt)];
      if (!m || state.altComparingIds.has(m.id)) return;
      const altModelId = String(m.modelUsed || "").includes("claude")
        ? "gemini-4-neon-medium"
        : "claude-sonnet-5-5-medium";
      state.altComparingIds.add(m.id);
      renderMessagesDOM(ctx);
      try {
        const res = await callTool(
          app,
          "app_msg_action",
          { action: "alt_compare", threadId: state.activeThreadId, msgId: m.id, altModelId },
          { actionLabel: "平行模型对比", showToast }
        );
        if (res.ok && res.data?.altReply) m.altReply = res.data.altReply;
      } finally {
        state.altComparingIds.delete(m.id);
        renderMessagesDOM(ctx);
      }
    })
  );
  inner.querySelectorAll("[data-adopt-alt]").forEach((b) =>
    b.addEventListener("click", () =>
      void withButtonBusy(b, "采纳中…", async () => {
        const m = msgs[Number(b.dataset.adoptAlt)];
        if (!m?.altReply) return;
        const res = await callTool(
          app,
          "app_msg_action",
          { action: "adopt_alt", threadId: state.activeThreadId, msgId: m.id },
          { actionLabel: "采纳对比版", showToast }
        );
        if (!res.ok) return;
        if (res.data?.msg) Object.assign(m, res.data.msg);
        delete m.altReply;
        state.forceFullPoll = true;
        renderMessagesDOM(ctx);
        showToast("✅ 已采纳对比版作为正式回复");
      })
    )
  );
  inner.querySelectorAll("[data-act-blind]").forEach((b) =>
    b.addEventListener("click", async () => {
      const m = msgs[Number(b.dataset.actBlind)];
      state.blindPkRunningIds ||= new Set();
      if (!m || state.blindPkRunningIds.has(m.id)) return;
      state.blindPkRunningIds.add(m.id);
      renderMessagesDOM(ctx);
      try {
        const res = await callTool(
          app,
          "app_msg_action",
          { action: "blind_pk_start", threadId: state.activeThreadId, msgId: m.id },
          { actionLabel: "启动双模型盲盒 PK", showToast }
        );
        if (res.ok && res.data?.blindPk) {
          m.blindPk = res.data.blindPk;
          showToast("🎲 盲盒擂台已就绪！请盲选甲或乙揭晓模型真身");
        }
      } finally {
        state.blindPkRunningIds.delete(m.id);
        renderMessagesDOM(ctx);
      }
    })
  );
  inner.querySelectorAll("[data-blind-vote]").forEach((b) =>
    b.addEventListener("click", () =>
      void withButtonBusy(b, "揭晓中…", async () => {
        const m = msgs[Number(b.dataset.blindVote)];
        const vote = b.dataset.vote;
        if (!m || !vote) return;
        const res = await callTool(
          app,
          "app_msg_action",
          { action: "blind_pk_vote", threadId: state.activeThreadId, msgId: m.id, vote },
          { actionLabel: "盲盒投票揭晓", showToast }
        );
        if (!res.ok) return;
        if (res.data?.blindPk) m.blindPk = res.data.blindPk;
        if (res.data?.blindPkStats) state.blindPkStats = res.data.blindPkStats;
        renderMessagesDOM(ctx);
        const winModel = res.data?.blindPk?.winnerModelId;
        showToast(winModel ? `🎉 揭晓！你盲选胜出的是 ${winModel}` : "🤝 揭晓！本局记为旗鼓相当");
      })
    )
  );
  inner.querySelectorAll("[data-adopt-blind]").forEach((b) =>
    b.addEventListener("click", () =>
      void withButtonBusy(b, "采纳中…", async () => {
        const m = msgs[Number(b.dataset.adoptBlind)];
        if (!m?.blindPk) return;
        const res = await callTool(
          app,
          "app_msg_action",
          { action: "adopt_blind_pk", threadId: state.activeThreadId, msgId: m.id },
          { actionLabel: "采纳盲测挑战版", showToast }
        );
        if (!res.ok) return;
        if (res.data?.msg) Object.assign(m, res.data.msg);
        state.forceFullPoll = true;
        renderMessagesDOM(ctx);
        showToast("🏆 已采纳盲测挑战版作为正式回复！");
      })
    )
  );
  inner.querySelectorAll("[data-craft-fb]").forEach((b) =>
    b.addEventListener("click", () =>
      void withButtonBusy(b, "记录中…", async () => {
        const m = msgs[Number(b.dataset.craftFb)];
        if (!m) return;
        const fb = b.dataset.fb;
        const res = await callTool(
          app,
          "app_msg_action",
          {
            action: "craft_feedback",
            threadId: state.activeThreadId,
            msgId: m.id,
            sourceRoleId: m.botId || state.activeThreadId,
            feedback: fb,
            text: m.text,
          },
          { actionLabel: "记录偏好反馈", showToast }
        );
        if (!res.ok) return;
        m.craftFeedback = fb;
        state.forceFullPoll = true;
        await refreshBootstrap();
        renderMessagesDOM(ctx);
        showToast(fb === "positive" ? "👍 已沉淀喜好偏好至本角色职能记忆" : "👎 已记录避雷偏好");
      })
    )
  );
  inner.querySelectorAll("[data-act-regen]").forEach((b) =>
    b.addEventListener("click", () => {
      openConfirmDialog(state, renderModalHost, {
        title: "重新生成回复",
        message: "将移除当前末尾的 AI 回复并重新生成，原有内容将被覆写，确认继续吗？",
        confirmLabel: "确认重说",
        danger: true,
        onConfirm: async () => {
          const res = await callTool(
            app,
            "app_msg_action",
            { action: "regenerate", threadId: state.activeThreadId, isGroup: state.activeIsGroup },
            { actionLabel: "重新生成回复", showToast }
          );
          if (!res.ok) return;
          state.forceFullPoll = true;
          state.activeJob = res.data?.activeJob || { status: "running", botName: ent.name };
          renderMessagesDOM(ctx);
          scrollToBottom();
          schedulePoll?.();
        },
      });
    })
  );
  inner.querySelectorAll("[data-msg-pm-act]").forEach((b) =>
    b.addEventListener("click", () => {
      const act = b.dataset.msgPmAct;
      const bid = b.dataset.msgPmBot;
      if (!bid) return;
      void withButtonBusy(b, act === "approve_memory" ? "写入中…" : "忽略中…", async () => {
        const res = await callTool(
          app,
          "app_manage_bot",
          {
            action: act,
            botId: bid,
            memoryId: b.dataset.msgPmId || undefined,
            text: b.dataset.msgPmText || undefined,
          },
          { actionLabel: act === "approve_memory" ? "确认记忆" : "忽略记忆", showToast }
        );
        if (!res.ok) return;
        await refreshBootstrap?.();
        renderHeaderDOM(ctx);
        renderMessagesDOM(ctx);
        if (state.drawerOpen) ctx.renderDrawerDOM?.();
        showToast(act === "approve_memory" ? "✓ 已确认写入职能记忆" : "已忽略该条待确认记忆");
      });
    })
  );
  inner.querySelectorAll("[data-dec-confirm]").forEach((b) =>
    b.addEventListener("click", () => {
      const decisionId = b.dataset.decConfirm;
      const msgId = b.dataset.decMsg;
      const msg = msgs.find((x) => x && x.id === msgId);
      const pd = (msg?.pendingDecisions || []).find((d) => d && d.id === decisionId);
      if (!msg || !pd) return;
      const cardEl = b.closest("[data-dec-card]");
      const rawConf = cardEl?.querySelector("[data-dec-conf]")?.value;
      const rawDate = cardEl?.querySelector("[data-dec-date]")?.value?.trim();
      const confNum = rawConf !== undefined && rawConf !== "" ? Number(rawConf) : pd.confidencePct;
      if (!Number.isFinite(confNum) || confNum < 0 || confNum > 100) {
        return showToast("⚠️ 置信度需在 0–100 之间");
      }
      if (rawDate && !/^\d{4}-\d{2}-\d{2}$/.test(rawDate)) {
        return showToast("⚠️ 复盘日期格式需为 YYYY-MM-DD");
      }
      void withButtonBusy(b, "记入中…", async () => {
        const res = await callTool(
          app,
          "app_msg_action",
          {
            action: "confirm_decision",
            threadId: state.activeThreadId,
            msgId,
            decisionId,
            confidencePct: Math.round(confNum),
            reviewAt: rawDate || pd.reviewAt,
          },
          { actionLabel: "确认记入复盘账本", showToast }
        );
        if (!res.ok) return;
        const sc = res.data || {};
        pd.status = "confirmed";
        if (sc.record?.relPath) pd.relPath = sc.record.relPath;
        if (sc.record?.id) pd.decisionRecordId = sc.record.id;
        pd.confidencePct = sc.record?.confidencePct ?? Math.round(confNum);
        pd.reviewAt = sc.record?.reviewAt || rawDate || pd.reviewAt;
        await Promise.all([refreshBootstrap?.(), refreshDrawerIndex?.()]);
        renderMessagesDOM(ctx);
        showToast("✅ 已记入复盘账本");
      });
    })
  );
  inner.querySelectorAll("[data-dec-dismiss]").forEach((b) =>
    b.addEventListener("click", () => {
      const decisionId = b.dataset.decDismiss;
      const msgId = b.dataset.decMsg;
      const msg = msgs.find((x) => x && x.id === msgId);
      const pd = (msg?.pendingDecisions || []).find((d) => d && d.id === decisionId);
      if (!msg || !pd) return;
      void withButtonBusy(b, "处理中…", async () => {
        const res = await callTool(
          app,
          "app_msg_action",
          {
            action: "dismiss_decision",
            threadId: state.activeThreadId,
            msgId,
            decisionId,
          },
          { actionLabel: "忽略复盘卡片", showToast }
        );
        if (!res.ok) return;
        pd.status = "dismissed";
        renderMessagesDOM(ctx);
        showToast("已忽略该条识别卡片");
      });
    })
  );
  bindLinksAndImages(inner, app, state);
}
