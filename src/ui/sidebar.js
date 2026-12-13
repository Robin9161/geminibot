import { renderAvatarHtml } from "../avatars-data.js";
import { icon, brandMark } from "../icons.js";
import { APP_VERSION } from "../lib/version.mjs";
import { callTool } from "./api.js";
import {
  applyStudioTheme,
  botById,
  getGlobalActivityState,
  SHORTCUT_CMD,
  SHORTCUT_PRIVACY,
  showToast,
} from "./common.js";
import { escapeHtml } from "./markdown.js";

export function renderSidebarHtml(state) {
  const col = Boolean(state.sidebarCollapsed) && !state.mobileSidebarOpen;
  const sectionBotIds = new Set((state.sections || []).flatMap((s) => s.botIds || []));
  const sortFn = (a, b) =>
    Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || (b.updatedAt || 0) - (a.updatedAt || 0);
  const mainBots = (state.bots || []).filter((b) => !b.archived && !sectionBotIds.has(b.id)).sort(sortFn);
  const archivedBots = (state.bots || []).filter((b) => b.archived);
  const pack = state.industryPacks?.[state.studio?.industryPreset] || {};
  const activePackMeta = (state.rolePacks || []).find((p) => p.id === state.studio?.activeIndustryPack);
  const brandSubLabel = pack.name || activePackMeta?.name || "个人工作台";
  const healthOverall = state.health?.overall || "ok";

  const botItem = (b, showWake = false) => {
    const isAct = state.view === "chat" && !state.activeIsGroup && state.activeThreadId === b.id;
    const isRun = Boolean(state.activeJobs?.[b.id]);
    const isPrivateBot = b.drawerKind === "diary" || b.drawerKind === "reflect";
    return `<div class="gb-thread-row ${isAct ? "active" : ""}">
      <button type="button" class="gb-thread-item ${isAct ? "active" : ""}" data-tid="${escapeHtml(b.id)}" data-grp="0" aria-current="${isAct ? "page" : "false"}" title="${escapeHtml(b.name)} · ${escapeHtml(b.speciesLabel || "")}">
        ${renderAvatarHtml(b, col ? 34 : 30, isRun)}
        ${
          col
            ? ""
            : `<span class="gb-item-body ${isPrivateBot ? "gb-privacy-blur" : ""}">
                <span class="gb-item-row">
                  <span class="gb-item-name gb-row-inline" style="gap:4px;">${b.pinned ? `<span style="color:var(--accent);display:inline-flex;">${icon("pin", 11)}</span>` : ""}<span>${escapeHtml(b.name)}</span></span>
                  ${b.unreadCount ? `<span class="gb-unread">${b.unreadCount}</span>` : ""}
                </span>
                <span class="gb-item-sub">${b.routine?.enabled ? `${escapeHtml(b.routine.time)} · ` : ""}${escapeHtml(b.speciesLabel || b.tagline || "")}</span>
              </span>`
        }
      </button>
      ${!col && showWake ? `<button type="button" class="gb-mini-btn gb-wake-btn" data-wake="${escapeHtml(b.id)}" aria-label="唤醒 ${escapeHtml(b.name)}">唤醒</button>` : ""}
    </div>`;
  };

  return `
    <div class="gb-sb-top">
      ${
        col
          ? `<button type="button" id="btn-sb-col" class="gb-icon-btn" title="展开侧栏" aria-label="展开侧栏">${icon("panelOpen", 16)}</button>
             <button type="button" id="btn-health" class="gb-icon-btn" title="运行状态与检查" aria-label="运行状态与检查"><span class="gb-health-dot ${healthOverall}"></span></button>`
          : `<div class="gb-sb-brand-row">
               <div class="gb-brand">${brandMark(30)}<div style="min-width:0;"><div class="gb-brand-name">GeminiBot</div><div class="gb-brand-sub">${escapeHtml(brandSubLabel)}</div></div></div>
               <div class="gb-sb-icon-row">
                 <button type="button" id="btn-health" class="gb-icon-btn" title="运行状态与检查" aria-label="运行状态与检查"><span class="gb-health-dot ${healthOverall}"></span></button>
                 <button type="button" id="btn-privacy" class="gb-icon-btn" title="隐私遮罩 (${SHORTCUT_PRIVACY})" aria-label="切换隐私遮罩" aria-pressed="${state.privacyMode ? "true" : "false"}">${icon(state.privacyMode ? "eyeOff" : "eye", 15)}</button>
                 <button type="button" id="btn-sb-col" class="gb-icon-btn gb-sb-desktop-col" title="收起侧栏" aria-label="收起侧栏">${icon("panelClose", 15)}</button>
                 <button type="button" id="btn-sb-mobile-close" class="gb-icon-btn gb-sb-mobile-close" title="关闭侧栏" aria-label="关闭侧栏">${icon("x", 15)}</button>
               </div>
             </div>
             <button type="button" id="btn-sb-cmd" class="gb-sb-search" title="搜索与指令 (${SHORTCUT_CMD})">
               <span class="gb-sb-search-l">${icon("search", 14)}<span>搜索伙伴、内容或页面…</span></span>
               <span class="gb-kbd">${SHORTCUT_CMD}</span>
             </button>`
      }
    </div>
    <nav class="gb-sb-nav" aria-label="主视图导航">
      <button type="button" class="gb-nav-btn ${state.view === "today" ? "active" : ""}" data-nav="today" aria-current="${state.view === "today" ? "page" : "false"}" title="今日"><span class="gb-nav-left">${icon("sun", 16)}${col ? "" : "<span>今日</span>"}</span></button>
      <button type="button" class="gb-nav-btn ${state.view === "atlas" ? "active" : ""}" data-nav="atlas" aria-current="${state.view === "atlas" ? "page" : "false"}" title="我的画像"><span class="gb-nav-left">${icon("user", 16)}${col ? "" : "<span>我的画像</span>"}</span></button>
      <button type="button" class="gb-nav-btn ${state.view === "calendar" ? "active" : ""}" data-nav="calendar" aria-current="${state.view === "calendar" ? "page" : "false"}" title="阅历">
        <span class="gb-nav-left">${icon("calendar", 16)}${col ? "" : "<span>阅历</span>"}</span>
        ${!col && state.unreadTimelineCount ? `<span class="gb-unread">${state.unreadTimelineCount}</span>` : ""}
      </button>
      <button type="button" class="gb-nav-btn ${state.view === "diy" ? "active" : ""}" data-nav="diy" aria-current="${state.view === "diy" ? "page" : "false"}" title="DIY"><span class="gb-nav-left">${icon("sliders", 16)}${col ? "" : "<span>DIY</span>"}</span></button>
    </nav>
    <div class="gb-sb-scroll">
      ${(state.sections || [])
        .map((sec) => {
          const sbots = (sec.botIds || []).map((id) => botById(state, id)).filter((b) => b && !b.archived);
          if (!sbots.length) return "";
          return `<button type="button" class="gb-sec-head gb-sec-head-btn" data-sec-tog="${escapeHtml(sec.id)}" aria-expanded="${sec.collapsed ? "false" : "true"}">
            ${col ? icon("folder", 14) : `<span class="gb-row-inline">${icon(sec.collapsed ? "chevronRight" : "chevronDown", 13)}<span>${escapeHtml(sec.name)}</span></span><span>${sbots.length}</span>`}
          </button>
          ${sec.collapsed ? "" : sbots.map((b) => botItem(b)).join("")}`;
        })
        .join("")}

      ${mainBots.length ? `<div class="gb-sec-head gb-sec-label">${col ? icon("sparkles", 14) : `<span>未分组伙伴</span><span>${mainBots.length}</span>`}</div>${mainBots.map((b) => botItem(b)).join("")}` : ""}

      <div class="gb-sec-head gb-sec-label">
        ${col ? icon("users", 14) : `<span>群聊 · ${(state.groups || []).length}</span><button type="button" id="btn-new-grp" class="gb-icon-btn" style="width:22px;height:22px;border-radius:6px;" title="新建群聊" aria-label="新建群聊">${icon("plus", 13)}</button>`}
      </div>
      ${(state.groups || [])
        .map((g) => {
          const isAct = state.view === "chat" && state.activeIsGroup && state.activeThreadId === g.id;
          const isRun = Boolean(state.activeJobs?.[g.id]);
          const leadBot = botById(state, g.memberIds?.[0]) || { avatarId: g.avatarId || "topic", color: g.color };
          return `<div class="gb-thread-row ${isAct ? "active" : ""}">
            <button type="button" class="gb-thread-item ${isAct ? "active" : ""}" data-tid="${escapeHtml(g.id)}" data-grp="1" aria-current="${isAct ? "page" : "false"}" title="${escapeHtml(g.name)}">
              ${renderAvatarHtml(leadBot, col ? 34 : 30, isRun)}
              ${
                col
                  ? ""
                  : `<span class="gb-item-body">
                      <span class="gb-item-row">
                        <span class="gb-item-name">${escapeHtml(g.name)}</span>
                        <span class="gb-badge-sm" style="flex-shrink:0;">${icon(g.mode === "pipeline" ? "gitBranch" : g.mode === "arena" ? "zap" : "users", 11)}${(g.memberIds || []).length}</span>
                      </span>
                      <span class="gb-item-sub">${escapeHtml(g.lastPreview || g.description || "")}</span>
                    </span>`
              }
            </button>
          </div>`;
        })
        .join("")}

      ${
        archivedBots.length
          ? `<button type="button" class="gb-sec-head gb-sec-head-btn" id="btn-tog-arch" aria-expanded="${state.showArchived ? "true" : "false"}">${col ? icon("archive", 14) : `<span class="gb-row-inline">${icon(state.showArchived ? "chevronDown" : "chevronRight", 13)}<span>已归档工具</span></span><span>${archivedBots.length}</span>`}</button>
             ${!col && state.showArchived ? archivedBots.map((b) => botItem(b, true)).join("") : ""}`
          : ""
      }
    </div>
    <div class="gb-sb-foot">
      ${
        (() => {
          const act = getGlobalActivityState();
          const runningJobs = Object.values(state.activeJobs || {}).filter((j) => j && j.status !== "paused_approval").length;
          const isBusy = act.count > 0 || runningJobs > 0;
          const healthTone = state.recoveryMode || healthOverall === "error" ? "error" : healthOverall === "warn" ? "warn" : "ok";
          const idleLabel = state.recoveryMode
            ? "只读恢复模式"
            : healthTone === "error"
            ? "状态异常"
            : runningJobs > 0
            ? `${runningJobs} 个对话生成中`
            : "插件就绪";
          const displayLabel = act.count > 0
            ? `${act.labels[act.labels.length - 1] || "处理中"}…`
            : idleLabel;
          const cs = state.clusterSummary;
          const roleBadge = cs?.holdingFeishuHost
            ? "👑 主控"
            : cs?.feishuRole === "standby"
            ? "🛡️ 备援"
            : cs?.feishuRole === "worker"
            ? "⚙️ 工作机"
            : state.feishuStatus?.connected
            ? "飞书在线"
            : state.studio?.nasBackup?.lastSyncAt
            ? `同步 ${String(state.studio.nasBackup.lastSyncAt).slice(-5)}`
            : "点击体检";
          if (col) return "";
          return `<button type="button" id="gb-sb-status" class="gb-sb-status ${isBusy ? "is-busy" : ""} tone-${healthTone}" title="插件实时运行状态（点击查看完整体检与配额）">
            <span class="gb-sb-status-l">
              <span class="gb-pulse-dot ${isBusy ? "busy" : healthTone}"></span>
              <span id="gb-sb-activity-txt" data-idle-label="${escapeHtml(idleLabel)}">${escapeHtml(displayLabel)}</span>
            </span>
            <span class="gb-sb-status-r">${escapeHtml(roleBadge)}</span>
          </button>`;
        })()
      }
      ${
        (() => {
          const cs = state.clusterSummary;
          if (!cs?.bidirectionalActive) return "";
          const onCnt = cs.onlineDevices || 1;
          const confCnt = cs.conflictsCount || 0;
          const isWarn = Boolean(cs.clusterMismatch || cs.lastError || confCnt > 0);
          const roleText = cs.holdingFeishuHost
            ? "👑 主控"
            : cs.feishuRole === "standby"
            ? "🛡️ 备援"
            : cs.feishuRole === "worker"
            ? "⚙️ 工作机"
            : "⏳ 待接管";
          return col
            ? `<button type="button" id="btn-sb-cluster" class="gb-icon-btn" style="margin-bottom:6px;${isWarn ? "color:#F59E0B;" : ""}" title="多设备双向同步（${onCnt} 台在线 · ${roleText}${confCnt ? ` · 冲突 ${confCnt}` : ""}）" aria-label="多设备同步状态">${icon("hardDrive", 15)}</button>
               <button type="button" id="btn-sb-sync-now" class="gb-icon-btn" style="margin-bottom:6px;" ${state.manualSyncing ? "disabled" : ""} title="手动立即与共享库双向同步" aria-label="手动双向同步">${icon("refresh", 14)}</button>`
            : `<div style="display:flex;align-items:center;gap:5px;margin-bottom:6px;">
                <button type="button" id="btn-sb-cluster" class="gb-mini-btn" style="flex:1;min-width:0;justify-content:space-between;padding:0 9px;${isWarn ? "border-color:rgba(245,158,11,0.55);color:#F59E0B;" : ""}" title="点击管理绿联 NAS 同步与多设备状态">
                  <span>${isWarn ? "⚠️" : "☁️"} ${onCnt} 台在线${confCnt ? ` · 冲突 ${confCnt}` : ""}</span>
                  <span style="font-size:10.5px;opacity:0.85;">${roleText}</span>
                </button>
                <button type="button" id="btn-sb-sync-now" class="gb-mini-btn" style="flex-shrink:0;padding:0 8px;" ${state.manualSyncing ? "disabled" : ""} title="手动立即双向同步共享数据库（上传本机并拉取其他设备最新数据）" aria-label="手动双向同步">
                  ${icon("refresh", 12)}<span>${state.manualSyncing ? "同步中" : "同步"}</span>
                </button>
              </div>`;
        })()
      }
      ${
        col
          ? `<button type="button" id="btn-new-bot" class="gb-icon-btn" title="新建伙伴" aria-label="新建伙伴">${icon("plus", 16)}</button>`
          : `<div style="display:flex;align-items:center;gap:6px;">
              <button type="button" id="btn-new-bot" class="gb-btn" style="flex:1;">${icon("plus", 14)}<span>新建伙伴</span></button>
              <button type="button" id="btn-new-sec" class="gb-icon-btn" style="width:34px;height:34px;border:1px solid var(--bd);background:var(--bg-2);" title="新建板块" aria-label="新建板块">${icon("folder", 15)}</button>
              <button type="button" id="btn-sb-theme" class="gb-icon-btn" style="width:34px;height:34px;border:1px solid var(--bd);background:var(--bg-2);" title="切换暖纸白 / 深石墨" aria-label="切换主题皮肤">${icon(state.studio?.theme === "paper" ? "moon" : "sun", 15)}</button>
            </div>`
      }
      ${(() => {
        const upd = state.updateInfo || null;
        const curVer = upd?.currentVersion || APP_VERSION;
        const pendingVer = upd?.pendingReloadVersion || "";
        const hasNew = Boolean(upd?.hasUpdate && !upd?.dismissed && upd?.latest?.version);
        const showAlert = Boolean(pendingVer || hasNew);
        if (col) {
          return `<button type="button" id="btn-sb-update" class="gb-icon-btn gb-sb-ver-icon ${showAlert ? "has-update" : ""}" style="margin-top:6px;position:relative;" title="${pendingVer ? `已安装 v${escapeHtml(pendingVer)}，请重载插件生效` : hasNew ? `发现新版本 v${escapeHtml(upd.latest.version)}，点击查看更新汇报` : `GeminiBot v${escapeHtml(curVer)} · 检查更新`}" aria-label="版本与更新">
            ${icon(pendingVer ? "refresh" : "download", 14)}
            ${showAlert ? `<span class="gb-upd-dot"></span>` : ""}
          </button>`;
        }
        if (pendingVer) {
          return `<button type="button" id="btn-sb-update" class="gb-sb-ver-btn is-reload" title="新版本已安装完成，点击查看重载提示">
            <span>🔄 已装 v${escapeHtml(pendingVer)}</span>
            <span class="gb-sb-ver-pill reload">待重载</span>
          </button>`;
        }
        if (hasNew) {
          return `<button type="button" id="btn-sb-update" class="gb-sb-ver-btn has-update" title="发现新版本 v${escapeHtml(upd.latest.version)}，点击查看更新汇报并一键升级">
            <span>v${escapeHtml(curVer)} → <strong>v${escapeHtml(upd.latest.version)}</strong></span>
            <span class="gb-sb-ver-pill new">有新版</span>
          </button>`;
        }
        return `<button type="button" id="btn-sb-update" class="gb-sb-ver-btn" title="查看当前版本功能汇报与检查更新">
          <span>v${escapeHtml(curVer)}</span>
          <span style="opacity:0.75;">版本与更新</span>
        </button>`;
      })()}
    </div>
  `;
}

