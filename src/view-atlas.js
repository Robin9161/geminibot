import { icon } from "./icons.js";
import { callTool } from "./ui/api.js";
import { renderViewFeedback, showToast as defaultShowToast, startReflectReviewForDecision } from "./ui/common.js";
import { escapeHtml } from "./ui/markdown.js";

const SECTION_META = [
  ["traits", "user", "性格与习惯", "日常沟通和面对压力时的常见习惯"],
  ["values", "compass", "做事原则", "做决定和取舍时看重的标准"],
  ["taste", "palette", "审美与偏好", "内容风格、表达习惯与关注方向"],
  ["evolution", "clock", "近期变化", "最近新关注的事和思路变化"],
];

const PATTERNS_META = [
  "patterns",
  "refresh",
  "重复卡点模式 · Patterns",
  "跨近期记录重复出现 ≥ 3 次的阻力或认知卡点（附真实原文引文与出现频次）",
];

const ALL_SECTIONS_META = [...SECTION_META, PATTERNS_META];

const DECISION_KIND_LABELS = {
  decision: "决策",
  prediction: "预测",
  commitment: "承诺",
};

const DECISION_STATUS_META = {
  open: ["待复盘", "var(--fg-2)"],
  reviewed: ["已复盘", "var(--accent)"],
  fulfilled: ["已兑现", "#10B981"],
  missed: ["未兑现", "#EF4444"],
  cancelled: ["已取消", "var(--fg-3)"],
};

const STATUS_BADGES = {
  confirmed: ["check", "已确认", "var(--accent)"],
  corrected: ["edit", "我改过", "#10B981"],
  active: ["sparkles", "旧自动条目(未入Prompt)", "#6366F1"],
  suggested: ["sparkles", "旧预置(未入Prompt)", "#F59E0B"],
  archived_past: ["clock", "以前(未入Prompt)", "var(--fg-3)"],
};

const SECTION_LABEL_MAP = Object.fromEntries(ALL_SECTIONS_META.map(([k, _ic, l]) => [k, l]));
const SECTION_ICON_MAP = Object.fromEntries(ALL_SECTIONS_META.map(([k, ic]) => [k, ic]));

const DEFAULT_TENDENCY_AXES = [
  {
    id: "granularity",
    title: "表达颗粒度",
    leftLabel: "🗡️ 直奔结论",
    rightLabel: "语境铺垫 🌊",
    color: "#F97316",
  },
  {
    id: "reasoning",
    title: "说服逻辑",
    leftLabel: "🔬 第一性逻辑",
    rightLabel: "直觉与审美 ✨",
    color: "#8B5CF6",
  },
  {
    id: "workflow",
    title: "推进节奏",
    leftLabel: "⚡ 小样快跑",
    rightLabel: "推演先行 📐",
    color: "#10B981",
  },
  {
    id: "stance",
    title: "协作姿态",
    leftLabel: "🔥 犀利挑刺",
    rightLabel: "顺向搭梯 🤝",
    color: "#0EA5E9",
  },
];

function getEffectiveCockpit(state) {
  if (state.atlasVisualCockpit && Array.isArray(state.atlasVisualCockpit.tendencyAxes)) {
    return state.atlasVisualCockpit;
  }
  const userT = state.atlas?.tendencies && typeof state.atlas.tendencies === "object" ? state.atlas.tendencies : {};
  const axes = DEFAULT_TENDENCY_AXES.map((ax) => {
    const hasU = Object.hasOwn(userT, ax.id) && Number.isFinite(Number(userT[ax.id]));
    const val = hasU ? Math.max(-95, Math.min(95, Math.round(Number(userT[ax.id])))) : 0;
    return {
      ...ax,
      effectiveVal: val,
      observedVal: val,
      userVal: hasU ? val : null,
      isUserCalibrated: hasU,
      hasDriftAnchor: false,
      sampleCount: 0,
      evidenceReason: "左右拖动滑块可实时校准所有 AI 搭子与你的配合语气",
    };
  });
  return {
    archetype: {
      badge: "🧭 协作脾气基线",
      title: state.atlas?.headline ? "个人真实协作画像" : "均衡开放型协作者",
      subtitle: "左右拖动滑块即可定下全局沟通默契，点击右侧星团查看近 30 天真实心力落点",
    },
    tendencyAxes: axes,
    hasUserTendencies: Object.keys(userT).some((k) => k !== "updatedAt"),
    focusNebula: { totalSamples: 0, stars: [], dormantStars: [] },
    shareManualText: "",
  };
}

function renderAtlasCockpit(state) {
  const cockpit = getEffectiveCockpit(state);
  const arch = cockpit.archetype || {};
  const axes = cockpit.tendencyAxes || DEFAULT_TENDENCY_AXES;
  const activeTab = state.atlasCockpitTab === "nebula" ? "nebula" : "sliders";
  const deskMode = Boolean(state.atlasDeskCardMode || state.privacyMode);

  const rawStars = Array.isArray(cockpit.focusNebula?.stars) ? cockpit.focusNebula.stars : [];
  const rawDormant = Array.isArray(cockpit.focusNebula?.dormantStars) ? cockpit.focusNebula.dormantStars : [];
  const visibleStars = deskMode ? rawStars.filter((s) => !s.isPersonal) : rawStars;
  const visibleDormant = deskMode ? [] : rawDormant;
  const selStarId = state.atlasSelectedStarId || visibleStars[0]?.id || visibleDormant[0]?.id || "";
  const selStar = [...visibleStars, ...visibleDormant].find((s) => s.id === selStarId) || visibleStars[0] || visibleDormant[0] || null;

  return `
    <div id="atlas-visual-cockpit" class="gb-atlas-cockpit">
      <div class="gb-atlas-cockpit-tabs" role="tablist" aria-label="切换画像图形视图">
        <button type="button" class="gb-atlas-cockpit-tab ${activeTab === "sliders" ? "active" : ""}" data-cockpit-tab="sliders">🎚️ 4 轴协作脾气</button>
        <button type="button" class="gb-atlas-cockpit-tab ${activeTab === "nebula" ? "active" : ""}" data-cockpit-tab="nebula">🌌 30天心力星团</button>
      </div>

      <div class="gb-atlas-cockpit-grid">
        <!-- 左擎：4 轴协作脾气拔河尺 -->
        <div id="atlas-engine-sliders" class="gb-card gb-atlas-engine ${activeTab !== "sliders" ? "is-narrow-hidden" : ""}">
          <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:8px;flex-wrap:wrap;">
            <div style="min-width:0;flex:1;">
              <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">
                <span class="gb-badge-sm" style="color:var(--accent);border-color:color-mix(in srgb,var(--accent) 45%,var(--bd));font-weight:700;">${escapeHtml(arch.badge || "🧭 协作光谱")}</span>
                <span style="font-size:14.5px;font-weight:800;color:var(--fg-0);">${escapeHtml(arch.title || "协作与沟通光谱")}</span>
              </div>
              <div style="font-size:11.5px;color:var(--fg-2);margin-top:3px;line-height:1.45;">${escapeHtml(arch.subtitle || "")}</div>
            </div>
            ${
              cockpit.hasUserTendencies
                ? `<button type="button" id="atlas-reset-tendencies" class="gb-mini-btn" title="清除手动微调，恢复为近期真实对话实测值">恢复实测</button>`
                : `<span class="gb-badge-sm" style="color:var(--fg-3);">可拖拽调教 AI</span>`
            }
          </div>

          <div style="display:flex;flex-direction:column;gap:10px;">
            ${axes
              .map((ax) => {
                const val = Number(ax.effectiveVal || 0);
                const pct = Math.max(2.5, Math.min(97.5, (val + 100) / 2));
                const barLeft = Math.min(50, pct);
                const barWidth = Math.abs(pct - 50);
                const leanLeft = val < -8;
                const leanRight = val > 8;
                const obsPct = Math.max(3, Math.min(97, (Number(ax.observedVal || 0) + 100) / 2));
                return `<div class="gb-tendency-row" data-tendency-row="${escapeHtml(ax.id)}">
                  <div class="gb-tendency-poles">
                    <span class="${leanLeft ? "is-lean" : ""}" data-pole-left="${escapeHtml(ax.id)}">${escapeHtml(ax.leftLabel)}</span>
                    <span class="${leanRight ? "is-lean" : ""}" data-pole-right="${escapeHtml(ax.id)}">${escapeHtml(ax.rightLabel)}</span>
                  </div>
                  <div class="gb-tendency-track-wrap">
                    <div class="gb-tendency-track">
                      <div class="gb-tendency-fill" data-tendency-fill="${escapeHtml(ax.id)}" style="left:${barLeft.toFixed(1)}%;width:${barWidth.toFixed(1)}%;background:${escapeHtml(ax.color)};"></div>
                    </div>
                    <span class="gb-tendency-mid"></span>
                    ${
                      ax.hasDriftAnchor
                        ? `<button type="button" class="gb-tendency-drift" data-tendency-snap="${escapeHtml(ax.id)}" data-obs-val="${ax.observedVal}" style="left:${obsPct.toFixed(1)}%;border-color:${escapeHtml(ax.color)};" title="${escapeHtml(ax.evidenceReason)}（点击一键吸附至实测位置）" aria-label="吸附至${escapeHtml(ax.title)}实测位置"></button>`
                        : ""
                    }
                    <span class="gb-tendency-handle" data-tendency-handle="${escapeHtml(ax.id)}" style="left:${pct.toFixed(1)}%;background:${escapeHtml(ax.color)};"></span>
                    <input type="range" min="-95" max="95" value="${val}" class="gb-tendency-range" data-tendency-axis="${escapeHtml(ax.id)}" data-axis-reason="${escapeHtml(ax.evidenceReason || "")}" aria-label="${escapeHtml(ax.title)}倾向调节" />
                  </div>
                </div>`;
              })
              .join("")}
          </div>

          <div id="atlas-tendency-hint" style="font-size:11.2px;color:var(--fg-3);padding-top:6px;border-top:1px dashed var(--bd);line-height:1.45;">
            ${
              axes.some((a) => a.hasDriftAnchor)
                ? "💡 虚线圆环代表近 30 天真实习惯与你设定值存在明显温差，点击虚线圈可一键同步校准"
                : "🎚️ 左右拖动滑块即可实时改写所有 AI 伙伴的全局沟通默契（中轴为不偏不倚）"
            }
          </div>
        </div>

        <!-- 右擎：近 30 天心力引力星团 -->
        <div id="atlas-engine-nebula" class="gb-card gb-atlas-engine ${activeTab !== "nebula" ? "is-narrow-hidden" : ""}">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <div>
              <div style="font-size:13.5px;font-weight:800;color:var(--fg-0);">🌌 近 30 天心力引力星团</div>
              <div style="font-size:11.2px;color:var(--fg-3);margin-top:2px;">球越大越亮 = 真实投入越多${visibleDormant.length ? " · 虚线环 = 待点亮目标" : ""}</div>
            </div>
            <span class="gb-badge-sm" style="color:var(--fg-2);">${deskMode ? "🛡️ 已隐去私密域" : "14天指数衰减"}</span>
          </div>

          ${
            visibleStars.length || visibleDormant.length
              ? `<svg viewBox="0 0 380 206" style="width:100%;height:auto;max-height:206px;display:block;user-select:none;" aria-label="近30天心力引力星团图">
                  <ellipse cx="176" cy="105" rx="92" ry="62" fill="none" stroke="var(--bd)" stroke-width="1" stroke-dasharray="3 3" opacity="0.7" />
                  <ellipse cx="186" cy="105" rx="158" ry="88" fill="none" stroke="var(--bd)" stroke-width="1" stroke-dasharray="2 4" opacity="0.45" />
                  ${
                    visibleStars.length >= 2
                      ? visibleStars
                          .slice(1)
                          .map(
                            (s) => `<line x1="${visibleStars[0].cx}" y1="${visibleStars[0].cy}" x2="${s.cx}" y2="${s.cy}" stroke="${escapeHtml(s.color)}" stroke-width="1.2" opacity="0.22" />`
                          )
                          .join("")
                      : ""
                  }
                  ${visibleStars
                    .map((s) => {
                      const isSel = selStar?.id === s.id;
                      return `<g data-nebula-star="${escapeHtml(s.id)}" data-star-detail="${escapeHtml(s.detail)}" style="cursor:pointer;">
                        <circle cx="${s.cx}" cy="${s.cy}" r="${s.r + (isSel ? 8 : 4)}" fill="${escapeHtml(s.color)}" opacity="${isSel ? "0.24" : "0.13"}" />
                        <circle cx="${s.cx}" cy="${s.cy}" r="${s.r}" fill="${escapeHtml(s.color)}" opacity="${isSel ? "0.88" : "0.74"}" stroke="${isSel ? "var(--fg-0)" : "none"}" stroke-width="1.6" />
                        <text x="${s.cx}" y="${s.cy + 3}" text-anchor="middle" fill="#FFFFFF" font-size="${s.r >= 26 ? "11.5" : "10"}" font-weight="700">${s.sharePct}%</text>
                        <text x="${s.cx}" y="${s.cy + s.r + 13}" text-anchor="middle" fill="var(--fg-0)" font-size="11" font-weight="${isSel ? "700" : "600"}">${escapeHtml(s.label)}</text>
                      </g>`;
                    })
                    .join("")}
                  ${visibleDormant
                    .map((d) => {
                      const isSel = selStar?.id === d.id;
                      return `<g data-nebula-star="${escapeHtml(d.id)}" data-star-detail="${escapeHtml(d.detail)}" style="cursor:pointer;">
                        <circle cx="${d.cx}" cy="${d.cy}" r="${d.r}" fill="var(--bg-2)" stroke="var(--fg-3)" stroke-width="1.6" stroke-dasharray="4 3" opacity="${isSel ? "1" : "0.8"}" />
                        <text x="${d.cx}" y="${d.cy + 3.5}" text-anchor="middle" fill="var(--fg-2)" font-size="9.5">待点亮</text>
                        <text x="${d.cx}" y="${d.cy + d.r + 13}" text-anchor="middle" fill="var(--fg-2)" font-size="10.5">${escapeHtml(d.label)}</text>
                      </g>`;
                    })
                    .join("")}
                </svg>`
              : `<div style="height:170px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;text-align:center;border:1px dashed var(--bd);border-radius:12px;padding:12px;">
                  <div style="font-size:12.5px;font-weight:700;color:var(--fg-1);">${deskMode ? "公开领域暂无足够近期记录" : "心力星团待点亮"}</div>
                  <div style="font-size:11.5px;color:var(--fg-3);max-width:260px;line-height:1.5;">${deskMode ? "日常私密随笔已在工位名片态中自动隐藏" : "随日常对话、日记与看板积累，这里会自动凝聚出你真实投入心血的主题星球"}</div>
                </div>`
          }

          <div id="atlas-nebula-hint" style="font-size:11.2px;color:var(--fg-2);padding-top:6px;border-top:1px dashed var(--bd);line-height:1.45;">
            ${selStar ? `📌 ${escapeHtml(selStar.detail)}` : "👆 点击任意主题星球可查看近 30 天真实留痕来源"}
          </div>
        </div>
      </div>
    </div>
  `;
}

