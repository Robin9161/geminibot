import { renderAvatarHtml } from "./avatars-data.js";
import { icon } from "./icons.js";
import { callTool, refreshDrawerIndex } from "./ui/api.js";
import { renderViewFeedback, showToast as defaultShowToast } from "./ui/common.js";
import { escapeHtml, sanitizeHexColor } from "./ui/markdown.js";

const DOMAIN_COLORS = {
  briefs: "#10B981",
  records: "#EC4899",
  reflect: "#6366F1",
  board: "#F97316",
};

const MOOD_LABELS = {
  1: "1 · 很糟",
  2: "2 · 偏累",
  3: "3 · 平稳",
  4: "4 · 挺好",
  5: "5 · 很棒",
};

export async function loadCalendarData({ app, state, renderMain }) {
  const startView = state.view;
  const seq = (state.calLoadSeq = (state.calLoadSeq || 0) + 1);
  state.calLoading = true;
  state.calError = "";
  state.insightsError = "";
  renderMain();

  try {
    const [calRes, insRes] = await Promise.all([
      callTool(
        app,
        "app_calendar",
        { action: "month", yearMonth: state.calMonth, domain: state.calFilter },
        { silent: true }
      ),
      callTool(
        app,
        "app_insights",
        { action: "monthly", yearMonth: state.calMonth },
        { silent: true }
      ),
    ]);
    if (seq !== state.calLoadSeq) return;

    if (!calRes.ok) {
      state.calData = null;
      state.calError = calRes.error || "加载阅历失败";
    } else {
      state.calData = calRes.data || null;
      state.calError = "";
    }

    if (!insRes.ok) {
      state.insightsData = null;
      state.insightsError = insRes.error || "加载月度统计失败";
    } else {
      state.insightsData = insRes.data?.insights || null;
      state.insightsError = "";
    }

    if (state.calData) {
      const availDates = [
        ...new Set([
          ...Object.keys(state.calData.days || {}),
          ...Object.keys(state.calData.diaryMetaByDate || {}),
        ]),
      ]
        .sort()
        .reverse();
      if (!state.selectedCalDate || !state.selectedCalDate.startsWith(state.calData.yearMonth)) {
        state.selectedCalDate = availDates[0] || `${state.calData.yearMonth}-01`;
      }
    }
  } finally {
    if (seq === state.calLoadSeq) {
      state.calLoading = false;
      if (state.view === startView) renderMain();
    }
  }
}