export function renderSidebarDOM(ctx) {
  const { app, state, setView, selectThread, refreshBootstrap, renderAll, renderModalHost } = ctx;
  const host = document.getElementById("gb-sidebar-host");
  const backdrop = document.getElementById("gb-sb-backdrop");
  if (!host) return;

  const col = Boolean(state.sidebarCollapsed) && !state.mobileSidebarOpen;
  host.className = `gb-sidebar${col ? " collapsed" : ""}${state.mobileSidebarOpen ? " mobile-open" : ""}`;
  if (backdrop) {
    backdrop.classList.toggle("visible", Boolean(state.mobileSidebarOpen));
    backdrop.setAttribute("aria-hidden", state.mobileSidebarOpen ? "false" : "true");
    if (!backdrop.dataset.boundBackdrop) {
      backdrop.dataset.boundBackdrop = "1";
      backdrop.addEventListener("click", () => {
        state.mobileSidebarOpen = false;
        renderSidebarDOM(ctx);
      });
    }
  }

  const prevScroll = host.querySelector(".gb-sb-scroll")?.scrollTop || 0;
  const nextHtml = renderSidebarHtml(state);
  if (host._lastRenderedHtml === nextHtml && host.childElementCount > 0) {
    return;
  }
  host._lastRenderedHtml = nextHtml;
  host.innerHTML = nextHtml;
  const sc = host.querySelector(".gb-sb-scroll");
  if (sc) sc.scrollTop = prevScroll;

  const closeMobileIfOpen = () => {
    if (state.mobileSidebarOpen) state.mobileSidebarOpen = false;
  };

  host.querySelector("#btn-sb-cluster")?.addEventListener("click", () => {
    closeMobileIfOpen();
    state.diyTab = "nas";
    setView("diy");
  });
  host.querySelector("#btn-sb-sync-now")?.addEventListener("click", async () => {
    if (state.manualSyncing) return;
    closeMobileIfOpen();
    state.manualSyncing = true;
    renderSidebarDOM(ctx);
    try {
      const res = await callTool(
        app,
        "app_nas_backup",
        { action: "sync_now" },
        { actionLabel: "双端手动同步", showToast, timeoutMs: 180_000 }
      );
      if (!res.ok) return;
      await refreshBootstrap();
      if (typeof ctx.onAfterManualSync === "function") {
        await ctx.onAfterManualSync(res.data || {});
      } else {
        renderAll();
      }
      showToast(`✅ ${res.data?.message || "双端数据同步完成"}`);
    } finally {
      state.manualSyncing = false;
      renderSidebarDOM(ctx);
    }
  });
  host.querySelector("#btn-sb-update")?.addEventListener("click", () => {
    closeMobileIfOpen();
    state.updateInstallError = "";
    state.modal = { kind: "update", mode: "update" };
    renderModalHost();
  });
  host.querySelector("#btn-sb-col")?.addEventListener("click", () => {
    state.sidebarCollapsed = !state.sidebarCollapsed;
    renderSidebarDOM(ctx);
  });
  host.querySelector("#btn-sb-mobile-close")?.addEventListener("click", () => {
    state.mobileSidebarOpen = false;
    renderSidebarDOM(ctx);
  });
  const openHealthModal = async () => {
    closeMobileIfOpen();
    state.modal = { kind: "health", loading: true, error: "" };
    renderModalHost();
    const res = await callTool(
      app,
      "app_health",
      { action: "check", forceRefresh: false },
      { silent: true, trackActivity: true, actionLabel: "运行状态体检" }
    );
    if (!state.modal || state.modal.kind !== "health") return;
    state.modal.loading = false;
    if (!res.ok) {
      state.modal.error = res.error;
    } else if (res.data?.health) {
      state.health = res.data.health;
    }
    renderModalHost();
  };
  host.querySelector("#btn-health")?.addEventListener("click", openHealthModal);
  host.querySelector("#gb-sb-status")?.addEventListener("click", openHealthModal);
  host.querySelector("#btn-privacy")?.addEventListener("click", () => {
    state.privacyMode = !state.privacyMode;
    applyStudioTheme(state);
    renderAll();
    showToast(state.privacyMode ? `🔒 已开启防偷窥隐私遮罩 (${SHORTCUT_PRIVACY} 恢复)` : "👁️ 已关闭隐私遮罩");
  });
  host.querySelector("#btn-sb-cmd")?.addEventListener("click", () => {
    closeMobileIfOpen();
    state.modal = { kind: "cmd", query: "", selIdx: 0 };
    renderModalHost();
  });
  host.querySelectorAll("[data-nav]").forEach((b) =>
    b.addEventListener("click", () => {
      closeMobileIfOpen();
      setView(b.dataset.nav);
    })
  );
  host.querySelectorAll(".gb-thread-item").forEach((el) => {
    el.addEventListener("click", () => {
      closeMobileIfOpen();
      selectThread(el.dataset.tid, el.dataset.grp === "1", true);
    });
  });
  host.querySelectorAll("[data-wake]").forEach((b) => {
    b.addEventListener("click", async () => {
      const botId = b.dataset.wake;
      const targetBot = botById(state, botId);
      const prevArchived = targetBot ? Boolean(targetBot.archived) : true;
      if (targetBot) {
        targetBot.archived = false;
        renderSidebarDOM(ctx);
      }
      const res = await callTool(
        app,
        "app_manage_bot",
        { action: "toggle_archive", botId },
        { actionLabel: "唤醒角色", showToast }
      );
      if (!res.ok) {
        if (targetBot) {
          targetBot.archived = prevArchived;
          renderSidebarDOM(ctx);
        }
        return;
      }
      showToast("已唤醒角色");
      void refreshBootstrap().then(() => renderSidebarDOM(ctx));
    });
  });
  host.querySelectorAll("[data-sec-tog]").forEach((el) => {
    el.addEventListener("click", async () => {
      const secId = el.dataset.secTog;
      const sec = (state.sections || []).find((s) => s.id === secId);
      const prevCollapsed = sec ? Boolean(sec.collapsed) : false;
      if (sec) {
        sec.collapsed = !prevCollapsed;
        renderSidebarDOM(ctx);
      }
      const res = await callTool(
        app,
        "app_manage_section",
        { action: "toggle_collapse", sectionId: secId },
        { actionLabel: "切换板块折叠", showToast }
      );
      if (!res.ok) {
        if (sec) {
          sec.collapsed = prevCollapsed;
          renderSidebarDOM(ctx);
        }
        return;
      }
      if (!sec) {
        await refreshBootstrap();
        renderSidebarDOM(ctx);
      }
    });
  });
  host.querySelector("#btn-tog-arch")?.addEventListener("click", () => {
    state.showArchived = !state.showArchived;
    renderSidebarDOM(ctx);
  });
  host.querySelector("#btn-new-bot")?.addEventListener("click", () => {
    closeMobileIfOpen();
    state.modal = { kind: "bot", botId: null };
    renderModalHost();
  });
  host.querySelector("#btn-new-grp")?.addEventListener("click", () => {
    closeMobileIfOpen();
    state.modal = { kind: "group", groupId: null };
    renderModalHost();
  });
  host.querySelector("#btn-new-sec")?.addEventListener("click", () => {
    closeMobileIfOpen();
    state.modal = { kind: "section" };
    renderModalHost();
  });
  host.querySelector("#btn-sb-theme")?.addEventListener("click", async () => {
    const prevTheme = state.studio?.theme === "paper" ? "paper" : "graphite";
    const next = prevTheme === "paper" ? "graphite" : "paper";
    state.studio = { ...(state.studio || {}), theme: next };
    applyStudioTheme(state);
    renderAll();
    const res = await callTool(
      app,
      "app_studio_config",
      { action: "update_studio", data: { theme: next } },
      { actionLabel: "切换主题皮肤", showToast }
    );
    if (!res.ok) {
      state.studio = { ...(state.studio || {}), theme: prevTheme };
      applyStudioTheme(state);
      renderAll();
      return;
    }
    showToast(next === "paper" ? "☀️ 已切换为暖纸白主题" : "🌙 已切换为深石墨主题");
  });
}