function isStaleOver60Days(updatedAt) {
  if (!updatedAt || !/^\d{4}-\d{2}-\d{2}/.test(String(updatedAt))) return false;
  const ms = Date.parse(`${String(updatedAt).slice(0, 10)}T12:00:00Z`);
  if (!Number.isFinite(ms)) return false;
  return (Date.now() - ms) / 86_400_000 > 60;
}

function renderCapsuleUnit(secKey, it, state, revOpenMap) {
  const isPattern = secKey === "patterns";
  const patternCount = isPattern && Number.isFinite(Number(it.count)) ? Number(it.count) : 0;
  const verifiedEvCount = (it.evidence || []).filter((e) => e?.verified === true).length;
  const isExpanded =
    state.atlasExpandedId === it.id ||
    state.atlasEditId === it.id ||
    Boolean(revOpenMap[it.id]);
  const secIcon = SECTION_ICON_MAP[secKey] || "user";
  const dots = verifiedEvCount > 0 ? "●".repeat(Math.min(3, verifiedEvCount)) : "";

  return `<div class="gb-capsule-unit ${isExpanded ? "is-open" : ""} ${it.privateOnly ? "gb-privacy-blur" : ""}">
    <button type="button" class="gb-atlas-capsule ${isPattern ? "is-pattern" : ""} ${isExpanded ? "active" : ""}" data-cap-tog="${escapeHtml(it.id)}" title="点击展开详情、原文证据与校准操作">
      <span style="color:${isPattern ? "#F59E0B" : "var(--accent)"};display:inline-flex;">${icon(secIcon, 12)}</span>
      <span class="gb-capsule-title">${escapeHtml(it.title)}</span>
      ${patternCount > 0 ? `<span class="gb-badge-sm" style="color:#F59E0B;border-color:rgba(245,158,11,0.4);padding:1px 6px;font-size:10.5px;">出现 ${patternCount} 次</span>` : ""}
      ${!isPattern && dots ? `<span class="gb-capsule-dots" title="${verifiedEvCount} 条已核实原文">${dots}</span>` : ""}
      ${it.privateOnly ? `<span style="color:var(--fg-3);display:inline-flex;" title="仅个人角色可见">${icon("lock", 11)}</span>` : ""}
      ${it.status === "archived_past" ? `<span class="gb-badge-sm" style="font-size:10px;padding:0 5px;">以前</span>` : ""}
    </button>
    ${isExpanded ? `<div class="gb-capsule-drawer">${renderAtlasItemCard(secKey, it, state, revOpenMap)}</div>` : ""}
  </div>`;
}

