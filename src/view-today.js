import { renderAvatarHtml } from "./avatars-data.js";
import { icon } from "./icons.js";
import { addCalendarDays, getLocalNow } from "./lib/time.mjs";
import { openTierCardModal } from "./modals.js";
import { callTool, refreshDrawerIndex, runAsyncAiWorkGenerate } from "./ui/api.js";
import {
  findBotByRole,
  fmtGreeting,
  getFrontendTz,
  getShortcutCmd,
  pickWorkflowGroup,
  renderViewFeedback,
  showToast as defaultShowToast,
  startReflectReviewForDecision,
  withButtonBusy,
} from "./ui/common.js";
import { escapeHtml } from "./ui/markdown.js";

const DEC_KIND_LABELS = { decision: "重要决策", prediction: "概率预测", commitment: "个人承诺" };

function renderTodayAiWorkCard(state) {
  const s = state.aiWorkSummary || null;
  const m = s?.metrics || {};
  const devs = Array.isArray(s?.devices) ? s.devices : [];
  const todayDate = s?.date || getLocalNow(Date.now(), getFrontendTz(state)).date;
  const rev = s?.todayReview || null;
  const latestRev = s?.latestReview || null;
  const stale = Boolean(s?.hasNewerDeviceSnapshots);
  const busy = Boolean(state.aiWorkGenerating);

  return `
    <div id="today-ai-work-card" class="gb-card" style="display:flex;flex-direction:column;gap:12px;">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <span class="gb-row-inline" style="font-weight:700;font-size:13.5px;">${icon("brain", 15)}<span>每日 AI 协作复盘</span></span>
          <span class="gb-badge-sm">${escapeHtml(todayDate)}</span>
          <span class="gb-badge-sm" style="color:var(--accent);">会话 ${m.sessionCount || 0} · 工具 ${m.toolCalls || 0} · 报错 ${m.errors || 0}</span>
          ${devs.length ? `<span class="gb-badge-sm" style="color:#10B981;">${devs.length} 台设备</span>` : ""}
          ${stale ? `<span class="gb-badge-sm" style="color:#F59E0B;">⚠️ 有新设备日志待合并</span>` : ""}
        </div>
        <div style="display:flex;gap:7px;flex-wrap:wrap;">
          <button type="button" id="today-aiw-tier" class="gb-btn" style="border-color:var(--accent);color:var(--accent);">
            <span>🪪 协作段位卡</span>
          </button>
          ${
            stale
              ? `<button type="button" id="today-aiw-merge" class="gb-btn" ${busy ? "disabled" : ""} style="border-color:rgba(245,158,11,0.55);color:#F59E0B;">${icon("refresh", 13)}<span>${busy ? "合并中…" : "合并重生成"}</span></button>`
              : !rev
              ? `<button type="button" id="today-aiw-gen" class="gb-btn gb-btn-primary" ${busy ? "disabled" : ""}>${icon("sparkles", 13)}<span>${busy ? "复盘生成中…" : "一键生成今日复盘"}</span></button>`
              : ""
          }
          <button type="button" id="today-aiw-open" class="gb-btn ${rev && !stale ? "gb-btn-primary" : ""}">
            ${icon("compass", 13)}<span>${rev ? "查看完整复盘" : "进入 AI 复盘"}</span>${icon("arrowRight", 13)}
          </button>
        </div>
      </div>

      ${
        rev
          ? `<div style="padding:10px 12px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);display:flex;flex-direction:column;gap:6px;">
              <div style="font-size:13px;font-weight:600;line-height:1.55;color:var(--fg-0);">${escapeHtml(rev.oneLineSummary || "今日复盘已归档，点击右侧查看四段式详细拆解。")}</div>
              ${
                Array.isArray(rev.problemTitles) && rev.problemTitles.length
                  ? `<div style="font-size:11.5px;color:var(--fg-2);line-height:1.5;">主要卡点：${rev.problemTitles.slice(0, 3).map((t) => escapeHtml(t)).join(" · ")}</div>`
                  : ""
              }
            </div>`
          : `<div style="padding:10px 12px;border-radius:10px;background:var(--bg-1);border:1px dashed var(--bd);font-size:12px;color:var(--fg-2);line-height:1.55;">
              自动汇集 Antigravity、GeminiBot、Codex、Claude Code 与 Cursor 日志，以旁观者第一性原理拆解协作卡点与改进动作（默认每晚 22:30 自动复盘）。${
                latestRev ? `<span style="color:var(--fg-3);"> 最近一次：${escapeHtml(latestRev.date)}</span>` : ""
              }
            </div>`
      }
    </div>
  `;
}

