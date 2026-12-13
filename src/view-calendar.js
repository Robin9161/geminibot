import { renderAvatarHtml } from "./avatars-data.js";
import { icon } from "./icons.js";
import { addCalendarDays, getLocalNow } from "./lib/time.mjs";
import { openTierCardModal } from "./modals.js";
import { callTool, refreshDrawerIndex, runAsyncAiWorkGenerate } from "./ui/api.js";
import {
  getFrontendTz,
  renderViewFeedback,
  showToast as defaultShowToast,
  startFollowupChatForAiWorkReview,
  withButtonBusy,
} from "./ui/common.js";
import { bindRemoteImageButtons, escapeHtml, renderMdCached, sanitizeHexColor } from "./ui/markdown.js";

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
        { silent: true, trackActivity: true, actionLabel: "加载阅历月份" }
      ),
      callTool(
        app,
        "app_insights",
        { action: "monthly", yearMonth: state.calMonth },
        { silent: true, trackActivity: true, actionLabel: "加载月度统计" }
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
          ...Object.keys(state.calData.aiWorkByDate || {}),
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

export async function loadCalendarYearData({ app, state, renderMain }) {
  const startView = state.view;
  const seq = (state.calYearLoadSeq = (state.calYearLoadSeq || 0) + 1);
  const targetYear = String(state.calYear || state.calMonth?.slice(0, 4) || "2026");
  state.calYear = targetYear;
  state.calYearLoading = true;
  state.calYearError = "";
  renderMain();
  try {
    const res = await callTool(
      app,
      "app_calendar",
      { action: "year", year: targetYear, domain: state.calFilter || "all" },
      { silent: true, trackActivity: true, actionLabel: "加载年度总览" }
    );
    if (seq !== state.calYearLoadSeq) return;
    if (!res.ok) {
      state.calYearError = res.error || "加载年度总览失败";
      state.calYearData = null;
    } else {
      state.calYearData = res.data || null;
      state.calYearError = "";
    }
  } finally {
    if (seq === state.calYearLoadSeq) {
      state.calYearLoading = false;
      if (state.view === startView) renderMain();
    }
  }
}

export async function loadCalendarCompareData({ app, state, renderMain }) {
  const startView = state.view;
  const seq = (state.calCompareLoadSeq = (state.calCompareLoadSeq || 0) + 1);
  const avail = state.calData?.availableMonths || [state.calMonth];
  const monthB = state.calCompareMonthB || state.calMonth || avail[0];
  const monthA = state.calCompareMonthA || avail.find((m) => m !== monthB) || monthB;
  state.calCompareMonthA = monthA;
  state.calCompareMonthB = monthB;
  state.calCompareLoading = true;
  state.calCompareError = "";
  renderMain();
  try {
    const res = await callTool(
      app,
      "app_calendar",
      { action: "compare", monthA, monthB },
      { silent: true }
    );
    if (seq !== state.calCompareLoadSeq) return;
    if (!res.ok) {
      state.calCompareError = res.error || "跨月对比加载失败";
      state.calCompareData = null;
    } else {
      state.calCompareData = res.data?.comparison || null;
      state.calCompareError = "";
    }
  } finally {
    if (seq === state.calCompareLoadSeq) {
      state.calCompareLoading = false;
      if (state.view === startView) renderMain();
    }
  }
}

export async function loadCalendarDigests({ app, state, renderMain }) {
  const startView = state.view;
  const seq = (state.calDigestsLoadSeq = (state.calDigestsLoadSeq || 0) + 1);
  const res = await callTool(app, "app_calendar", { action: "digest_list" }, { silent: true });
  if (seq !== state.calDigestsLoadSeq) return;
  if (res.ok && Array.isArray(res.data?.digests)) {
    state.calDigests = res.data.digests;
    if (state.view === startView) renderMain?.();
  }
}

export async function loadAiWorkReviewData({ app, state, renderMain, date = null } = {}) {
  const startView = state.view;
  const seq = (state.aiWorkLoadSeq = (state.aiWorkLoadSeq || 0) + 1);
  const today = getLocalNow(Date.now(), getFrontendTz(state)).date;
  const reqDate = date || state.aiWorkActiveDate || "";
  state.aiWorkLoading = true;
  state.aiWorkError = "";
  renderMain?.();

  try {
    const [statusRes, listRes, trendRes] = await Promise.all([
      callTool(app, "app_insights", { action: "ai_work_status", ...(reqDate ? { date: reqDate } : {}) }, { silent: true, trackActivity: true, actionLabel: "加载 AI 协作复盘" }),
      callTool(app, "app_insights", { action: "ai_work_list", limit: 60 }, { silent: true }),
      callTool(app, "app_insights", { action: "ai_work_trend", days: state.aiWorkTrendDays || 30 }, { silent: true }),
    ]);
    if (seq !== state.aiWorkLoadSeq) return;

    if (!statusRes.ok && !listRes.ok) {
      state.aiWorkError = statusRes.error || listRes.error || "加载 AI 协作复盘失败";
      return;
    }

    if (statusRes.ok && statusRes.data?.status) {
      state.aiWorkStatus = statusRes.data.status;
    }
    const list = listRes.ok && Array.isArray(listRes.data?.reviews) ? listRes.data.reviews : [];
    const snapshotDates = listRes.ok && Array.isArray(listRes.data?.snapshotDates) ? listRes.data.snapshotDates : [];
    state.aiWorkList = list;
    state.aiWorkSnapshotDates = snapshotDates;
    if (trendRes.ok && trendRes.data?.trend) {
      state.aiWorkTrend = trendRes.data.trend;
    }

    const latestSnapDate = snapshotDates[0]?.date || "";
    const targetDate = reqDate || list[0]?.date || latestSnapDate || state.aiWorkStatus?.date || today;
    state.aiWorkActiveDate = targetDate;

    if (!statusRes.ok || statusRes.data?.status?.date !== targetDate) {
      const targetStRes = await callTool(
        app,
        "app_insights",
        { action: "ai_work_status", date: targetDate },
        { silent: true }
      );
      if (seq !== state.aiWorkLoadSeq) return;
      if (targetStRes.ok && targetStRes.data?.status) {
        state.aiWorkStatus = targetStRes.data.status;
      }
    }

    if (list.some((r) => r.date === targetDate)) {
      const readRes = await callTool(app, "app_insights", { action: "ai_work_read", date: targetDate }, { silent: true });
      if (seq !== state.aiWorkLoadSeq) return;
      state.aiWorkActiveDoc = readRes.ok ? readRes.data?.review || null : null;
    } else {
      state.aiWorkActiveDoc = null;
    }
  } finally {
    if (seq === state.aiWorkLoadSeq) {
      state.aiWorkLoading = false;
      if (state.view === startView) renderMain?.();
    }
  }
}

function getIsoWeekForDateStr(dateStr) {
  const parts = String(dateStr || "").split("-").map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) return `${String(new Date().getUTCFullYear())}-W01`;
  const [y, m, d] = parts;
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dayNum = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - dayNum);
  const isoYear = dt.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const weekNo = Math.ceil(((dt - yearStart) / 86_400_000 + 1) / 7);
  return `${isoYear}-W${String(weekNo).padStart(2, "0")}`;
}

