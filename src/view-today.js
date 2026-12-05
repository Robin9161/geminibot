import { renderAvatarHtml } from "./avatars-data.js";
import { icon } from "./icons.js";
import { callTool, refreshDrawerIndex } from "./ui/api.js";
import {
  findBotByRole,
  fmtGreeting,
  getShortcutCmd,
  pickWorkflowGroup,
  renderViewFeedback,
  showToast as defaultShowToast,
} from "./ui/common.js";
import { escapeHtml } from "./ui/markdown.js";

export function renderTodayView(state) {
  if (state?.bootLoading && !(state.bots || []).length) {
    return `<div class="gb-stage-inner">${renderViewFeedback({
      loading: true,
      loadingText: "正在唤醒工作台与伙伴…",
    })}</div>`;
  }

  if (state?.bootError && !(state.bots || []).length) {
    return `<div class="gb-stage-inner">${renderViewFeedback({
      error: state.bootError,
      errorTitle: "工作台初始化失败",
      retryId: "today-boot-retry",
      retryLabel: "重新加载",
    })}</div>`;
  }

  const studio = state.studio || {};
  const nick = studio.userProfile?.nickname || "你";
  const mods = studio.modules || {
    records: { name: "日记与笔记" },
    board: { name: "选题看板" },
    briefs: { name: "每日简报" },
    reflect: { name: "复盘" },
  };
  const cardsCfg = studio.todayCards || {};
  const activeBots = (state.bots || []).filter((b) => !b.archived);
  const idx = state.drawerIndex || { diaries: [], dailyReports: [], topicCards: [] };
  const latestBrief = idx.dailyReports?.[0];
  const latestDiary = idx.diaries?.[0];
  const todoTopics = (idx.topicCards || []).filter((c) => !["done", "published"].includes(c.status)).slice(0, 3);
  const unreadTl = state.unreadTimelineCount || 0;
  const missedRt = state.health?.missedRoutines || [];
  const pendingAtlas = state.pendingAtlasCount || 0;
  const feishuOn = state.feishuStatus?.connected;
  const nasCfg = studio.nasBackup || {};

  return `
    <div class="gb-stage-inner" style="display:flex;flex-direction:column;gap:22px;">
      <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:14px;">
        <div style="display:flex;align-items:center;gap:10px;min-width:0;">
          <button type="button" id="btn-mobile-sb-open" class="gb-icon-btn gb-mobile-menu-btn" title="打开侧边栏" aria-label="打开侧边栏">${icon("panelOpen", 16)}</button>
          <div style="min-width:0;">
            <div style="font-size:12.5px;color:var(--fg-2);margin-bottom:4px;">${fmtGreeting(state)}，${escapeHtml(nick)}${studio.vacationMode ? " · 休假中（定时提醒已暂停）" : ""}</div>
            <h1 class="gb-row-inline" style="margin:0;font-size:22px;font-weight:700;letter-spacing:-0.01em;">${icon("sun", 22)}<span>今日</span></h1>
          </div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" id="today-open-cmd" class="gb-btn">${icon("search", 14)}<span>搜索</span><span class="gb-kbd">${getShortcutCmd()}</span></button>
          <button type="button" id="today-go-cal" class="gb-btn gb-btn-primary">${icon("calendar", 14)}<span>阅历${unreadTl ? ` (${unreadTl}条新记录)` : ""}</span></button>
        </div>
      </div>

      ${
        state.drawerIndexError
          ? `<div class="gb-card" role="alert" style="border-color:rgba(239,68,68,0.45);background:rgba(239,68,68,0.08);display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
              <span style="font-size:12.5px;color:#FCA5A5;">⚠️ 最近记录索引加载失败：${escapeHtml(state.drawerIndexError)}</span>
              <button type="button" id="today-index-retry" class="gb-mini-btn">${icon("refresh", 12)}<span>重新加载记录</span></button>
            </div>`
          : ""
      }

      ${
        pendingAtlas > 0
          ? `<div class="gb-card" style="background:linear-gradient(135deg,rgba(99,102,241,0.12),var(--accent-soft));border-color:rgba(99,102,241,0.45);display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
              <div>
                <div class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("user", 15)}<span>「我的画像」有 ${pendingAtlas} 条新整理待确认</span></div>
                <div style="font-size:12px;color:var(--fg-2);margin-top:2px;">根据最近的日记和复盘整理了几条特点，看看准不准。</div>
              </div>
              <button type="button" id="today-atlas-review" class="gb-btn gb-btn-primary"><span>去看看</span>${icon("arrowRight", 14)}</button>
            </div>`
          : ""
      }

      ${
        missedRt.length
          ? `<div class="gb-card" style="background:rgba(245,158,11,0.12);border-color:rgba(245,158,11,0.5);display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
              <div>
                <div class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("clock", 15)}<span>电脑休眠期间错过了 ${missedRt.length} 个定时任务（${missedRt.map((m) => escapeHtml(m.name)).join("、")}）</span></div>
                <div style="font-size:12px;color:var(--fg-2);margin-top:2px;">可以现在补跑一次。</div>
              </div>
              <button type="button" id="today-run-missed" class="gb-btn gb-btn-primary">${icon("play", 13)}<span>立即补跑</span></button>
            </div>`
          : ""
      }

      ${
        unreadTl > 0 && cardsCfg.catchup !== false
          ? `<div class="gb-card gb-privacy-blur" style="background:var(--accent-soft);border-color:var(--accent);display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
              <div>
                <div class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("sparkles", 15)}<span>有 ${unreadTl} 条记录还没看</span></div>
                <div style="font-size:12px;color:var(--fg-2);margin-top:2px;">不用一条条翻记录，点进「阅历」可以直接帮你总结。</div>
              </div>
              <button type="button" id="today-catchup-btn" class="gb-btn gb-btn-primary"><span>去看看</span>${icon("arrowRight", 14)}</button>
            </div>`
          : ""
      }

      ${
        cardsCfg.capture !== false
          ? `<div class="gb-card" style="display:flex;flex-direction:column;gap:12px;">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                <span class="gb-row-inline" style="font-weight:700;font-size:13.5px;">${icon("zap", 15)}<span>随手记</span></span>
                <span style="color:var(--fg-2);font-size:12.5px;">不想挑人就直接写一句，自动分给合适的伙伴</span>
              </div>
              <div style="display:flex;gap:10px;flex-wrap:wrap;">
                <input id="today-cap-in" class="gb-input" style="flex:1 1 200px;min-width:0;" value="${escapeHtml(state.todayCaptureDraft || "")}" placeholder="记一句灵感、想法或待办，回车发送（例如：对比今年桌面端 AI 工具的变化）…" />
                <button type="button" id="today-cap-send" class="gb-btn gb-btn-primary" style="flex-shrink:0;">${icon("send", 13)}<span>发送</span></button>
              </div>
              <div style="display:flex;gap:8px;flex-wrap:wrap;">
                <span style="font-size:11.5px;color:var(--fg-3);align-self:center;">发给：</span>
                ${activeBots.slice(0, 4).map((b) => `<button type="button" class="gb-mini-btn" data-cap-bot="${escapeHtml(b.id)}">送给 ${escapeHtml(b.name)}</button>`).join("")}
              </div>
            </div>`
          : ""
      }

      ${
        cardsCfg.roster !== false
          ? `<div>
              <div style="font-size:12.5px;font-weight:600;color:var(--fg-2);margin-bottom:12px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
                <span class="gb-row-inline">${icon("users", 14)}<span>我的伙伴（点头像改设定，点名字直接聊）</span></span>
                <button type="button" id="today-new-bot" class="gb-mini-btn">${icon("plus", 13)}<span>新建伙伴</span></button>
              </div>
              ${
                activeBots.length
                  ? `<div class="gb-grid-6">
                      ${activeBots
                        .map((b) => {
                          const isRun = Boolean(state.activeJobs?.[b.id]);
                          return `<div class="gb-cast-card">
                            ${b.unreadCount ? `<span class="gb-unread" style="position:absolute;top:10px;right:10px;">${b.unreadCount}</span>` : ""}
                            <button type="button" class="gb-cast-avatar-btn" data-card-profile="${escapeHtml(b.id)}" title="修改角色设定与模型" aria-label="修改 ${escapeHtml(b.name)} 设定与模型">${renderAvatarHtml(b, 68, isRun)}</button>
                            <button type="button" class="gb-cast-chat-btn" data-card-chat="${escapeHtml(b.id)}" aria-label="与 ${escapeHtml(b.name)} 对话">
                              <span class="gb-cast-name">${escapeHtml(b.name)}</span>
                              <span class="gb-cast-sub">${b.routine?.enabled ? `${escapeHtml(b.routine.time)} · ` : ""}${escapeHtml(b.speciesLabel || "")}</span>
                            </button>
                          </div>`;
                        })
                        .join("")}
                    </div>`
                  : renderViewFeedback({
                      empty: true,
                      emptyTitle: "还没有活跃伙伴",
                      emptyDesc: "点击右上角「新建伙伴」，或从已归档列表中唤醒伙伴。",
                    })
              }
            </div>`
          : ""
      }

      <div class="gb-grid-3">
        ${
          cardsCfg.briefs !== false
            ? `<div class="gb-card" style="display:flex;flex-direction:column;justify-content:space-between;gap:14px;">
                <div>
                  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
                    <span class="gb-row-inline" style="font-weight:700;font-size:13.5px;">${icon("newspaper", 15)}<span>${escapeHtml(mods.briefs?.name || "每日简报")}</span></span>
                    <span class="gb-badge-sm">${escapeHtml(latestBrief?.date || "最新")}</span>
                  </div>
                  <div style="font-size:13px;font-weight:600;margin-bottom:6px;">${escapeHtml(latestBrief?.title || "暂无简报")}</div>
                  <div style="font-size:12.5px;color:var(--fg-2);line-height:1.65;">${escapeHtml(latestBrief?.preview || "点「问选题师」就能生成今天的简报。")}</div>
                </div>
                <div style="display:flex;gap:8px;border-top:1px solid var(--bd);padding-top:12px;">
                  <button type="button" id="today-read-brief" class="gb-btn" style="flex:1;">${icon("bookOpen", 14)}<span>看全文</span></button>
                  <button type="button" id="today-ask-topic" class="gb-btn" style="flex:1;">${icon("message", 14)}<span>问选题师</span></button>
                </div>
              </div>`
            : ""
        }

        ${
          cardsCfg.records !== false
            ? `<div class="gb-card" style="display:flex;flex-direction:column;justify-content:space-between;gap:14px;">
                <div>
                  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;gap:6px;flex-wrap:wrap;">
                    <span class="gb-row-inline" style="font-weight:700;font-size:13.5px;">${icon("bookOpen", 15)}<span>${escapeHtml(mods.records?.name || "日记与笔记")}</span></span>
                    <div style="display:flex;gap:5px;align-items:center;">
                      ${
                        latestDiary
                          ? latestDiary.mood
                            ? `<span class="gb-badge-sm" style="color:var(--accent);">自评 ${escapeHtml(String(latestDiary.mood))}/5</span>`
                            : `<span class="gb-badge-sm">未自评</span>`
                          : ""
                      }
                      <span class="gb-badge-sm">共 ${escapeHtml(String(state.counts?.diaries || 0))} 篇</span>
                    </div>
                  </div>
                  <div style="font-size:13px;font-weight:600;margin-bottom:6px;">${escapeHtml(latestDiary?.title || "暂无近期日记")}</div>
                  <div class="gb-privacy-blur" style="font-size:12.5px;color:var(--fg-2);line-height:1.65;">${escapeHtml(latestDiary?.preview || "给「日记师」发两句口语原话，会自动留档并整理要点。")}</div>
                  ${
                    latestDiary?.relPath
                      ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;margin-top:10px;padding:6px 8px;border-radius:9px;background:var(--bg-1);border:1px solid var(--bd);">
                          <span style="font-size:11px;color:var(--fg-2);">今日心情自评</span>
                          <div style="display:flex;gap:4px;">
                            ${[1, 2, 3, 4, 5]
                              .map((n) => {
                                const curMood = Number(latestDiary.mood);
                                const isSel = Number.isInteger(curMood) && curMood === n;
                                return `<button type="button" class="gb-mini-btn ${isSel ? "active" : ""}" style="padding:0 7px;height:22px;font-size:11px;${isSel ? "border-color:var(--accent);color:var(--accent);background:var(--accent-soft);" : ""}" data-today-mood="${n}" data-today-mood-rel="${escapeHtml(latestDiary.relPath)}" data-today-mood-cur="${escapeHtml(String(latestDiary.mood ?? ""))}">${n}</button>`;
                              })
                              .join("")}
                          </div>
                        </div>`
                      : ""
                  }
                </div>
                <div style="display:flex;gap:8px;border-top:1px solid var(--bd);padding-top:12px;">
                  <button type="button" id="today-read-diary" class="gb-btn" style="flex:1;">${icon("fileText", 14)}<span>看全文</span></button>
                  <button type="button" id="today-ask-diary" class="gb-btn" style="flex:1;">${icon("edit", 14)}<span>写一篇</span></button>
                </div>
              </div>`
            : ""
        }

        ${
          cardsCfg.board !== false
            ? `<div class="gb-card" style="display:flex;flex-direction:column;justify-content:space-between;gap:14px;">
                <div>
                  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;">
                    <span class="gb-row-inline" style="font-weight:700;font-size:13.5px;">${icon("kanban", 15)}<span>${escapeHtml(mods.board?.name || "选题看板")}</span></span>
                    <span class="gb-badge-sm">${state.counts?.topicsTodo || 0} 待推进</span>
                  </div>
                  <div style="display:flex;flex-direction:column;gap:8px;">
                    ${
                      todoTopics.length
                        ? todoTopics
                            .map(
                              (t) => `<div style="padding:8px 10px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);font-size:12.5px;">
                                <div style="font-weight:600;line-height:1.45;">${escapeHtml(t.title)}</div>
                                <div style="font-size:11px;color:var(--accent);margin-top:2px;">${escapeHtml(t.category)}</div>
                              </div>`
                            )
                            .join("")
                        : `<div style="font-size:12px;color:var(--fg-3);">暂无待推进卡片</div>`
                    }
                  </div>
                </div>
                <div style="display:flex;gap:8px;border-top:1px solid var(--bd);padding-top:12px;">
                  <button type="button" id="today-open-board" class="gb-btn" style="flex:1;">${icon("kanban", 14)}<span>看全部看板</span></button>
                  <button type="button" id="today-go-group" class="gb-btn gb-btn-primary" style="flex:1;">${icon("users", 14)}<span>进群聊</span></button>
                </div>
              </div>`
            : ""
        }
      </div>

      <div class="gb-card" style="display:flex;flex-direction:column;gap:12px;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
          <span class="gb-row-inline" style="font-weight:700;font-size:13.5px;">${icon("clock", 15)}<span>记忆回响 · 历史上的今天 / N 个月前</span></span>
          <span style="font-size:11.5px;color:var(--fg-3);">来自真实日记、摘要与画像快照的时间对照</span>
        </div>
        ${
          (state.onThisDay || []).length
            ? `<div class="gb-otd-grid">
                ${(state.onThisDay || [])
                  .slice(0, 4)
                  .map(
                    (c) => `<button type="button" class="gb-hit-btn" style="margin-bottom:0;display:flex;flex-direction:column;gap:5px;" ${
                      c.relPath
                        ? `data-otd-rel="${escapeHtml(c.relPath)}"`
                        : `data-otd-snap="1"`
                    }>
                      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;width:100%;">
                        <span class="gb-badge-sm" style="color:var(--accent);">${escapeHtml(c.label || "历史回顾")}</span>
                        <span style="font-size:11px;color:var(--fg-3);">${escapeHtml(c.date || "")}</span>
                      </div>
                      <div style="font-weight:600;font-size:12.5px;line-height:1.45;">${escapeHtml(c.title || "历史记录")}</div>
                      <div class="gb-privacy-blur" style="font-size:11.5px;color:var(--fg-2);line-height:1.55;">${escapeHtml(c.excerpt || "")}</div>
                    </button>`
                  )
                  .join("")}
              </div>`
            : `<div style="padding:12px 14px;border-radius:10px;background:var(--bg-1);border:1px dashed var(--bd);font-size:12px;color:var(--fg-3);">继续记录几天后，这里会映出你的时间对照</div>`
        }
      </div>

      <div class="gb-card" style="padding:12px 18px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;font-size:12px;">
        <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
          <button type="button" id="today-go-feishu" class="gb-mini-btn">${icon("smartphone", 13)}<span>飞书：${feishuOn ? '<span style="color:#10B981;">● 已连接</span>' : "未连接 / 点此配置"}</span></button>
          <button type="button" id="today-go-nas" class="gb-mini-btn">${icon("hardDrive", 13)}<span>NAS 备份：${nasCfg.lastSyncAt ? `上次 ${escapeHtml(nasCfg.lastSyncAt)}` : "点此设置同步"}</span></button>
        </div>
        <button type="button" id="today-sync-nas" class="gb-mini-btn" style="color:var(--accent);">${icon("refresh", 13)}<span>立即备份</span></button>
      </div>
    </div>
  `;
}

export function bindTodayView(ctx) {
  const {
    app,
    state,
    setView,
    renderMain,
    selectThread,
    openBotArchiveCard,
    openCmd,
    openDrawerFor,
    showToast = defaultShowToast,
    refreshBootstrap,
    onRetryBoot,
    renderSidebarDOM,
  } = ctx;
  const host = document.getElementById("gb-stage-scroll");
  if (!host) return;

  host.querySelector("#btn-mobile-sb-open")?.addEventListener("click", () => {
    state.mobileSidebarOpen = true;
    renderSidebarDOM?.();
  });
  host.querySelector("#today-boot-retry")?.addEventListener("click", () => {
    onRetryBoot?.();
  });
  host.querySelector("#today-index-retry")?.addEventListener("click", async () => {
    await refreshDrawerIndex({ app, state, showToast, renderMain });
  });

  host.querySelector("#today-atlas-review")?.addEventListener("click", () => setView("atlas"));
  host.querySelector("#today-open-cmd")?.addEventListener("click", openCmd);
  host.querySelector("#today-go-feishu")?.addEventListener("click", () => {
    state.diyTab = "feishu";
    setView("diy");
  });
  host.querySelector("#today-go-nas")?.addEventListener("click", () => {
    state.diyTab = "nas";
    setView("diy");
  });
  host.querySelector("#today-sync-nas")?.addEventListener("click", async () => {
    const cfg = state.studio?.nasBackup || {};
    if (!cfg.webdavUrl && !cfg.mountPath && !cfg.sshHost) {
      state.diyTab = "nas";
      setView("diy");
      return showToast("请先填写 NAS 连接地址或同步文件夹路径");
    }
    showToast("🔄 正在备份到 NAS…");
    const res = await callTool(app, "app_nas_backup", { action: "sync_now" }, { actionLabel: "NAS 备份", showToast });
    if (!res.ok) return;
    await refreshBootstrap?.();
    showToast(`✅ ${res.data?.message || "备份完成"}`);
  });
  host.querySelector("#today-run-missed")?.addEventListener("click", async () => {
    const res = await callTool(
      app,
      "app_health",
      { action: "run_missed_routines" },
      { actionLabel: "补跑例行任务", showToast }
    );
    if (!res.ok) return;
    await refreshBootstrap?.();
    showToast(`⏰ 已开始补跑：${(res.data?.started || []).join("、")}`);
  });
  host.querySelector("#today-go-cal")?.addEventListener("click", () => setView("calendar"));
  host.querySelector("#today-catchup-btn")?.addEventListener("click", () => setView("calendar"));
  host.querySelector("#today-new-bot")?.addEventListener("click", () => ctx.openNewBotModal?.());

  const capIn = host.querySelector("#today-cap-in");
  const sendCapture = async (targetBotId = null) => {
    const rawVal = capIn ? capIn.value : state.todayCaptureDraft || "";
    const val = rawVal.trim();
    if (!val) return showToast("先输入一句话想法");

    const sendBtn = host.querySelector("#today-cap-send");
    if (sendBtn) sendBtn.disabled = true;
    let res;
    try {
      res = await callTool(
        app,
        "app_quick_capture",
        { text: val, targetBotId },
        {
          actionLabel: "发送随手记",
          showToast,
          onRetry: () => sendCapture(targetBotId),
        }
      );
    } finally {
      if (sendBtn) sendBtn.disabled = false;
    }

    if (!res.ok) {
      state.todayCaptureDraft = rawVal;
      if (capIn) capIn.value = rawVal;
      return res;
    }

    state.todayCaptureDraft = "";
    if (capIn) capIn.value = "";
    const out = res.data || {};
    await Promise.all([
      refreshDrawerIndex({ app, state }),
      refreshBootstrap ? refreshBootstrap() : Promise.resolve(),
    ]);
    renderMain?.();

    const isGroupTarget = Boolean(out.targetIsGroup || (state.groups || []).some((g) => g.id === out.targetId));
    showToast(`⚡ 已发给「${out.targetName || "伙伴"}」并记入阅历`, {
      actionLabel: out.targetId ? "点此前往对话" : "",
      onAction: out.targetId ? () => selectThread(out.targetId, isGroupTarget, true) : null,
    });
    return res;
  };

  capIn?.addEventListener("input", () => {
    state.todayCaptureDraft = capIn.value;
  });
  host.querySelector("#today-cap-send")?.addEventListener("click", () => sendCapture(null));
  capIn?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) sendCapture(null);
  });
  host.querySelectorAll("[data-cap-bot]").forEach((b) => {
    b.addEventListener("click", () => sendCapture(b.dataset.capBot));
  });

  host.querySelectorAll("[data-card-profile]").forEach((el) => {
    el.addEventListener("click", () => openBotArchiveCard(el.dataset.cardProfile));
  });
  host.querySelectorAll("[data-card-chat]").forEach((el) => {
    el.addEventListener("click", () => selectThread(el.dataset.cardChat, false, true));
  });

  const topicBot = findBotByRole(state.bots, "topic", { fallbackFirst: true });
  const diaryBot = findBotByRole(state.bots, "diary", { fallbackFirst: true });
  host.querySelector("#today-read-brief")?.addEventListener("click", () => {
    openDrawerFor({ tab: "briefs", relPath: state.drawerIndex?.dailyReports?.[0]?.relPath });
  });
  host.querySelector("#today-ask-topic")?.addEventListener("click", () => {
    if (topicBot) selectThread(topicBot.id, false, true);
    else showToast("⚠️ 暂无可用伙伴，请先新建或唤醒伙伴");
  });
  host.querySelector("#today-read-diary")?.addEventListener("click", () => {
    openDrawerFor({ tab: "records", relPath: state.drawerIndex?.diaries?.[0]?.relPath });
  });
  host.querySelectorAll("[data-today-mood]").forEach((b) => {
    b.addEventListener("click", async () => {
      const n = Number(b.dataset.todayMood);
      const cur = b.dataset.todayMoodCur ? Number(b.dataset.todayMoodCur) : null;
      const nextMood = cur === n ? null : n;
      const res = await callTool(
        app,
        "app_drawer",
        { action: "set_diary_mood", relPath: b.dataset.todayMoodRel, mood: nextMood },
        { actionLabel: "保存情绪自评", showToast }
      );
      if (!res.ok) return;
      await refreshDrawerIndex({ app, state });
      await refreshBootstrap?.();
      if (renderMain) renderMain();
      else setView("today");
      showToast(nextMood ? `✓ 已记录情绪自评 ${nextMood}/5` : "已清除情绪自评");
    });
  });
  host.querySelector("#today-ask-diary")?.addEventListener("click", () => {
    if (diaryBot) selectThread(diaryBot.id, false, true);
    else showToast("⚠️ 暂无可用伙伴，请先新建或唤醒伙伴");
  });
  host.querySelectorAll("[data-otd-rel]").forEach((el) => {
    el.addEventListener("click", () => openDrawerFor({ relPath: el.dataset.otdRel }));
  });
  host.querySelectorAll("[data-otd-snap]").forEach((el) => {
    el.addEventListener("click", () => setView("atlas"));
  });
  host.querySelector("#today-open-board")?.addEventListener("click", () => openDrawerFor({ tab: "board" }));
  host.querySelector("#today-go-group")?.addEventListener("click", () => {
    const grp = pickWorkflowGroup(state);
    if (grp) selectThread(grp.id, true, true);
    else showToast("⚠️ 暂无可用群聊，请先在侧栏新建群聊");
  });
}