function renderAtlasItemCard(secKey, it, state, revOpenMap) {
  const [stIco, stLbl, stCol] = STATUS_BADGES[it.status] || STATUS_BADGES.active;
  const isEditing = state.atlasEditId === it.id;
  const revs = Array.isArray(it.revisions) ? it.revisions : [];
  const isRevOpen = Boolean(revOpenMap[it.id]);
  const patternCount = secKey === "patterns" && Number.isFinite(Number(it.count)) ? Number(it.count) : 0;
  return `<div class="gb-atlas-card ${it.privateOnly ? "gb-privacy-blur" : ""}">
    <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
      <span style="font-weight:700;font-size:13px;">${escapeHtml(it.title)}</span>
      <div style="display:flex;gap:4px;align-items:center;">
        ${patternCount > 0 ? `<span class="gb-badge-sm" style="color:#F59E0B;border-color:rgba(245,158,11,0.4);">出现 ${patternCount} 次</span>` : ""}
        ${it.privateOnly ? `<span class="gb-badge-sm" title="仅日记/反思等个人角色可见">${icon("lock", 11)}<span>仅个人</span></span>` : ""}
        <span class="gb-badge-sm" style="color:${stCol};">${icon(stIco, 11)}<span>${stLbl}</span></span>
      </div>
    </div>
    <div style="font-size:12px;color:var(--fg-1);line-height:1.55;">${escapeHtml(it.detail)}</div>
    ${it.userNote ? `<div class="gb-row-inline" style="font-size:11.5px;color:#10B981;padding:4px 8px;border-radius:7px;background:var(--bg-2);">${icon("message", 12)}<span>你的补充：${escapeHtml(it.userNote)}</span></div>` : ""}
    ${
      (it.evidence || []).length
        ? `<div style="display:flex;flex-direction:column;gap:3px;padding-top:4px;border-top:1px dashed var(--bd);">
            ${it.evidence
              .map(
                (ev) => `<div style="font-size:11px;color:var(--fg-3);display:flex;justify-content:space-between;gap:6px;align-items:center;flex-wrap:wrap;">
                  <span class="gb-row-inline" style="gap:5px;flex-wrap:wrap;">${icon("pin", 11)}<span>${escapeHtml(ev.date || "")} · ${escapeHtml(ev.source || "")}：「${escapeHtml(ev.quote || "")}」</span>${renderVerifyBadge(ev, false)}</span>
                  ${ev.relPath ? `<button type="button" class="gb-mini-btn" style="padding:0 5px;font-size:10px;height:22px;" data-ev-open="${escapeHtml(ev.relPath)}">查看原件</button>` : ""}
                </div>`
              )
              .join("")}
          </div>`
        : ""
    }
    ${
      isEditing
        ? `<div style="display:flex;flex-direction:column;gap:6px;padding:8px;border-radius:9px;background:var(--bg-2);border:1px solid var(--accent);">
            <input id="atlas-ed-title" class="gb-input" value="${escapeHtml(it.title)}" />
            <textarea id="atlas-ed-detail" class="gb-input" rows="2">${escapeHtml(it.detail)}</textarea>
            <input id="atlas-ed-note" class="gb-input" value="${escapeHtml(it.userNote || "")}" placeholder="附一句你的补充说明（比如：当时其实是因为…）" />
            <div style="display:flex;gap:6px;justify-content:flex-end;">
              <button type="button" id="atlas-ed-cancel" class="gb-mini-btn">取消</button>
              <button type="button" id="atlas-ed-save" data-sec="${secKey}" data-id="${escapeHtml(it.id)}" class="gb-mini-btn" style="color:var(--accent);font-weight:700;">保存</button>
            </div>
          </div>`
        : `<div style="display:flex;gap:5px;flex-wrap:wrap;padding-top:2px;">
            ${it.status !== "confirmed" ? `<button type="button" class="gb-mini-btn" data-at-act="confirm" data-sec="${secKey}" data-id="${escapeHtml(it.id)}">${icon("check", 12)}<span>没错</span></button>` : ""}
            <button type="button" class="gb-mini-btn" data-at-edit="${escapeHtml(it.id)}">${icon("edit", 12)}<span>修改</span></button>
            ${revs.length ? `<button type="button" class="gb-mini-btn" data-rev-tog="${escapeHtml(it.id)}">${icon("clock", 12)}<span>修订历史 (${revs.length})</span></button>` : ""}
            <button type="button" class="gb-mini-btn" data-at-act="${it.status === "archived_past" ? "restore_active" : "archive_past"}" data-sec="${secKey}" data-id="${escapeHtml(it.id)}">${icon(it.status === "archived_past" ? "refresh" : "clock", 12)}<span>${it.status === "archived_past" ? "恢复现在" : "归为以前"}</span></button>
            <button type="button" class="gb-mini-btn" data-at-act="toggle_private" data-sec="${secKey}" data-id="${escapeHtml(it.id)}">${icon(it.privateOnly ? "globe" : "lock", 12)}<span>${it.privateOnly ? "设为公开给伙伴" : "仅个人可见"}</span></button>
            <button type="button" class="gb-mini-btn" data-at-act="delete" data-sec="${secKey}" data-id="${escapeHtml(it.id)}" title="移入30天回收站">${icon("x", 12)}</button>
          </div>`
    }
    ${
      isRevOpen && revs.length
        ? `<div style="margin-top:4px;padding:8px;border-radius:8px;background:var(--bg-2);border:1px solid var(--bd);display:flex;flex-direction:column;gap:6px;">
            <div style="font-size:11px;font-weight:700;color:var(--fg-2);">历史修改记录（旧版本快照）</div>
            ${[...revs]
              .reverse()
              .map(
                (r) => `<div style="font-size:11px;color:var(--fg-2);padding-bottom:5px;border-bottom:1px dashed var(--bd);">
                  <div style="font-weight:600;color:var(--fg-1);">${escapeHtml(r.title)} <span style="color:var(--fg-3);font-weight:400;">(${escapeHtml((r.editedAt || "").slice(0, 10))} · 原状态: ${escapeHtml(r.status || "")})</span></div>
                  ${r.detail ? `<div>${escapeHtml(r.detail)}</div>` : ""}
                  ${r.userNote ? `<div style="color:#10B981;">补充：${escapeHtml(r.userNote)}</div>` : ""}
                </div>`
              )
              .join("")}
          </div>`
        : ""
    }
  </div>`;
}

function renderCalibrationSvg(buckets) {
  const active = (Array.isArray(buckets) ? buckets : []).filter(
    (b) => Number(b.count) > 0 && b.avgPredictedPct !== null && b.actualHitPct !== null
  );
  if (!active.length) return "";
  const w = 320;
  const h = 136;
  const padL = 30;
  const padR = 14;
  const padT = 12;
  const padB = 22;
  const pw = w - padL - padR;
  const ph = h - padT - padB;
  const toX = (pct) => (padL + (Math.max(0, Math.min(100, pct)) / 100) * pw).toFixed(1);
  const toY = (pct) => (padT + ph - (Math.max(0, Math.min(100, pct)) / 100) * ph).toFixed(1);
  const pts = active.map((b) => `${toX(b.avgPredictedPct)},${toY(b.actualHitPct)}`).join(" ");
  return `<svg viewBox="0 0 ${w} ${h}" style="width:100%;max-width:380px;height:auto;display:block;background:var(--bg-1);border:1px solid var(--bd);border-radius:10px;" aria-label="预测概率校准曲线">
    <line x1="${padL}" y1="${padT}" x2="${padL}" y2="${padT + ph}" stroke="var(--bd-strong)" stroke-width="1" />
    <line x1="${padL}" y1="${padT + ph}" x2="${padL + pw}" y2="${padT + ph}" stroke="var(--bd-strong)" stroke-width="1" />
    <line x1="${toX(0)}" y1="${toY(0)}" x2="${toX(100)}" y2="${toY(100)}" stroke="var(--fg-3)" stroke-dasharray="4 3" stroke-width="1.2" />
    ${active.length >= 2 ? `<polyline fill="none" stroke="var(--accent)" stroke-width="2" points="${pts}" />` : ""}
    ${active
      .map(
        (b) =>
          `<circle cx="${toX(b.avgPredictedPct)}" cy="${toY(b.actualHitPct)}" r="4.5" fill="var(--accent)" stroke="var(--bg-0)" stroke-width="1.5"><title>${escapeHtml(b.label)}：预测 ${b.avgPredictedPct}% / 实际 ${b.actualHitPct}%（${b.count}条）</title></circle>`
      )
      .join("")}
    <text x="${padL + 4}" y="${padT + 10}" fill="var(--fg-3)" font-size="9">100% 命中（虚线为理想校准）</text>
    <text x="${padL + pw - 52}" y="${padT + ph + 14}" fill="var(--fg-3)" font-size="9">预测置信度 →</text>
  </svg>`;
}