function getDefaultDigestPeriodForUi(level, state) {
  const refDate = state.selectedCalDate || `${state.calMonth}-01`;
  if (level === "daily") return refDate;
  if (level === "weekly") return getIsoWeekForDateStr(refDate);
  if (level === "yearly") return String(state.calYear || state.calMonth?.slice(0, 4) || "2026");
  return state.calMonth || refDate.slice(0, 7);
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

      <div class="gb-cal-split ${state.calLoading ? "gb-is-dimmed" : ""}">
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

      <div class="gb-cal-split ${state.calLoading ? "gb-is-dimmed" : ""}">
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

      ${renderPeriodDigestCard(state)}
    </div>
  `;
}

function renderPeriodDigestCard(state) {
  const lvl = state.calPeriodDigestLevel || "monthly";
  const periodVal = state.calPeriodDigestPeriod || getDefaultDigestPeriodForUi(lvl, state);
  const digests = Array.isArray(state.calDigests) ? state.calDigests : [];
  const err = state.calPeriodDigestError || "";
  const emptyMsg = state.calPeriodDigestEmptyMsg || "";

  return `
    <div class="gb-card" style="display:flex;flex-direction:column;gap:12px;">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <div>
          <div class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("bookOpen", 15)}<span>多级摘要沉淀（日 / 周 / 月 / 年）</span></div>
          <div style="font-size:11.5px;color:var(--fg-3);margin-top:2px;">从真实日记、简报与决策沉淀可追溯 Markdown 摘要，绝不编造空周期</div>
        </div>
        <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
          <select id="cal-digest-level" class="gb-input" style="width:104px;padding:4px 8px;" aria-label="选择摘要级别">
            <option value="daily" ${lvl === "daily" ? "selected" : ""}>每日摘要</option>
            <option value="weekly" ${lvl === "weekly" ? "selected" : ""}>每周摘要</option>
            <option value="monthly" ${lvl === "monthly" ? "selected" : ""}>每月摘要</option>
            <option value="yearly" ${lvl === "yearly" ? "selected" : ""}>年度摘要</option>
          </select>
          <input id="cal-digest-period" class="gb-input" style="width:128px;padding:4px 8px;" value="${escapeHtml(periodVal)}" placeholder="如 2026-12" aria-label="输入摘要周期" />
          <button type="button" id="cal-period-digest-gen" class="gb-btn gb-btn-primary" ${state.calPeriodDigestLoading ? "disabled" : ""}>
            ${icon("sparkles", 13)}<span>${state.calPeriodDigestLoading ? "生成中…" : "生成摘要"}</span>
          </button>
        </div>
      </div>
      ${
        err
          ? `<div style="padding:10px 12px;border-radius:10px;background:rgba(239,68,68,0.08);border:1px solid rgba(239,68,68,0.35);display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;" role="alert">
              <span style="font-size:12px;color:#F87171;">摘要生成失败（未落盘假文件）：${escapeHtml(err)}</span>
              <button type="button" id="cal-period-digest-retry" class="gb-mini-btn" style="color:#F87171;border-color:rgba(239,68,68,0.45);">重试</button>
            </div>`
          : emptyMsg
          ? `<div style="padding:10px 12px;border-radius:10px;background:var(--bg-1);border:1px dashed var(--bd);font-size:12px;color:var(--fg-2);">${escapeHtml(emptyMsg)}</div>`
          : ""
      }
      ${
        digests.length
          ? `<div style="display:flex;flex-direction:column;gap:8px;">
              ${digests
                .slice(0, 8)
                .map(
                  (d) => `<div style="padding:9px 12px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
                    <div style="min-width:0;flex:1;">
                      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                        <span class="gb-badge-sm" style="color:var(--accent);">${escapeHtml(d.level)}</span>
                        <span style="font-weight:600;font-size:12.5px;">${escapeHtml(d.title || d.period)}</span>
                        <span style="font-size:11px;color:var(--fg-3);">溯源 ${Array.isArray(d.sources) ? d.sources.length : 0} 份</span>
                      </div>
                      ${d.preview ? `<div style="font-size:11.5px;color:var(--fg-2);margin-top:3px;">${escapeHtml(d.preview)}</div>` : ""}
                    </div>
                    <button type="button" class="gb-mini-btn" data-cal-open="${escapeHtml(d.relPath)}">${icon("bookOpen", 12)}<span>查看全文</span></button>
                  </div>`
                )
                .join("")}
            </div>`
          : `<div style="font-size:12px;color:var(--fg-3);">暂无已沉淀摘要，选择周期后点击「生成摘要」即可自动归纳真实记录。</div>`
      }
    </div>
  `;
}

function renderYearPanel(state) {
  if (state.calYearLoading && !state.calYearData) {
    return renderViewFeedback({ loading: true, loadingText: "正在统计年度总览…" });
  }
  if (state.calYearError && !state.calYearData) {
    return renderViewFeedback({
      error: state.calYearError,
      errorTitle: "加载年度总览失败",
      retryId: "cal-year-retry",
    });
  }
  const yd = state.calYearData;
  if (!yd) {
    return renderViewFeedback({ loading: true, loadingText: "正在加载年度总览…" });
  }
  const months = Array.isArray(yd.months) ? yd.months : [];
  const maxCnt = Math.max(1, ...months.map((m) => Number(m.recordCount || 0) + Number(m.diaryCount || 0)));

  return `
    <div style="display:flex;flex-direction:column;gap:16px;">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
        <div class="gb-row-inline" style="font-weight:700;font-size:14px;">
          ${icon("calendar", 16)}<span>${escapeHtml(yd.year)} 年度总览与活跃热力矩阵</span>
          ${state.calYearLoading ? `<span class="gb-inline-loading-bar" role="status"><span class="gb-spinner" aria-hidden="true"></span><span>刷新年度数据中…</span></span>` : ""}
        </div>
        <select id="cal-year-sel" class="gb-input" style="width:110px;padding:4px 8px;" ${state.calYearLoading ? "disabled" : ""} aria-label="选择年份">
          ${(yd.availableYears || [yd.year]).map((y) => `<option value="${escapeHtml(y)}" ${y === yd.year ? "selected" : ""}>${escapeHtml(y)} 年</option>`).join("")}
        </select>
      </div>

      <div class="gb-insight-kpis">
        <div class="gb-card"><div style="font-size:11px;color:var(--fg-3);">全年记录数</div><div style="font-size:22px;font-weight:800;margin-top:4px;">${yd.totalRecords || 0}</div></div>
        <div class="gb-card"><div style="font-size:11px;color:var(--fg-3);">全年日记篇数</div><div style="font-size:22px;font-weight:800;margin-top:4px;color:#EC4899;">${yd.totalDiaries || 0}</div></div>
        <div class="gb-card"><div style="font-size:11px;color:var(--fg-3);">活跃天数</div><div style="font-size:22px;font-weight:800;margin-top:4px;color:#10B981;">${yd.activeDaysTotal || 0}</div></div>
        <div class="gb-card"><div style="font-size:11px;color:var(--fg-3);">全年平均情绪</div><div style="font-size:22px;font-weight:800;margin-top:4px;color:var(--accent);">${yd.avgMoodYear !== null && yd.avgMoodYear !== undefined ? `${yd.avgMoodYear}/5` : "未自评"}</div></div>
      </div>

      <div class="gb-year-grid">
        ${months
          .map((m) => {
            const total = Number(m.recordCount || 0) + Number(m.diaryCount || 0);
            const ratio = total > 0 ? Math.max(0.18, total / maxCnt) : 0;
            const bgStyle = total > 0 ? `background:color-mix(in srgb, var(--accent) ${Math.round(ratio * 26)}%, var(--bg-2));border-color:color-mix(in srgb, var(--accent) ${Math.round(ratio * 55)}%, var(--bd));` : "";
            return `<button type="button" class="gb-card" data-year-jump-ym="${escapeHtml(m.yearMonth)}" style="text-align:left;cursor:pointer;padding:12px;display:flex;flex-direction:column;gap:6px;${bgStyle}">
              <div style="display:flex;justify-content:space-between;align-items:center;width:100%;">
                <strong style="font-size:13px;">${escapeHtml(m.month)} 月</strong>
                ${m.avgMood !== null && m.avgMood !== undefined ? `<span class="gb-badge-sm" style="color:var(--accent);">${m.avgMood}分</span>` : `<span style="font-size:11px;color:var(--fg-3);">无自评</span>`}
              </div>
              <div style="font-size:11.5px;color:var(--fg-1);">记录 ${m.recordCount || 0} · 日记 ${m.diaryCount || 0} · 活跃 ${m.activeDaysCount || 0} 天</div>
              <div style="font-size:11px;color:var(--fg-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;width:100%;">${escapeHtml(m.themeSummary || "暂无主题记录")}</div>
            </button>`;
          })
          .join("")}
      </div>
    </div>
  `;
}

function formatDeltaBadge(val, unit = "") {
  if (val === null || val === undefined) return `<span class="gb-badge-sm">无对照</span>`;
  const sign = val > 0 ? "+" : "";
  const col = val > 0 ? "#10B981" : val < 0 ? "#F59E0B" : "var(--fg-2)";
  return `<span class="gb-badge-sm" style="color:${col};">${sign}${val}${unit}</span>`;
}

function renderComparePanel(state) {
  const avail = state.calData?.availableMonths || [state.calMonth];
  const monthB = state.calCompareMonthB || state.calMonth || avail[0];
  const monthA = state.calCompareMonthA || avail.find((m) => m !== monthB) || monthB;
  const cmp = state.calCompareData;

  return `
    <div style="display:flex;flex-direction:column;gap:16px;">
      <div class="gb-card" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
        <div class="gb-row-inline" style="font-weight:700;font-size:13.5px;">${icon("barChart", 15)}<span>跨月对比分析</span></div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <input id="cal-cmp-a" class="gb-input" style="width:115px;padding:4px 8px;" value="${escapeHtml(monthA)}" placeholder="YYYY-MM" aria-label="基准月份 A" />
          <span style="font-size:12px;color:var(--fg-3);">对比</span>
          <input id="cal-cmp-b" class="gb-input" style="width:115px;padding:4px 8px;" value="${escapeHtml(monthB)}" placeholder="YYYY-MM" aria-label="目标月份 B" />
          <button type="button" id="cal-cmp-run" class="gb-btn gb-btn-primary" ${state.calCompareLoading ? "disabled" : ""}>${state.calCompareLoading ? "对比中…" : "开始对比"}</button>
        </div>
      </div>

      ${
        state.calCompareLoading && !cmp
          ? renderViewFeedback({ loading: true, loadingText: "正在生成跨月对比…" })
          : state.calCompareError
          ? renderViewFeedback({ error: state.calCompareError, errorTitle: "跨月对比失败", retryId: "cal-cmp-retry" })
          : !cmp
          ? renderViewFeedback({ empty: true, emptyTitle: "选择两个月份开始对比", emptyDesc: "支持查看记录量变化、真实自评情绪差值、关键词升降与选题转化对照。" })
          : `<div class="gb-insight-kpis">
              <div class="gb-card"><div style="font-size:11px;color:var(--fg-3);">记录数变化 (${escapeHtml(cmp.monthA)} → ${escapeHtml(cmp.monthB)})</div><div style="margin-top:6px;display:flex;align-items:baseline;gap:8px;"><strong style="font-size:20px;">${cmp.summaryA?.totalRecords ?? 0} → ${cmp.summaryB?.totalRecords ?? 0}</strong>${formatDeltaBadge(cmp.recordDelta)}</div></div>
              <div class="gb-card"><div style="font-size:11px;color:var(--fg-3);">日记篇数变化</div><div style="margin-top:6px;display:flex;align-items:baseline;gap:8px;"><strong style="font-size:20px;">${cmp.summaryA?.diaryCount ?? 0} → ${cmp.summaryB?.diaryCount ?? 0}</strong>${formatDeltaBadge(cmp.diaryDelta)}</div></div>
              <div class="gb-card"><div style="font-size:11px;color:var(--fg-3);">成品沉淀变化</div><div style="margin-top:6px;display:flex;align-items:baseline;gap:8px;"><strong style="font-size:20px;">${cmp.summaryA?.artifactCount ?? 0} → ${cmp.summaryB?.artifactCount ?? 0}</strong>${formatDeltaBadge(cmp.artifactDelta)}</div></div>
              <div class="gb-card"><div style="font-size:11px;color:var(--fg-3);">平均自评情绪</div><div style="margin-top:6px;display:flex;align-items:baseline;gap:8px;"><strong style="font-size:18px;">${cmp.avgMoodA ?? "无"} → ${cmp.avgMoodB ?? "无"}</strong>${formatDeltaBadge(cmp.moodDelta, "分")}</div></div>
            </div>
            <div class="gb-cal-split ${state.calLoading ? "gb-is-dimmed" : ""}">
              <div class="gb-card" style="display:flex;flex-direction:column;gap:8px;">
                <div style="font-weight:700;font-size:13px;">关键词增减</div>
                <div style="font-size:12px;color:#10B981;">新增焦点：${(cmp.keywordsDiff?.addedInB || []).map((k) => `#${escapeHtml(k.word)}(${k.count})`).join("、") || "无"}</div>
                <div style="font-size:12px;color:var(--fg-3);">淡出焦点：${(cmp.keywordsDiff?.removedFromA || []).map((k) => `#${escapeHtml(k.word)}(${k.count})`).join("、") || "无"}</div>
                <div style="font-size:12px;color:var(--fg-1);">热度上升：${(cmp.keywordsDiff?.rising || []).map((k) => `#${escapeHtml(k.word)}(+${k.delta})`).join("、") || "无"}</div>
              </div>
              <div class="gb-card" style="display:flex;flex-direction:column;gap:8px;">
                <div style="font-weight:700;font-size:13px;">选题漏斗对照 (${escapeHtml(cmp.monthA)} vs ${escapeHtml(cmp.monthB)})</div>
                <div style="font-size:12px;color:var(--fg-2);">待写：${cmp.funnelCompare?.monthA?.todo ?? 0} → ${cmp.funnelCompare?.monthB?.todo ?? 0}</div>
                <div style="font-size:12px;color:var(--fg-2);">进行中：${cmp.funnelCompare?.monthA?.drafting ?? 0} → ${cmp.funnelCompare?.monthB?.drafting ?? 0}</div>
                <div style="font-size:12px;color:var(--fg-2);">已发布：${cmp.funnelCompare?.monthA?.published ?? 0} → ${cmp.funnelCompare?.monthB?.published ?? 0}</div>
                <div style="font-size:12px;color:var(--fg-2);">成品库：${cmp.funnelCompare?.monthA?.artifacts ?? 0} → ${cmp.funnelCompare?.monthB?.artifacts ?? 0}</div>
              </div>
            </div>`
      }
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

function renderAiWorkMarkdownHtml(state, doc) {
  const mdText = String(doc?.body || "");
  if (!mdText.trim()) return "";
  if (typeof globalThis.window?.document?.nodeType === "number") {
    return renderMdCached(`aiw:${doc?.date || "doc"}`, mdText, globalThis.window, {
      loadedRemoteUrls: state?.loadedRemoteImages,
    });
  }
  return `<div style="white-space:pre-wrap;line-height:1.7;">${escapeHtml(mdText)}</div>`;
}

function renderAiWorkPanel(state) {
  const hasAnyList = Boolean((state.aiWorkList || []).length || (state.aiWorkSnapshotDates || []).length);
  if (state.aiWorkLoading && !state.aiWorkStatus && !hasAnyList) {
    return renderViewFeedback({ loading: true, loadingText: "正在汇总多工具与多设备 AI 协作轨迹…" });
  }
  if (state.aiWorkError && !state.aiWorkStatus && !hasAnyList) {
    return renderViewFeedback({
      error: state.aiWorkError,
      errorTitle: "加载 AI 协作复盘失败",
      retryId: "aiw-load-retry",
    });
  }

  const today = getLocalNow(Date.now(), getFrontendTz(state)).date;
  const list = Array.isArray(state.aiWorkList) ? state.aiWorkList : [];
  const snapshotDates = Array.isArray(state.aiWorkSnapshotDates) ? state.aiWorkSnapshotDates : [];
  const reviewByDate = new Map(list.map((r) => [r.date, r]));
  const snapByDate = new Map(snapshotDates.map((s) => [s.date, s]));
  const mergedDates = [...new Set([...reviewByDate.keys(), ...snapByDate.keys()])]
    .filter(Boolean)
    .sort((a, b) => b.localeCompare(a));
  const pendingReviewCount = mergedDates.filter((d) => !reviewByDate.has(d)).length;

  const activeDate =
    state.aiWorkActiveDate || list[0]?.date || snapshotDates[0]?.date || state.aiWorkStatus?.date || today;
  const st = state.aiWorkStatus || { date: activeDate, metrics: {}, devices: [], crossToolDuplicates: [] };
  const doc = state.aiWorkActiveDoc && state.aiWorkActiveDoc.date === activeDate ? state.aiWorkActiveDoc : null;
  const trend = state.aiWorkTrend || null;
  const trendDays = Number(state.aiWorkTrendDays || 30);
  const metrics = st.metrics || {};
  const devices = Array.isArray(st.devices) ? st.devices : [];
  const hasStale = Boolean(doc?.hasNewerDeviceSnapshots ?? st.hasNewerDeviceSnapshots);
  const staleDevs = doc?.staleDevices || st.staleDevices || [];
  const models = Array.isArray(state.models) && state.models.length
    ? state.models
    : [{ id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" }];
  const selectedModel = state.aiWorkSelectedModel || state.studio?.aiWorkReview?.modelId || "claude-opus-5-5-high";
  const fm = doc?.frontmatter || {};
  const actionCandidates = [
    ...(Array.isArray(fm.actionItems) ? fm.actionItems : []),
    ...(Array.isArray(fm.problemTitles) ? fm.problemTitles : []),
  ]
    .filter(Boolean)
    .filter((v, idx, arr) => arr.indexOf(v) === idx)
    .slice(0, 6);

  const trendSeries = Array.isArray(trend?.series) ? trend.series.slice(-14) : [];
  const trendMaxTools = Math.max(1, ...trendSeries.map((x) => Number(x.toolCalls || 0)));

  return `
    <div id="ai-work-panel" style="display:flex;flex-direction:column;gap:16px;">
      <div class="gb-card gb-aiw-toolbar">
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
          <span class="gb-row-inline" style="font-weight:700;font-size:14px;">${icon("brain", 16)}<span>每日 AI 协作复盘（多工具 · 多设备）</span></span>
          <input id="aiw-date-input" type="date" class="gb-input" style="width:146px;padding:5px 9px;" value="${escapeHtml(activeDate)}" aria-label="选择复盘日期" />
          <select id="aiw-model-sel" class="gb-input" style="width:215px;max-width:100%;padding:5px 9px;" aria-label="选择复盘模型">
            ${models.map((m) => `<option value="${escapeHtml(m.id)}" ${m.id === selectedModel ? "selected" : ""}>${escapeHtml(m.label || m.id)}</option>`).join("")}
          </select>
          ${state.aiWorkLoading ? `<span class="gb-inline-loading-bar" role="status"><span class="gb-spinner" aria-hidden="true"></span><span>正在加载 ${escapeHtml(activeDate)} 数据…</span></span>` : ""}
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" id="aiw-open-tier-card" class="gb-btn" style="border-color:var(--accent);color:var(--accent);"><span>🪪 协作段位卡</span></button>
          <button type="button" id="aiw-sync-snap" class="gb-btn" ${state.aiWorkSyncing ? "disabled" : ""} title="${state.clusterSummary?.bidirectionalActive ? "采集本机 AI 日志并立即与共享库双向同步" : "采集并更新本机 AI 协作日志快照"}">${icon("refresh", 13)}<span>${state.aiWorkSyncing ? "同步中…" : state.clusterSummary?.bidirectionalActive ? "双端同步" : "同步本机日志"}</span></button>
          <button type="button" id="aiw-generate" class="gb-btn gb-btn-primary" ${state.aiWorkGenerating ? "disabled" : ""}>${icon("sparkles", 13)}<span>${state.aiWorkGenerating ? escapeHtml(state.aiWorkGenPhase || "生成中…") : doc ? "重新生成" : "生成当天复盘"}</span></button>
          ${doc ? `<button type="button" id="aiw-push-feishu" class="gb-btn">${icon("send", 13)}<span>推飞书摘要</span></button>` : ""}
        </div>
      </div>

      ${
        state.aiWorkError
          ? `<div role="alert" style="padding:11px 14px;border-radius:10px;background:rgba(239,68,68,0.08);border:1px solid rgba(239,68,68,0.4);color:#F87171;font-size:12.5px;">⚠️ ${escapeHtml(state.aiWorkError)}</div>`
          : ""
      }

      ${
        hasStale
          ? `<div class="gb-aiw-stale-banner">
              <div style="font-size:12.5px;color:#FBBF24;line-height:1.5;">
                ⚠️ 检测到 <strong>${escapeHtml(staleDevs.map((d) => `${d.deviceName}(${d.reason === "new_device" ? "新增设备" : "有更新"})`).join("、"))}</strong> 的新协作日志尚未合并进当前复盘。
              </div>
              <button type="button" id="aiw-merge-regen" class="gb-btn gb-btn-primary" ${state.aiWorkGenerating ? "disabled" : ""}>${icon("refresh", 13)}<span>合并最新设备数据重生成</span></button>
            </div>`
          : ""
      }

      <div class="gb-aiw-overview">
        <div class="gb-aiw-overview-left">
          <div class="gb-aiw-kpis">
            <div class="gb-card gb-aiw-kpi-card" style="--kpi-accent:#38BDF8;">
              <div class="gb-aiw-kpi-label">当日活跃会话</div>
              <div class="gb-aiw-kpi-val">${metrics.sessionCount || 0}</div>
              <div class="gb-aiw-kpi-sub">提问 ${metrics.userTurns || 0} 轮 · 规划 ${metrics.planTurns || 0} 轮</div>
            </div>
            <div class="gb-card gb-aiw-kpi-card" style="--kpi-accent:var(--accent);">
              <div class="gb-aiw-kpi-label">工具调用 / 子代理</div>
              <div class="gb-aiw-kpi-val" style="color:var(--accent);">${metrics.toolCalls || 0}</div>
              <div class="gb-aiw-kpi-sub">子代理 ${metrics.subagents || 0} 次</div>
            </div>
            <div class="gb-card gb-aiw-kpi-card" style="--kpi-accent:${Number(metrics.errors || 0) > 0 ? "#F59E0B" : "#10B981"};">
              <div class="gb-aiw-kpi-label">报错次数 / 报错率</div>
              <div class="gb-aiw-kpi-val" style="color:${Number(metrics.errors || 0) > 0 ? "#F59E0B" : "#10B981"};">${metrics.errors || 0}</div>
              <div class="gb-aiw-kpi-sub">报错率 ${metrics.errorRatePct ?? 0}%</div>
            </div>
            <div class="gb-card gb-aiw-kpi-card" style="--kpi-accent:#818CF8;">
              <div class="gb-aiw-kpi-label">跨工具重复 / 设备数</div>
              <div class="gb-aiw-kpi-val" style="color:#818CF8;">${metrics.crossToolDuplicateCount || 0} / ${devices.length || 0}</div>
              <div class="gb-aiw-kpi-sub">多机多工具联合去重</div>
            </div>
          </div>

          ${
            devices.length
              ? `<div class="gb-card gb-aiw-devices-bar">
                  <span style="font-size:12px;font-weight:700;color:var(--fg-2);">当日设备快照：</span>
                  ${devices
                    .map(
                      (d) => `<span class="gb-aiw-device-chip">${escapeHtml(d.deviceName)} · ${escapeHtml(d.platform || "")} · ${d.sessionCount} 会话 / ${d.metrics?.toolCalls || 0} 工具 / ${d.metrics?.errors || 0} 报错</span>`
                    )
                    .join("")}
                </div>`
              : ""
          }
        </div>

        ${
          trend
            ? `<div class="gb-card gb-aiw-trend-card">
                <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
                  <div class="gb-row-inline" style="font-weight:700;font-size:13.5px;">${icon("barChart", 15)}<span>AI 协作演化趋势（近 ${trendDays} 天）</span></div>
                  <div style="display:flex;gap:6px;align-items:center;">
                    <button type="button" class="gb-mini-btn ${trendDays === 7 ? "active" : ""}" data-aiw-trend-days="7" style="${trendDays === 7 ? "border-color:var(--accent);color:var(--accent);" : ""}">近 7 天</button>
                    <button type="button" class="gb-mini-btn ${trendDays === 30 ? "active" : ""}" data-aiw-trend-days="30" style="${trendDays === 30 ? "border-color:var(--accent);color:var(--accent);" : ""}">近 30 天</button>
                  </div>
                </div>
                <div class="gb-aiw-trend-stats">
                  <span>已归档复盘：<strong>${trend.reviewCount || 0}</strong> 天</span>
                  <span>累计工具调用：<strong>${trend.totalToolCalls || 0}</strong> 次</span>
                  <span>平均报错率：<strong>${trend.avgErrorRatePct ?? 0}%</strong>${trend.errorRateDelta !== null && trend.errorRateDelta !== undefined ? `（${trend.errorRateDelta > 0 ? `+${trend.errorRateDelta}` : trend.errorRateDelta}%）` : ""}</span>
                  <span>跨工具重复：<strong>${trend.totalDuplicates || 0}</strong> 次</span>
                </div>
                ${
                  (trend.topProblemTags || []).length
                    ? `<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
                        <span style="font-size:11.5px;color:var(--fg-3);">高频卡点：</span>
                        ${trend.topProblemTags.map((t) => `<span class="gb-badge-sm" style="color:var(--accent);">${escapeHtml(t.tag)} ×${t.count}</span>`).join("")}
                      </div>`
                    : ""
                }
                ${
                  trendSeries.length
                    ? `<div class="gb-trend-bars">
                        ${trendSeries
                          .map((day) => {
                            const hPct = day.toolCalls > 0 ? Math.max(14, Math.round((day.toolCalls / trendMaxTools) * 100)) : 4;
                            return `<div class="gb-trend-col" title="${escapeHtml(day.date)}：${day.toolCalls} 次工具调用 / 报错率 ${day.errorRatePct}%">
                              <span style="font-size:10.5px;font-weight:600;color:var(--fg-1);">${day.toolCalls || ""}</span>
                              <div class="gb-trend-bar-track"><div class="gb-trend-bar-fill" style="height:${hPct}%;"></div></div>
                              <span style="font-size:10px;color:var(--fg-3);">${escapeHtml(day.date.slice(5))}</span>
                            </div>`;
                          })
                          .join("")}
                      </div>`
                    : `<div style="font-size:12px;color:var(--fg-3);">多积累几天 AI 协作复盘后，这里会画出错峰与报错率演化趋势。</div>`
                }
              </div>`
            : ""
        }
      </div>

      <div class="gb-aiw-split">
        <div class="gb-card gb-aiw-dates-card">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;padding-bottom:8px;border-bottom:1px solid var(--bd);flex-wrap:wrap;">
            <span style="font-weight:700;font-size:13px;">近期协作日期 (${mergedDates.length})</span>
            <span style="font-size:11px;color:var(--fg-3);">已复盘 ${list.length}${pendingReviewCount > 0 ? ` · 待复盘 ${pendingReviewCount}` : ""}</span>
          </div>
          <div class="gb-aiw-dates-list">
            ${
              mergedDates.length
                ? mergedDates
                    .map((d) => {
                      const r = reviewByDate.get(d) || null;
                      const s = snapByDate.get(d) || null;
                      const sessCnt = Math.max(Number(r?.sessionCount || 0), Number(s?.sessionCount || 0));
                      const errCnt = r ? Number(r.errors || 0) : Number(s?.errors || 0);
                      const devList = Array.isArray(s?.devices) ? s.devices : [];
                      const devBrief = devList.map((dv) => `${dv.deviceName} ${dv.sessionCount}`).join(" · ");
                      const statusBadge = r
                        ? `<span class="gb-aiw-date-tag done">已复盘</span>`
                        : `<span class="gb-aiw-date-tag pending">待复盘</span>`;
                      return `<button type="button" class="gb-hit-btn gb-aiw-date-btn ${d === activeDate ? "is-active" : ""}" data-aiw-pick-date="${escapeHtml(d)}">
                        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
                          <span style="display:inline-flex;align-items:center;gap:6px;">
                            <strong style="font-size:13px;">${escapeHtml(d)}</strong>
                            ${statusBadge}
                          </span>
                          <span class="gb-badge-sm">${sessCnt} 会话${devList.length > 1 ? ` · ${devList.length} 端` : ` · ${errCnt} 报错`}</span>
                        </div>
                        ${
                          r
                            ? `<div style="font-size:12px;color:var(--fg-2);margin-top:5px;line-height:1.5;">${escapeHtml(r.oneLineSummary || r.preview || "")}</div>`
                            : `<div style="font-size:12px;color:var(--fg-2);margin-top:5px;line-height:1.5;">${escapeHtml(devBrief || "已有设备协作快照")}${s?.toolCalls ? `（${s.toolCalls} 次工具调用）` : ""}</div>`
                        }
                        ${
                          r && devBrief
                            ? `<div style="font-size:11px;color:var(--fg-3);margin-top:4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(devBrief)}</div>`
                            : ""
                        }
                      </button>`;
                    })
                    .join("")
                : `<div style="font-size:12px;color:var(--fg-3);padding:14px 4px;">暂无历史 AI 协作复盘或设备快照，先点「双端同步」扫描最近 7 天吧。</div>`
            }
          </div>
        </div>

        <div class="gb-card gb-aiw-doc-card ${state.aiWorkLoading ? "gb-is-dimmed" : ""}">
          ${
            doc
              ? `<div class="gb-aiw-doc-head">
                  <div>
                    <div style="font-weight:800;font-size:17px;letter-spacing:-0.01em;">${escapeHtml(doc.date)} 每日 AI 协作复盘</div>
                    <div class="gb-aiw-doc-meta">
                      <span class="gb-badge-sm">模型：<code>${escapeHtml(fm.modelId || "-")}</code></span>
                      <span class="gb-badge-sm">会话 ${fm.sessionCount || 0}</span>
                      <span class="gb-badge-sm">工具 ${fm.toolCalls || 0}</span>
                      <span class="gb-badge-sm">报错 ${fm.errors || 0}</span>
                    </div>
                  </div>
                  <button type="button" id="aiw-followup-chat" class="gb-btn gb-btn-primary">${icon("message", 13)}<span>就这份复盘继续追问</span></button>
                </div>
                <div class="gb-aiw-md">${renderAiWorkMarkdownHtml(state, doc)}</div>
                <div style="border-top:1px solid var(--bd);padding-top:14px;display:flex;flex-direction:column;gap:10px;">
                  <div style="font-weight:700;font-size:13px;">把改进点落成可执行承诺（7 天后自动提醒验证）</div>
                  ${
                    actionCandidates.length
                      ? `<div class="gb-aiw-actions-grid">
                          ${actionCandidates
                            .map(
                              (act) => `<div class="gb-aiw-action-item">
                                <span style="font-size:12.5px;color:var(--fg-1);line-height:1.5;flex:1 1 200px;">${escapeHtml(act)}</span>
                                <button type="button" class="gb-mini-btn" data-aiw-commit="${escapeHtml(act)}" style="color:var(--accent);flex-shrink:0;">${icon("check", 12)}<span>转为复盘承诺</span></button>
                              </div>`
                            )
                            .join("")}
                        </div>`
                      : `<div style="font-size:12px;color:var(--fg-3);">未提取到具体改进条款，可点右上角「就这份复盘继续追问」继续细化。</div>`
                  }
                </div>`
              : `<div style="padding:56px 24px;text-align:center;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;flex:1;">
                  <div style="font-size:16px;font-weight:700;">${escapeHtml(activeDate)} 尚未生成 AI 协作复盘</div>
                  <div style="font-size:13px;color:var(--fg-2);max-width:520px;line-height:1.7;">
                    ${
                      (metrics.sessionCount || 0) > 0
                        ? `当日已检测到 ${metrics.sessionCount} 个活跃会话（${metrics.toolCalls || 0} 次工具调用 / ${metrics.errors || 0} 次报错），可直接点击上方「生成当天复盘」。`
                        : "请先点击「双端同步」扫描本机 Antigravity / Codex / Claude Code / Cursor 记录，再生成当天复盘。"
                    }
                  </div>
                </div>`
          }
        </div>
      </div>
    </div>
  `;
}

export function renderCalendarView(state) {
  const cd = state.calData;
  const subTab = state.calSubView || "calendar";
  if (!cd && subTab !== "ai_work" && state.calError) {
    return `<div class="gb-stage-inner">${renderViewFeedback({
      error: state.calError,
      errorTitle: "加载阅历失败",
      retryId: "cal-load-retry",
    })}</div>`;
  }
  if (!cd && subTab !== "ai_work") {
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

  const activeYm = cd?.yearMonth || state.calMonth;
  const cells = cd ? buildMonthGrid(activeYm) : [];
  const showAiWorkInCal = state.calFilter === "all" || state.calFilter === "reflect";
  const aiWorkByDate = showAiWorkInCal ? cd?.aiWorkByDate || {} : {};
  const aiWorkDaysCount = Object.keys(aiWorkByDate).length;
  const dayItems = cd?.days?.[state.selectedCalDate] || [];
  const dayDiary = cd?.diaryMetaByDate?.[state.selectedCalDate] || null;
  const dayAiWork = aiWorkByDate[state.selectedCalDate] || null;
  const uStats = cd?.unreadStats || { count: 0, daysCount: 0 };
  const digest = state.calDigest;
  const digestErr = state.calDigestError;

  return `
    <div class="gb-stage-inner" style="display:flex;flex-direction:column;gap:18px;">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;">
        <div style="display:flex;align-items:center;gap:10px;min-width:0;">
          <button type="button" id="btn-mobile-sb-open" class="gb-icon-btn gb-mobile-menu-btn" title="打开侧边栏" aria-label="打开侧边栏">${icon("panelOpen", 16)}</button>
          <div style="min-width:0;">
            <h1 class="gb-row-inline" style="margin:0;font-size:20px;font-weight:700;">${icon("calendar", 20)}<span>阅历</span></h1>
            <div style="font-size:12.5px;color:var(--fg-2);margin-top:4px;">按天查看日记、简报、复盘和 AI 协作沉淀</div>
          </div>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
          <div class="gb-seg" style="flex-wrap:wrap;">
            <button type="button" class="gb-seg-btn ${subTab === "calendar" ? "active" : ""}" data-cal-sub="calendar">${icon("calendar", 13)}<span>按天翻看</span></button>
            <button type="button" class="gb-seg-btn ${subTab === "insights" ? "active" : ""}" data-cal-sub="insights">${icon("barChart", 13)}<span>月度总结</span></button>
            <button type="button" class="gb-seg-btn ${subTab === "year" ? "active" : ""}" data-cal-sub="year">${icon("sparkles", 13)}<span>年度总览</span></button>
            <button type="button" class="gb-seg-btn ${subTab === "compare" ? "active" : ""}" data-cal-sub="compare">${icon("compass", 13)}<span>双月对比</span></button>
            <button type="button" class="gb-seg-btn ${subTab === "ai_work" ? "active" : ""}" data-cal-sub="ai_work">${icon("brain", 13)}<span>AI 协作复盘</span></button>
          </div>
          ${
            subTab === "ai_work"
              ? ""
              : `<select id="cal-month-sel" class="gb-input" style="width:120px;max-width:100%;padding:5px 8px;" aria-label="选择月份">
                  ${(cd?.availableMonths || [activeYm]).map((ym) => `<option value="${escapeHtml(ym)}" ${ym === activeYm ? "selected" : ""}>${escapeHtml(ym)}</option>`).join("")}
                </select>`
          }
          ${subTab === "calendar" ? (uStats.count > 0 ? `<button type="button" id="cal-mark-read" class="gb-btn">${icon("check", 13)}<span>标为已读 (${uStats.count})</span></button>` : `<span class="gb-badge-sm">${icon("check", 12)}<span>全都看过了</span></span>`) : ""}
        </div>
      </div>

      ${subTab === "ai_work" ? renderAiWorkPanel(state) : subTab === "insights" ? renderInsightsPanel(state) : subTab === "year" ? renderYearPanel(state) : subTab === "compare" ? renderComparePanel(state) : `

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
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          ${state.calLoading ? `<span class="gb-inline-loading-bar" role="status"><span class="gb-spinner" aria-hidden="true"></span><span>刷新月份数据中…</span></span>` : ""}
          <span style="font-size:11.5px;color:var(--fg-3);">本月共 ${cd.totalCount || 0} 条记录${aiWorkDaysCount > 0 ? ` · ${aiWorkDaysCount} 天 AI 协作` : ""}</span>
        </div>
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
            : digest?.empty
            ? `<div style="padding:12px 15px;border-top:1px solid var(--bd);font-size:12.5px;color:var(--fg-2);">${escapeHtml(digest.message || "当前没有未读条目，无需生成补课总结")}</div>`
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
                ${
                  Array.isArray(digest.coveredIds) && digest.coveredIds.length
                    ? `<div style="display:flex;justify-content:flex-end;">
                        <button type="button" id="cal-digest-mark-read" class="gb-btn gb-btn-primary">${icon("check", 13)}<span>✓ 一键将这些条目全部标为已读 (${digest.coveredIds.length})</span></button>
                      </div>`
                    : ""
                }
              </div>`
            : ""
        }
      </div>

      ${
        (cd.totalCount || 0) === 0 && aiWorkDaysCount === 0
          ? `<div style="padding:10px 14px;border-radius:10px;background:var(--bg-2);border:1px dashed var(--bd);font-size:12px;color:var(--fg-2);">本月当前筛选下暂无记录，可切换月份或域标签查看，或者先和伙伴发起一条对话。</div>`
          : ""
      }

      <div class="gb-cal-split ${state.calLoading ? "gb-is-dimmed" : ""}">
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
                const aiw = aiWorkByDate[c.date] || null;
                const hasAiWork = Boolean(aiw && (aiw.sessionCount > 0 || aiw.hasReview));
                const isSel = state.selectedCalDate === c.date;
                const hasUnread = list.some((x) => x.unread);
                const domains = [...new Set(list.map((x) => x.domain))];
                if (hasAiWork && !domains.includes("reflect")) {
                  domains.push("reflect");
                }
                const aiwPill = hasAiWork
                  ? `<div class="gb-cal-aiw-pill" title="当日多端 AI 协作：${aiw.sessionCount || 0} 场会话${aiw.deviceCount > 1 ? `（${aiw.deviceCount} 台设备）` : ""}">AI ${aiw.sessionCount || 0}场${aiw.deviceCount > 1 ? `·${aiw.deviceCount}端` : ""}</div>`
                  : "";
                return `<button type="button" class="gb-cal-cell ${isSel ? "sel" : ""}" data-cal-day="${escapeHtml(c.date)}">
                  <div style="width:100%;display:flex;justify-content:space-between;align-items:center;">
                    <span style="font-size:12px;font-weight:700;">${c.dayNum}</span>
                    <div style="display:flex;gap:4px;align-items:center;">
                      ${dMeta?.private ? `<span style="font-size:10px;" title="🔒 私密（不送模型）">🔒</span>` : ""}
                      ${dMeta?.mood ? `<span style="font-size:10px;color:var(--accent);font-weight:700;">${dMeta.mood}分</span>` : ""}
                      ${hasUnread ? `<span style="width:7px;height:7px;border-radius:99px;background:var(--accent);"></span>` : ""}
                    </div>
                  </div>
                  ${
                    list.length || hasAiWork
                      ? `<div style="width:100%;display:flex;flex-direction:column;gap:3px;min-width:0;">
                          <div style="display:flex;gap:3px;flex-wrap:wrap;">
                            ${domains.map((d) => `<span style="width:7px;height:7px;border-radius:99px;background:${DOMAIN_COLORS[d] || "var(--accent)"};"></span>`).join("")}
                          </div>
                          ${list.length ? `<div style="font-size:10.5px;color:var(--fg-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(list[0].headline)}</div>` : ""}
                          ${aiwPill}
                        </div>`
                      : `<span style="font-size:11px;color:var(--fg-3);opacity:0.4;">·</span>`
                  }
                </button>`;
              })
              .join("")}
          </div>
        </div>

        <div class="gb-card" style="display:flex;flex-direction:column;gap:11px;">
          <div style="display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid var(--bd);padding-bottom:8px;gap:8px;flex-wrap:wrap;">
            <div>
              <div style="font-size:11px;color:var(--fg-3);">当天记录</div>
              <div style="font-size:14px;font-weight:700;">${escapeHtml(state.selectedCalDate || "")}</div>
            </div>
            <span class="gb-badge-sm">${dayItems.length} 条记录${dayAiWork?.sessionCount ? ` · AI ${dayAiWork.sessionCount} 场` : ""}</span>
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
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;padding-top:6px;border-top:1px dashed var(--bd);">
                    <span style="font-size:11px;color:${dayDiary.private ? "#F59E0B" : "var(--fg-2)"};font-weight:${dayDiary.private ? "600" : "400"};">${dayDiary.private ? "🔒 私密（仅本地可读，不送模型）" : "🔓 可参与反思与摘要"}</span>
                    <button type="button" id="btn-cal-toggle-private" class="gb-mini-btn" data-cal-private="${dayDiary.private ? "0" : "1"}" data-cal-private-rel="${escapeHtml(dayDiary.relPath)}">
                      ${dayDiary.private ? "设为可参与反思摘要" : "🔒 仅本地私密（不送模型）"}
                    </button>
                  </div>
                </div>`
              : ""
          }
          ${
            dayAiWork
              ? `<div class="gb-cal-aiw-card">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                    <span class="gb-row-inline" style="font-weight:700;font-size:12.5px;color:#818CF8;">${icon("brain", 14)}<span>当日${dayAiWork.deviceCount > 1 ? "多端" : ""} AI 协作轨迹</span></span>
                    <span class="gb-aiw-date-tag ${dayAiWork.hasReview ? "done" : "pending"}">${dayAiWork.hasReview ? "已生成复盘" : "待生成复盘"}</span>
                  </div>
                  <div style="font-size:12px;color:var(--fg-1);display:flex;gap:10px;flex-wrap:wrap;">
                    <span>会话 <strong>${dayAiWork.sessionCount || 0}</strong> 场</span>
                    <span>工具调用 <strong>${dayAiWork.toolCalls || 0}</strong> 次</span>
                    <span>报错 <strong>${dayAiWork.errors || 0}</strong> 次</span>
                  </div>
                  ${
                    Array.isArray(dayAiWork.devices) && dayAiWork.devices.length
                      ? `<div style="display:flex;gap:6px;flex-wrap:wrap;">
                          ${dayAiWork.devices
                            .map((dv) => `<span class="gb-badge-sm">${escapeHtml(dv.deviceName)}${dv.sessionCount ? ` · ${dv.sessionCount}场` : ""}</span>`)
                            .join("")}
                        </div>`
                      : ""
                  }
                  ${
                    dayAiWork.oneLineSummary
                      ? `<div style="font-size:12px;color:var(--fg-2);line-height:1.5;">${escapeHtml(dayAiWork.oneLineSummary)}</div>`
                      : ""
                  }
                  <div style="display:flex;justify-content:flex-end;">
                    <button type="button" class="gb-mini-btn gb-cal-aiw-jump" data-cal-open-aiw="${escapeHtml(state.selectedCalDate || "")}">
                      ${icon("sparkles", 12)}<span>${dayAiWork.hasReview ? "查看当日 AI 复盘 →" : "去生成当日 AI 复盘 →"}</span>
                    </button>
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
              : dayAiWork
              ? `<div style="text-align:center;padding:14px 10px;color:var(--fg-3);font-size:11.5px;">当天暂无日记或简报条目，上方已汇总多端 AI 协作轨迹</div>`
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
      const nextSub = b.dataset.calSub;
      state.calSubView = nextSub;
      renderMain();
      if (nextSub === "ai_work") {
        void loadAiWorkReviewData(ctx);
      } else {
        if (!state.calData) void loadCalendarData(ctx);
        if (nextSub === "year") void loadCalendarYearData(ctx);
        else if (nextSub === "compare") void loadCalendarCompareData(ctx);
        else if (nextSub === "insights") void loadCalendarDigests(ctx);
      }
    })
  );

  // AI 协作复盘交互绑定
  const mdBox = host.querySelector(".gb-aiw-md");
  if (mdBox) {
    bindRemoteImageButtons(mdBox, {
      loadedUrls: (state.loadedRemoteImages ||= new Set()),
    });
  }
  host.querySelector("#aiw-load-retry")?.addEventListener("click", () => void loadAiWorkReviewData(ctx));
  host.querySelector("#aiw-open-tier-card")?.addEventListener("click", () => {
    void openTierCardModal({ app, state, renderModalHost: ctx.renderModalHost, showToast, days: 7 });
  });
  host.querySelector("#aiw-date-input")?.addEventListener("change", (e) => {
    const picked = String(e.target.value || "").trim();
    if (picked) {
      state.aiWorkActiveDate = picked;
      void loadAiWorkReviewData({ ...ctx, date: picked });
    }
  });
  host.querySelector("#aiw-model-sel")?.addEventListener("change", (e) => {
    const pickedModel = String(e.target.value || "").trim();
    if (!pickedModel) return;
    state.aiWorkSelectedModel = pickedModel;
    state.studio ||= {};
    state.studio.aiWorkReview = { ...(state.studio.aiWorkReview || {}), modelId: pickedModel };
    void callTool(
      app,
      "app_studio_config",
      { action: "update_studio", data: { aiWorkReview: { modelId: pickedModel } } },
      { silent: true, trackActivity: false }
    );
  });
  host.querySelectorAll("[data-aiw-pick-date]").forEach((b) =>
    b.addEventListener("click", () => {
      const picked = b.dataset.aiwPickDate;
      if (picked) {
        state.aiWorkActiveDate = picked;
        void loadAiWorkReviewData({ ...ctx, date: picked });
      }
    })
  );
  host.querySelector("#aiw-sync-snap")?.addEventListener("click", async () => {
    const targetDate = host.querySelector("#aiw-date-input")?.value || state.aiWorkActiveDate || getLocalNow(Date.now(), getFrontendTz(state)).date;
    state.aiWorkSyncing = true;
    renderMain();
    try {
      const res = await callTool(
        app,
        "app_insights",
        { action: "ai_work_sync_snapshot", date: targetDate, force: true },
        { actionLabel: state.clusterSummary?.bidirectionalActive ? "双端数据同步" : "采集本机 AI 协作日志", showToast, timeoutMs: 180_000 }
      );
      if (!res.ok) return;
      if (res.data?.status) state.aiWorkStatus = res.data.status;
      const backfilled = Number(res.data?.backfilledCount || 0);
      const clusterSync = res.data?.clusterSync;
      if (clusterSync?.ok) {
        showToast(`✅ ${clusterSync.message || "双端数据已同步"}${backfilled > 0 ? `（含本机补扫 ${backfilled} 天）` : ""}`);
      } else if (clusterSync && clusterSync.ok === false && clusterSync.message) {
        showToast(`⚠️ 本机日志已更新，但共享库同步提示：${clusterSync.message}`, { type: "error" });
      } else {
        showToast(
          backfilled > 0
            ? `✅ 已同步本机日志，并补全近 7 天 ${backfilled} 份快照`
            : res.data?.empty
            ? "✓ 采集完成（当前设备该日暂无活跃日志）"
            : "✅ 本机 AI 协作日志快照已更新"
        );
      }
      await refreshBootstrap?.();
      await loadAiWorkReviewData({ ...ctx, date: targetDate });
    } finally {
      state.aiWorkSyncing = false;
      renderMain();
    }
  });
  const triggerAiWorkGenerate = async () => {
    const targetDate = host.querySelector("#aiw-date-input")?.value || state.aiWorkActiveDate || getLocalNow(Date.now(), getFrontendTz(state)).date;
    const modelId = host.querySelector("#aiw-model-sel")?.value || state.aiWorkSelectedModel || state.studio?.aiWorkReview?.modelId || "claude-opus-5-5-high";
    state.aiWorkSelectedModel = modelId;
    state.aiWorkGenerating = true;
    state.aiWorkGenPhase = "正在准备数据…";
    state.aiWorkError = "";
    renderMain();
    try {
      const res = await runAsyncAiWorkGenerate({
        app,
        date: targetDate,
        modelId,
        actionLabel: "生成 AI 协作复盘",
        showToast,
        onProgress: (job) => {
          const nextPhase = String(job?.phase || "后台生成中…");
          if (state.aiWorkGenPhase !== nextPhase) {
            state.aiWorkGenPhase = nextPhase;
            renderMain();
          }
        },
      });
      if (!res.ok || res.data?.degraded) {
        state.aiWorkError = res.error || res.data?.error || "生成 AI 协作复盘失败";
        return;
      }
      if (res.data?.empty) {
        state.aiWorkError = "";
        showToast(res.data.message || "该日期暂无可用 AI 协作日志");
        await loadAiWorkReviewData({ ...ctx, date: targetDate });
        return;
      }
      if (res.data?.review) {
        state.aiWorkActiveDoc = res.data.review;
        state.aiWorkActiveDate = targetDate;
      }
      await refreshBootstrap?.();
      await loadAiWorkReviewData({ ...ctx, date: targetDate });
      showToast(`✨ ${targetDate} AI 协作复盘已生成！`);
    } finally {
      state.aiWorkGenerating = false;
      state.aiWorkGenPhase = "";
      renderMain();
    }
  };
  host.querySelector("#aiw-generate")?.addEventListener("click", triggerAiWorkGenerate);
  host.querySelector("#aiw-merge-regen")?.addEventListener("click", triggerAiWorkGenerate);
  host.querySelector("#aiw-push-feishu")?.addEventListener("click", (ev) => {
    void withButtonBusy(ev.currentTarget, "推送中…", async () => {
      const targetDate = state.aiWorkActiveDoc?.date || state.aiWorkActiveDate;
      const res = await callTool(
        app,
        "app_insights",
        { action: "ai_work_push_feishu", date: targetDate },
        { actionLabel: "推送飞书复盘摘要", showToast }
      );
      if (!res.ok) return;
      showToast("📤 已将精简复盘摘要推送到飞书！");
    });
  });
  host.querySelectorAll("[data-aiw-trend-days]").forEach((b) =>
    b.addEventListener("click", async () => {
      const days = Number(b.dataset.aiwTrendDays || 30);
      state.aiWorkTrendDays = days;
      renderMain();
      const res = await callTool(
        app,
        "app_insights",
        { action: "ai_work_trend", days },
        { silent: true, trackActivity: true, actionLabel: `切换近 ${days} 天趋势` }
      );
      if (res.ok && res.data?.trend) {
        state.aiWorkTrend = res.data.trend;
      }
      renderMain();
    })
  );
  host.querySelector("#aiw-followup-chat")?.addEventListener("click", () => {
    if (state.aiWorkActiveDoc) {
      void startFollowupChatForAiWorkReview({ state, selectThread, showToast }, state.aiWorkActiveDoc);
    }
  });
  host.querySelectorAll("[data-aiw-commit]").forEach((b) =>
    b.addEventListener("click", () => {
      const title = String(b.dataset.aiwCommit || "").trim();
      if (!title) return;
      void withButtonBusy(b, "转换中…", async () => {
        const doc = state.aiWorkActiveDoc;
        const docDate = doc?.date || state.aiWorkActiveDate || getLocalNow(Date.now(), getFrontendTz(state)).date;
        const tags = ["AI协作复盘", ...(doc?.frontmatter?.problemTags || []).slice(0, 3)];
        const res = await callTool(
          app,
          "app_insights",
          {
            action: "decision_create",
            kind: "commitment",
            title,
            confidencePct: 80,
            reviewAt: addCalendarDays(docDate, 7),
            rationale: `源自 ${docDate} 每日 AI 协作复盘改进建议`,
            tags,
          },
          { actionLabel: "转为复盘承诺", showToast }
        );
        if (!res.ok) return;
        await refreshBootstrap?.();
        showToast("✅ 已转为「个人承诺」并设定 7 天后提醒验证");
      });
    })
  );

  host.querySelector("#cal-year-sel")?.addEventListener("change", (e) => {
    state.calYear = e.target.value;
    void loadCalendarYearData(ctx);
  });
  host.querySelector("#cal-year-retry")?.addEventListener("click", () => {
    void loadCalendarYearData(ctx);
  });
  host.querySelectorAll("[data-year-jump-ym]").forEach((b) =>
    b.addEventListener("click", () => {
      state.calMonth = b.dataset.yearJumpYm;
      state.calSubView = "calendar";
      void loadCalendarData(ctx);
    })
  );

  const triggerCompare = () => {
    const a = host.querySelector("#cal-cmp-a")?.value.trim();
    const b = host.querySelector("#cal-cmp-b")?.value.trim();
    if (a) state.calCompareMonthA = a;
    if (b) state.calCompareMonthB = b;
    void loadCalendarCompareData(ctx);
  };
  host.querySelector("#cal-cmp-run")?.addEventListener("click", triggerCompare);
  host.querySelector("#cal-cmp-retry")?.addEventListener("click", () => void loadCalendarCompareData(ctx));

  host.querySelector("#cal-digest-level")?.addEventListener("change", (e) => {
    state.calPeriodDigestLevel = e.target.value;
    state.calPeriodDigestPeriod = getDefaultDigestPeriodForUi(state.calPeriodDigestLevel, state);
    state.calPeriodDigestEmptyMsg = "";
    state.calPeriodDigestError = "";
    renderMain();
  });
  host.querySelector("#cal-digest-period")?.addEventListener("input", (e) => {
    state.calPeriodDigestPeriod = e.target.value;
  });

  const runPeriodDigest = async () => {
    const startView = state.view;
    const lvl = host.querySelector("#cal-digest-level")?.value || state.calPeriodDigestLevel || "monthly";
    const per = host.querySelector("#cal-digest-period")?.value.trim() || state.calPeriodDigestPeriod || getDefaultDigestPeriodForUi(lvl, state);
    state.calPeriodDigestLevel = lvl;
    state.calPeriodDigestPeriod = per;
    state.calPeriodDigestLoading = true;
    state.calPeriodDigestError = "";
    state.calPeriodDigestEmptyMsg = "";
    renderMain();
    try {
      const res = await callTool(
        app,
        "app_calendar",
        { action: "digest_generate", level: lvl, period: per },
        { silent: true, timeoutMs: 260_000 }
      );
      const sc = res.data || {};
      if (!res.ok || sc.degraded) {
        state.calPeriodDigestError = res.error || sc.error || "生成摘要失败";
        showToast("⚠️ " + state.calPeriodDigestError);
      } else if (sc.empty) {
        state.calPeriodDigestEmptyMsg = sc.message || "该周期暂无可用记录，未生成摘要";
        showToast(state.calPeriodDigestEmptyMsg);
      } else {
        state.calPeriodDigestResult = sc;
        showToast("✨ 已生成并保存摘要");
        await loadCalendarDigests(ctx);
      }
    } finally {
      state.calPeriodDigestLoading = false;
      if (state.view === startView) renderMain();
    }
  };
  host.querySelector("#cal-period-digest-gen")?.addEventListener("click", runPeriodDigest);
  host.querySelector("#cal-period-digest-retry")?.addEventListener("click", runPeriodDigest);

  const runNarrative = async () => {
    state.insNarrLoading = true;
    state.insightsNarrError = "";
    renderMain();
    try {
      const res = await callTool(
        app,
        "app_insights",
        { action: "narrative", yearMonth: state.calMonth },
        { silent: true, timeoutMs: 260_000 }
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
  host.querySelector("#cal-mark-read")?.addEventListener("click", (ev) => {
    void withButtonBusy(ev.currentTarget, "标记中…", async () => {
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
  });

  const runDigest = async () => {
    state.calDigestLoading = true;
    state.calDigestError = "";
    renderMain();
    try {
      const metaByDate = state.calData?.diaryMetaByDate || {};
      const isPrivateEntry = (x) => {
        if (!x) return true;
        if (x.private) return true;
        const dm = metaByDate[x.date];
        return Boolean(dm?.private && (!x.relPath || x.relPath === dm.relPath || x.kind === "diary"));
      };
      const monthUnread = Object.values(state.calData?.days || {})
        .flat()
        .filter((x) => x && x.unread === true && !isPrivateEntry(x))
        .slice(0, 20);
      const reqArgs = monthUnread.length
        ? { action: "catchup_digest", items: monthUnread, rangeLabel: `${state.calMonth} 未读总结` }
        : { action: "catchup_digest", rangeLabel: "全维未读汇总" };
      const res = await callTool(app, "app_calendar", reqArgs, { silent: true, timeoutMs: 260_000 });
      const sc = res.data || {};
      if (!res.ok || sc.degraded) {
        state.calDigestError = res.error || sc.error || "跨天总结生成失败";
        state.calDigest = null;
        showToast("⚠️ " + state.calDigestError);
      } else if (sc.empty || sc.digest?.empty) {
        state.calDigestError = "";
        state.calDigest = {
          empty: true,
          message: sc.message || sc.digest?.message || "当前没有可公开汇总的未读条目",
        };
        showToast(state.calDigest.message);
      } else if (!sc.digest) {
        state.calDigestError = "跨天总结生成失败";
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
  host.querySelector("#cal-digest-mark-read")?.addEventListener("click", (ev) => {
    const ids = Array.isArray(state.calDigest?.coveredIds) ? state.calDigest.coveredIds : [];
    if (!ids.length) return;
    void withButtonBusy(ev.currentTarget, "标记中…", async () => {
      const res = await callTool(
        app,
        "app_calendar",
        { action: "mark_read", ids },
        { actionLabel: "标为已读", showToast }
      );
      if (!res.ok) return;
      if (state.calDigest) state.calDigest.coveredIds = [];
      await refreshBootstrap?.();
      await loadCalendarData(ctx);
      showToast("✓ 已将本次总结涵盖的条目全部标为已读");
    });
  });

  host.querySelectorAll("[data-cal-mood]").forEach((b) => {
    b.addEventListener("click", () => {
      void withButtonBusy(b, "", async () => {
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
  });
  host.querySelectorAll("[data-cal-private]").forEach((b) => {
    b.addEventListener("click", () => {
      void withButtonBusy(b, "更新中…", async () => {
        const nextPriv = b.dataset.calPrivate === "1";
        const res = await callTool(
          app,
          "app_drawer",
          { action: "set_diary_private", relPath: b.dataset.calPrivateRel, private: nextPriv },
          { actionLabel: "更新日记私密状态", showToast }
        );
        if (!res.ok) return;
        await loadCalendarData(ctx);
        showToast(nextPriv ? "🔒 已设为仅本地私密（不送模型/摘要）" : "🔓 已设为可参与反思摘要");
      });
    });
  });
  host.querySelectorAll("[data-dig-pin]").forEach((b) => {
    b.addEventListener("click", () => {
      void withButtonBusy(b, "存入中…", async () => {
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
  });
  host.querySelectorAll("[data-cal-open]").forEach((b) => {
    b.addEventListener("click", () => openDrawerFor({ relPath: b.dataset.calOpen }));
  });
  host.querySelectorAll("[data-cal-chat]").forEach((b) => {
    b.addEventListener("click", () => selectThread(b.dataset.calChat, false, true));
  });
  host.querySelectorAll("[data-cal-open-aiw]").forEach((b) => {
    b.addEventListener("click", () => {
      const picked = String(b.dataset.calOpenAiw || "").trim();
      state.calSubView = "ai_work";
      if (picked) state.aiWorkActiveDate = picked;
      renderMain();
      void loadAiWorkReviewData({ ...ctx, date: picked || null });
    });
  });
}