function buildMoodSvg(curve = []) {
  const rated = curve.filter((p) => p.hasMood && Number.isInteger(Number(p.score)) && p.score >= 1 && p.score <= 5);
  if (!rated.length) {
    return `<div style="padding:22px;text-align:center;color:var(--fg-3);font-size:12px;">本月暂无情绪自评数据（在日记抽屉或日历单日卡点选 1–5 分后，这里将绘制真实情绪走势）</div>`;
  }
  const W = 540;
  const H = 150;
  const padL = 32;
  const padR = 20;
  const padTop = 16;
  const padBot = 24;
  const plotW = W - padL - padR;
  const plotH = H - padTop - padBot;

  const yForScore = (s) => padTop + ((5 - s) / 4) * plotH;
  const pts = curve.map((p, idx) => {
    const x = curve.length === 1 ? padL + plotW / 2 : padL + (idx / (curve.length - 1)) * plotW;
    const valid = Boolean(p.hasMood && Number.isInteger(Number(p.score)) && p.score >= 1 && p.score <= 5);
    const y = valid ? yForScore(Number(p.score)) : null;
    return { x: Math.round(x), y: y === null ? null : Math.round(y), valid, ...p };
  });

  const segments = [];
  let curSeg = [];
  for (const p of pts) {
    if (p.valid) {
      curSeg.push(p);
    } else if (curSeg.length) {
      segments.push(curSeg);
      curSeg = [];
    }
  }
  if (curSeg.length) segments.push(curSeg);

  const gridLines = [5, 4, 3, 2, 1]
    .map((lvl) => {
      const y = Math.round(yForScore(lvl));
      return `<g>
        <line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="var(--bd)" stroke-dasharray="2,3" stroke-width="1" />
        <text x="${padL - 8}" y="${y + 3}" text-anchor="end" font-size="9.5" fill="var(--fg-3)">${lvl}</text>
      </g>`;
    })
    .join("");

  const pathHtml = segments
    .filter((seg) => seg.length >= 2)
    .map((seg) => {
      const d = seg.map((p, i) => `${i === 0 ? "M" : "L"}${p.x},${p.y}`).join(" ");
      return `<path d="${d}" fill="none" stroke="var(--accent)" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />`;
    })
    .join("");

  return `
    <svg viewBox="0 0 ${W} ${H}" style="width:100%;height:156px;display:block;overflow:visible;">
      ${gridLines}
      ${pathHtml}
      ${pts
        .map((p) => {
          const dateTick = `<text x="${p.x}" y="${H - 4}" text-anchor="middle" font-size="9.5" fill="var(--fg-3)">${escapeHtml(p.date)}</text>`;
          if (p.valid) {
            return `<g>
              <circle cx="${p.x}" cy="${p.y}" r="4.5" fill="var(--bg-0)" stroke="var(--accent)" stroke-width="2.2" />
              ${dateTick}
              <title>${escapeHtml(p.fullDate)}: 情绪自评 ${p.score}/5${p.label ? ` (${escapeHtml(p.label)})` : ""}</title>
            </g>`;
          }
          const emptyY = H - padBot;
          return `<g>
            <circle cx="${p.x}" cy="${emptyY}" r="3" fill="var(--bg-0)" stroke="var(--fg-3)" stroke-width="1.2" stroke-dasharray="2,2" opacity="0.55" />
            ${dateTick}
            <title>${escapeHtml(p.fullDate)}: 无自评数据</title>
          </g>`;
        })
        .join("")}
    </svg>
    <div style="font-size:11px;color:var(--fg-3);">仅绘制已填写 1–5 分情绪自评的日期（虚线空心点表示无自评数据，不作估算）</div>
  `;
}