function renderCalibrationAndWvaPanel(state) {
  const ov = state.decisionsOverview;
  const cal = ov?.calibration || {
    totalCount: 0,
    brierScore: null,
    calibrationBiasPct: null,
    avgPredictedPct: null,
    actualHitPct: null,
    buckets: [],
    interpretation: "暂无已复盘的决策或预测，完成首次复盘后将自动计算 Brier 校准分。",
    predictions: { count: 0, brierScore: null },
  };
  const cs = ov?.commitmentStats || {
    openCount: 0,
    overdueCount: 0,
    fulfilledCount: 0,
    missedCount: 0,
    completionRatePct: null,
  };
  const allRecords = Array.isArray(ov?.records) ? ov.records : [];
  const filter = state.atlasDecisionFilter || "all";
  const filteredRecords = allRecords.filter((r) => {
    if (filter === "open") return r.status === "open";
    if (filter === "reviewed") return r.status !== "open";
    if (filter === "decision" || filter === "prediction" || filter === "commitment") return r.kind === filter;
    return true;
  });
  const wva = ov?.wordsVsActions || null;
  const buckets = Array.isArray(cal.buckets) ? cal.buckets : [];
  const isCalExpanded = Boolean(
    state.atlasCalOpen ||
      state.decisionsError ||
      state.atlasReviewOpenId ||
      cal.totalCount > 0 ||
      allRecords.length > 0
  );

  if (!isCalExpanded) {
    return `<div id="atlas-calibration-panel" class="gb-card" style="padding:11px 14px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;min-width:0;">
        <span class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("barChart", 15)}<span>承诺履约与判断力校准</span></span>
        <span style="font-size:12px;color:var(--fg-3);">当前暂无到期复盘样本（积累决策/承诺复盘后自动点亮 Brier 校准曲线与言行台账）</span>
      </div>
      <button type="button" id="atlas-tog-cal" class="gb-mini-btn">展开台账</button>
    </div>`;
  }

  return `<div id="atlas-calibration-panel" class="gb-card" style="display:flex;flex-direction:column;gap:14px;">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
      <div>
        <div class="gb-row-inline" style="font-weight:700;font-size:14px;">${icon("barChart", 15)}<span>校准曲线、台账与言行对照</span></div>
        <div style="font-size:11.5px;color:var(--fg-3);margin-top:2px;">客观统计预测置信度命中偏差（Brier Score）与真实记录言行一致性，绝不编造虚高或虚低分值</div>
      </div>
      <button type="button" id="atlas-refresh-cal" class="gb-btn">${icon("refresh", 13)}<span>刷新校准统计</span></button>
    </div>

    ${
      state.decisionsError
        ? `<div role="alert" style="padding:10px 12px;border-radius:10px;background:rgba(239,68,68,0.08);border:1px solid rgba(239,68,68,0.4);font-size:12px;color:#F87171;">${escapeHtml(state.decisionsError)}</div>`
        : ""
    }

    <div class="gb-insight-kpis">
      <div class="gb-kpi-card">
        <div class="gb-kpi-lbl">Brier 校准分</div>
        <div class="gb-kpi-val">${cal.brierScore !== null && cal.brierScore !== undefined ? cal.brierScore.toFixed(4) : "—"}</div>
        <div class="gb-kpi-sub">${cal.totalCount > 0 ? `已复盘 ${cal.totalCount} 条（越接近 0 越准）` : "暂无已复盘预测"}</div>
      </div>
      <div class="gb-kpi-card">
        <div class="gb-kpi-lbl">预期 vs 实际命中</div>
        <div class="gb-kpi-val">${cal.totalCount > 0 && cal.avgPredictedPct !== null ? `${Math.round(cal.avgPredictedPct)}% / ${Math.round(cal.actualHitPct)}%` : "—"}</div>
        <div class="gb-kpi-sub">${
          cal.calibrationBiasPct !== null && cal.calibrationBiasPct !== undefined
            ? `校准偏差 ${cal.calibrationBiasPct > 0 ? "+" : ""}${cal.calibrationBiasPct}%（${cal.calibrationBiasPct > 8 ? "偏乐观" : cal.calibrationBiasPct < -8 ? "偏稳健" : "较稳健"}）`
            : "等待至少 1 条复盘结果"
        }</div>
      </div>
      <div class="gb-kpi-card">
        <div class="gb-kpi-lbl">个人承诺兑现率</div>
        <div class="gb-kpi-val">${cs.completionRatePct !== null && cs.completionRatePct !== undefined ? `${cs.completionRatePct}%` : "—"}</div>
        <div class="gb-kpi-sub">已兑现 ${cs.fulfilledCount || 0} · 未兑现 ${cs.missedCount || 0} · 逾期 ${cs.overdueCount || 0}</div>
      </div>
      <div class="gb-kpi-card">
        <div class="gb-kpi-lbl">概率预测专项 Brier</div>
        <div class="gb-kpi-val">${cal.predictions?.brierScore !== null && cal.predictions?.brierScore !== undefined ? cal.predictions.brierScore.toFixed(4) : "—"}</div>
        <div class="gb-kpi-sub">${cal.predictions?.count ? `概率预测 ${cal.predictions.count} 条` : "暂无已复盘预测"}</div>
      </div>
    </div>

    <div style="padding:10px 12px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);display:flex;flex-direction:column;gap:10px;">
      <div style="font-size:12px;font-weight:700;color:var(--fg-1);">5 档置信度校准分布</div>
      <div style="font-size:12px;color:var(--fg-2);line-height:1.55;">${escapeHtml(cal.interpretation || "暂无足够已复盘预测")}</div>
      <div class="gb-cal-curve">
        ${renderCalibrationSvg(buckets)}
        <div style="display:flex;flex-direction:column;gap:6px;flex:1;min-width:0;">
          ${buckets
            .map(
              (b) => `<div class="gb-cal-bar-row">
                <span style="width:58px;font-size:11px;color:var(--fg-2);flex-shrink:0;">${escapeHtml(b.label)}</span>
                <div style="flex:1;height:8px;border-radius:999px;background:var(--bg-2);overflow:hidden;position:relative;">
                  ${b.actualHitPct !== null ? `<div style="height:100%;width:${Math.max(4, Math.min(100, b.actualHitPct))}%;background:var(--accent);border-radius:999px;"></div>` : ""}
                </div>
                <span style="font-size:11px;color:var(--fg-2);min-width:136px;text-align:right;">${
                  b.count > 0 ? `预测 ${Math.round(b.avgPredictedPct)}% · 命中 ${Math.round(b.actualHitPct)}% (${b.count})` : "暂无样本"
                }</span>
              </div>`
            )
            .join("")}
        </div>
      </div>
    </div>

    <div style="display:flex;flex-direction:column;gap:8px;">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <div style="font-size:12.5px;font-weight:700;">决策 / 预测 / 承诺台账（${allRecords.length}）</div>
        <div style="display:flex;gap:5px;flex-wrap:wrap;">
          ${[
            ["all", "全部"],
            ["open", "待复盘"],
            ["reviewed", "已复盘"],
            ["decision", "决策"],
            ["prediction", "预测"],
            ["commitment", "承诺"],
          ]
            .map(
              ([k, lbl]) => `<button type="button" class="gb-mini-btn ${filter === k ? "active" : ""}" data-dec-filt="${k}">${lbl}</button>`
            )
            .join("")}
        </div>
      </div>
      ${
        filteredRecords.length
          ? `<div style="display:flex;flex-direction:column;gap:7px;">
              ${filteredRecords
                .slice(0, 24)
                .map((r) => {
                  const [stLbl, stCol] = DECISION_STATUS_META[r.status] || DECISION_STATUS_META.open;
                  const isRev = state.atlasReviewOpenId === r.id;
                  return `<div class="gb-atlas-card" data-atlas-dec-row="${escapeHtml(r.id)}">
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;">
                        <span class="gb-badge-sm">${escapeHtml(DECISION_KIND_LABELS[r.kind] || r.kind)}</span>
                        <span style="font-weight:700;font-size:12.5px;">${escapeHtml(r.title)}</span>
                      </div>
                      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                        <span style="font-size:11px;color:var(--fg-3);">置信 ${r.confidencePct ?? 70}% · 复盘日 ${escapeHtml(r.reviewAt || "—")}</span>
                        <span class="gb-badge-sm" style="color:${stCol};">${escapeHtml(stLbl)}</span>
                      </div>
                    </div>
                    ${r.outcomeNote ? `<div style="font-size:11.5px;color:var(--fg-1);">结果：${escapeHtml(r.outcomeNote)}</div>` : ""}
                    ${r.deviationNote ? `<div style="font-size:11.5px;color:#F59E0B;">偏差：${escapeHtml(r.deviationNote)}</div>` : ""}
                    <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
                      ${r.relPath ? `<button type="button" class="gb-mini-btn" data-ev-open="${escapeHtml(r.relPath)}">查看原件</button>` : ""}
                      <button type="button" class="gb-mini-btn" data-atlas-rev-open="${escapeHtml(r.id)}">${r.status === "open" ? "就地复盘" : "修订复盘"}</button>
                      <button type="button" class="gb-mini-btn" data-atlas-reflect-dec="${escapeHtml(r.id)}" style="color:var(--accent);">${icon("sparkles", 11)}<span>请反思师复盘偏差</span></button>
                    </div>
                    ${
                      isRev
                        ? (() => {
                            const selVal = r.status === "cancelled" ? "cancelled" : r.outcome === false ? "false" : "true";
                            return `<div class="gb-decision-controls" style="padding:8px;border-radius:9px;background:var(--bg-2);border:1px solid var(--accent);">
                            <select class="gb-input gb-dec-mini-in" data-atlas-rev-outcome aria-label="复盘结果">
                              <option value="true" ${selVal === "true" ? "selected" : ""}>${r.kind === "commitment" ? "已兑现 / 达成" : "命中 / 正确"}</option>
                              <option value="false" ${selVal === "false" ? "selected" : ""}>${r.kind === "commitment" ? "未兑现 / 违约" : "出现偏差 / 未命中"}</option>
                              <option value="cancelled" ${selVal === "cancelled" ? "selected" : ""}>已取消</option>
                            </select>
                            <input class="gb-input" data-atlas-rev-note value="${escapeHtml(r.outcomeNote || "")}" placeholder="实际结果简述（必填事实）" />
                            <input class="gb-input" data-atlas-rev-dev value="${escapeHtml(r.deviationNote || "")}" placeholder="偏差原因线索（可选）" />
                            <div style="display:flex;gap:6px;">
                              <button type="button" class="gb-mini-btn" data-atlas-rev-cancel="${escapeHtml(r.id)}">取消</button>
                              <button type="button" class="gb-mini-btn" data-atlas-rev-save="${escapeHtml(r.id)}" style="color:var(--accent);font-weight:700;">保存复盘</button>
                            </div>
                          </div>`;
                          })()
                        : ""
                    }
                  </div>`;
                })
                .join("")}
            </div>`
          : `<div style="padding:14px;text-align:center;color:var(--fg-3);font-size:12px;border:1px dashed var(--bd);border-radius:10px;">当前筛选下暂无决策/预测/承诺记录，可在「今日」页面记一条或从对话卡片确认。</div>`
      }
    </div>

    <div style="display:flex;flex-direction:column;gap:8px;">
      <div style="font-size:12.5px;font-weight:700;">言行对照（近 ${wva?.windowMonths || 2} 个月真实记录对比）</div>
      ${
        !wva
          ? state.decisionsError
            ? `<div role="alert" style="font-size:12px;color:#F87171;">${escapeHtml(state.decisionsError)}（请点击右上角「刷新校准统计」重试）</div>`
            : `<div style="font-size:12px;color:var(--fg-3);">加载中…</div>`
          : wva.insufficient
          ? `<div style="padding:12px;border-radius:10px;background:var(--bg-1);border:1px dashed var(--bd-strong);font-size:12px;color:var(--fg-2);line-height:1.6;">
              ${escapeHtml(wva.summary || "记录不足，暂不生成言行偏差评判。")}
            </div>`
          : `<div style="font-size:12px;color:var(--fg-2);">${escapeHtml(wva.summary || "")}</div>
             <div class="gb-wva-grid">
               ${(wva.comparisons || [])
                 .map((cp) => {
                   const stColor = cp.status === "aligned" ? "#10B981" : cp.status === "gap" ? "#EF4444" : "#F59E0B";
                   const stText = cp.status === "aligned" ? "言行一致" : cp.status === "gap" ? "存在落差" : "部分推进";
                   return `<div class="gb-atlas-card">
                     <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
                       <span style="font-weight:700;font-size:12.5px;">${escapeHtml(cp.title)}</span>
                       <span class="gb-badge-sm" style="color:${stColor};">${stText}</span>
                     </div>
                     <div style="font-size:11.5px;color:var(--fg-2);"><b>声明/预期：</b>${escapeHtml(cp.declared || "")}</div>
                     <div style="font-size:11.5px;color:var(--fg-1);"><b>实际留痕：</b>${escapeHtml(cp.observed || "")}</div>
                     ${
                       (cp.citations || []).length
                         ? `<div style="display:flex;flex-direction:column;gap:3px;padding-top:4px;border-top:1px dashed var(--bd);">
                             ${cp.citations
                               .map(
                                 (ct) => `<div style="font-size:11px;color:var(--fg-3);display:flex;justify-content:space-between;gap:6px;align-items:center;flex-wrap:wrap;">
                                   <span>${escapeHtml(ct.date || "")} · 「${escapeHtml(ct.quote || ct.title || "")}」</span>
                                   ${ct.relPath ? `<button type="button" class="gb-mini-btn" style="padding:0 5px;font-size:10px;height:20px;" data-ev-open="${escapeHtml(ct.relPath)}">原件</button>` : ""}
                                 </div>`
                               )
                               .join("")}
                           </div>`
                         : ""
                     }
                   </div>`;
                 })
                 .join("")}
             </div>`
      }
    </div>
  </div>`;
}

function renderVerifyBadge(ev, forceCheck = false) {
  if (ev?.verified === true) {
    return `<span class="gb-badge-sm" style="color:#10B981;border-color:rgba(16,185,129,0.35);font-size:10px;padding:2px 6px;">✓ 原文已核实</span>`;
  }
  if (ev?.verified === false || forceCheck) {
    return `<span class="gb-badge-sm" style="color:#F59E0B;border-color:rgba(245,158,11,0.45);font-size:10px;padding:2px 6px;" title="${escapeHtml(ev?.verifyReason || "未匹配本地原文")}">⚠ 证据未核实</span>`;
  }
  return "";
}

