import { icon } from "./icons.js";
import { callTool } from "./ui/api.js";
import { renderViewFeedback, showToast as defaultShowToast } from "./ui/common.js";
import { escapeHtml } from "./ui/markdown.js";

const SECTION_META = [
  ["traits", "user", "性格与习惯", "日常沟通和面对压力时的常见习惯"],
  ["values", "compass", "做事原则", "做决定和取舍时看重的标准"],
  ["taste", "palette", "审美与偏好", "内容风格、表达习惯与关注方向"],
  ["evolution", "clock", "近期变化", "最近新关注的事和思路变化"],
];

const STATUS_BADGES = {
  confirmed: ["check", "已确认", "var(--accent)"],
  corrected: ["edit", "我改过", "#10B981"],
  active: ["sparkles", "旧自动条目(未入Prompt)", "#6366F1"],
  suggested: ["sparkles", "旧预置(未入Prompt)", "#F59E0B"],
  archived_past: ["clock", "以前(未入Prompt)", "var(--fg-3)"],
};

const SECTION_LABEL_MAP = Object.fromEntries(SECTION_META.map(([k, _ic, l]) => [k, l]));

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
    state.atlasError = "";
  }
  if (state.view === startView) renderMain();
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
  const totalItems = SECTION_META.reduce((sum, [k]) => sum + (atlas.sections?.[k]?.length || 0), 0);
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
          <button type="button" id="atlas-tog-trash" class="gb-btn">${icon("clock", 14)}<span>${showTrash ? "收起回收站" : `回收站 (${deletedItems.length})`}</span></button>
          <button type="button" id="atlas-tog-past" class="gb-btn">${icon(showPast ? "eyeOff" : "clock", 14)}<span>${showPast ? "隐藏以前的记录" : "查看以前"}</span></button>
          <button type="button" id="atlas-add-open" class="gb-btn">${icon("plus", 14)}<span>手动添一条</span></button>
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

      ${
        isEmptyAtlas
          ? `<div class="gb-card gb-privacy-blur" style="background:linear-gradient(135deg,var(--accent-soft),var(--bg-2));border-color:color-mix(in srgb,var(--accent) 40%,var(--bd));display:flex;flex-direction:column;gap:10px;">
              <div style="font-size:12px;font-weight:700;color:var(--accent);">尚未建立个人画像（真实空态 · 零预置模板）</div>
              <div style="font-size:13.5px;line-height:1.65;color:var(--fg-1);">为了确保认知真实性，系统不会预先编造任何性格标签或假引文。你可以先写几篇日记、和反思师聊几句后点击「更新画像」，或者直接手动添一条真实记录。</div>
              <div style="display:flex;gap:8px;flex-wrap:wrap;">
                <button type="button" id="atlas-empty-add" class="gb-btn">${icon("plus", 14)}<span>手动添第一条</span></button>
                <button type="button" id="atlas-empty-propose" class="gb-btn gb-btn-primary" ${state.atlasLoading ? "disabled" : ""}>${icon("sparkles", 14)}<span>从近期记录整理</span></button>
              </div>
            </div>`
          : `<div class="gb-card gb-privacy-blur" style="background:linear-gradient(135deg,var(--accent-soft),var(--bg-2));border-color:color-mix(in srgb,var(--accent) 40%,var(--bd));">
              <div style="font-size:11px;font-weight:700;color:var(--accent);margin-bottom:4px;">当前概览 · 上次更新 ${escapeHtml(atlas.updatedAt || "近期")}</div>
              <div style="font-size:14.5px;font-weight:600;line-height:1.65;">${escapeHtml(atlas.headline || "已启用个人真实画像（点击「更新画像」可基于近期记录更新概览）")}</div>
            </div>`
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
                  ${SECTION_META.map(([k, _ic, l]) => `<option value="${k}">${l}</option>`).join("")}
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

      <div class="gb-atlas-grid">
        ${SECTION_META.map(([secKey, secIcon, secTitle, secSub]) => {
          const allItems = atlas.sections?.[secKey] || [];
          const items = showPast ? allItems : allItems.filter((x) => x.status !== "archived_past");
          return `<div class="gb-card" style="display:flex;flex-direction:column;gap:10px;">
            <div>
              <div class="gb-row-inline" style="font-weight:700;font-size:13.5px;">${icon(secIcon, 15)}<span>${secTitle}</span></div>
              <div style="font-size:11.5px;color:var(--fg-3);margin-top:2px;">${secSub}</div>
            </div>
            ${
              items.length
                ? items
                    .map((it) => {
                      const [stIco, stLbl, stCol] = STATUS_BADGES[it.status] || STATUS_BADGES.active;
                      const isEditing = state.atlasEditId === it.id;
                      const revs = Array.isArray(it.revisions) ? it.revisions : [];
                      const isRevOpen = Boolean(revOpenMap[it.id]);
                      return `<div class="gb-atlas-card ${it.privateOnly ? "gb-privacy-blur" : ""}">
                        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
                          <span style="font-weight:700;font-size:13px;">${escapeHtml(it.title)}</span>
                          <div style="display:flex;gap:4px;align-items:center;">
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
                    })
                    .join("")
                : `<div style="padding:16px;text-align:center;color:var(--fg-3);font-size:12px;">暂无条目</div>`
            }
          </div>`;
        }).join("")}
      </div>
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

export function bindAtlasView({ app, state, renderMain, openDrawerFor, showToast = defaultShowToast, renderSidebarDOM }) {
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