function renderInsightsPanel(state) {
  const ins = state.insightsData;
  if (!ins && state.insightsError) {
    return renderViewFeedback({
      error: state.insightsError,
      errorTitle: "月度统计加载失败",
      retryId: "ins-load-retry",
    });
  }
  if (!ins) {
    return renderViewFeedback({ loading: true, loadingText: "正在统计本月数据…" });
  }
  const fn = ins.funnel || {};
  const maxRole = Math.max(1, ...(ins.roleStats || []).map((r) => r.count));
  const narrErr = state.insightsNarrError;

  return `
    <div style="display:flex;flex-direction:column;gap:14px;">
      <div class="gb-insight-kpis">
        <div class="gb-card"><div style="font-size:11px;color:var(--fg-3);">本月总记录</div><div style="font-size:22px;font-weight:800;margin-top:4px;">${ins.totalRecords}</div></div>
        <div class="gb-card"><div style="font-size:11px;color:var(--fg-3);">日记篇数</div><div style="font-size:22px;font-weight:800;margin-top:4px;color:#EC4899;">${ins.diaryCount}</div></div>
        <div class="gb-card"><div style="font-size:11px;color:var(--fg-3);">简报篇数</div><div style="font-size:22px;font-weight:800;margin-top:4px;color:#10B981;">${ins.briefCount}</div></div>
        <div class="gb-card"><div style="font-size:11px;color:var(--fg-3);">完成定稿</div><div style="font-size:22px;font-weight:800;margin-top:4px;color:var(--accent);">${fn.artifacts || 0}</div></div>
      </div>

      <div class="gb-cal-split">
        <div class="gb-card" style="display:flex;flex-direction:column;gap:8px;">
          <div class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("barChart", 15)}<span>本月情绪自评走势（1–5分）</span></div>
          ${buildMoodSvg(ins.moodCurve)}
        </div>
        <div class="gb-card" style="display:flex;flex-direction:column;gap:10px;">
          <div class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("kanban", 15)}<span>本月选题进度分布</span></div>
          ${[
            ["待写", fn.todo || 0, "#94A3B8"],
            ["进行中", fn.drafting || 0, "#F59E0B"],
            ["已定稿", fn.ready || 0, "#6366F1"],
            ["已发布", fn.published || 0, "#10B981"],
            ["成品库", fn.artifacts || 0, "#E87D3E"],
          ]
            .map(
              ([lbl, cnt, col]) => `<div style="display:flex;align-items:center;justify-content:space-between;padding:6px 10px;border-radius:9px;background:var(--bg-1);border-left:3px solid ${col};font-size:12px;">
                <span>${lbl}</span><strong>${cnt}</strong>
              </div>`
            )
            .join("")}
        </div>
      </div>

      <div class="gb-cal-split">
        <div class="gb-card" style="display:flex;flex-direction:column;gap:9px;">
          <div class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("hash", 15)}<span>本月记录关键词（仅个人记录域）</span></div>
          <div style="display:flex;gap:7px;flex-wrap:wrap;">
            ${
              (ins.keywords || []).length
                ? ins.keywords.map((k) => `<span class="gb-pill-btn" style="cursor:default;">#${escapeHtml(k.word)} <strong style="color:var(--accent);">${k.count}</strong></span>`).join("")
                : `<span style="font-size:12px;color:var(--fg-3);">暂无高频词</span>`
            }
          </div>
        </div>
        <div class="gb-card" style="display:flex;flex-direction:column;gap:9px;">
          <div class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("users", 15)}<span>各角色输出次数</span></div>
          ${
            (ins.roleStats || []).length
              ? (ins.roleStats || [])
                  .map(
                    (r) => `<div style="display:flex;align-items:center;gap:8px;font-size:12px;">
                      <span style="width:68px;flex-shrink:0;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(r.roleName)}</span>
                      <div style="flex:1;height:8px;border-radius:99px;background:var(--bg-3);overflow:hidden;">
                        <div style="height:100%;width:${Math.round((r.count / maxRole) * 100)}%;background:${sanitizeHexColor(r.color, "#E87D3E")};"></div>
                      </div>
                      <span style="width:28px;text-align:right;color:var(--fg-2);">${r.count}</span>
                    </div>`
                  )
                  .join("")
              : `<span style="font-size:12px;color:var(--fg-3);">本月暂无各角色输出统计</span>`
          }
        </div>
      </div>

      <div class="gb-card" style="border-color:${narrErr ? "rgba(239,68,68,0.5)" : "color-mix(in srgb,var(--accent) 45%,var(--bd))"};display:flex;flex-direction:column;gap:10px;">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
          <div class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("compass", 15)}<span>月度小结</span></div>
          <button type="button" id="ins-gen-narr" class="gb-btn gb-btn-primary" ${state.insNarrLoading ? "disabled" : ""}>
            ${icon(state.insNarrLoading ? "clock" : state.insightsNarrative || narrErr ? "refresh" : "sparkles", 14)}<span>${state.insNarrLoading ? "正在整理月度小结…" : narrErr ? "重试" : state.insightsNarrative ? "重新整理" : "生成本月小结"}</span>
          </button>
        </div>
        ${
          narrErr
            ? `<div style="padding:10px 12px;border-radius:10px;background:rgba(239,68,68,0.08);border:1px solid rgba(239,68,68,0.35);display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;" role="alert">
                <div style="font-size:12.5px;color:#F87171;">小结整理失败（未套用假模板）：${escapeHtml(narrErr)}</div>
                <button type="button" id="ins-narr-retry" class="gb-mini-btn" style="color:#F87171;border-color:rgba(239,68,68,0.45);">重试</button>
              </div>`
            : state.insightsNarrative
            ? `<div style="font-size:13px;line-height:1.75;white-space:pre-wrap;color:var(--fg-1);">${escapeHtml(state.insightsNarrative)}</div>`
            : `<div style="font-size:12px;color:var(--fg-3);">点右上角按钮，把本月的日记、简报和复盘串起来做个小结。</div>`
        }
      </div>
    </div>
  `;
}

function buildMonthGrid(yearMonth) {
  const [y, m] = yearMonth.split("-").map(Number);
  const firstWd = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  const leadBlanks = (firstWd + 6) % 7;
  const daysInMonth = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const cells = [];
  for (let i = 0; i < leadBlanks; i++) cells.push({ date: "", dayNum: "" });
  for (let d = 1; d <= daysInMonth; d++) {
    cells.push({ date: `${yearMonth}-${String(d).padStart(2, "0")}`, dayNum: String(d) });
  }
  while (cells.length % 7 !== 0) cells.push({ date: "", dayNum: "" });
  return cells;
}

export function renderCalendarView(state) {
  const cd = state.calData;
  if (!cd && state.calError) {
    return `<div class="gb-stage-inner">${renderViewFeedback({
      error: state.calError,
      errorTitle: "加载阅历失败",
      retryId: "cal-load-retry",
    })}</div>`;
  }
  if (!cd) {
    return `<div class="gb-stage-inner">${renderViewFeedback({
      loading: true,
      loadingText: "正在加载阅历…",
    })}</div>`;
  }

  const mods = state.studio?.modules || {
    records: { name: "日记与笔记" },
    board: { name: "选题看板" },
    briefs: { name: "每日简报" },
    reflect: { name: "复盘" },
  };
  const domainNames = {
    briefs: mods.briefs?.name || "每日简报",
    records: mods.records?.name || "日记与笔记",
    reflect: mods.reflect?.name || "复盘",
    board: mods.board?.name || "选题看板",
  };
  const filters = [
    ["all", "全部", "var(--accent)"],
    ["briefs", domainNames.briefs, DOMAIN_COLORS.briefs],
    ["records", domainNames.records, DOMAIN_COLORS.records],
    ["reflect", domainNames.reflect, DOMAIN_COLORS.reflect],
    ["board", domainNames.board, DOMAIN_COLORS.board],
  ];

  const cells = buildMonthGrid(cd.yearMonth);
  const dayItems = cd.days?.[state.selectedCalDate] || [];
  const dayDiary = cd.diaryMetaByDate?.[state.selectedCalDate] || null;
  const uStats = cd.unreadStats || { count: 0, daysCount: 0 };
  const digest = state.calDigest;
  const digestErr = state.calDigestError;
  const subTab = state.calSubView || "calendar";

  return `
    <div class="gb-stage-inner" style="display:flex;flex-direction:column;gap:18px;">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;">
        <div style="display:flex;align-items:center;gap:10px;min-width:0;">
          <button type="button" id="btn-mobile-sb-open" class="gb-icon-btn gb-mobile-menu-btn" title="打开侧边栏" aria-label="打开侧边栏">${icon("panelOpen", 16)}</button>
          <div style="min-width:0;">
            <h1 class="gb-row-inline" style="margin:0;font-size:20px;font-weight:700;">${icon("calendar", 20)}<span>阅历</span></h1>
            <div style="font-size:12.5px;color:var(--fg-2);margin-top:4px;">按天查看日记、简报、复盘和待办记录</div>
          </div>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <div class="gb-seg">
            <button type="button" class="gb-seg-btn ${subTab === "calendar" ? "active" : ""}" data-cal-sub="calendar">${icon("calendar", 13)}<span>按天翻看</span></button>
            <button type="button" class="gb-seg-btn ${subTab === "insights" ? "active" : ""}" data-cal-sub="insights">${icon("barChart", 13)}<span>月度总结</span></button>
          </div>
          <select id="cal-month-sel" class="gb-input" style="width:120px;max-width:100%;padding:5px 8px;" aria-label="选择月份">
            ${(cd.availableMonths || [cd.yearMonth]).map((ym) => `<option value="${escapeHtml(ym)}" ${ym === cd.yearMonth ? "selected" : ""}>${escapeHtml(ym)}</option>`).join("")}
          </select>
          ${subTab === "calendar" ? (uStats.count > 0 ? `<button type="button" id="cal-mark-read" class="gb-btn">${icon("check", 13)}<span>标为已读 (${uStats.count})</span></button>` : `<span class="gb-badge-sm">${icon("check", 12)}<span>全都看过了</span></span>`) : ""}
        </div>
      </div>

      ${subTab === "insights" ? renderInsightsPanel(state) : `

      <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;justify-content:space-between;">
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          ${filters
            .map(
              ([id, lbl, col]) => `<button type="button" class="gb-pill-btn ${state.calFilter === id ? "active" : ""}" data-cal-filt="${id}">
                <span style="width:8px;height:8px;border-radius:99px;background:${col};display:inline-block;"></span>
                <span>${escapeHtml(lbl)}</span>
              </button>`
            )
            .join("")}
        </div>
        <span style="font-size:11.5px;color:var(--fg-3);">本月共 ${cd.totalCount || 0} 条记录</span>
      </div>

      <div class="gb-card" style="padding:0;overflow:hidden;border-color:color-mix(in srgb, var(--accent) 45%, var(--bd));">
        <div style="padding:12px 15px;background:var(--accent-soft);display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
          <div>
            <div style="font-weight:700;font-size:13px;">
              ${uStats.count > 0 ? `有 ${uStats.daysCount} 天（${uStats.count} 条记录）还没看` : `跨天总结助手`}
            </div>
            <div style="font-size:12px;color:var(--fg-2);margin-top:2px;">不用一条条翻记录，点右侧按钮直接总结近几天的重点和待办。</div>
          </div>
          <button type="button" id="cal-gen-digest" class="gb-btn gb-btn-primary" ${state.calDigestLoading ? "disabled" : ""}>
            ${icon(state.calDigestLoading ? "clock" : digest || digestErr ? "refresh" : "sparkles", 14)}<span>${state.calDigestLoading ? "正在整理近期记录…" : digestErr ? "重试" : digest ? "重新总结" : "帮我总结一下"}</span>
          </button>
        </div>

        ${
          digestErr
            ? `<div style="padding:12px 15px;border-top:1px solid rgba(239,68,68,0.35);background:rgba(239,68,68,0.06);display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;" role="alert">
                <div style="font-size:12.5px;color:#F87171;">总结未能生成（未展示虚假兜底卡片）：${escapeHtml(digestErr)}</div>
                <button type="button" id="cal-digest-retry" class="gb-mini-btn" style="color:#F87171;border-color:rgba(239,68,68,0.45);">重试</button>
              </div>`
            : digest
            ? `<div style="padding:14px 15px;border-top:1px solid var(--bd);display:flex;flex-direction:column;gap:12px;">
                <div class="gb-grid-3">
                  ${(digest.trends || [])
                    .map(
                      (t, i) => `<div style="padding:10px 12px;border-radius:11px;background:var(--bg-1);border:1px solid var(--bd);display:flex;flex-direction:column;justify-content:space-between;gap:8px;">
                        <div>
                          <div style="font-size:11px;font-weight:700;color:var(--accent);margin-bottom:3px;">重点 0${i + 1} · ${escapeHtml(t.source || "")}</div>
                          <div style="font-size:12.5px;font-weight:600;line-height:1.5;">${escapeHtml(t.title || "")}</div>
                        </div>
                        <div style="display:flex;gap:6px;">
                          <button type="button" class="gb-mini-btn" data-dig-pin="${escapeHtml(t.actionTitle || t.title)}">${icon("pin", 12)}<span>存进看板</span></button>
                        </div>
                      </div>`
                    )
                    .join("")}
                </div>
                <div style="padding:10px 12px;border-radius:11px;background:var(--bg-1);border:1px solid var(--bd);display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;">
                  <div class="gb-row-inline" style="font-size:12px;color:var(--fg-1);line-height:1.6;">${icon("compass", 14)}<strong>近期节奏：</strong><span>${escapeHtml(digest.pulse || "")}</span></div>
                  <div style="display:flex;gap:5px;flex-wrap:wrap;">${(digest.keywords || []).map((k) => `<span class="gb-badge-sm">#${escapeHtml(k)}</span>`).join("")}</div>
                </div>
              </div>`
            : ""
        }
      </div>

      ${
        (cd.totalCount || 0) === 0
          ? `<div style="padding:10px 14px;border-radius:10px;background:var(--bg-2);border:1px dashed var(--bd);font-size:12px;color:var(--fg-2);">本月当前筛选下暂无记录，可切换月份或域标签查看，或者先和伙伴发起一条对话。</div>`
          : ""
      }

      <div class="gb-cal-split">
        <div class="gb-card" style="padding:12px;">
          <div class="gb-cal-grid" style="margin-bottom:6px;text-align:center;font-size:11px;font-weight:600;color:var(--fg-3);">
            <div>一</div><div>二</div><div>三</div><div>四</div><div>五</div><div>六</div><div>日</div>
          </div>
          <div class="gb-cal-grid">
            ${cells
              .map((c) => {
                if (!c.date) return `<div style="min-height:74px;border-radius:10px;border:1px dashed var(--bd);opacity:0.35;"></div>`;
                const list = cd.days?.[c.date] || [];
                const dMeta = cd.diaryMetaByDate?.[c.date] || null;
                const isSel = state.selectedCalDate === c.date;
                const hasUnread = list.some((x) => x.unread);
                const domains = [...new Set(list.map((x) => x.domain))];
                return `<button type="button" class="gb-cal-cell ${isSel ? "sel" : ""}" data-cal-day="${escapeHtml(c.date)}">
                  <div style="width:100%;display:flex;justify-content:space-between;align-items:center;">
                    <span style="font-size:12px;font-weight:700;">${c.dayNum}</span>
                    <div style="display:flex;gap:4px;align-items:center;">
                      ${dMeta?.mood ? `<span style="font-size:10px;color:var(--accent);font-weight:700;">${dMeta.mood}分</span>` : ""}
                      ${hasUnread ? `<span style="width:7px;height:7px;border-radius:99px;background:var(--accent);"></span>` : ""}
                    </div>
                  </div>
                  ${
                    list.length
                      ? `<div style="width:100%;display:flex;flex-direction:column;gap:3px;">
                          <div style="display:flex;gap:3px;flex-wrap:wrap;">
                            ${domains.map((d) => `<span style="width:7px;height:7px;border-radius:99px;background:${DOMAIN_COLORS[d] || "var(--accent)"};"></span>`).join("")}
                          </div>
                          <div style="font-size:10.5px;color:var(--fg-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(list[0].headline)}</div>
                        </div>`
                      : `<span style="font-size:11px;color:var(--fg-3);opacity:0.4;">·</span>`
                  }
                </button>`;
              })
              .join("")}
          </div>
        </div>

        <div class="gb-card" style="display:flex;flex-direction:column;gap:11px;">
          <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid var(--bd);padding-bottom:8px;">
            <div>
              <div style="font-size:11px;color:var(--fg-3);">当天记录</div>
              <div style="font-size:14px;font-weight:700;">${escapeHtml(state.selectedCalDate || "")}</div>
            </div>
            <span class="gb-badge-sm">${dayItems.length} 条记录</span>
          </div>
          ${
            dayDiary
              ? `<div style="padding:8px 10px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);display:flex;flex-direction:column;gap:6px;">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                    <span style="font-size:11.5px;font-weight:600;color:var(--fg-2);">当天情绪自评 (1–5)</span>
                    <span style="font-size:11px;color:${dayDiary.mood ? "var(--accent)" : "var(--fg-3)"};">${dayDiary.mood ? escapeHtml(MOOD_LABELS[dayDiary.mood] || `${dayDiary.mood}分`) : "未自评"}</span>
                  </div>
                  <div style="display:flex;gap:5px;flex-wrap:wrap;">
                    ${[1, 2, 3, 4, 5]
                      .map(
                        (n) => `<button type="button" class="gb-pill-btn ${dayDiary.mood === n ? "active" : ""}" style="height:25px;padding:0 9px;font-size:11px;" data-cal-mood="${n}" data-cal-mood-rel="${escapeHtml(dayDiary.relPath)}" data-cal-mood-cur="${dayDiary.mood ?? ""}" title="${escapeHtml(MOOD_LABELS[n])}">${n}</button>`
                      )
                      .join("")}
                  </div>
                </div>`
              : ""
          }
          ${
            dayItems.length
              ? dayItems
                  .map((it) => {
                    const b = (state.bots || []).find((x) => x.id === it.roleId) || {
                      name: it.roleName,
                      avatarId: "topic",
                      color: DOMAIN_COLORS[it.domain],
                    };
                    const col = DOMAIN_COLORS[it.domain] || "var(--accent)";
                    return `<div style="padding:12px 14px;border-radius:12px;background:var(--bg-1);border:1px solid var(--bd);display:flex;flex-direction:column;gap:9px;">
                      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
                        <div style="display:flex;align-items:center;gap:7px;min-width:0;">
                          ${renderAvatarHtml(b, 26, false)}
                          <span style="font-weight:700;font-size:12px;">${escapeHtml(it.roleName || b.name)}</span>
                          <span style="font-size:10.5px;padding:1px 6px;border-radius:99px;background:${col}22;color:${col};">${escapeHtml(domainNames[it.domain] || it.domain)}</span>
                        </div>
                        <span style="font-size:11px;color:var(--fg-3);">${escapeHtml(it.time || "")}</span>
                      </div>
                      <div style="font-size:12.5px;font-weight:600;line-height:1.5;">${escapeHtml(it.headline)}</div>
                      ${it.bullets?.length ? `<div style="font-size:11.5px;color:var(--fg-2);">${escapeHtml(it.bullets.slice(0, 2).join(" · "))}</div>` : ""}
                      <div style="display:flex;gap:5px;flex-wrap:wrap;padding-top:2px;">
                        ${it.relPath ? `<button type="button" class="gb-mini-btn" data-cal-open="${escapeHtml(it.relPath)}">${icon("bookOpen", 12)}<span>看全文</span></button>` : ""}
                        <button type="button" class="gb-mini-btn" data-dig-pin="${escapeHtml(it.headline)}">${icon("pin", 12)}<span>存看板</span></button>
                        ${it.threadId ? `<button type="button" class="gb-mini-btn" data-cal-chat="${escapeHtml(it.threadId)}">${icon("message", 12)}<span>回到对话</span></button>` : ""}
                      </div>
                    </div>`;
                  })
                  .join("")
              : `<div style="text-align:center;padding:28px 10px;color:var(--fg-3);font-size:12.5px;">这一天暂无记录<br/><span style="font-size:11px;">点左侧带颜色小点的日期就能查看当天记录</span></div>`
          }
        </div>
      </div>`}
    </div>
  `;
}

export function bindCalendarView(ctx) {
  const { app, state, renderMain, selectThread, openDrawerFor, showToast = defaultShowToast, refreshBootstrap, renderSidebarDOM } = ctx;
  const host = document.getElementById("gb-stage-scroll");
  if (!host) return;

  host.querySelector("#btn-mobile-sb-open")?.addEventListener("click", () => {
    state.mobileSidebarOpen = true;
    renderSidebarDOM?.();
  });
  host.querySelector("#cal-load-retry")?.addEventListener("click", () => {
    void loadCalendarData(ctx);
  });
  host.querySelector("#ins-load-retry")?.addEventListener("click", () => {
    void loadCalendarData(ctx);
  });

  host.querySelectorAll("[data-cal-sub]").forEach((b) =>
    b.addEventListener("click", () => {
      state.calSubView = b.dataset.calSub;
      renderMain();
    })
  );

  const runNarrative = async () => {
    state.insNarrLoading = true;
    state.insightsNarrError = "";
    renderMain();
    try {
      const res = await callTool(
        app,
        "app_insights",
        { action: "narrative", yearMonth: state.calMonth },
        { silent: true }
      );
      const sc = res.data || {};
      if (sc.insights) state.insightsData = sc.insights;
      if (!res.ok || sc.degraded || !sc.narrative) {
        state.insightsNarrError = res.error || sc.error || "月度小结生成失败";
        state.insightsNarrative = "";
        showToast("⚠️ " + state.insightsNarrError);
      } else {
        state.insightsNarrError = "";
        state.insightsNarrative = sc.narrative;
        showToast("✨ 已整理完成本月小结");
      }
    } finally {
      state.insNarrLoading = false;
      renderMain();
    }
  };
  host.querySelector("#ins-gen-narr")?.addEventListener("click", runNarrative);
  host.querySelector("#ins-narr-retry")?.addEventListener("click", runNarrative);

  host.querySelector("#cal-month-sel")?.addEventListener("change", (e) => {
    state.calMonth = e.target.value;
    state.calDigest = null;
    state.calDigestError = "";
    state.insightsNarrative = "";
    state.insightsNarrError = "";
    void loadCalendarData(ctx);
  });
  host.querySelectorAll("[data-cal-filt]").forEach((b) => {
    b.addEventListener("click", () => {
      state.calFilter = b.dataset.calFilt;
      void loadCalendarData(ctx);
    });
  });
  host.querySelectorAll("[data-cal-day]").forEach((b) => {
    b.addEventListener("click", () => {
      state.selectedCalDate = b.dataset.calDay;
      renderMain();
    });
  });
  host.querySelector("#cal-mark-read")?.addEventListener("click", async () => {
    const res = await callTool(
      app,
      "app_calendar",
      { action: "mark_read", yearMonth: state.calMonth },
      { actionLabel: "标为已读", showToast }
    );
    if (!res.ok) return;
    await refreshBootstrap?.();
    await loadCalendarData(ctx);
    showToast("✓ 已标记为已读");
  });

  const runDigest = async () => {
    state.calDigestLoading = true;
    state.calDigestError = "";
    renderMain();
    try {
      const items = Object.values(state.calData?.days || {}).flat().slice(0, 20);
      const res = await callTool(
        app,
        "app_calendar",
        { action: "catchup_digest", items, rangeLabel: `${state.calMonth} 近期总结` },
        { silent: true }
      );
      const sc = res.data || {};
      if (!res.ok || sc.degraded || !sc.digest) {
        state.calDigestError = res.error || sc.error || "跨天总结生成失败";
        state.calDigest = null;
        showToast("⚠️ " + state.calDigestError);
      } else {
        state.calDigestError = "";
        state.calDigest = sc.digest;
        showToast("✨ 已帮你总结好了！");
      }
    } finally {
      state.calDigestLoading = false;
      renderMain();
    }
  };
  host.querySelector("#cal-gen-digest")?.addEventListener("click", runDigest);
  host.querySelector("#cal-digest-retry")?.addEventListener("click", runDigest);

  host.querySelectorAll("[data-cal-mood]").forEach((b) => {
    b.addEventListener("click", async () => {
      const n = Number(b.dataset.calMood);
      const cur = b.dataset.calMoodCur ? Number(b.dataset.calMoodCur) : null;
      const nextMood = cur === n ? null : n;
      const res = await callTool(
        app,
        "app_drawer",
        { action: "set_diary_mood", relPath: b.dataset.calMoodRel, mood: nextMood },
        { actionLabel: "保存情绪自评", showToast }
      );
      if (!res.ok) return;
      await loadCalendarData(ctx);
      showToast(nextMood ? `✓ 已记录情绪自评 ${nextMood}/5` : "已清除当天情绪自评");
    });
  });
  host.querySelectorAll("[data-dig-pin]").forEach((b) => {
    b.addEventListener("click", async () => {
      const res = await callTool(
        app,
        "app_drawer",
        { action: "topic_add", data: { title: b.dataset.digPin } },
        { actionLabel: "存入看板", showToast }
      );
      if (!res.ok) return;
      await Promise.all([refreshDrawerIndex({ app, state }), refreshBootstrap?.()]);
      showToast("📌 已存入看板！");
    });
  });
  host.querySelectorAll("[data-cal-open]").forEach((b) => {
    b.addEventListener("click", () => openDrawerFor({ relPath: b.dataset.calOpen }));
  });
  host.querySelectorAll("[data-cal-chat]").forEach((b) => {
    b.addEventListener("click", () => selectThread(b.dataset.calChat, false, true));
  });
}