function renderProposalItemCard(c) {
  const isUnverified = Boolean(c.unverified);
  return `<div style="padding:10px 12px;border-radius:10px;background:var(--bg-1);border:1px solid ${isUnverified ? "rgba(245,158,11,0.45)" : "var(--bd)"};display:flex;justify-content:space-between;gap:10px;align-items:flex-start;">
    <div style="min-width:0;flex:1;">
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
        <span style="font-weight:700;font-size:12.5px;">${escapeHtml(c.title)}</span>
        ${
          isUnverified
            ? `<span class="gb-badge-sm" style="color:#F59E0B;border-color:rgba(245,158,11,0.5);font-size:10px;">⚠ 证据未核实</span>`
            : `<span class="gb-badge-sm" style="color:#10B981;border-color:rgba(16,185,129,0.4);font-size:10px;">✓ 已核实原文</span>`
        }
      </div>
      <div style="font-size:12px;color:var(--fg-1);margin-top:3px;">${escapeHtml(c.detail)}</div>
      ${
        (c.evidence || []).length
          ? (c.evidence || [])
              .map(
                (e) => `<div style="font-size:11px;color:var(--fg-3);margin-top:4px;display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                  <span class="gb-row-inline">${icon("search", 11)}<span>${escapeHtml(e.date || "")} · ${escapeHtml(e.source || "")}：「${escapeHtml(e.quote || "")}」</span></span>
                  ${renderVerifyBadge(e, true)}
                  ${e.verifyReason ? `<span style="color:#F59E0B;font-size:10.5px;">(${escapeHtml(e.verifyReason)})</span>` : ""}
                </div>`
              )
              .join("")
          : `<div style="font-size:11px;color:#F59E0B;margin-top:4px;">未提供原文证据</div>`
      }
    </div>
    <div style="display:flex;gap:5px;flex-shrink:0;">
      <button type="button" class="gb-mini-btn" data-prop-acc="${escapeHtml(c.id)}" style="color:#10B981;">${icon("check", 12)}<span>${isUnverified ? "仍要采纳" : "采纳"}</span></button>
      <button type="button" class="gb-mini-btn" data-prop-rej="${escapeHtml(c.id)}">${icon("x", 12)}<span>忽略</span></button>
    </div>
  </div>`;
}

export async function loadAtlasDecisionsData({ app, state, renderMain }) {
  const startView = state.view;
  const seq = (state.decisionsLoadSeq = (state.decisionsLoadSeq || 0) + 1);
  const decRes = await callTool(app, "app_insights", { action: "decisions_overview" }, { silent: true });
  if (seq !== state.decisionsLoadSeq) return;
  if (decRes.ok) {
    state.decisionsOverview = decRes.data || null;
    if (decRes.data?.decisionSummary) state.decisionSummary = decRes.data.decisionSummary;
    state.decisionsError = "";
  } else {
    state.decisionsError = decRes.error || "加载复盘与校准数据失败";
  }
  if (state.view === startView) {
    renderMain();
    if (state.atlasScrollToCalibration) {
      state.atlasScrollToCalibration = false;
      if (typeof document !== "undefined") {
        document.getElementById("atlas-calibration-panel")?.scrollIntoView?.({ behavior: "smooth", block: "start" });
      }
    }
  }
}

export async function loadAtlasData({ app, state, renderMain }) {
  const startView = state.view;
  const seq = (state.atlasLoadSeq = (state.atlasLoadSeq || 0) + 1);
  state.atlasLoading = true;
  if (!state.atlas) {
    state.atlasError = "";
  }
  const res = await callTool(app, "app_persona", { action: "get" }, { silent: true });
  if (seq !== state.atlasLoadSeq) return;
  state.atlasLoading = false;
  if (!res.ok) {
    state.atlasError = res.error || "加载画像失败";
    if (!res.data?.atlas) state.atlas = null;
  } else {
    state.atlas = res.data?.atlas || null;
    state.atlasSnapshots = Array.isArray(res.data?.snapshots) ? res.data.snapshots : [];
    state.atlasEvolution = Array.isArray(res.data?.evolution) ? res.data.evolution : [];
    if (res.data?.visualCockpit) state.atlasVisualCockpit = res.data.visualCockpit;
    state.atlasError = "";
    if (res.data?.decisionsOverview) {
      state.decisionsOverview = res.data.decisionsOverview;
      if (res.data.decisionsOverview.decisionSummary) {
        state.decisionSummary = res.data.decisionsOverview.decisionSummary;
      }
      state.decisionsError = "";
    }
  }
  if (state.view === startView) {
    renderMain();
    if (state.atlasScrollToCalibration) {
      state.atlasScrollToCalibration = false;
      if (typeof document !== "undefined") {
        document.getElementById("atlas-calibration-panel")?.scrollIntoView?.({ behavior: "smooth", block: "start" });
      }
    }
  }
}