function renderTodayDecisionTracker(state) {
  const summary = state.decisionsOverview?.decisionSummary || state.decisionSummary || null;
  const dueItems = Array.isArray(summary?.dueItems) ? summary.dueItems : [];
  const eveItems = Array.isArray(summary?.commitmentEveItems) ? summary.commitmentEveItems : [];
  const upcomingItems = Array.isArray(summary?.upcomingItems) ? summary.upcomingItems : [];
  const cal = summary?.calibration || null;
  const cStats = summary?.commitmentStats || null;
  const today = getLocalNow(Date.now(), getFrontendTz(state)).date;
  const defaultReviewAt = addCalendarDays(today, 7);
  const draft = state.todayDecisionDraft || {
    kind: "decision",
    title: "",
    confidencePct: "75",
    reviewAt: defaultReviewAt,
    rationale: "",
    error: "",
  };
  const formOpen = Boolean(state.todayDecisionFormOpen);

  const accText =
    cal && cal.totalCount > 0 && cal.actualHitPct !== null
      ? `命中率 ${cal.actualHitPct}% · Brier ${Number(cal.brierScore ?? 0).toFixed(3)}`
      : "暂无已复盘预测";
  const compText =
    cStats && cStats.completionRatePct !== null
      ? `承诺兑现 ${cStats.completionRatePct}% (${cStats.fulfilledCount}/${cStats.fulfilledCount + cStats.missedCount})`
      : "暂无完结承诺";

  return `
    <div id="today-decision-tracker" class="gb-card" style="display:flex;flex-direction:column;gap:12px;">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <span class="gb-row-inline" style="font-weight:700;font-size:13.5px;">${icon("compass", 15)}<span>复盘与承诺追踪</span></span>
          <span class="gb-badge-sm" style="color:var(--accent);">${escapeHtml(accText)}</span>
          <span class="gb-badge-sm" style="color:#10B981;">${escapeHtml(compText)}</span>
        </div>
        <div style="display:flex;gap:7px;flex-wrap:wrap;">
          <button type="button" id="today-dec-toggle-form" class="gb-btn ${formOpen ? "active" : ""}">
            ${icon("plus", 13)}<span>${formOpen ? "收起表单" : "记一条决策 / 预测 / 承诺"}</span>
          </button>
          <button type="button" id="today-go-calibration" class="gb-btn">
            ${icon("barChart", 13)}<span>校准与言行对照</span>${icon("arrowRight", 13)}
          </button>
        </div>
      </div>

      ${
        formOpen
          ? `<div id="today-dec-form" class="gb-decision-form" style="padding:12px;border-radius:12px;background:var(--bg-1);border:1px solid var(--accent);display:flex;flex-direction:column;gap:9px;">
              <div style="font-weight:700;font-size:12.5px;">记一条重要决策 / 概率预测 / 个人承诺</div>
              ${
                draft.error
                  ? `<div role="alert" style="font-size:12px;color:#FCA5A5;background:rgba(239,68,68,0.1);border:1px solid rgba(239,68,68,0.4);padding:7px 10px;border-radius:8px;">⚠️ ${escapeHtml(draft.error)}</div>`
                  : ""
              }
              <div class="gb-form-3col">
                <div>
                  <label class="gb-field-label" for="today-dec-kind">类型</label>
                  <select id="today-dec-kind" class="gb-input" style="padding:7px 10px;">
                    <option value="decision" ${draft.kind === "decision" ? "selected" : ""}>重要决策</option>
                    <option value="prediction" ${draft.kind === "prediction" ? "selected" : ""}>概率预测</option>
                    <option value="commitment" ${draft.kind === "commitment" ? "selected" : ""}>个人承诺</option>
                  </select>
                </div>
                <div>
                  <label class="gb-field-label" for="today-dec-conf">置信度 (0–100%)</label>
                  <input id="today-dec-conf" type="number" min="0" max="100" class="gb-input" style="padding:7px 10px;" value="${escapeHtml(String(draft.confidencePct ?? "75"))}" />
                </div>
                <div>
                  <label class="gb-field-label" for="today-dec-date">计划复盘日</label>
                  <input id="today-dec-date" type="date" class="gb-input" style="padding:7px 10px;" value="${escapeHtml(draft.reviewAt || defaultReviewAt)}" />
                </div>
              </div>
              <div>
                <label class="gb-field-label" for="today-dec-title">标题 / 预测内容 / 承诺事项</label>
                <input id="today-dec-title" class="gb-input" value="${escapeHtml(draft.title || "")}" placeholder="例如：本月底前完成桌面端全量自动化测试上线" />
              </div>
              <div>
                <label class="gb-field-label" for="today-dec-rationale">判断依据或检验标准（可选）</label>
                <textarea id="today-dec-rationale" class="gb-input" rows="2" placeholder="写下关键前提假设、风险点或到期验收标准…">${escapeHtml(draft.rationale || "")}</textarea>
              </div>
              <div style="display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap;">
                <button type="button" id="today-dec-cancel" class="gb-btn">取消</button>
                <button type="button" id="today-dec-submit" class="gb-btn gb-btn-primary">${icon("check", 13)}<span>记入复盘账本</span></button>
              </div>
            </div>`
          : ""
      }

      ${
        eveItems.length
          ? `<div style="padding:10px 12px;border-radius:11px;background:rgba(245,158,11,0.1);border:1px solid rgba(245,158,11,0.45);display:flex;flex-direction:column;gap:5px;">
              <div style="font-weight:700;font-size:12.5px;color:#FBBF24;">⏰ 明日即将到期的个人承诺 (${eveItems.length})</div>
              ${eveItems
                .map(
                  (c) => `<div style="font-size:12px;color:var(--fg-1);display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                    <span>• ${escapeHtml(c.title)}</span>
                    <span style="color:var(--fg-3);">到期 ${escapeHtml(c.reviewAt)} · 置信 ${escapeHtml(String(c.confidencePct))}%</span>
                  </div>`
                )
                .join("")}
            </div>`
          : ""
      }

      ${
        dueItems.length
          ? `<div style="display:flex;flex-direction:column;gap:8px;">
              <div style="font-size:12px;font-weight:700;color:var(--fg-1);">🪞 到期待复盘条目 (${dueItems.length})</div>
              ${dueItems
                .map((d) => {
                  const isOverdue = d.reviewAt && d.reviewAt < today;
                  const isRevOpen = state.todayReviewOpenId === d.id;
                  return `<div data-today-due-card="${escapeHtml(d.id)}" style="padding:11px 12px;border-radius:11px;background:var(--bg-1);border:1px solid ${isOverdue ? "rgba(239,68,68,0.4)" : "var(--bd)"};display:flex;flex-direction:column;gap:8px;">
                    <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;flex-wrap:wrap;">
                      <div style="min-width:0;flex:1 1 200px;">
                        <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
                          <span class="gb-badge-sm">${escapeHtml(DEC_KIND_LABELS[d.kind] || d.kind)}</span>
                          <span style="font-weight:700;font-size:13px;">${escapeHtml(d.title)}</span>
                        </div>
                        <div style="font-size:11.5px;color:var(--fg-2);margin-top:3px;">
                          预设置信度 ${escapeHtml(String(d.confidencePct))}% · 计划复盘 ${escapeHtml(d.reviewAt)}
                          ${isOverdue ? `<span style="color:#F87171;font-weight:600;"> · 已逾期</span>` : ""}
                        </div>
                      </div>
                      <div style="display:flex;gap:6px;flex-wrap:wrap;">
                        <button type="button" class="gb-mini-btn" data-today-rev-open="${escapeHtml(d.id)}" style="color:var(--accent);">${icon("check", 12)}<span>就地复盘</span></button>
                        <button type="button" class="gb-mini-btn" data-today-reflect="${escapeHtml(d.id)}">${icon("message", 12)}<span>请反思师复盘偏差</span></button>
                      </div>
                    </div>
                    ${
                      isRevOpen
                        ? `<div style="padding:9px 10px;border-radius:9px;background:var(--bg-2);border:1px solid var(--accent);display:flex;flex-direction:column;gap:7px;">
                            <div class="gb-form-2col">
                              <select data-rev-res="1" class="gb-input" style="padding:5px 8px;font-size:12px;" aria-label="选择复盘结果">
                                <option value="true">${d.kind === "commitment" ? "✅ 已兑现" : "✅ 命中 / 符合预期"}</option>
                                <option value="false">${d.kind === "commitment" ? "❌ 未兑现" : "❌ 未命中 / 出现偏差"}</option>
                                <option value="cancelled">🚫 已取消</option>
                              </select>
                              <input data-rev-note="1" class="gb-input" style="padding:5px 8px;font-size:12px;" placeholder="实际结果简述（可选）" />
                            </div>
                            <input data-rev-dev="1" class="gb-input" style="padding:5px 8px;font-size:12px;" placeholder="偏差归因（如：低估耗时 / 精力约束 / 信息盲区，可选）" />
                            <div style="display:flex;justify-content:flex-end;gap:6px;">
                              <button type="button" class="gb-mini-btn" data-today-rev-cancel="${escapeHtml(d.id)}">取消</button>
                              <button type="button" class="gb-mini-btn" data-today-rev-save="${escapeHtml(d.id)}" style="color:var(--accent);font-weight:700;">保存复盘</button>
                            </div>
                          </div>`
                        : ""
                    }
                  </div>`;
                })
                .join("")}
            </div>`
          : `<div style="padding:11px 13px;border-radius:10px;background:var(--bg-1);border:1px dashed var(--bd);font-size:12px;color:var(--fg-3);">
              今日暂无到期待复盘条目${upcomingItems.length ? `（未来 7 天还有 ${upcomingItems.length} 条待复盘）` : " · 点击上方「记一条」可手动添加决策、预测或承诺"}
            </div>`
      }
    </div>
  `;
}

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
                <input id="today-cap-in" class="gb-input" style="flex:1 1 200px;min-width:0;" value="${escapeHtml(state.todayCaptureDraft || "")}" placeholder="记一句灵感、想法或待办，回车发送（例如：今天完成了一次关键取舍，先记下复盘要点）…" />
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
                <span class="gb-row-inline">${icon("users", 14)}<span>我的伙伴（点头像改设定/生成分享卡，点名字直接聊）</span></span>
                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                  <button type="button" id="today-new-arena" class="gb-mini-btn" style="color:var(--accent);">🔥 红蓝修罗场 / 工坊</button>
                  <button type="button" id="today-new-bot" class="gb-mini-btn">${icon("plus", 13)}<span>捏人 / 领养口令</span></button>
                </div>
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

      ${cardsCfg.aiWorkReview !== false ? renderTodayAiWorkCard(state) : ""}

      ${renderTodayDecisionTracker(state)}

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
  host.querySelector("#today-index-retry")?.addEventListener("click", (ev) => {
    void withButtonBusy(ev.currentTarget, "加载中…", () => refreshDrawerIndex({ app, state, showToast, renderMain }));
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
  host.querySelector("#today-sync-nas")?.addEventListener("click", (ev) => {
    const cfg = state.studio?.nasBackup || {};
    if (!cfg.webdavUrl && !cfg.mountPath && !cfg.sshHost) {
      state.diyTab = "nas";
      setView("diy");
      return showToast("请先填写 NAS 连接地址或同步文件夹路径");
    }
    void withButtonBusy(
      ev.currentTarget,
      "同步中…",
      async () => {
        const res = await callTool(app, "app_nas_backup", { action: "sync_now" }, { actionLabel: "NAS 同步", showToast, timeoutMs: 180_000 });
        if (!res.ok) return;
        await refreshBootstrap?.();
        renderMain?.();
        showToast(`✅ ${res.data?.message || "备份完成"}`);
      },
      { loadingToast: "🔄 正在同步到绿联 NAS…", showToast }
    );
  });
  host.querySelector("#today-run-missed")?.addEventListener("click", (ev) => {
    void withButtonBusy(ev.currentTarget, "补跑中…", async () => {
      const res = await callTool(
        app,
        "app_health",
        { action: "run_missed_routines" },
        { actionLabel: "补跑例行任务", showToast }
      );
      if (!res.ok) return;
      await refreshBootstrap?.();
      renderMain?.();
      showToast(`⏰ 已开始补跑：${(res.data?.started || []).join("、")}`);
    });
  });
  host.querySelector("#today-go-cal")?.addEventListener("click", () => setView("calendar"));
  host.querySelector("#today-catchup-btn")?.addEventListener("click", () => setView("calendar"));

  const openAiWorkView = () => {
    const todayDate = state.aiWorkSummary?.date || getLocalNow(Date.now(), getFrontendTz(state)).date;
    state.calSubView = "ai_work";
    if (!state.aiWorkActiveDate) {
      state.aiWorkActiveDate = state.aiWorkSummary?.todayReview?.date || state.aiWorkSummary?.latestReview?.date || todayDate;
    }
    setView("calendar");
  };
  const runTodayAiWorkGen = async (btnEl) => {
    const targetDate = state.aiWorkSummary?.date || getLocalNow(Date.now(), getFrontendTz(state)).date;
    state.aiWorkGenerating = true;
    state.aiWorkGenPhase = "正在准备数据…";
    if (btnEl) btnEl.disabled = true;
    renderMain?.();
    try {
      const res = await runAsyncAiWorkGenerate({
        app,
        date: targetDate,
        actionLabel: "生成今日 AI 协作复盘",
        showToast,
        onProgress: (job) => {
          const nextPhase = String(job?.phase || "后台生成中…");
          if (state.aiWorkGenPhase !== nextPhase) {
            state.aiWorkGenPhase = nextPhase;
            renderMain?.();
          }
        },
      });
      if (!res.ok || res.data?.degraded) return;
      if (res.data?.status) state.aiWorkSummary = res.data.status;
      if (res.data?.empty) {
        showToast(res.data.message || "今日暂无可用 AI 协作日志");
        return;
      }
      if (res.data?.review) {
        state.aiWorkActiveDoc = res.data.review;
        state.aiWorkActiveDate = res.data.date || targetDate;
      }
      await refreshBootstrap?.();
      showToast(`✨ ${targetDate} 每日 AI 协作复盘已生成`, {
        actionLabel: "查看复盘",
        onAction: () => {
          state.calSubView = "ai_work";
          state.aiWorkActiveDate = res.data?.date || targetDate;
          setView("calendar");
        },
      });
    } finally {
      state.aiWorkGenerating = false;
      state.aiWorkGenPhase = "";
      renderMain?.();
    }
  };
  host.querySelector("#today-aiw-open")?.addEventListener("click", openAiWorkView);
  host.querySelector("#today-aiw-tier")?.addEventListener("click", () => {
    void openTierCardModal({ app, state, renderModalHost: ctx.renderModalHost, showToast, days: 7 });
  });
  host.querySelector("#today-aiw-gen")?.addEventListener("click", (e) => void runTodayAiWorkGen(e.currentTarget));
  host.querySelector("#today-aiw-merge")?.addEventListener("click", (e) => void runTodayAiWorkGen(e.currentTarget));
  host.querySelector("#today-new-bot")?.addEventListener("click", () => ctx.openNewBotModal?.());
  host.querySelector("#today-new-arena")?.addEventListener("click", () => ctx.openNewGroupModal?.());

  const capIn = host.querySelector("#today-cap-in");
  const sendCapture = async (targetBotId = null, triggerBtn = null) => {
    const rawVal = capIn ? capIn.value : state.todayCaptureDraft || "";
    const val = rawVal.trim();
    if (!val) return showToast("先输入一句话想法");

    const sendBtn = host.querySelector("#today-cap-send");
    const capBotBtns = [...host.querySelectorAll("[data-cap-bot]")];
    const activeBtn = triggerBtn || sendBtn;
    return withButtonBusy(activeBtn, "发送中…", async () => {
      if (sendBtn && sendBtn !== activeBtn) sendBtn.disabled = true;
      capBotBtns.forEach((el) => {
        if (el !== activeBtn) el.disabled = true;
      });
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
        if (sendBtn && sendBtn !== activeBtn && sendBtn.isConnected) sendBtn.disabled = false;
        capBotBtns.forEach((el) => {
          if (el !== activeBtn && el.isConnected) el.disabled = false;
        });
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
    });
  };

  capIn?.addEventListener("input", () => {
    state.todayCaptureDraft = capIn.value;
  });
  host.querySelector("#today-cap-send")?.addEventListener("click", (ev) => void sendCapture(null, ev.currentTarget));
  capIn?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) void sendCapture(null, host.querySelector("#today-cap-send"));
  });
  host.querySelectorAll("[data-cap-bot]").forEach((b) => {
    b.addEventListener("click", () => void sendCapture(b.dataset.capBot, b));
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
    b.addEventListener("click", () => {
      void withButtonBusy(b, "", async () => {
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

  // 复盘与承诺追踪卡片交互
  const ensureTodayDraft = () => {
    const today = getLocalNow(Date.now(), getFrontendTz(state)).date;
    state.todayDecisionDraft ||= {
      kind: "decision",
      title: "",
      confidencePct: "75",
      reviewAt: addCalendarDays(today, 7),
      rationale: "",
      error: "",
    };
    return state.todayDecisionDraft;
  };
  const syncDecisionDraftFromDom = () => {
    const d = ensureTodayDraft();
    const kEl = host.querySelector("#today-dec-kind");
    const tEl = host.querySelector("#today-dec-title");
    const cEl = host.querySelector("#today-dec-conf");
    const dEl = host.querySelector("#today-dec-date");
    const rEl = host.querySelector("#today-dec-rationale");
    if (kEl) d.kind = kEl.value;
    if (tEl) d.title = tEl.value;
    if (cEl) d.confidencePct = cEl.value;
    if (dEl) d.reviewAt = dEl.value;
    if (rEl) d.rationale = rEl.value;
    return d;
  };

  host.querySelector("#today-dec-toggle-form")?.addEventListener("click", () => {
    state.todayDecisionFormOpen = !Boolean(state.todayDecisionFormOpen);
    if (state.todayDecisionFormOpen) ensureTodayDraft();
    else if (state.todayDecisionDraft) state.todayDecisionDraft.error = "";
    renderMain?.();
  });
  host.querySelector("#today-dec-cancel")?.addEventListener("click", () => {
    state.todayDecisionFormOpen = false;
    state.todayDecisionDraft = null;
    renderMain?.();
  });
  host.querySelector("#today-go-calibration")?.addEventListener("click", () => {
    state.atlasScrollToCalibration = true;
    setView("atlas");
  });
  for (const sel of ["#today-dec-kind", "#today-dec-title", "#today-dec-conf", "#today-dec-date", "#today-dec-rationale"]) {
    host.querySelector(sel)?.addEventListener("input", syncDecisionDraftFromDom);
    host.querySelector(sel)?.addEventListener("change", syncDecisionDraftFromDom);
  }
  host.querySelector("#today-dec-submit")?.addEventListener("click", async () => {
    const draft = syncDecisionDraftFromDom();
    const title = String(draft.title || "").trim();
    const rawConf = String(draft.confidencePct ?? "").trim();
    const reviewAt = String(draft.reviewAt || "").trim();
    if (!title) {
      draft.error = "请填写决策、预测或承诺标题";
      state.todayDecisionFormOpen = true;
      renderMain?.();
      return showToast("⚠️ " + draft.error);
    }
    if (rawConf === "") {
      draft.error = "请输入 0–100 的置信度（%）";
      state.todayDecisionFormOpen = true;
      renderMain?.();
      return showToast("⚠️ " + draft.error);
    }
    const confNum = Number(rawConf);
    if (!Number.isFinite(confNum) || confNum < 0 || confNum > 100) {
      draft.error = "置信度需为 0 到 100 之间的数字";
      state.todayDecisionFormOpen = true;
      renderMain?.();
      return showToast("⚠️ " + draft.error);
    }
    if (reviewAt && !/^\d{4}-\d{2}-\d{2}$/.test(reviewAt)) {
      draft.error = "复盘日期格式需为 YYYY-MM-DD";
      state.todayDecisionFormOpen = true;
      renderMain?.();
      return showToast("⚠️ " + draft.error);
    }

    const submitBtn = host.querySelector("#today-dec-submit");
    return withButtonBusy(submitBtn, "记入中…", async () => {
      const res = await callTool(
        app,
        "app_insights",
        {
          action: "decision_create",
          kind: draft.kind || "decision",
          title,
          confidencePct: Math.round(confNum),
          reviewAt: reviewAt || undefined,
          rationale: String(draft.rationale || "").trim(),
        },
        { actionLabel: "记入复盘账本", showToast }
      );

      if (!res.ok) {
        // 失败严格保留用户输入草稿
        draft.error = res.error || "保存失败，请检查输入后重试";
        state.todayDecisionFormOpen = true;
        renderMain?.();
        return res;
      }

      state.todayDecisionDraft = null;
      state.todayDecisionFormOpen = false;
      if (res.data?.decisionSummary) state.decisionSummary = res.data.decisionSummary;
      if (res.data?.calibration) state.decisionsOverview = res.data;
      await Promise.all([refreshDrawerIndex({ app, state }), refreshBootstrap ? refreshBootstrap() : Promise.resolve()]);
      renderMain?.();
      showToast("✅ 已记入复盘账本");
      return res;
    });
  });

  const summaryItems = (state.decisionsOverview?.decisionSummary || state.decisionSummary)?.dueItems || [];
  host.querySelectorAll("[data-today-rev-open]").forEach((b) =>
    b.addEventListener("click", () => {
      state.todayReviewOpenId = state.todayReviewOpenId === b.dataset.todayRevOpen ? null : b.dataset.todayRevOpen;
      renderMain?.();
    })
  );
  host.querySelectorAll("[data-today-rev-cancel]").forEach((b) =>
    b.addEventListener("click", () => {
      state.todayReviewOpenId = null;
      renderMain?.();
    })
  );
  host.querySelectorAll("[data-today-rev-save]").forEach((b) =>
    b.addEventListener("click", () => {
      void withButtonBusy(b, "保存中…", async () => {
        const id = b.dataset.todayRevSave;
        const box = b.closest("[data-today-due-card]");
        const val = box?.querySelector("[data-rev-res]")?.value || "true";
        const outcomeNote = box?.querySelector("[data-rev-note]")?.value.trim() || "";
        const deviationNote = box?.querySelector("[data-rev-dev]")?.value.trim() || "";
        const payload =
          val === "cancelled"
            ? { action: "decision_review", decisionId: id, status: "cancelled", outcome: null, outcomeNote, deviationNote }
            : { action: "decision_review", decisionId: id, outcome: val === "true", outcomeNote, deviationNote };
        const res = await callTool(app, "app_insights", payload, { actionLabel: "保存复盘结论", showToast });
        if (!res.ok) return;
        state.todayReviewOpenId = null;
        if (res.data?.decisionSummary) state.decisionSummary = res.data.decisionSummary;
        if (res.data?.calibration) state.decisionsOverview = res.data;
        await Promise.all([refreshDrawerIndex({ app, state }), refreshBootstrap ? refreshBootstrap() : Promise.resolve()]);
        renderMain?.();
        showToast("✅ 已更新复盘结论");
      });
    })
  );
  host.querySelectorAll("[data-today-reflect]").forEach((b) =>
    b.addEventListener("click", () => {
      const rec = summaryItems.find((x) => x && x.id === b.dataset.todayReflect);
      if (rec) void startReflectReviewForDecision({ state, selectThread, showToast }, rec);
    })
  );
}
