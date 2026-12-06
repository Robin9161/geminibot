import { App, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { renderAvatarHtml } from "./avatars-data.js";
import { bindDrawerDOM, escapeHtml, openDrawer, renderDrawerInner } from "./drawer.js";
import { brandMark, icon } from "./icons.js";
import { bindModalDOM, renderModal } from "./modals.js";
import { bindRemoteImageButtons, renderMd, sanitizeHexColor, sanitizeImageSrc } from "./ui/markdown.js";
import { bindAtlasView, loadAtlasData, renderAtlasView } from "./view-atlas.js";
import { bindCalendarView, loadCalendarData, renderCalendarView } from "./view-calendar.js";
import { bindCanvasPane, renderCanvasPane } from "./view-canvas.js";
import { bindDiyView, renderDiyView } from "./view-diy.js";
import { bindTodayView, renderTodayView } from "./view-today.js";
import { getLocalNow, getLocalWeekday, getSystemTimezone, isValidTimezone } from "./lib/time.mjs";
import { APP_VERSION } from "./lib/version.mjs";

const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
const SHORTCUT_CMD = IS_MAC ? "⌘K" : "Ctrl+K";
const SHORTCUT_PRIVACY = IS_MAC ? "⌘⇧H" : "Ctrl+Shift+H";
const SHORTCUT_PASTE = IS_MAC ? "⌘V" : "Ctrl+V";

const app = new App({ name: "GeminiBot Studio", version: APP_VERSION }, {});
const ACCENT_MAP = {
  "#E87D3E": ["rgba(232,125,62,0.14)", "rgba(232,125,62,0.36)"],
  "#10B981": ["rgba(16,185,129,0.14)", "rgba(16,185,129,0.36)"],
  "#6366F1": ["rgba(99,102,241,0.15)", "rgba(99,102,241,0.36)"],
  "#EC4899": ["rgba(236,72,153,0.14)", "rgba(236,72,153,0.36)"],
};

const state = {
  bots: [],
  groups: [],
  sections: [],
  presets: [],
  industryPacks: {},
  models: [],
  studio: {},
  activeJobs: {},
  counts: { diaries: 0, dailyReports: 0, topicsTodo: 0, artifacts: 0, unreadTimeline: 0 },
  unreadTimelineCount: 0,
  feishuStatus: null,
  daemonStatus: null,
  feishuHasSecret: false,
  nasEnv: null,
  health: null,
  recoveryMode: false,
  recoveryInfo: null,
  privacyMode: false,
  pendingAtlasCount: 0,
  canvasDocs: [],
  appliedCanvasMsgIds: new Set(),
  view: "today",
  sidebarCollapsed: false,
  calMonth: getLocalNow().yearMonth,
  calFilter: "all",
  calSubView: "calendar",
  selectedCalDate: null,
  calData: null,
  calDigest: null,
  calDigestError: "",
  calDigestLoading: false,
  insightsData: null,
  insightsNarrative: "",
  insightsNarrError: "",
  insNarrLoading: false,
  atlas: null,
  atlasError: "",
  atlasShowPast: false,
  atlasShowTrash: false,
  atlasShowUnverified: false,
  atlasRevOpenMap: {},
  atlasAddMode: false,
  atlasEditId: null,
  atlasLoading: false,
  activeCanvasDoc: null,
  canvasSelection: { start: 0, end: 0, text: "" },
  canvasDiff: null,
  canvasPreview: false,
  canvasRewriting: false,
  diyTab: "appearance",
  quotaUsage: null,
  activeThreadId: null,
  activeIsGroup: false,
  messages: [],
  expandedMagIds: new Set(),
  altComparingIds: new Set(),
  activeJob: null,
  hasUnreadBelow: false,
  showArchived: false,
  drawerOpen: false,
  drawerTab: "records",
  diaryViewMode: "polished",
  drawerIndex: null,
  drawerRelPath: null,
  drawerText: "",
  drawerParsedDiary: null,
  drawerReadOnly: false,
  drawerEditing: false,
  drawerQuery: "",
  drawerSearchHits: null,
  showDoneTopics: false,
  topicMetricId: null,
  modal: null,
  drafts: {},
  pendingRefs: {},
  pendingAttachments: {},
  modelOverrides: {},
  urlBarOpen: false,
  floatPop: null,
  recording: false,
};

let pollTimer = null;
let speechRec = null;

function showToast(msg) {
  const el = document.getElementById("gb-toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("visible");
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove("visible"), 2400);
}

const botById = (id) => state.bots.find((b) => b.id === id);
const getActiveEntity = () =>
  state.activeIsGroup
    ? state.groups.find((g) => g.id === state.activeThreadId)
    : state.bots.find((b) => b.id === state.activeThreadId);

function applyStudioTheme() {
  const root = document.getElementById("app");
  if (!root) return;
  const skin = state.studio?.theme === "paper" ? "paper" : "graphite";
  root.setAttribute("data-skin", skin);
  root.classList.toggle("gb-privacy-mask", Boolean(state.privacyMode));
  const acc = sanitizeHexColor(state.studio?.accent, "#E87D3E");
  const [soft, glow] = ACCENT_MAP[acc] || ["rgba(232,125,62,0.14)", "rgba(232,125,62,0.36)"];
  root.style.setProperty("--accent", acc);
  root.style.setProperty("--accent-soft", soft);
  root.style.setProperty("--accent-glow", glow);
}

function getFrontendTz() {
  const tz = state.studio?.timezone;
  return tz && isValidTimezone(tz) ? tz : getSystemTimezone();
}

function fmtDateKey(ts) {
  if (!ts) return "";
  const { date } = getLocalNow(ts, getFrontendTz());
  return `${date} ${getLocalWeekday(date)}`;
}

function fmtHM(ts) {
  if (!ts) return "";
  return getLocalNow(ts, getFrontendTz()).hhmm;
}

function isNearBottom() {
  const box = document.getElementById("gb-messages");
  return !box || box.scrollHeight - box.scrollTop - box.clientHeight < 110;
}

function scrollToBottom() {
  requestAnimationFrame(() => {
    const box = document.getElementById("gb-messages");
    if (box) box.scrollTop = box.scrollHeight;
  });
}

function updateJumpBtn() {
  const btn = document.getElementById("gb-jump-btn");
  if (btn) btn.style.display = state.hasUnreadBelow ? "block" : "none";
}

function mountShell() {
  document.getElementById("app").innerHTML = `
    <div class="gb-layout">
      <aside class="gb-sidebar" id="gb-sidebar-host"></aside>
      <main class="gb-main" id="gb-main-host"></main>
      <div id="gb-drawer-host" style="display:contents;"></div>
    </div>
    <div id="gb-modal-host"></div>
    <div id="gb-toast" class="gb-toast"></div>
  `;
}

async function refreshBootstrap() {
  const res = await app.callServerTool({ name: "app_bootstrap", arguments: {} });
  const d = res.structuredContent || {};
  state.bots = d.bots || [];
  state.groups = d.groups || [];
  state.sections = d.sections || [];
  state.presets = d.presets || [];
  state.industryPacks = d.industryPacks || {};
  state.models = d.models || [];
  state.studio = d.studio || {};
  state.activeJobs = d.activeJobs || {};
  if (d.counts) state.counts = d.counts;
  state.unreadTimelineCount = d.unreadTimelineCount || 0;
  state.pendingAtlasCount = d.pendingAtlasCount || 0;
  if (d.feishuStatus) state.feishuStatus = d.feishuStatus;
  if (d.daemonStatus) state.daemonStatus = d.daemonStatus;
  if (d.nasInfo) state.nasEnv = d.nasInfo;
  if (d.health) state.health = d.health;
  state.recoveryMode = Boolean(d.recoveryMode || d.health?.recoveryMode);
  state.recoveryInfo = d.recoveryInfo || d.health?.recoveryInfo || null;
  applyStudioTheme();
}

function setView(v) {
  state.view = v;
  state.floatPop = null;
  if (v !== "chat") {
    state.drawerOpen = false;
    clearTimeout(pollTimer);
  }
  renderAll();
  if (v === "calendar") {
    loadCalendarData({ app, state, renderMain });
  } else if (v === "atlas") {
    loadAtlasData({ app, state, renderMain });
  }
}

async function openCanvasDoc(opts = {}) {
  const [res, listRes] = await Promise.all([
    app.callServerTool({ name: "app_canvas", arguments: { action: "open", ...opts } }),
    app.callServerTool({ name: "app_canvas", arguments: { action: "list" } }),
  ]);
  const doc = res.structuredContent?.doc;
  if (!doc) return;
  state.activeCanvasDoc = doc;
  state.canvasDocs = listRes.structuredContent?.docs || [doc];
  state.canvasDiff = null;
  state.canvasPreview = false;
  state.drawerOpen = false;
  if (state.view !== "chat" && opts.sourceThreadId) {
    await selectThread(opts.sourceThreadId, state.groups.some((g) => g.id === opts.sourceThreadId), false);
    return;
  }
  if (state.view !== "chat" && state.bots[0]) {
    await selectThread(state.bots[0].id, false, false);
    return;
  }
  renderAll();
}

async function selectThread(threadId, isGroup, forceScroll = true) {
  const prevInput = document.getElementById("gb-chat-input");
  if (prevInput && state.activeThreadId) state.drafts[state.activeThreadId] = prevInput.value;

  state.view = "chat";
  state.activeThreadId = threadId;
  state.activeIsGroup = Boolean(isGroup);
  state.floatPop = null;
  state.hasUnreadBelow = false;

  const res = await app.callServerTool({ name: "app_get_thread", arguments: { threadId, markRead: true } });
  const d = res.structuredContent || {};
  state.messages = d.messages || [];
  state.activeJob = d.activeJob || null;
  if (d.activeJobs) state.activeJobs = d.activeJobs;

  const ent = getActiveEntity();
  if (ent) ent.unreadCount = 0;

  renderAll();
  if (forceScroll) scrollToBottom();
  schedulePoll();
}

function schedulePoll() {
  clearTimeout(pollTimer);
  pollTimer = null;
  const anyRunning = Boolean(state.activeJob && state.activeJob.status !== "paused_approval");
  if (!anyRunning || state.view !== "chat") return;

  pollTimer = setTimeout(async () => {
    try {
      const tid = state.activeThreadId;
      const wasAtBottom = isNearBottom();
      const prevCount = state.messages.length;
      const wasRunning = Boolean(state.activeJob);

      const res = await app.callServerTool({ name: "app_get_thread", arguments: { threadId: tid, markRead: true } });
      if (state.activeThreadId !== tid || state.view !== "chat") return;
      const d = res.structuredContent || {};
      state.messages = d.messages || [];
      state.activeJob = d.activeJob || null;
      state.activeJobs = d.activeJobs || {};

      if (wasRunning && (!state.activeJob || state.activeJob.status === "paused_approval")) {
        await refreshBootstrap();
        renderHeaderDOM();
        if (state.drawerOpen && !state.activeJob) {
          state.drawerIndex = null;
          openDrawer({ app, state, renderDrawerDOM }, { tab: state.drawerTab, relPath: state.drawerRelPath });
        }
        const newest = state.messages[state.messages.length - 1];
        if (state.activeCanvasDoc && newest?.sender === "bot" && newest.canvasUpdate && !state.appliedCanvasMsgIds.has(newest.id)) {
          state.appliedCanvasMsgIds.add(newest.id);
          state.canvasDiff = {
            isPartial: false,
            oldText: state.activeCanvasDoc.content || "",
            newText: newest.canvasUpdate,
            instruction: "对话联动改稿",
          };
          renderMain();
          showToast("✨ 已将对话修改推送到右侧画布，请查看逐词 Diff！");
        }
      }

      renderSidebarDOM();
      renderPipeRailDOM();
      renderMessagesDOM();

      if (state.messages.length > prevCount || state.activeJob?.streamText) {
        if (wasAtBottom) scrollToBottom();
        else { state.hasUnreadBelow = true; updateJumpBtn(); }
      }
      schedulePoll();
    } catch {
      pollTimer = setTimeout(schedulePoll, 1200);
    }
  }, 420);
}

async function sendText(overrideText) {
  const input = document.getElementById("gb-chat-input");
  const text = (overrideText !== undefined ? overrideText : input?.value || "").trim();
  const attachments = overrideText === undefined ? (state.pendingAttachments[state.activeThreadId] || []) : [];
  if ((!text && !attachments.length) || !state.activeThreadId) return;

  if (overrideText === undefined && input) {
    input.value = "";
    input.style.height = "auto";
    state.drafts[state.activeThreadId] = "";
    state.pendingAttachments[state.activeThreadId] = [];
    renderAttachmentChips();
  }
  state.floatPop = null;
  renderFloatPop();

  const refs = state.pendingRefs[state.activeThreadId] || [];
  state.pendingRefs[state.activeThreadId] = [];
  renderRefChips();

  const modelOverride = state.modelOverrides[state.activeThreadId] || null;
  const activeCanvas = state.activeCanvasDoc
    ? { docId: state.activeCanvasDoc.id, title: state.activeCanvasDoc.title, content: state.activeCanvasDoc.content }
    : null;

  const res = await app.callServerTool({
    name: "app_chat_send",
    arguments: { threadId: state.activeThreadId, isGroup: state.activeIsGroup, text: text || "请分析附件", modelOverride, refs, attachments, activeCanvas },
  });
  const out = res.structuredContent || {};
  if (out.userMsg) state.messages.push(out.userMsg);
  if (out.queued) showToast("已排入队列，当前回复结束后立即接续");
  state.activeJob = out.activeJob || state.activeJob;
  renderMessagesDOM();
  renderPipeRailDOM();
  renderSidebarDOM();
  scrollToBottom();
  schedulePoll();
}

function renderSidebarDOM() {
  const host = document.getElementById("gb-sidebar-host");
  if (!host) return;
  const col = state.sidebarCollapsed;
  host.className = `gb-sidebar ${col ? "collapsed" : ""}`;
  const prevScroll = host.querySelector(".gb-sb-scroll")?.scrollTop || 0;

  const sectionBotIds = new Set(state.sections.flatMap((s) => s.botIds || []));
  const sortFn = (a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || (b.updatedAt || 0) - (a.updatedAt || 0);
  const mainBots = state.bots.filter((b) => !b.archived && !sectionBotIds.has(b.id)).sort(sortFn);
  const archivedBots = state.bots.filter((b) => b.archived);
  const pack = state.industryPacks?.[state.studio?.industryPreset] || {};

  const healthOverall = state.health?.overall || "ok";
  const botItem = (b, showWake = false) => {
    const isAct = state.view === "chat" && !state.activeIsGroup && state.activeThreadId === b.id;
    const isRun = Boolean(state.activeJobs[b.id]);
    const isPrivateBot = b.drawerKind === "diary" || b.drawerKind === "reflect";
    return `<div class="gb-thread-item ${isAct ? "active" : ""}" data-tid="${escapeHtml(b.id)}" data-grp="0" title="${escapeHtml(b.name)} · ${escapeHtml(b.speciesLabel || "")}">
      ${renderAvatarHtml(b, col ? 34 : 30, isRun)}
      ${
        col
          ? ""
          : `<div class="gb-item-body ${isPrivateBot ? "gb-privacy-blur" : ""}">
              <div class="gb-item-row">
                <span class="gb-item-name gb-row-inline" style="gap:4px;">${b.pinned ? `<span style="color:var(--accent);display:inline-flex;">${icon("pin", 11)}</span>` : ""}<span>${escapeHtml(b.name)}</span></span>
                ${b.unreadCount ? `<span class="gb-unread">${b.unreadCount}</span>` : showWake ? `<button class="gb-mini-btn" style="padding:1px 5px;font-size:10px;" data-wake="${escapeHtml(b.id)}">唤醒</button>` : ""}
              </div>
              <div class="gb-item-sub">${b.routine?.enabled ? `${escapeHtml(b.routine.time)} · ` : ""}${escapeHtml(b.speciesLabel || b.tagline)}</div>
            </div>`
      }
    </div>`;
  };

  host.innerHTML = `
    <div class="gb-sb-top">
      ${
        col
          ? `<button id="btn-sb-col" class="gb-icon-btn" title="展开侧栏">${icon("panelOpen", 16)}</button>
             <button id="btn-health" class="gb-icon-btn" title="运行状态与检查"><span class="gb-health-dot ${healthOverall}"></span></button>`
          : `<div class="gb-sb-brand-row">
               <div class="gb-brand">${brandMark(30)}<div style="min-width:0;"><div class="gb-brand-name">GeminiBot</div><div class="gb-brand-sub">${escapeHtml(pack.name || "内容创作")}</div></div></div>
               <div class="gb-sb-icon-row">
                 <button id="btn-health" class="gb-icon-btn" title="运行状态与检查"><span class="gb-health-dot ${healthOverall}"></span></button>
                 <button id="btn-privacy" class="gb-icon-btn" title="隐私遮罩 (${SHORTCUT_PRIVACY})">${icon(state.privacyMode ? "eyeOff" : "eye", 15)}</button>
                 <button id="btn-sb-col" class="gb-icon-btn" title="收起侧栏">${icon("panelClose", 15)}</button>
               </div>
             </div>
             <button id="btn-sb-cmd" class="gb-sb-search" title="搜索与指令 (${SHORTCUT_CMD})">
               <span class="gb-sb-search-l">${icon("search", 14)}<span>搜索伙伴、内容或页面…</span></span>
               <span class="gb-kbd">${SHORTCUT_CMD}</span>
             </button>`
      }
    </div>
    <div class="gb-sb-nav">
      <button class="gb-nav-btn ${state.view === "today" ? "active" : ""}" data-nav="today" title="今日"><span class="gb-nav-left">${icon("sun", 16)}${col ? "" : "<span>今日</span>"}</span></button>
      <button class="gb-nav-btn ${state.view === "atlas" ? "active" : ""}" data-nav="atlas" title="我的画像"><span class="gb-nav-left">${icon("user", 16)}${col ? "" : "<span>我的画像</span>"}</span></button>
      <button class="gb-nav-btn ${state.view === "calendar" ? "active" : ""}" data-nav="calendar" title="阅历">
        <span class="gb-nav-left">${icon("calendar", 16)}${col ? "" : "<span>阅历</span>"}</span>
        ${!col && state.unreadTimelineCount ? `<span class="gb-unread">${state.unreadTimelineCount}</span>` : ""}
      </button>
      <button class="gb-nav-btn ${state.view === "diy" ? "active" : ""}" data-nav="diy" title="DIY"><span class="gb-nav-left">${icon("sliders", 16)}${col ? "" : "<span>DIY</span>"}</span></button>
    </div>
    <div class="gb-sb-scroll">
      ${state.sections
        .map((sec) => {
          const sbots = (sec.botIds || []).map(botById).filter((b) => b && !b.archived);
          if (!sbots.length) return "";
          return `<div class="gb-sec-head" data-sec-tog="${escapeHtml(sec.id)}">
            ${col ? icon("folder", 14) : `<span class="gb-row-inline">${icon(sec.collapsed ? "chevronRight" : "chevronDown", 13)}<span>${escapeHtml(sec.name)}</span></span><span>${sbots.length}</span>`}
          </div>
          ${sec.collapsed ? "" : sbots.map((b) => botItem(b)).join("")}`;
        })
        .join("")}

      ${mainBots.length ? `<div class="gb-sec-head" style="cursor:default;">${col ? icon("sparkles", 14) : `<span>未分组伙伴</span><span>${mainBots.length}</span>`}</div>${mainBots.map((b) => botItem(b)).join("")}` : ""}

      <div class="gb-sec-head" style="cursor:default;">
        ${col ? icon("users", 14) : `<span>群聊 · ${state.groups.length}</span><button id="btn-new-grp" class="gb-icon-btn" style="width:22px;height:22px;border-radius:6px;" title="新建群聊">${icon("plus", 13)}</button>`}
      </div>
      ${state.groups
        .map((g) => {
          const isAct = state.view === "chat" && state.activeIsGroup && state.activeThreadId === g.id;
          const isRun = Boolean(state.activeJobs[g.id]);
          const leadBot = botById(g.memberIds?.[0]) || { avatarId: g.avatarId || "topic", color: g.color };
          return `<div class="gb-thread-item ${isAct ? "active" : ""}" data-tid="${escapeHtml(g.id)}" data-grp="1" title="${escapeHtml(g.name)}">
            ${renderAvatarHtml(leadBot, col ? 34 : 30, isRun)}
            ${
              col
                ? ""
                : `<div class="gb-item-body">
                    <div class="gb-item-row">
                      <span class="gb-item-name">${escapeHtml(g.name)}</span>
                      <span class="gb-badge-sm" style="flex-shrink:0;">${icon(g.mode === "pipeline" ? "gitBranch" : "users", 11)}${(g.memberIds || []).length}</span>
                    </div>
                    <div class="gb-item-sub">${escapeHtml(g.lastPreview || g.description)}</div>
                  </div>`
            }
          </div>`;
        })
        .join("")}

      ${
        archivedBots.length
          ? `<div class="gb-sec-head" id="btn-tog-arch">${col ? icon("archive", 14) : `<span class="gb-row-inline">${icon(state.showArchived ? "chevronDown" : "chevronRight", 13)}<span>已归档工具</span></span><span>${archivedBots.length}</span>`}</div>
             ${!col && state.showArchived ? archivedBots.map((b) => botItem(b, true)).join("") : ""}`
          : ""
      }
    </div>
    <div class="gb-sb-foot">
      ${
        col
          ? `<button id="btn-new-bot" class="gb-icon-btn" title="新建伙伴">${icon("plus", 16)}</button>`
          : `<div style="display:flex;align-items:center;gap:6px;">
              <button id="btn-new-bot" class="gb-btn" style="flex:1;">${icon("plus", 14)}<span>新建伙伴</span></button>
              <button id="btn-new-sec" class="gb-icon-btn" style="width:34px;height:34px;border:1px solid var(--bd);background:var(--bg-2);" title="新建板块">${icon("folder", 15)}</button>
              <button id="btn-sb-theme" class="gb-icon-btn" style="width:34px;height:34px;border:1px solid var(--bd);background:var(--bg-2);" title="切换暖纸白 / 深石墨">${icon(state.studio?.theme === "paper" ? "moon" : "sun", 15)}</button>
            </div>`
      }
    </div>
  `;

  const sc = host.querySelector(".gb-sb-scroll");
  if (sc) sc.scrollTop = prevScroll;

  host.querySelector("#btn-sb-col")?.addEventListener("click", () => { state.sidebarCollapsed = !state.sidebarCollapsed; renderSidebarDOM(); });
  host.querySelector("#btn-health")?.addEventListener("click", () => {
    state.modal = { kind: "health" };
    renderModalHost();
    app.callServerTool({ name: "app_health", arguments: { action: "check", forceRefresh: false } }).then((r) => {
      if (r.structuredContent?.health) {
        state.health = r.structuredContent.health;
        renderModalHost();
      }
    });
  });
  host.querySelector("#btn-privacy")?.addEventListener("click", () => {
    state.privacyMode = !state.privacyMode;
    applyStudioTheme();
    renderAll();
    showToast(state.privacyMode ? `🔒 已开启防偷窥隐私遮罩 (${SHORTCUT_PRIVACY} 恢复)` : "👁️ 已关闭隐私遮罩");
  });
  host.querySelector("#btn-sb-cmd")?.addEventListener("click", () => { state.modal = { kind: "cmd", query: "" }; renderModalHost(); });
  host.querySelectorAll("[data-nav]").forEach((b) => b.addEventListener("click", () => setView(b.dataset.nav)));
  host.querySelectorAll(".gb-thread-item").forEach((el) => {
    el.addEventListener("click", (e) => {
      if (e.target.closest("[data-wake]")) return;
      selectThread(el.dataset.tid, el.dataset.grp === "1", true);
    });
  });
  host.querySelectorAll("[data-wake]").forEach((b) => {
    b.addEventListener("click", async (e) => {
      e.stopPropagation();
      await app.callServerTool({ name: "app_manage_bot", arguments: { action: "toggle_archive", botId: b.dataset.wake } });
      await refreshBootstrap();
      renderSidebarDOM();
      showToast("已唤醒角色");
    });
  });
  host.querySelectorAll("[data-sec-tog]").forEach((el) => {
    el.addEventListener("click", async () => {
      await app.callServerTool({ name: "app_manage_section", arguments: { action: "toggle_collapse", sectionId: el.dataset.secTog } });
      await refreshBootstrap();
      renderSidebarDOM();
    });
  });
  host.querySelector("#btn-tog-arch")?.addEventListener("click", () => { state.showArchived = !state.showArchived; renderSidebarDOM(); });
  host.querySelector("#btn-new-bot")?.addEventListener("click", () => { state.modal = { kind: "bot", botId: null }; renderModalHost(); });
  host.querySelector("#btn-new-grp")?.addEventListener("click", () => { state.modal = { kind: "group", groupId: null }; renderModalHost(); });
  host.querySelector("#btn-new-sec")?.addEventListener("click", () => { state.modal = { kind: "section" }; renderModalHost(); });
  host.querySelector("#btn-sb-theme")?.addEventListener("click", async () => {
    const next = state.studio?.theme === "paper" ? "graphite" : "paper";
    await app.callServerTool({ name: "app_studio_config", arguments: { action: "update_studio", data: { theme: next } } });
    await refreshBootstrap();
    renderAll();
  });
}

function renderRecoveryBannerHtml() {
  if (!state.recoveryMode) return "";
  const fileName = state.recoveryInfo?.filePath ? String(state.recoveryInfo.filePath).split(/[\\/]/).pop() : "store.json";
  return `<div style="display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 14px;background:rgba(239,68,68,0.14);border-bottom:1px solid rgba(239,68,68,0.45);color:#FCA5A5;font-size:12.5px;">
    <span>⚠️ 数据文件（<code>${escapeHtml(fileName)}</code>）解析异常，当前处于<strong>只读恢复模式</strong>（已保护损坏原件与历史备份）。</span>
    <button id="btn-open-recovery" class="gb-btn gb-btn-primary" style="flex-shrink:0;">🩺 打开备份恢复</button>
  </div>`;
}

function bindRecoveryBanner(host) {
  host.querySelector("#btn-open-recovery")?.addEventListener("click", () => {
    state.modal = { kind: "health" };
    renderModalHost();
  });
}

function renderMain() {
  const host = document.getElementById("gb-main-host");
  if (!host) return;
  const recBanner = renderRecoveryBannerHtml();
  if (state.view === "chat" && getActiveEntity()) {
    const hasCanvas = Boolean(state.activeCanvasDoc);
    const chatColHtml = `
      <div class="gb-chat-col">
        ${recBanner}
        <header class="gb-chat-header" id="gb-header-host"></header>
        <div id="gb-pipe-host"></div>
        <div class="gb-messages" id="gb-messages"><div class="gb-messages-inner" id="gb-messages-inner"></div></div>
        <button id="gb-jump-btn" class="gb-new-jump" style="display:none;">↓ 查看最新回复</button>
        <div class="gb-input-wrap" id="gb-input-host"></div>
      </div>
    `;
    host.innerHTML = hasCanvas
      ? `<div class="gb-canvas-split">${chatColHtml}${renderCanvasPane(state)}</div>`
      : chatColHtml;
    bindRecoveryBanner(host);
    const msgBox = host.querySelector("#gb-messages");
    msgBox.addEventListener("scroll", () => {
      if (isNearBottom()) { state.hasUnreadBelow = false; updateJumpBtn(); }
    });
    host.querySelector("#gb-jump-btn").addEventListener("click", () => {
      state.hasUnreadBelow = false;
      updateJumpBtn();
      scrollToBottom();
    });
    renderHeaderDOM();
    renderPipeRailDOM();
    renderMessagesDOM();
    renderInputDOM();
    if (hasCanvas) bindCanvasPane({ app, state, renderMain, refreshBootstrap, showToast });
    return;
  }

  host.innerHTML = `${recBanner}<div class="gb-stage-scroll" id="gb-stage-scroll"></div>`;
  bindRecoveryBanner(host);
  const sc = host.querySelector("#gb-stage-scroll");
  if (state.view === "today") {
    sc.innerHTML = renderTodayView(state);
    bindTodayView({
      app, state, setView, renderMain, selectThread, showToast, refreshBootstrap,
      openBotArchiveCard: (bid) => { state.modal = { kind: "bot", botId: bid }; renderModalHost(); },
      openNewBotModal: () => { state.modal = { kind: "bot", botId: null }; renderModalHost(); },
      openCmd: () => { state.modal = { kind: "cmd", query: "" }; renderModalHost(); },
      openDrawerFor: (opts) => { openDrawer({ app, state, renderDrawerDOM }, opts); },
    });
  } else if (state.view === "atlas") {
    sc.innerHTML = renderAtlasView(state);
    bindAtlasView({
      app, state, renderMain, showToast,
      openDrawerFor: (opts) => openDrawer({ app, state, renderDrawerDOM }, opts),
    });
  } else if (state.view === "calendar") {
    sc.innerHTML = renderCalendarView(state);
    bindCalendarView({
      app, state, renderMain, selectThread, showToast, refreshBootstrap,
      openDrawerFor: (opts) => openDrawer({ app, state, renderDrawerDOM }, opts),
    });
  } else if (state.view === "diy") {
    sc.innerHTML = renderDiyView(state);
    bindDiyView({
      app, state, renderAll, renderMain, refreshBootstrap, selectThread, showToast,
      openBotArchiveCard: (bid) => { state.modal = { kind: "bot", botId: bid }; renderModalHost(); },
    });
  }
}

function renderHeaderDOM() {
  const host = document.getElementById("gb-header-host");
  const ent = getActiveEntity();
  if (!host || !ent) return;

  const isRunning = Boolean(state.activeJob);
  const memberBots = state.activeIsGroup ? (ent.memberIds || []).map(botById).filter(Boolean) : [];
  const mods = state.studio?.modules || {};
  const leadBot = state.activeIsGroup ? (memberBots[0] || { avatarId: ent.avatarId || "topic", color: ent.color }) : ent;

  host.innerHTML = `
    <div class="gb-chat-title-wrap">
      <div id="hdr-av-click" style="cursor:pointer;" title="角色设定">${renderAvatarHtml(leadBot, 36, isRunning)}</div>
      <div style="min-width:0;">
        <div class="gb-chat-name">
          <span>${escapeHtml(ent.name)}</span>
          ${
            state.activeIsGroup
              ? `<button id="btn-grp-mode" class="gb-routine-pill ${ent.mode === "pipeline" ? "on" : ""}"><span class="gb-row-inline">${icon(ent.mode === "pipeline" ? "gitBranch" : "message", 12)}<span>${ent.mode === "pipeline" ? "按顺序接力" : "自由讨论"}</span></span></button>`
              : `${ent.speciesLabel ? `<span class="gb-badge-sm">${escapeHtml(ent.speciesLabel)}</span>` : ""}
                 ${ent.routine ? `<button id="btn-rt-quick" class="gb-routine-pill ${ent.routine.enabled ? "on" : ""}"><span class="gb-row-inline">${icon("clock", 12)}<span>${ent.routine.enabled ? escapeHtml(ent.routine.time) : "定时关"}</span></span></button>` : ""}`
          }
        </div>
        <div class="gb-chat-desc">${state.activeIsGroup ? memberBots.map((m) => escapeHtml(m.name)).join(" · ") : escapeHtml(ent.tagline)}</div>
      </div>
    </div>
    <div class="gb-chat-actions">
      ${!state.activeIsGroup ? `<button id="btn-topic-div" class="gb-btn" title="另起一个新话题，保留之前的聊天记录">${icon("leaf", 14)}<span>新话题</span></button>` : ""}
      ${!state.activeIsGroup ? `<button id="btn-open-mem" class="gb-btn">${icon("brain", 14)}<span>${(ent.memories || []).length}</span></button>` : ""}
      <button id="btn-edit-ent" class="gb-btn">${icon(state.activeIsGroup ? "users" : "settings", 14)}<span>${state.activeIsGroup ? "群设置" : "设定"}</span></button>
      <button id="btn-tog-drawer" class="gb-btn ${state.drawerOpen ? "active" : ""}">${icon(ent.drawerKind === "topic" ? "kanban" : "bookOpen", 14)}<span>${escapeHtml(ent.drawerKind === "topic" ? mods.board?.name || "看板" : mods.records?.name || "资料")}</span></button>
    </div>
  `;

  host.querySelector("#hdr-av-click")?.addEventListener("click", () => {
    state.modal = state.activeIsGroup ? { kind: "group", groupId: ent.id } : { kind: "bot", botId: ent.id };
    renderModalHost();
  });
  host.querySelector("#btn-edit-ent")?.addEventListener("click", () => {
    state.modal = state.activeIsGroup ? { kind: "group", groupId: ent.id } : { kind: "bot", botId: ent.id };
    renderModalHost();
  });
  host.querySelector("#btn-grp-mode")?.addEventListener("click", async () => {
    await app.callServerTool({ name: "app_manage_group", arguments: { action: "toggle_mode", groupId: ent.id } });
    await refreshBootstrap();
    renderHeaderDOM();
    renderPipeRailDOM();
    renderSidebarDOM();
  });
  host.querySelector("#btn-rt-quick")?.addEventListener("click", () => {
    state.modal = { kind: "bot", botId: ent.id };
    renderModalHost();
  });
  host.querySelector("#btn-open-mem")?.addEventListener("click", () => {
    openDrawer({ app, state, renderDrawerDOM }, { tab: "memories" });
    renderHeaderDOM();
  });
  host.querySelector("#btn-topic-div")?.addEventListener("click", async () => {
    await app.callServerTool({ name: "app_msg_action", arguments: { action: "insert_divider", threadId: ent.id } });
    await selectThread(ent.id, false, true);
    showToast("🌿 已开启新话题起点（历史可查阅，上下文已重置）");
  });
  host.querySelector("#btn-tog-drawer")?.addEventListener("click", () => {
    if (state.drawerOpen) { state.drawerOpen = false; renderDrawerDOM(); }
    else openDrawer({ app, state, renderDrawerDOM }, { tab: ent.drawerKind === "topic" ? "board" : "records" });
    renderHeaderDOM();
  });
}

function renderPipeRailDOM() {
  const host = document.getElementById("gb-pipe-host");
  const ent = getActiveEntity();
  if (!host || !ent) return;
  if (!state.activeIsGroup || ent.mode !== "pipeline") {
    host.innerHTML = "";
    return;
  }
  const steps = state.activeJob?.pipelineSteps?.length
    ? state.activeJob.pipelineSteps
    : (ent.memberIds || []).map((id, i) => {
        const b = botById(id) || {};
        return { step: i + 1, botId: id, botName: b.name || "成员", avatarId: b.avatarId, color: b.color, status: "pending" };
      });
  const pauseSet = new Set(ent.pauseAfterBotIds || []);
  const paused = state.activeJob?.status === "paused_approval" ? state.activeJob.pausedState : null;

  host.innerHTML = `<div class="gb-pipe-rail"><div class="gb-pipe-track">
    ${steps
      .map((st, idx) => {
        const isLast = idx === steps.length - 1;
        const hasBp = pauseSet.has(st.botId);
        return `<div class="gb-pipe-step ${st.status}">
          ${renderAvatarHtml({ avatarId: st.avatarId, color: st.color, id: st.botId }, 24, st.status === "running")}
          <div style="min-width:0;flex:1;">
            <div style="font-weight:700;font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${st.status === "done" ? "✓" : st.status === "running" ? "●" : st.status === "paused" ? "✋" : "○"} ${st.step}. ${escapeHtml(st.botName)}</div>
          </div>
          ${!isLast ? `<button class="gb-mini-btn" style="padding:1px 5px;font-size:10px;opacity:${hasBp ? 1 : 0.4};${hasBp ? "border-color:var(--accent);color:var(--accent);" : ""}" data-pipe-bp="${escapeHtml(st.botId)}" title="点击设置/取消：本棒结束后暂停待我拍板">${hasBp ? "✋断点" : "⏸"}</button>` : ""}
        </div>`;
      })
      .join("")}
  </div></div>
  ${
    paused
      ? `<div class="gb-pipe-pause">
          <div style="font-weight:700;font-size:12.5px;">✋ 「${escapeHtml(paused.pausedAfterBotName)}」已交出方案，等待你拍板后再交给「${escapeHtml(paused.nextBotName)}」</div>
          <div style="display:flex;gap:7px;flex-wrap:wrap;">
            <input id="inp-pipe-fb" class="gb-input" style="flex:1;min-width:200px;padding:5px 9px;font-size:12px;" placeholder="可选：附一句指示给下一棒（留空则直接通过）…" />
            <button id="btn-pipe-go" class="gb-btn gb-btn-primary">✅ 通过并继续</button>
            <button id="btn-pipe-stop" class="gb-btn">🛑 在此结束</button>
          </div>
        </div>`
      : ""
  }`;

  host.querySelectorAll("[data-pipe-bp]").forEach((b) =>
    b.addEventListener("click", async () => {
      await app.callServerTool({ name: "app_manage_group", arguments: { action: "toggle_pause_node", groupId: ent.id, botId: b.dataset.pipeBp } });
      await refreshBootstrap();
      renderPipeRailDOM();
      showToast("已切换流水线拍板断点");
    })
  );
  host.querySelector("#btn-pipe-go")?.addEventListener("click", async () => {
    const fb = host.querySelector("#inp-pipe-fb")?.value.trim() || "";
    await app.callServerTool({ name: "app_pipeline_control", arguments: { groupId: ent.id, action: "approve", feedbackText: fb } });
    if (state.activeJob) { state.activeJob.status = "running"; state.activeJob.pausedState = null; }
    renderPipeRailDOM();
    renderMessagesDOM();
    schedulePoll();
  });
  host.querySelector("#btn-pipe-stop")?.addEventListener("click", async () => {
    await app.callServerTool({ name: "app_pipeline_control", arguments: { groupId: ent.id, action: "cancel" } });
    state.activeJob = null;
    renderPipeRailDOM();
    renderMessagesDOM();
    showToast("已在当前节点结束本轮流水线");
  });
}

function renderMessagesDOM() {
  const inner = document.getElementById("gb-messages-inner");
  const ent = getActiveEntity();
  if (!inner || !ent) return;

  let prevDate = "";
  let prevSpeakerKey = "";
  let prevTs = 0;

  const htmlParts = state.messages.map((m, i) => {
    if (m.kind === "topic_divider") {
      prevSpeakerKey = "";
      return `<div class="gb-topic-divider"><span>🌿 ${escapeHtml(m.text)}</span></div>`;
    }
    const isUser = m.sender === "user";
    const dKey = fmtDateKey(m.ts);
    const showDate = dKey && dKey !== prevDate;
    if (dKey) prevDate = dKey;

    const spKey = isUser ? "__user__" : `${m.botId || ""}:${m.senderName || ""}:${m.badge || ""}`;
    const grouped = !showDate && spKey === prevSpeakerKey && m.ts - prevTs < 300_000;
    prevSpeakerKey = spKey;
    prevTs = m.ts || 0;

    const sBot = m.botId ? botById(m.botId) : !state.activeIsGroup ? ent : null;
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
    const isMag = Boolean(m.magazine) && !state.expandedMagIds.has(m.id);
    const isTopicBot = (sBot?.drawerKind || ent.drawerKind) === "topic";
    const isComparing = state.altComparingIds.has(m.id);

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
          <button class="gb-btn gb-btn-primary" data-mag-read="${i}">${icon("bookOpen", 14)}<span>在右侧打开全文</span>${icon("arrowRight", 13)}</button>
          <button class="gb-btn" data-mag-exp="${escapeHtml(m.id)}">在对话内展开</button>
        </div>
      </div>`;
    } else {
      contentBox = `<div class="gb-bubble ${m.isDeliverable ? "deliverable" : ""}">${attHtml}${renderMd(m.text || "")}</div>`;
    }

    const altHtml = isComparing
      ? `<div class="gb-alt-compare" style="font-size:12px;color:var(--accent);">正在用另一模型池平行重答对比中…</div>`
      : m.altReply
      ? `<div class="gb-alt-compare">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap;">
            <span class="gb-badge-sm" style="color:var(--accent);">${icon("brain", 12)}<span>对比版（${escapeHtml(m.altReply.modelId)}）</span></span>
            <button class="gb-mini-btn" style="color:#10B981;font-weight:700;" data-adopt-alt="${i}">${icon("check", 12)}<span>采纳此版替换</span></button>
          </div>
          <div class="gb-bubble" style="max-width:none;background:var(--bg-2);">${renderMd(m.altReply.text || "")}</div>
        </div>`
      : "";

    const craftFbHtml =
      !isUser && isTopicBot
        ? `<div style="display:flex;gap:5px;align-items:center;margin-top:2px;">
            <button class="gb-mini-btn" data-craft-fb="${i}" data-fb="positive" style="${m.craftFeedback === "positive" ? "border-color:#10B981;color:#10B981;" : ""}">${icon("thumbsUp", 13)}<span>对胃口</span></button>
            <button class="gb-mini-btn" data-craft-fb="${i}" data-fb="negative" style="${m.craftFeedback === "negative" ? "border-color:#EF4444;color:#EF4444;" : ""}">${icon("thumbsDown", 13)}<span>跳过此类</span></button>
          </div>`
        : "";

    const widgetHtml = m.widget?.options?.length
      ? `<div class="gb-widget-box">${m.widget.options.map((o) => `<button class="gb-widget-opt" data-wval="${escapeHtml(o.value)}">${escapeHtml(o.label)}</button>`).join("")}</div>`
      : "";

    return `
      ${showDate ? `<div class="gb-date-sep"><span>${escapeHtml(dKey)}</span></div>` : ""}
      <div class="gb-msg ${isUser ? "user" : "bot"} ${grouped ? "grouped" : ""}">
        ${!isUser ? `<div class="gb-avatar-slot">${grouped ? "" : renderAvatarHtml(sBot || { avatarId: "topic", color: "#10B981" }, 30)}</div>` : ""}
        <div class="gb-msg-content">
          ${
            grouped
              ? ""
              : `<div class="gb-msg-meta">
                  <strong style="color:var(--fg-0);">${escapeHtml(isUser ? state.studio?.userProfile?.nickname || "你" : m.senderName || ent.name)}</strong>
                  ${m.badge ? `<span class="gb-badge-sm">${escapeHtml(m.badge)}</span>` : ""}
                  ${m.autoSwitchedFrom ? `<span class="gb-badge-sm" title="由于主池配额低于阈值自动平移">${icon("zap", 11)}<span>自动兜底至 ${escapeHtml(m.modelUsed)}</span></span>` : ""}
                  <span>${fmtHM(m.ts)}</span>
                </div>`
          }
          <div style="position:relative;">
            <div class="gb-hover-bar">
              <button class="gb-hbar-btn gb-row-inline" style="gap:4px;" data-act-fwd="${i}">${icon("arrowRight", 11)}<span>转发</span></button>
              <button class="gb-hbar-btn gb-row-inline" style="gap:4px;" data-act-pin="${i}">${icon("pin", 11)}<span>看板</span></button>
              ${!isUser ? `<button class="gb-hbar-btn gb-row-inline" style="gap:4px;" data-act-cvs="${i}">${icon("fileText", 11)}<span>画布</span></button>` : ""}
              ${!isUser ? `<button class="gb-hbar-btn gb-row-inline" style="gap:4px;" data-act-alt="${i}">${icon("brain", 11)}<span>对比</span></button>` : ""}
              ${!isUser ? `<button class="gb-hbar-btn gb-row-inline" style="gap:4px;" data-act-art="${i}">${icon("star", 11)}<span>存成品</span></button>` : ""}
              <button class="gb-hbar-btn gb-row-inline" style="gap:4px;" data-act-copy="${i}">${icon("copy", 11)}<span>复制</span></button>
              ${i >= state.messages.length - 2 ? `<button class="gb-hbar-btn gb-row-inline" style="gap:4px;" data-act-regen="${i}">${icon("refresh", 11)}<span>重说</span></button>` : ""}
            </div>
            ${contentBox}
          </div>
          ${altHtml}
          ${craftFbHtml}
          ${m.isDeliverable ? `<div><button class="gb-btn gb-btn-primary" data-act-art="${i}">${icon("check", 14)}<span>一键采纳存入成品库</span></button></div>` : ""}
          ${widgetHtml}
          ${(() => {
            const safeScreenUrl = sanitizeImageSrc(m.screenPreview);
            return safeScreenUrl ? `<div class="gb-screen-card"><img src="${escapeHtml(safeScreenUrl)}" alt="实时画面" /></div>` : "";
          })()}
          ${cards.map((c) => `<button class="gb-card-pill" data-open-doc="${escapeHtml(c.relPath)}">${escapeHtml(c.label)}</button>`).join("")}
          ${memPills.map((mp) => `<div class="gb-row-inline" style="font-size:11px;color:var(--accent);">${icon("brain", 12)}<span>已自动记住：${escapeHtml(mp)}</span></div>`).join("")}
          ${pendingMemPills
            .map((pm) => {
              const pid = typeof pm === "object" && pm ? pm.id || "" : "";
              const ptxt = typeof pm === "object" && pm ? pm.text || "" : String(pm || "");
              return `<div class="gb-pending-mem">
                <span class="gb-row-inline" style="gap:4px;">${icon("brain", 12)}<span>待确认记忆（含外部资料）：${escapeHtml(ptxt)}</span></span>
                <span style="display:inline-flex;gap:4px;flex-shrink:0;">
                  <button class="gb-mini-btn" data-msg-pm-act="approve_memory" data-msg-pm-bot="${escapeHtml(targetPmBotId)}" data-msg-pm-id="${escapeHtml(pid)}" data-msg-pm-text="${escapeHtml(ptxt)}" style="color:#10B981;">✓ 确认记住</button>
                  <button class="gb-mini-btn" data-msg-pm-act="reject_memory" data-msg-pm-bot="${escapeHtml(targetPmBotId)}" data-msg-pm-id="${escapeHtml(pid)}" data-msg-pm-text="${escapeHtml(ptxt)}">× 忽略</button>
                </span>
              </div>`;
            })
            .join("")}
        </div>
      </div>
    `;
  });

  if (state.activeJob) {
    const j = state.activeJob;
    htmlParts.push(`
      <div class="gb-msg bot" style="margin-top:12px;">
        <div class="gb-avatar-slot">${renderAvatarHtml(j, 30, true)}</div>
        <div class="gb-msg-content">
          <div class="gb-msg-meta">
            <strong style="color:var(--fg-0);">${escapeHtml(j.botName || ent.name)}</strong>
            <span style="color:var(--accent);">${escapeHtml(j.phaseLabel || "正在思考…")}</span>
            ${j.queuedCount ? `<span>· 队列待答 +${j.queuedCount}</span>` : ""}
            <button id="btn-stop-live" class="gb-mini-btn">停止</button>
          </div>
          <div class="gb-shimmer"></div>
          ${(() => {
            const safeJobScreen = sanitizeImageSrc(j.screenPreview);
            return safeJobScreen ? `<div class="gb-screen-card"><img src="${escapeHtml(safeJobScreen)}" alt="实时画面" /></div>` : "";
          })()}
          ${j.streamText ? `<div class="gb-bubble">${renderMd(j.streamText)}</div>` : ""}
        </div>
      </div>
    `);
  }

  inner.innerHTML = htmlParts.join("");

  inner.querySelector("#btn-stop-live")?.addEventListener("click", async () => {
    await app.callServerTool({ name: "app_stop_job", arguments: { threadId: state.activeThreadId } });
    state.activeJob = null;
    renderMessagesDOM();
    renderPipeRailDOM();
    renderHeaderDOM();
  });
  inner.querySelectorAll("[data-mag-read]").forEach((b) => b.addEventListener("click", () => {
    const m = state.messages[Number(b.dataset.magRead)];
    if (m) openDrawer({ app, state, renderDrawerDOM }, { rawOverride: m.text });
  }));
  inner.querySelectorAll("[data-mag-exp]").forEach((b) => b.addEventListener("click", () => {
    state.expandedMagIds.add(b.dataset.magExp);
    renderMessagesDOM();
  }));
  inner.querySelectorAll("[data-wval]").forEach((b) => b.addEventListener("click", () => sendText(b.dataset.wval)));
  inner.querySelectorAll("[data-open-doc]").forEach((b) => b.addEventListener("click", () => openDrawer({ app, state, renderDrawerDOM }, { relPath: b.dataset.openDoc })));
  inner.querySelectorAll("[data-act-copy]").forEach((b) => b.addEventListener("click", async () => {
    const m = state.messages[Number(b.dataset.actCopy)];
    if (m) { await navigator.clipboard?.writeText(m.text); showToast("已复制文本"); }
  }));
  inner.querySelectorAll("[data-act-pin]").forEach((b) => b.addEventListener("click", async () => {
    const m = state.messages[Number(b.dataset.actPin)];
    if (!m) return;
    await app.callServerTool({ name: "app_msg_action", arguments: { action: "pin_topic", title: m.text.split(/\n+/)[0].replace(/[#*>]/g, "").slice(0, 44), text: m.text } });
    state.drawerIndex = null;
    await refreshBootstrap();
    showToast("📌 已存入看板！");
  }));
  inner.querySelectorAll("[data-act-art]").forEach((b) => b.addEventListener("click", async () => {
    const m = state.messages[Number(b.dataset.actArt)];
    if (!m) return;
    await app.callServerTool({ name: "app_msg_action", arguments: { action: "save_artifact", threadId: state.activeThreadId, sourceRoleId: m.botId || "", sourceRoleName: m.senderName || ent.name, text: m.text } });
    state.drawerIndex = null;
    await refreshBootstrap();
    if (state.drawerOpen) openDrawer({ app, state, renderDrawerDOM }, { tab: "artifacts" });
    showToast("⭐ 已采纳存入「成品库」！");
  }));
  inner.querySelectorAll("[data-act-fwd]").forEach((b) => b.addEventListener("click", () => {
    const m = state.messages[Number(b.dataset.actFwd)];
    if (m) { state.modal = { kind: "forward", text: m.text }; renderModalHost(); }
  }));
  inner.querySelectorAll("[data-act-cvs]").forEach((b) => b.addEventListener("click", () => {
    const m = state.messages[Number(b.dataset.actCvs)];
    if (m) openCanvasDoc({ sourceThreadId: state.activeThreadId, sourceMsgId: m.id, sourceRoleName: m.senderName || ent.name, content: m.text });
  }));
  inner.querySelectorAll("[data-act-alt]").forEach((b) => b.addEventListener("click", async () => {
    const m = state.messages[Number(b.dataset.actAlt)];
    if (!m) return;
    const altModelId = String(m.modelUsed || "").includes("claude") ? "gemini-4-neon-medium" : "claude-sonnet-5-5-medium";
    state.altComparingIds.add(m.id);
    renderMessagesDOM();
    try {
      const res = await app.callServerTool({
        name: "app_msg_action",
        arguments: { action: "alt_compare", threadId: state.activeThreadId, msgId: m.id, altModelId },
      });
      if (res.structuredContent?.altReply) m.altReply = res.structuredContent.altReply;
    } finally {
      state.altComparingIds.delete(m.id);
      renderMessagesDOM();
    }
  }));
  inner.querySelectorAll("[data-adopt-alt]").forEach((b) => b.addEventListener("click", async () => {
    const m = state.messages[Number(b.dataset.adoptAlt)];
    if (!m?.altReply) return;
    const res = await app.callServerTool({
      name: "app_msg_action",
      arguments: { action: "adopt_alt", threadId: state.activeThreadId, msgId: m.id },
    });
    if (res.structuredContent?.msg) Object.assign(m, res.structuredContent.msg);
    delete m.altReply;
    renderMessagesDOM();
    showToast("✅ 已采纳对比版作为正式回复");
  }));
  inner.querySelectorAll("[data-craft-fb]").forEach((b) => b.addEventListener("click", async () => {
    const m = state.messages[Number(b.dataset.craftFb)];
    if (!m) return;
    const fb = b.dataset.fb;
    await app.callServerTool({
      name: "app_msg_action",
      arguments: { action: "craft_feedback", threadId: state.activeThreadId, msgId: m.id, sourceRoleId: m.botId || state.activeThreadId, feedback: fb, text: m.text },
    });
    m.craftFeedback = fb;
    await refreshBootstrap();
    renderMessagesDOM();
    showToast(fb === "positive" ? "👍 已沉淀喜好偏好至本角色职能记忆" : "👎 已记录避雷偏好");
  }));
  inner.querySelectorAll("[data-act-regen]").forEach((b) => b.addEventListener("click", async () => {
    const res = await app.callServerTool({ name: "app_msg_action", arguments: { action: "regenerate", threadId: state.activeThreadId, isGroup: state.activeIsGroup } });
    state.activeJob = res.structuredContent?.activeJob || { status: "running", botName: ent.name };
    renderMessagesDOM();
    scrollToBottom();
    schedulePoll();
  }));
  inner.querySelectorAll("a").forEach((a) => a.addEventListener("click", (e) => {
    const href = a.getAttribute("href") || "";
    if (href.startsWith("http://") || href.startsWith("https://")) { e.preventDefault(); app.openLink({ url: href }).catch(() => {}); }
  }));
  inner.querySelectorAll("[data-msg-pm-act]").forEach((b) => b.addEventListener("click", async () => {
    const act = b.dataset.msgPmAct;
    const bid = b.dataset.msgPmBot;
    if (!bid) return;
    await app.callServerTool({
      name: "app_manage_bot",
      arguments: {
        action: act,
        botId: bid,
        memoryId: b.dataset.msgPmId || undefined,
        text: b.dataset.msgPmText || undefined,
      },
    });
    await refreshBootstrap();
    renderHeaderDOM();
    renderMessagesDOM();
    if (state.drawerOpen) renderDrawerDOM();
    showToast(act === "approve_memory" ? "✓ 已确认写入职能记忆" : "已忽略该条待确认记忆");
  }));
  bindRemoteImageButtons(inner);
}

function renderRefChips() {
  const el = document.getElementById("gb-ref-chips");
  if (!el) return;
  const refs = state.pendingRefs[state.activeThreadId] || [];
  el.innerHTML = refs
    .map((r, i) => `<span class="gb-ref-chip">#${escapeHtml(r.kind)}: ${escapeHtml(r.label.slice(0, 18))} <button data-del-ref="${i}" style="border:none;background:none;color:inherit;cursor:pointer;">×</button></span>`)
    .join("");
  el.querySelectorAll("[data-del-ref]").forEach((b) => b.addEventListener("click", () => {
    refs.splice(Number(b.dataset.delRef), 1);
    renderRefChips();
  }));
}

function renderFloatPop() {
  const pop = document.getElementById("gb-float-pop");
  if (!pop) return;
  if (!state.floatPop?.items?.length) { pop.style.display = "none"; return; }
  pop.style.display = "block";
  pop.innerHTML = state.floatPop.items
    .map((it, idx) =>
      state.floatPop.kind === "mention"
        ? `<div class="gb-pop-item ${idx === state.floatPop.idx ? "sel" : ""}" data-pick-pop="${idx}">${renderAvatarHtml(it, 22)}<strong>${escapeHtml(it.name)}</strong><span style="color:var(--fg-2);font-size:11px;">${escapeHtml(it.speciesLabel || "")}</span></div>`
        : `<div class="gb-pop-item ${idx === state.floatPop.idx ? "sel" : ""}" data-pick-pop="${idx}"><span class="gb-badge-sm">${escapeHtml(it.kind)}</span><span style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(it.label)}</span></div>`
    )
    .join("");
  pop.querySelectorAll("[data-pick-pop]").forEach((el) => el.addEventListener("mousedown", (e) => {
    e.preventDefault();
    applyFloatPick(Number(el.dataset.pickPop));
  }));
}

function applyFloatPick(idx) {
  const input = document.getElementById("gb-chat-input");
  const item = state.floatPop?.items?.[idx];
  if (!input || !item) return;
  const pos = input.selectionStart || input.value.length;
  if (state.floatPop.kind === "mention") {
    input.value = input.value.slice(0, pos).replace(/@[^\s@]*$/, `@${item.name} `) + input.value.slice(pos);
    state.drafts[state.activeThreadId] = input.value;
  } else {
    input.value = input.value.slice(0, pos).replace(/#[^\s#]*$/, "") + input.value.slice(pos);
    state.drafts[state.activeThreadId] = input.value;
    state.pendingRefs[state.activeThreadId] ||= [];
    if (!state.pendingRefs[state.activeThreadId].some((x) => x.id === item.id)) state.pendingRefs[state.activeThreadId].push(item);
    renderRefChips();
  }
  state.floatPop = null;
  renderFloatPop();
  input.focus();
}

function renderAttachmentChips() {
  const el = document.getElementById("gb-att-chips");
  if (!el) return;
  const atts = state.pendingAttachments[state.activeThreadId] || [];
  el.innerHTML = atts
    .map((a, i) => {
      const safeAttUrl = sanitizeImageSrc(a.previewDataUrl);
      return safeAttUrl
        ? `<span class="gb-att-chip"><img src="${escapeHtml(safeAttUrl)}" alt="${escapeHtml(a.name)}" /><span>${escapeHtml(a.name)}</span><button data-del-att="${i}" style="border:none;background:none;color:inherit;cursor:pointer;">×</button></span>`
        : `<span class="gb-att-chip">${a.kind === "url" ? "🔗" : "📎"} <span>${escapeHtml(a.name.slice(0, 22))}</span><button data-del-att="${i}" style="border:none;background:none;color:inherit;cursor:pointer;">×</button></span>`;
    })
    .join("");
  el.querySelectorAll("[data-del-att]").forEach((b) => b.addEventListener("click", () => {
    atts.splice(Number(b.dataset.delAtt), 1);
    renderAttachmentChips();
  }));
}

async function uploadBrowserFile(file) {
  if (!file || !state.activeThreadId) return;
  const reader = new FileReader();
  const base64 = await new Promise((resolve, reject) => {
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
  showToast(`📎 正在装载 ${file.name || "文件"}…`);
  const res = await app.callServerTool({
    name: "app_upload_attachment",
    arguments: { name: file.name || "pasted.png", mime: file.type || "application/octet-stream", base64 },
  });
  const att = res.structuredContent?.attachment;
  if (att) {
    state.pendingAttachments[state.activeThreadId] ||= [];
    state.pendingAttachments[state.activeThreadId].push(att);
    renderAttachmentChips();
    showToast(`✓ 已附加 ${att.name}`);
  }
}

function renderInputDOM() {
  const host = document.getElementById("gb-input-host");
  const ent = getActiveEntity();
  if (!host || !ent) return;
  const capsules = !state.activeIsGroup && ent.quickCapsules?.length ? ent.quickCapsules : [];
  const curModel = state.modelOverrides[state.activeThreadId] || (!state.activeIsGroup ? ent.modelId : "") || state.studio?.defaultModel || "gemini-4-neon-medium";

  host.innerHTML = `
    <div class="gb-input-inner">
      <div id="gb-float-pop" class="gb-float-pop" style="display:none;"></div>
      ${capsules.length ? `<div class="gb-capsule-row"><div style="display:flex;gap:6px;flex-wrap:wrap;">${capsules.map((c) => `<button class="gb-pill-btn" data-qcap="${escapeHtml(c)}">${escapeHtml(c)}</button>`).join("")}</div></div>` : ""}
      ${
        state.urlBarOpen
          ? `<div style="display:flex;gap:6px;margin-bottom:8px;align-items:center;">
              <input id="inp-url-fetch" class="gb-input" style="padding:7px 11px;font-size:12.5px;" placeholder="粘贴 https:// 文章或资讯链接，回车自动抓取正文摘要…" />
              <button id="btn-url-go" class="gb-btn gb-btn-primary">抓取</button>
              <button id="btn-url-close" class="gb-icon-btn" title="关闭">${icon("x", 15)}</button>
            </div>`
          : ""
      }
      <input type="file" id="inp-att-file" multiple accept="image/*,.pdf,.txt,.md,.csv,.mp3,.m4a,.wav" style="display:none;" />
      <div class="gb-input-box" id="gb-input-box">
        ${state.activeCanvasDoc ? `<div style="display:flex;justify-content:space-between;align-items:center;"><span class="gb-badge-sm" style="color:var(--accent);">${icon("fileText", 12)}<span>已联动右侧画布《${escapeHtml(state.activeCanvasDoc.title)}》· 直接聊天即可改稿推右侧 Diff</span></span></div>` : ""}
        <div id="gb-ref-chips" style="display:flex;gap:5px;flex-wrap:wrap;"></div>
        <div id="gb-att-chips" style="display:flex;gap:5px;flex-wrap:wrap;"></div>
        <textarea id="gb-chat-input" class="gb-textarea" rows="1" placeholder="给 ${escapeHtml(ent.name)} 发消息（支持 ${SHORTCUT_PASTE} 粘贴截图 / 拖入文件、@ 召唤伙伴、# 引用资料）…">${escapeHtml(state.drafts[state.activeThreadId] || "")}</textarea>
        <div class="gb-input-foot">
          <div class="gb-composer-tools">
            <button id="btn-ins-at" class="gb-tool-ghost" title="召唤其他伙伴 (@)">${icon("atSign", 13)}<span>伙伴</span></button>
            <button id="btn-ins-ref" class="gb-tool-ghost" title="引用已有资料 (#)">${icon("hash", 13)}<span>资料</span></button>
            <button id="btn-att-file" class="gb-tool-ghost" title="上传图片、文档或音频">${icon("paperclip", 13)}<span>文件</span></button>
            <button id="btn-att-url" class="gb-tool-ghost ${state.urlBarOpen ? "active" : ""}" title="抓取网页正文">${icon("link", 13)}<span>网页</span></button>
          </div>
          <div style="display:flex;gap:6px;align-items:center;">
            <select id="sel-chat-model" class="gb-mini-btn" style="padding:0 8px;" title="本轮临时切换大脑模型">
              ${(state.models || []).map((m) => `<option value="${escapeHtml(m.id)}" ${curModel === m.id ? "selected" : ""}>${escapeHtml(m.shortLabel)}</option>`).join("")}
            </select>
            <button id="btn-mic" class="gb-icon-btn" title="语音听写">${icon("mic", 15)}</button>
            <button id="btn-send" class="gb-btn gb-btn-primary">${icon("send", 13)}<span>发送</span></button>
          </div>
        </div>
      </div>
    </div>
  `;

  renderRefChips();
  renderAttachmentChips();
  host.querySelectorAll("[data-qcap]").forEach((b) => b.addEventListener("click", () => sendText(b.dataset.qcap)));
  host.querySelector("#sel-chat-model")?.addEventListener("change", (e) => {
    state.modelOverrides[state.activeThreadId] = e.target.value;
    showToast(`本对话已临时切换为 ${e.target.options[e.target.selectedIndex].text.replace("🧠 ", "")}`);
  });

  host.querySelector("#btn-att-file")?.addEventListener("click", () => host.querySelector("#inp-att-file")?.click());
  host.querySelector("#inp-att-file")?.addEventListener("change", async (e) => {
    for (const f of [...(e.target.files || [])]) await uploadBrowserFile(f);
    e.target.value = "";
  });
  host.querySelector("#btn-att-url")?.addEventListener("click", () => {
    state.urlBarOpen = !state.urlBarOpen;
    renderInputDOM();
  });
  host.querySelector("#btn-url-close")?.addEventListener("click", () => {
    state.urlBarOpen = false;
    renderInputDOM();
  });
  const doFetchUrl = async () => {
    const u = host.querySelector("#inp-url-fetch")?.value.trim();
    if (!u) return;
    showToast("🔗 正在抓取网页正文…");
    try {
      const res = await app.callServerTool({ name: "app_fetch_url", arguments: { url: u } });
      const att = res.structuredContent?.attachment;
      if (att) {
        state.pendingAttachments[state.activeThreadId] ||= [];
        state.pendingAttachments[state.activeThreadId].push(att);
        state.urlBarOpen = false;
        renderInputDOM();
        showToast(`✓ 已抓取《${att.name}》`);
      }
    } catch (err) {
      showToast(`⚠️ 抓取失败：${err.message}`);
    }
  };
  host.querySelector("#btn-url-go")?.addEventListener("click", doFetchUrl);
  host.querySelector("#inp-url-fetch")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) doFetchUrl();
  });

  const inBox = host.querySelector("#gb-input-box");
  inBox?.addEventListener("dragover", (e) => { e.preventDefault(); inBox.style.borderColor = "var(--accent)"; });
  inBox?.addEventListener("dragleave", () => { inBox.style.borderColor = ""; });
  inBox?.addEventListener("drop", async (e) => {
    e.preventDefault();
    inBox.style.borderColor = "";
    for (const f of [...(e.dataTransfer?.files || [])]) await uploadBrowserFile(f);
  });

  const input = host.querySelector("#gb-chat-input");
  input?.addEventListener("paste", async (e) => {
    const items = [...(e.clipboardData?.items || [])];
    for (const it of items) {
      if (it.kind === "file") {
        const f = it.getAsFile();
        if (f) { e.preventDefault(); await uploadBrowserFile(f); }
      }
    }
  });
  const resize = () => { input.style.height = "auto"; input.style.height = Math.min(input.scrollHeight, 140) + "px"; };
  resize();

  host.querySelector("#btn-ins-at")?.addEventListener("click", () => {
    input.value += "@";
    input.focus();
    input.dispatchEvent(new Event("input"));
  });
  host.querySelector("#btn-ins-ref")?.addEventListener("click", () => {
    input.value += "#";
    input.focus();
    input.dispatchEvent(new Event("input"));
  });

  input.addEventListener("input", async () => {
    state.drafts[state.activeThreadId] = input.value;
    resize();
    const pre = input.value.slice(0, input.selectionStart || input.value.length);
    const mAt = pre.match(/@([^\s@]*)$/);
    const mRef = pre.match(/#([^\s#]*)$/);
    if (mAt) {
      const q = mAt[1].toLowerCase();
      const pool = state.activeIsGroup ? (getActiveEntity()?.memberIds || []).map(botById).filter(Boolean) : state.bots.filter((b) => !b.archived && b.id !== state.activeThreadId);
      state.floatPop = { kind: "mention", items: pool.filter((b) => !q || b.name.toLowerCase().includes(q)), idx: 0 };
      renderFloatPop();
    } else if (mRef) {
      const res = await app.callServerTool({ name: "app_drawer", arguments: { action: "ref_search", query: mRef[1] } });
      state.floatPop = { kind: "ref", items: res.structuredContent?.refs || [], idx: 0 };
      renderFloatPop();
    } else if (state.floatPop) {
      state.floatPop = null;
      renderFloatPop();
    }
  });

  input.addEventListener("keydown", (e) => {
    if (state.floatPop?.items?.length) {
      if (e.key === "ArrowDown") { e.preventDefault(); state.floatPop.idx = (state.floatPop.idx + 1) % state.floatPop.items.length; renderFloatPop(); return; }
      if (e.key === "ArrowUp") { e.preventDefault(); state.floatPop.idx = (state.floatPop.idx - 1 + state.floatPop.items.length) % state.floatPop.items.length; renderFloatPop(); return; }
      if ((e.key === "Enter" || e.key === "Tab") && !e.isComposing) { e.preventDefault(); applyFloatPick(state.floatPop.idx); return; }
      if (e.key === "Escape") { state.floatPop = null; renderFloatPop(); return; }
    }
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendText(); }
  });

  host.querySelector("#btn-send")?.addEventListener("click", () => sendText());
  host.querySelector("#btn-mic")?.addEventListener("click", () => {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return showToast("请直接按 Ctrl+M 唤起原生语音听写");
    if (state.recording && speechRec) { speechRec.stop(); state.recording = false; return; }
    speechRec = new SR();
    speechRec.lang = "zh-CN";
    speechRec.continuous = true;
    speechRec.onresult = (ev) => {
      const t = [...ev.results].map((r) => r[0].transcript).join("");
      if (t) { input.value = (input.value ? input.value + " " : "") + t; resize(); }
    };
    speechRec.onend = () => { state.recording = false; };
    speechRec.start();
    state.recording = true;
    showToast("🎤 正在听写中文语音…");
  });
}

function renderDrawerDOM() {
  const host = document.getElementById("gb-drawer-host");
  if (!host) return;
  if (!state.drawerOpen) { host.innerHTML = ""; return; }
  const activeBot = state.view === "chat" && !state.activeIsGroup ? getActiveEntity() : null;
  host.innerHTML = `<aside class="gb-drawer">${renderDrawerInner(state, activeBot)}</aside>`;
  bindDrawerDOM({
    app, state, activeBot, renderDrawerDOM, refreshBootstrap, showToast,
    openCanvas: (opts) => openCanvasDoc(opts),
    dispatchToTarget: async (targetId, isGroup, text) => { await selectThread(targetId, isGroup, true); await sendText(text); },
  });
}

function renderModalHost() {
  const host = document.getElementById("gb-modal-host");
  if (!host) return;
  host.innerHTML = renderModal(state);
  bindModalDOM({ app, state, renderModalHost, renderAll, refreshBootstrap, selectThread, setView, showToast });
}

function renderAll() {
  renderSidebarDOM();
  renderMain();
  renderDrawerDOM();
  renderModalHost();
}

async function boot(initialThreadId) {
  mountShell();
  await refreshBootstrap();
  state.calMonth = getLocalNow(Date.now(), getFrontendTz()).yearMonth;
  state.drawerIndex = (await app.callServerTool({ name: "app_drawer", arguments: { action: "index" } })).structuredContent;
  if (initialThreadId) {
    await selectThread(initialThreadId, state.groups.some((g) => g.id === initialThreadId), true);
  } else {
    state.view = "today";
    renderAll();
  }
}

document.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "h") {
    e.preventDefault();
    state.privacyMode = !state.privacyMode;
    applyStudioTheme();
    renderAll();
    showToast(state.privacyMode ? "🔒 已开启防偷窥隐私遮罩" : "👁️ 已关闭隐私遮罩");
    return;
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    state.modal = { kind: "cmd", query: "" };
    renderModalHost();
  }
});

app.ontoolresult = (r) => {
  const tid = r?.structuredContent?.initialThreadId;
  if (tid) selectThread(tid, state.groups.some((g) => g.id === tid), true);
};
app.onhostcontextchanged = (ctx) => {
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

await app.connect();
const ctx = app.getHostContext();
if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
boot(null);