export function renderAtlasView(state) {
  const atlas = state.atlas;
  if (!atlas && !state.atlasError) {
    return `<div class="gb-stage-inner">${renderViewFeedback({
      loading: true,
      loadingText: "正在加载我的画像…",
    })}</div>`;
  }
  if (!atlas && state.atlasError) {
    return `<div class="gb-stage-inner">${renderViewFeedback({
      error: state.atlasError,
      errorTitle: "加载画像失败",
      retryId: "atlas-load-retry",
    })}</div>`;
  }

  const showPast = Boolean(state.atlasShowPast);
  const showTrash = Boolean(state.atlasShowTrash);
  const showUnverified = Boolean(state.atlasShowUnverified);
  const revOpenMap = state.atlasRevOpenMap || {};
  const prop = atlas.pendingProposal;
  const propChanges = Array.isArray(prop?.changes) ? prop.changes : [];
  const verifiedChanges = propChanges.filter((c) => !c.unverified);
  const unverifiedChanges = propChanges.filter((c) => c.unverified);
  const deletedItems = Array.isArray(atlas.deletedItems) ? atlas.deletedItems : [];
  const totalItems = ALL_SECTIONS_META.reduce((sum, [k]) => sum + (atlas.sections?.[k]?.length || 0), 0);
  const isEmptyAtlas = totalItems === 0 && !atlas.headline;

  return `
    <div class="gb-stage-inner" style="display:flex;flex-direction:column;gap:20px;">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;">
        <div style="display:flex;align-items:center;gap:10px;min-width:0;">
          <button type="button" id="btn-mobile-sb-open" class="gb-icon-btn gb-mobile-menu-btn" title="打开侧边栏" aria-label="打开侧边栏">${icon("panelOpen", 16)}</button>
          <div style="min-width:0;">
            <h1 class="gb-row-inline" style="margin:0;font-size:20px;font-weight:700;">${icon("user", 20)}<span>我的画像</span></h1>
            <div style="font-size:12.5px;color:var(--fg-2);margin-top:4px;">仅注入你已确认或校准的条目给 AI 伙伴；每条都附本地原文核验状态</div>
          </div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" id="atlas-tog-desk-card" class="gb-btn ${state.atlasDeskCardMode ? "active" : ""}" style="${state.atlasDeskCardMode ? "border-color:var(--accent);color:var(--accent);" : ""}" title="工位演示或投屏时一键隐去私密星团与个人卡点">
            ${icon(state.atlasDeskCardMode ? "shield" : "eye", 14)}<span>${state.atlasDeskCardMode ? "退出名片态" : "🪪 工位名片态"}</span>
          </button>
          <button type="button" id="atlas-copy-desk-card" class="gb-btn" title="复制100%脱敏的《个人协作说明书》发给同事">
            ${icon("copy", 14)}<span>复制说明书</span>
          </button>
          <button type="button" id="atlas-tog-trash" class="gb-btn">${icon("clock", 14)}<span>${showTrash ? "收起回收站" : `回收站 (${deletedItems.length})`}</span></button>
          <button type="button" id="atlas-tog-past" class="gb-btn">${icon(showPast ? "eyeOff" : "clock", 14)}<span>${showPast ? "隐藏以前的记录" : "查看以前"}</span></button>
          <button type="button" id="atlas-add-open" class="gb-btn">${icon("plus", 14)}<span>手动添一条</span></button>
          <button type="button" id="atlas-detect-patterns" class="gb-btn" ${state.atlasPatternsLoading ? "disabled" : ""}>
            ${icon("search", 14)}<span>${state.atlasPatternsLoading ? "正在检测本月卡点…" : "检测本月重复卡点"}</span>
          </button>
          <button type="button" id="atlas-propose" class="gb-btn gb-btn-primary" ${state.atlasLoading ? "disabled" : ""}>
            ${icon("refresh", 14)}<span>${state.atlasLoading ? "正在整理最近记录…" : "更新画像"}</span>
          </button>
        </div>
      </div>

      ${
        state.atlasError
          ? `<div class="gb-card" style="border-color:rgba(239,68,68,0.5);background:rgba(239,68,68,0.08);display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
              <div>
                <div style="font-weight:700;font-size:13px;color:#F87171;">画像整理未能完成（未编造任何猜测条目）</div>
                <div style="font-size:12px;color:var(--fg-2);margin-top:2px;">${escapeHtml(state.atlasError)}</div>
              </div>
              <button type="button" id="atlas-propose-retry" class="gb-btn" style="border-color:rgba(239,68,68,0.5);color:#F87171;">${icon("refresh", 13)}<span>重试</span></button>
            </div>`
          : ""
      }

      ${renderAtlasCockpit(state)}

      ${
        isEmptyAtlas
          ? `<div class="gb-card gb-privacy-blur" style="background:linear-gradient(135deg,var(--accent-soft),var(--bg-2));border-color:color-mix(in srgb,var(--accent) 40%,var(--bd));display:flex;flex-direction:column;gap:10px;">
              <div style="font-size:12px;font-weight:700;color:var(--accent);">尚未建立个人画像（真实空态 · 零预置模板）</div>
              <div style="font-size:13.5px;line-height:1.65;color:var(--fg-1);">为了确保认知真实性，系统不会预先编造任何性格标签或假引文。你可以先拨动上方滑块定下配合脾气，或写几篇日记后点击「更新画像」，也可直接手动添一条真实记录。</div>
              <div style="display:flex;gap:8px;flex-wrap:wrap;">
                <button type="button" id="atlas-empty-add" class="gb-btn">${icon("plus", 14)}<span>手动添第一条</span></button>
                <button type="button" id="atlas-empty-propose" class="gb-btn gb-btn-primary" ${state.atlasLoading ? "disabled" : ""}>${icon("sparkles", 14)}<span>从近期记录整理</span></button>
              </div>
            </div>`
          : atlas.headline
          ? `<div class="gb-card gb-privacy-blur" style="padding:11px 15px;background:linear-gradient(135deg,var(--accent-soft),var(--bg-2));border-color:color-mix(in srgb,var(--accent) 36%,var(--bd));display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
              <div style="font-size:13.2px;font-weight:600;line-height:1.55;flex:1;min-width:200px;">🪞 ${escapeHtml(atlas.headline)}</div>
              <span style="font-size:11px;color:var(--fg-3);flex-shrink:0;">更新于 ${escapeHtml(atlas.updatedAt || "近期")}</span>
            </div>`
          : ""
      }

      ${
        showTrash
          ? `<div class="gb-card" style="border-color:var(--bd-strong);display:flex;flex-direction:column;gap:10px;">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                <div style="font-weight:700;font-size:13px;">30 天回收站（${deletedItems.length}）</div>
                <span style="font-size:11.5px;color:var(--fg-3);">软删除的条目最多保留 30 天，过期自动清理</span>
              </div>
              ${
                deletedItems.length
                  ? deletedItems
                      .map(
                        (d) => `<div style="padding:10px 12px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);display:flex;justify-content:space-between;align-items:center;gap:10px;">
                          <div style="min-width:0;">
                            <div style="font-weight:600;font-size:12.5px;">${escapeHtml(d.title)} <span class="gb-badge-sm">${escapeHtml(SECTION_LABEL_MAP[d.section] || d.section || "性格与习惯")}</span></div>
                            <div style="font-size:11.5px;color:var(--fg-2);margin-top:2px;">${escapeHtml(d.detail || "")}</div>
                            <div style="font-size:11px;color:var(--fg-3);margin-top:2px;">删除于 ${escapeHtml(d.deletedAt || "")}</div>
                          </div>
                          <button type="button" class="gb-mini-btn" data-at-restore="${escapeHtml(d.id)}" data-at-sec="${escapeHtml(d.section || "traits")}" style="color:var(--accent);flex-shrink:0;">${icon("refresh", 12)}<span>一键恢复</span></button>
                        </div>`
                      )
                      .join("")
                  : `<div style="padding:14px;text-align:center;color:var(--fg-3);font-size:12px;">回收站为空</div>`
              }
            </div>`
          : ""
      }

      ${
        state.atlasAddMode
          ? `<div class="gb-card" style="display:flex;flex-direction:column;gap:9px;border-color:var(--accent);">
              <div class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("edit", 14)}<span>手动补充一条个人特点</span></div>
              <div class="gb-form-atlas-add">
                <select id="atlas-new-sec" class="gb-input" aria-label="选择画像分类">
                  ${ALL_SECTIONS_META.map(([k, _ic, l]) => `<option value="${k}">${l}</option>`).join("")}
                </select>
                <input id="atlas-new-title" class="gb-input" placeholder="简短标题（如：做重要决定前习惯先放一晚）" />
              </div>
              <textarea id="atlas-new-detail" class="gb-input" rows="2" placeholder="具体说明或希望所有伙伴都记住的习惯…"></textarea>
              <div style="display:flex;justify-content:space-between;align-items:center;">
                <label style="font-size:12px;display:flex;align-items:center;gap:6px;"><input type="checkbox" id="atlas-new-priv" /> ${icon("lock", 12)}<span>仅「日记师 / 反思师」可见</span></label>
                <div style="display:flex;gap:6px;">
                  <button type="button" id="atlas-new-cancel" class="gb-btn">取消</button>
                  <button type="button" id="atlas-new-save" class="gb-btn gb-btn-primary">保存</button>
                </div>
              </div>
            </div>`
          : ""
      }

      ${
        propChanges.length
          ? `<div class="gb-card gb-privacy-blur" style="border-color:var(--accent);display:flex;flex-direction:column;gap:10px;">
              <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
                <div>
                  <div class="gb-row-inline" style="font-weight:700;font-size:13px;color:var(--accent);">${icon("sparkles", 14)}<span>新整理的画像建议（待你确认 · ${escapeHtml(prop.generatedAt || "")}）</span></div>
                  <div style="font-size:12px;color:var(--fg-2);margin-top:2px;">${escapeHtml(prop.summary || "")}</div>
                </div>
                ${verifiedChanges.length ? `<button type="button" id="atlas-prop-all" class="gb-btn gb-btn-primary">${icon("check", 14)}<span>全部采纳已核实 (${verifiedChanges.length})</span></button>` : ""}
              </div>
              ${verifiedChanges.map((c) => renderProposalItemCard(c)).join("")}
              ${
                unverifiedChanges.length
                  ? `<div style="border-radius:10px;border:1px dashed rgba(245,158,11,0.55);background:rgba(245,158,11,0.06);padding:9px 12px;display:flex;flex-direction:column;gap:8px;">
                      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                        <span style="font-size:12px;font-weight:700;color:#F59E0B;">⚠ ${unverifiedChanges.length} 条建议「证据未核实」（未在本地文件匹配到原文引文，已默认折叠）</span>
                        <button type="button" id="atlas-tog-unverified" class="gb-mini-btn">${showUnverified ? "收起未核实建议" : "展开查看并人工复核"}</button>
                      </div>
                      ${showUnverified ? unverifiedChanges.map((c) => renderProposalItemCard(c)).join("") : ""}
                    </div>`
                  : ""
              }
            </div>`
          : ""
      }

      ${(() => {
        const deskMode = Boolean(state.atlasDeskCardMode);
        const secFilter = state.atlasSecFilter || "all";
        const flatBeliefs = [];
        for (const [secKey] of SECTION_META) {
          if (secFilter !== "all" && secFilter !== secKey) continue;
          const allItems = atlas.sections?.[secKey] || [];
          for (const it of allItems) {
            if (!it) continue;
            if (!showPast && it.status === "archived_past") continue;
            if (deskMode && it.privateOnly) continue;
            flatBeliefs.push({ secKey, it });
          }
        }

        const activeTop = [];
        const staleOverflow = [];
        flatBeliefs.forEach((entry, idx) => {
          const mustShow =
            idx < 12 ||
            state.atlasShowStale ||
            showPast ||
            state.atlasExpandedId === entry.it.id ||
            state.atlasEditId === entry.it.id ||
            Boolean(revOpenMap[entry.it.id]) ||
            !isStaleOver60Days(entry.it.updatedAt);
          if (mustShow) activeTop.push(entry);
          else staleOverflow.push(entry);
        });

        const [patKey, patIcon, patTitle] = PATTERNS_META;
        const allPat = atlas.sections?.[patKey] || [];
        const patItems = showPast ? allPat : allPat.filter((x) => x.status !== "archived_past");

        return `<div class="gb-atlas-capsule-wall">
          <div class="gb-card" style="display:flex;flex-direction:column;gap:11px;">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
              <div>
                <div class="gb-row-inline" style="font-weight:700;font-size:13.5px;">${icon("compass", 15)}<span>核心信条与偏好胶囊（${flatBeliefs.length}）</span></div>
                <div style="font-size:11.2px;color:var(--fg-3);margin-top:2px;">一行一词条高密度总览 · 点击任意胶囊展开原文实证与校准</div>
              </div>
              <div style="display:flex;gap:4px;flex-wrap:wrap;">
                ${[["all", "全部"], ...SECTION_META.map(([k, _i, l]) => [k, l])]
                  .map(
                    ([k, lbl]) => `<button type="button" class="gb-mini-btn ${secFilter === k ? "active" : ""}" data-atlas-sec-filt="${k}" style="padding:2px 8px;font-size:11px;${secFilter === k ? "border-color:var(--accent);color:var(--accent);" : ""}">${lbl}</button>`
                  )
                  .join("")}
              </div>
            </div>

            ${
              activeTop.length
                ? `<div class="gb-capsule-list">
                    ${activeTop.map(({ secKey, it }) => renderCapsuleUnit(secKey, it, state, revOpenMap)).join("")}
                  </div>`
                : `<div style="padding:16px;text-align:center;color:var(--fg-3);font-size:12px;border:1px dashed var(--bd);border-radius:10px;">当前分类下暂无词条，可点击右上角「手动添一条」或「更新画像」提取</div>`
            }

            ${
              staleOverflow.length
                ? `<div style="padding-top:6px;border-top:1px dashed var(--bd);display:flex;justify-content:space-between;align-items:center;">
                    <span style="font-size:11.2px;color:var(--fg-3);">📦 另有 ${staleOverflow.length} 条超过 60 天未新触发的历史沉淀词条已折叠</span>
                    <button type="button" id="atlas-tog-stale" class="gb-mini-btn">展开历史沉淀</button>
                  </div>`
                : state.atlasShowStale
                ? `<div style="padding-top:6px;border-top:1px dashed var(--bd);display:flex;justify-content:flex-end;">
                    <button type="button" id="atlas-tog-stale" class="gb-mini-btn">收起超 60 天旧词条</button>
                  </div>`
                : ""
            }
          </div>

          <div id="atlas-patterns-card" class="gb-card" style="display:flex;flex-direction:column;gap:11px;">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
              <div>
                <div class="gb-row-inline" style="font-weight:700;font-size:13.5px;">${icon(patIcon, 15)}<span>${patTitle}</span></div>
                <div style="font-size:11.2px;color:var(--fg-3);margin-top:2px;">跨记录重复 ≥ 3 次的惯性阻力 · 点击胶囊查看实证</div>
              </div>
              ${!deskMode ? `<button type="button" id="atlas-patterns-scan" class="gb-mini-btn" ${state.atlasPatternsLoading ? "disabled" : ""}>${icon("search", 12)}<span>${state.atlasPatternsLoading ? "检测中…" : "扫描本月"}</span></button>` : ""}
            </div>
            ${
              deskMode
                ? `<div style="padding:14px;text-align:center;color:var(--fg-3);font-size:12px;border:1px dashed var(--bd);border-radius:10px;">🛡️ 工位名片态已自动隐去个人卡点与脆弱性复盘细节</div>`
                : patItems.length
                ? `<div class="gb-capsule-list">
                    ${patItems.map((it) => renderCapsuleUnit(patKey, it, state, revOpenMap)).join("")}
                  </div>`
                : `<div style="padding:14px;text-align:center;color:var(--fg-3);font-size:12px;border:1px dashed var(--bd);border-radius:10px;">暂无已确认的重复卡点模式。点击「扫描本月」可从真实日记与复盘中检出出现 ≥ 3 次的阻力点。</div>`
            }
          </div>
        </div>`;
      })()}

      ${renderCalibrationAndWvaPanel(state)}
      <div class="gb-card" style="display:flex;flex-direction:column;gap:12px;">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
          <div>
            <div class="gb-row-inline" style="font-weight:700;font-size:13.5px;">${icon("clock", 15)}<span>画像演进时间线</span></div>
            <div style="font-size:11.5px;color:var(--fg-3);margin-top:2px;">按月记录已确认/已校准的画像快照与增删演变轨迹</div>
          </div>
          <button type="button" id="atlas-save-snapshot" class="gb-btn" ${state.atlasSnapshotSaving ? "disabled" : ""}>
            ${icon("pin", 13)}<span>${state.atlasSnapshotSaving ? "正在沉淀快照…" : "手动沉淀本月快照"}</span>
          </button>
        </div>
        ${
          (state.atlasEvolution || []).length
            ? `<div style="display:flex;flex-direction:column;gap:10px;">
                ${(state.atlasEvolution || [])
                  .map(
                    (ev) => `<div style="padding:12px 14px;border-radius:11px;background:var(--bg-1);border:1px solid var(--bd);display:flex;flex-direction:column;gap:7px;">
                      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                          <span class="gb-badge-sm" style="color:var(--accent);font-weight:700;">${escapeHtml(ev.yearMonth)}</span>
                          <span style="font-size:12px;color:var(--fg-2);">共 ${ev.itemCount || 0} 条确认特质</span>
                        </div>
                        <div style="display:flex;gap:5px;flex-wrap:wrap;">
                          ${ev.added?.length ? `<span class="gb-badge-sm" style="color:#10B981;">+${ev.added.length} 新增</span>` : ""}
                          ${ev.modified?.length ? `<span class="gb-badge-sm" style="color:#F59E0B;">~${ev.modified.length} 演变</span>` : ""}
                          ${ev.removed?.length ? `<span class="gb-badge-sm" style="color:#EF4444;">-${ev.removed.length} 移除</span>` : ""}
                        </div>
                      </div>
                      ${
                        ev.headline
                          ? `<div style="font-size:12.5px;font-weight:600;color:var(--fg-0);">${
                              ev.headlineChanged && ev.prevHeadline
                                ? `<span style="color:var(--fg-3);text-decoration:line-through;margin-right:6px;">${escapeHtml(ev.prevHeadline)}</span>→ `
                                : ""
                            }${escapeHtml(ev.headline)}</div>`
                          : ""
                      }
                      ${
                        ev.added?.length
                          ? `<div style="font-size:11.5px;color:#10B981;">新增：${ev.added.map((a) => escapeHtml(a.title)).join("、")}</div>`
                          : ""
                      }
                      ${
                        ev.modified?.length
                          ? `<div style="font-size:11.5px;color:#F59E0B;">调整：${ev.modified.map((m) => `${escapeHtml(m.prevTitle || m.title)} → ${escapeHtml(m.title)}`).join("、")}</div>`
                          : ""
                      }
                      ${
                        ev.removed?.length
                          ? `<div style="font-size:11.5px;color:var(--fg-3);">移出：${ev.removed.map((r) => escapeHtml(r.title)).join("、")}</div>`
                          : ""
                      }
                    </div>`
                  )
                  .join("")}
              </div>`
            : `<div style="padding:14px;text-align:center;color:var(--fg-3);font-size:12px;border:1px dashed var(--bd);border-radius:10px;">暂无月度画像快照。确认或校准画像后会自动更新当月快照，也可点击右上角「手动沉淀本月快照」。</div>`
        }
      </div>
    </div>
  `;
}

export function bindAtlasView({ app, state, renderMain, openDrawerFor, selectThread, refreshBootstrap, showToast = defaultShowToast, renderSidebarDOM }) {
  const host = document.getElementById("gb-stage-scroll");
  if (!host) return;

  host.querySelector("#btn-mobile-sb-open")?.addEventListener("click", () => {
    state.mobileSidebarOpen = true;
    renderSidebarDOM?.();
  });

  const callAtlasAction = async (args, { onSuccess } = {}) => {
    const res = await callTool(app, "app_persona", args, { actionLabel: "画像操作", showToast });
    if (!res.ok) return false;
    const sc = res.data || {};
    if (sc.atlas) state.atlas = sc.atlas;
    if (Array.isArray(sc.snapshots)) state.atlasSnapshots = sc.snapshots;
    if (Array.isArray(sc.evolution)) state.atlasEvolution = sc.evolution;
    if (sc.visualCockpit) state.atlasVisualCockpit = sc.visualCockpit;
    state.pendingAtlasCount = state.atlas?.pendingProposal?.changes?.length || 0;
    if (onSuccess) onSuccess(sc);
    renderMain();
    return true;
  };

  const runPropose = async () => {
    state.atlasLoading = true;
    state.atlasError = "";
    renderMain();
    try {
      const res = await callTool(app, "app_persona", { action: "propose" }, { silent: true });
      const sc = res.data || {};
      if (sc.atlas) state.atlas = sc.atlas;
      if (sc.visualCockpit) state.atlasVisualCockpit = sc.visualCockpit;
      if (!res.ok || sc.degraded) {
        state.atlasError = res.error || sc.message || sc.error || "画像整理失败，未生成猜测条目";
        showToast("⚠️ " + state.atlasError);
      } else if (sc.empty) {
        state.atlasError = "";
        state.pendingAtlasCount = state.atlas?.pendingProposal?.changes?.length || 0;
        showToast("✨ 近期记录暂无需要新增到画像的新变化");
      } else {
        state.atlasError = "";
        state.pendingAtlasCount = state.atlas?.pendingProposal?.changes?.length || 0;
        showToast("✨ 已整理最近变化，看看准不准");
      }
    } finally {
      state.atlasLoading = false;
      renderMain();
    }
  };

  host.querySelector("#atlas-load-retry")?.addEventListener("click", () => {
    state.atlasError = "";
    renderMain();
    void loadAtlasData({ app, state, renderMain });
  });
  host.querySelector("#atlas-tog-desk-card")?.addEventListener("click", () => {
    state.atlasDeskCardMode = !state.atlasDeskCardMode;
    renderMain();
    showToast(state.atlasDeskCardMode ? "🪪 已切换至工位名片态（私密星团与个人卡点已隐去）" : "👁️ 已恢复完整画像自省视图");
  });
  host.querySelector("#atlas-copy-desk-card")?.addEventListener("click", async () => {
    const cockpit = getEffectiveCockpit(state);
    const manual = cockpit.shareManualText || `🪪【个人协作说明书】\n${cockpit.archetype?.badge || ""} · ${cockpit.archetype?.title || ""}`;
    try {
      await navigator.clipboard?.writeText(manual);
      showToast("📋 已复制脱敏《个人协作说明书》，可直接发给同事！");
    } catch {
      showToast("⚠️ 剪贴板受限，请开启工位名片态直接截图分享");
    }
  });
  host.querySelectorAll("[data-cockpit-tab]").forEach((btn) =>
    btn.addEventListener("click", () => {
      state.atlasCockpitTab = btn.dataset.cockpitTab === "nebula" ? "nebula" : "sliders";
      renderMain();
    })
  );
  host.querySelectorAll("[data-tendency-axis]").forEach((inp) => {
    const axisId = inp.dataset.tendencyAxis;
    inp.addEventListener("input", () => {
      const val = Number(inp.value || 0);
      const pct = Math.max(2.5, Math.min(97.5, (val + 100) / 2));
      const fillEl = host.querySelector(`[data-tendency-fill="${axisId}"]`);
      const handleEl = host.querySelector(`[data-tendency-handle="${axisId}"]`);
      const leftPole = host.querySelector(`[data-pole-left="${axisId}"]`);
      const rightPole = host.querySelector(`[data-pole-right="${axisId}"]`);
      const hintEl = host.querySelector("#atlas-tendency-hint");
      if (fillEl) {
        fillEl.style.left = `${Math.min(50, pct).toFixed(1)}%`;
        fillEl.style.width = `${Math.abs(pct - 50).toFixed(1)}%`;
      }
      if (handleEl) handleEl.style.left = `${pct.toFixed(1)}%`;
      if (leftPole) leftPole.classList.toggle("is-lean", val < -8);
      if (rightPole) rightPole.classList.toggle("is-lean", val > 8);
      if (hintEl && inp.dataset.axisReason) {
        hintEl.textContent = `🎚️ 正在调节 · ${inp.dataset.axisReason}`;
      }
    });
    inp.addEventListener("change", async () => {
      const val = Number(inp.value || 0);
      await callAtlasAction(
        { action: "set_tendencies", tendencies: { [axisId]: val } },
        { onSuccess: () => showToast("🎚️ 已校准协作脾气，所有 AI 伙伴下次回复即刻按此配合") }
      );
    });
  });
  host.querySelectorAll("[data-tendency-snap]").forEach((btn) =>
    btn.addEventListener("click", async () => {
      const axisId = btn.dataset.tendencySnap;
      const obsVal = Number(btn.dataset.obsVal || 0);
      await callAtlasAction(
        { action: "set_tendencies", tendencies: { [axisId]: obsVal } },
        { onSuccess: () => showToast("✨ 已将滑块吸附同步至近期真实行为位置") }
      );
    })
  );
  host.querySelector("#atlas-reset-tendencies")?.addEventListener("click", async () => {
    await callAtlasAction(
      { action: "reset_tendencies" },
      { onSuccess: () => showToast("♻️ 已恢复为本地对话自动实测倾向") }
    );
  });
  host.querySelectorAll("[data-nebula-star]").forEach((g) =>
    g.addEventListener("click", () => {
      state.atlasSelectedStarId = g.dataset.nebulaStar;
      renderMain();
    })
  );
  host.querySelectorAll("[data-cap-tog]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const id = btn.dataset.capTog;
      if (state.atlasExpandedId === id) {
        state.atlasExpandedId = null;
        if (state.atlasEditId === id) state.atlasEditId = null;
        if (state.atlasRevOpenMap?.[id]) state.atlasRevOpenMap[id] = false;
      } else {
        state.atlasExpandedId = id;
      }
      renderMain();
    })
  );
  host.querySelectorAll("[data-atlas-sec-filt]").forEach((btn) =>
    btn.addEventListener("click", () => {
      state.atlasSecFilter = btn.dataset.atlasSecFilt || "all";
      renderMain();
    })
  );
  host.querySelector("#atlas-tog-stale")?.addEventListener("click", () => {
    state.atlasShowStale = !state.atlasShowStale;
    renderMain();
  });
  host.querySelector("#atlas-tog-cal")?.addEventListener("click", () => {
    state.atlasCalOpen = true;
    renderMain();
  });
  host.querySelector("#atlas-tog-past")?.addEventListener("click", () => {
    state.atlasShowPast = !state.atlasShowPast;
    renderMain();
  });
  host.querySelector("#atlas-tog-trash")?.addEventListener("click", () => {
    state.atlasShowTrash = !state.atlasShowTrash;
    renderMain();
  });
  host.querySelector("#atlas-tog-unverified")?.addEventListener("click", () => {
    state.atlasShowUnverified = !state.atlasShowUnverified;
    renderMain();
  });
  host.querySelector("#atlas-add-open")?.addEventListener("click", () => {
    state.atlasAddMode = !state.atlasAddMode;
    renderMain();
  });
  host.querySelector("#atlas-empty-add")?.addEventListener("click", () => {
    state.atlasAddMode = true;
    renderMain();
  });
  host.querySelector("#atlas-new-cancel")?.addEventListener("click", () => {
    state.atlasAddMode = false;
    renderMain();
  });
  host.querySelector("#atlas-new-save")?.addEventListener("click", async () => {
    const title = host.querySelector("#atlas-new-title")?.value.trim();
    const detail = host.querySelector("#atlas-new-detail")?.value.trim();
    if (!title) return showToast("请输入标题");
    await callAtlasAction(
      {
        action: "add",
        section: host.querySelector("#atlas-new-sec")?.value || "traits",
        title,
        detail: detail || title,
        privateOnly: Boolean(host.querySelector("#atlas-new-priv")?.checked),
      },
      {
        onSuccess: () => {
          state.atlasAddMode = false;
          showToast("🪞 已添加到我的画像");
        },
      }
    );
  });

  host.querySelector("#atlas-propose")?.addEventListener("click", runPropose);
  host.querySelector("#atlas-propose-retry")?.addEventListener("click", runPropose);
  host.querySelector("#atlas-empty-propose")?.addEventListener("click", runPropose);

  const runDetectPatterns = async () => {
    state.atlasPatternsLoading = true;
    renderMain();
    try {
      const res = await callTool(app, "app_persona", { action: "detect_patterns" }, { actionLabel: "检测重复卡点", showToast });
      if (!res.ok) return;
      const sc = res.data || {};
      if (sc.atlas) state.atlas = sc.atlas;
      if (Array.isArray(sc.snapshots)) state.atlasSnapshots = sc.snapshots;
      if (Array.isArray(sc.evolution)) state.atlasEvolution = sc.evolution;
      state.pendingAtlasCount = state.atlas?.pendingProposal?.changes?.length || 0;
      const cnt = Array.isArray(sc.patterns) ? sc.patterns.length : 0;
      showToast(cnt > 0 ? `🔄 检出 ${cnt} 条跨记录重复卡点（已加入上方待确认列表）` : (sc.message || "本月暂未发现出现 ≥ 3 次的重复卡点"));
    } finally {
      state.atlasPatternsLoading = false;
      renderMain();
    }
  };
  host.querySelector("#atlas-detect-patterns")?.addEventListener("click", runDetectPatterns);
  host.querySelector("#atlas-patterns-scan")?.addEventListener("click", runDetectPatterns);

  host.querySelector("#atlas-refresh-cal")?.addEventListener("click", async () => {
    const res = await callTool(app, "app_insights", { action: "decisions_overview" }, { actionLabel: "刷新校准数据", showToast });
    if (!res.ok) return;
    state.decisionsOverview = res.data || null;
    if (res.data?.decisionSummary) state.decisionSummary = res.data.decisionSummary;
    state.decisionsError = "";
    renderMain();
  });

  host.querySelectorAll("[data-dec-filt]").forEach((b) =>
    b.addEventListener("click", () => {
      state.atlasDecisionFilter = b.dataset.decFilt || "all";
      renderMain();
    })
  );
  host.querySelectorAll("[data-atlas-rev-open]").forEach((b) =>
    b.addEventListener("click", () => {
      const id = b.dataset.atlasRevOpen;
      state.atlasReviewOpenId = state.atlasReviewOpenId === id ? null : id;
      renderMain();
    })
  );
  host.querySelectorAll("[data-atlas-rev-cancel]").forEach((b) =>
    b.addEventListener("click", () => {
      state.atlasReviewOpenId = null;
      renderMain();
    })
  );
  host.querySelectorAll("[data-atlas-rev-save]").forEach((b) =>
    b.addEventListener("click", async () => {
      const id = b.dataset.atlasRevSave;
      const row = b.closest("[data-atlas-dec-row]");
      const val = row?.querySelector("[data-atlas-rev-outcome]")?.value || "true";
      const outcomeNote = row?.querySelector("[data-atlas-rev-note]")?.value?.trim() || "";
      const deviationNote = row?.querySelector("[data-atlas-rev-dev]")?.value?.trim() || "";
      const payload =
        val === "cancelled"
          ? { action: "decision_review", decisionId: id, status: "cancelled", outcome: null, outcomeNote, deviationNote }
          : { action: "decision_review", decisionId: id, outcome: val === "true", outcomeNote, deviationNote };
      const res = await callTool(app, "app_insights", payload, { actionLabel: "保存复盘", showToast });
      if (!res.ok) return;
      state.atlasReviewOpenId = null;
      state.decisionsOverview = res.data || state.decisionsOverview;
      if (res.data?.decisionSummary) state.decisionSummary = res.data.decisionSummary;
      await refreshBootstrap?.();
      renderMain();
      showToast("✓ 已更新复盘与校准统计");
    })
  );
  host.querySelectorAll("[data-atlas-reflect-dec]").forEach((b) =>
    b.addEventListener("click", () => {
      const id = b.dataset.atlasReflectDec;
      const rec = (state.decisionsOverview?.records || []).find((r) => r.id === id);
      if (rec) void startReflectReviewForDecision({ state, selectThread, showToast }, rec);
    })
  );

  host.querySelector("#atlas-prop-all")?.addEventListener("click", async () => {
    const ids = (state.atlas?.pendingProposal?.changes || []).filter((c) => !c.unverified).map((c) => c.id);
    if (!ids.length) return;
    await callAtlasAction(
      { action: "apply", acceptIds: ids, rejectIds: [] },
      { onSuccess: () => showToast("✅ 已采纳全部已核实建议！") }
    );
  });
  host.querySelectorAll("[data-prop-acc]").forEach((b) =>
    b.addEventListener("click", () => callAtlasAction({ action: "apply", acceptIds: [b.dataset.propAcc], rejectIds: [] }))
  );
  host.querySelectorAll("[data-prop-rej]").forEach((b) =>
    b.addEventListener("click", () => callAtlasAction({ action: "apply", acceptIds: [], rejectIds: [b.dataset.propRej] }))
  );

  host.querySelectorAll("[data-rev-tog]").forEach((b) =>
    b.addEventListener("click", () => {
      state.atlasRevOpenMap ||= {};
      const id = b.dataset.revTog;
      state.atlasRevOpenMap[id] = !state.atlasRevOpenMap[id];
      renderMain();
    })
  );

  host.querySelectorAll("[data-at-restore]").forEach((b) =>
    b.addEventListener("click", () =>
      callAtlasAction(
        { action: "restore_deleted", section: b.dataset.atSec || "traits", itemId: b.dataset.atRestore },
        { onSuccess: () => showToast("♻️ 已从回收站恢复") }
      )
    )
  );

  host.querySelectorAll("[data-at-edit]").forEach((b) =>
    b.addEventListener("click", () => {
      state.atlasEditId = b.dataset.atEdit;
      renderMain();
    })
  );
  host.querySelector("#atlas-ed-cancel")?.addEventListener("click", () => {
    state.atlasEditId = null;
    renderMain();
  });
  host.querySelector("#atlas-ed-save")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    await callAtlasAction(
      {
        action: "correct",
        section: btn.dataset.sec,
        itemId: btn.dataset.id,
        title: host.querySelector("#atlas-ed-title")?.value.trim(),
        detail: host.querySelector("#atlas-ed-detail")?.value.trim(),
        userNote: host.querySelector("#atlas-ed-note")?.value.trim(),
      },
      {
        onSuccess: () => {
          state.atlasEditId = null;
          showToast("✓ 已同步你的认知校准");
        },
      }
    );
  });

  host.querySelectorAll("[data-at-act]").forEach((b) =>
    b.addEventListener("click", () => {
      const act = b.dataset.atAct;
      return callAtlasAction(
        { action: act, section: b.dataset.sec, itemId: b.dataset.id },
        {
          onSuccess: () => {
            if (act === "delete") showToast("🗑️ 已移入 30 天回收站");
          },
        }
      );
    })
  );

  host.querySelector("#atlas-save-snapshot")?.addEventListener("click", async () => {
    state.atlasSnapshotSaving = true;
    renderMain();
    try {
      await callAtlasAction(
        { action: "snapshot" },
        { onSuccess: () => showToast("📸 已沉淀本月画像快照") }
      );
    } finally {
      state.atlasSnapshotSaving = false;
      renderMain();
    }
  });
  host.querySelectorAll("[data-ev-open]").forEach((b) =>
    b.addEventListener("click", () => openDrawerFor({ relPath: b.dataset.evOpen }))
  );
}
