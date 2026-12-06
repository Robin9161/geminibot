import { escapeHtml } from "./drawer.js";
import { icon } from "./icons.js";

const SECTION_META = [
  ["traits", "user", "性格与习惯", "日常沟通和面对压力时的常见习惯"],
  ["values", "compass", "做事原则", "做决定和取舍时看重的标准"],
  ["taste", "palette", "审美与偏好", "内容风格、表达习惯与关注方向"],
  ["evolution", "clock", "近期变化", "最近新关注的事和思路变化"],
];

const STATUS_BADGES = {
  confirmed: ["check", "已确认", "var(--accent)"],
  corrected: ["edit", "我改过", "#10B981"],
  active: ["sparkles", "自动整理", "#6366F1"],
  suggested: ["sparkles", "预置建议", "#F59E0B"],
  archived_past: ["clock", "以前", "var(--fg-3)"],
};

export async function loadAtlasData({ app, state, renderMain }) {
  const res = await app.callServerTool({ name: "app_persona", arguments: { action: "get" } });
  state.atlas = res.structuredContent?.atlas || null;
  renderMain();
}

export function renderAtlasView(state) {
  const atlas = state.atlas;
  if (!atlas) {
    return `<div class="gb-stage-inner" style="padding:40px;text-align:center;color:var(--fg-2);">正在加载我的画像…</div>`;
  }
  const showPast = Boolean(state.atlasShowPast);
  const prop = atlas.pendingProposal;

  return `
    <div class="gb-stage-inner" style="display:flex;flex-direction:column;gap:20px;">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;">
        <div>
          <h1 class="gb-row-inline" style="margin:0;font-size:20px;font-weight:700;">${icon("user", 20)}<span>我的画像</span></h1>
          <div style="font-size:12.5px;color:var(--fg-2);margin-top:4px;">从日记、复盘和日常对话里整理的个人特点，每条都附有出处，不准的地方可以随时改</div>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button id="atlas-tog-past" class="gb-btn">${icon(showPast ? "eyeOff" : "clock", 14)}<span>${showPast ? "隐藏以前的记录" : "查看以前"}</span></button>
          <button id="atlas-add-open" class="gb-btn">${icon("plus", 14)}<span>手动添一条</span></button>
          <button id="atlas-propose" class="gb-btn gb-btn-primary" ${state.atlasLoading ? "disabled" : ""}>
            ${icon("refresh", 14)}<span>${state.atlasLoading ? "正在整理最近记录…" : "更新画像"}</span>
          </button>
        </div>
      </div>

      <div class="gb-card gb-privacy-blur" style="background:linear-gradient(135deg,var(--accent-soft),var(--bg-2));border-color:color-mix(in srgb,var(--accent) 40%,var(--bd));">
        <div style="font-size:11px;font-weight:700;color:var(--accent);margin-bottom:4px;">当前概览 · 上次更新 ${escapeHtml(atlas.updatedAt || "近期")}</div>
        <div style="font-size:14.5px;font-weight:600;line-height:1.65;">${escapeHtml(atlas.headline || "")}</div>
      </div>

      ${
        state.atlasAddMode
          ? `<div class="gb-card" style="display:flex;flex-direction:column;gap:9px;border-color:var(--accent);">
              <div class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("edit", 14)}<span>手动补充一条个人特点</span></div>
              <div style="display:grid;grid-template-columns:160px 1fr;gap:8px;">
                <select id="atlas-new-sec" class="gb-input">
                  ${SECTION_META.map(([k, _ic, l]) => `<option value="${k}">${l}</option>`).join("")}
                </select>
                <input id="atlas-new-title" class="gb-input" placeholder="简短标题（如：做重要决定前习惯先放一晚）" />
              </div>
              <textarea id="atlas-new-detail" class="gb-input" rows="2" placeholder="具体说明或希望所有伙伴都记住的习惯…"></textarea>
              <div style="display:flex;justify-content:space-between;align-items:center;">
                <label style="font-size:12px;display:flex;align-items:center;gap:6px;"><input type="checkbox" id="atlas-new-priv" /> ${icon("lock", 12)}<span>仅「日记师 / 反思师」可见</span></label>
                <div style="display:flex;gap:6px;">
                  <button id="atlas-new-cancel" class="gb-btn">取消</button>
                  <button id="atlas-new-save" class="gb-btn gb-btn-primary">保存</button>
                </div>
              </div>
            </div>`
          : ""
      }

      ${
        prop?.changes?.length
          ? `<div class="gb-card gb-privacy-blur" style="border-color:var(--accent);display:flex;flex-direction:column;gap:10px;">
              <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
                <div>
                  <div class="gb-row-inline" style="font-weight:700;font-size:13px;color:var(--accent);">${icon("sparkles", 14)}<span>新整理的画像建议（待你确认 · ${escapeHtml(prop.generatedAt || "")}）</span></div>
                  <div style="font-size:12px;color:var(--fg-2);margin-top:2px;">${escapeHtml(prop.summary || "")}</div>
                </div>
                <button id="atlas-prop-all" class="gb-btn gb-btn-primary">${icon("check", 14)}<span>全部采纳</span></button>
              </div>
              ${prop.changes
                .map(
                  (c) => `<div style="padding:10px 12px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);display:flex;justify-content:space-between;gap:10px;align-items:flex-start;">
                    <div style="min-width:0;">
                      <div style="font-weight:700;font-size:12.5px;">${escapeHtml(c.title)}</div>
                      <div style="font-size:12px;color:var(--fg-1);margin-top:2px;">${escapeHtml(c.detail)}</div>
                      ${(c.evidence || []).map((e) => `<div class="gb-row-inline" style="font-size:11px;color:var(--fg-3);margin-top:3px;">${icon("search", 11)}<span>${escapeHtml(e.date || "")} · ${escapeHtml(e.source || "")}：「${escapeHtml(e.quote || "")}」</span></div>`).join("")}
                    </div>
                    <div style="display:flex;gap:5px;flex-shrink:0;">
                      <button class="gb-mini-btn" data-prop-acc="${escapeHtml(c.id)}" style="color:#10B981;">${icon("check", 12)}<span>采纳</span></button>
                      <button class="gb-mini-btn" data-prop-rej="${escapeHtml(c.id)}">${icon("x", 12)}<span>忽略</span></button>
                    </div>
                  </div>`
                )
                .join("")}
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
                                    (ev) => `<div style="font-size:11px;color:var(--fg-3);display:flex;justify-content:space-between;gap:6px;align-items:center;">
                                      <span class="gb-row-inline" style="gap:5px;">${icon("pin", 11)}<span>${escapeHtml(ev.date || "")} · ${escapeHtml(ev.source || "")}：「${escapeHtml(ev.quote || "")}」</span></span>
                                      ${ev.relPath ? `<button class="gb-mini-btn" style="padding:0 5px;font-size:10px;height:22px;" data-ev-open="${escapeHtml(ev.relPath)}">查看原件</button>` : ""}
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
                                  <button id="atlas-ed-cancel" class="gb-mini-btn">取消</button>
                                  <button id="atlas-ed-save" data-sec="${secKey}" data-id="${escapeHtml(it.id)}" class="gb-mini-btn" style="color:var(--accent);font-weight:700;">保存</button>
                                </div>
                              </div>`
                            : `<div style="display:flex;gap:5px;flex-wrap:wrap;padding-top:2px;">
                                ${it.status !== "confirmed" ? `<button class="gb-mini-btn" data-at-act="confirm" data-sec="${secKey}" data-id="${escapeHtml(it.id)}">${icon("check", 12)}<span>没错</span></button>` : ""}
                                <button class="gb-mini-btn" data-at-edit="${escapeHtml(it.id)}">${icon("edit", 12)}<span>修改</span></button>
                                <button class="gb-mini-btn" data-at-act="${it.status === "archived_past" ? "restore_active" : "archive_past"}" data-sec="${secKey}" data-id="${escapeHtml(it.id)}">${icon(it.status === "archived_past" ? "refresh" : "clock", 12)}<span>${it.status === "archived_past" ? "恢复现在" : "归为以前"}</span></button>
                                <button class="gb-mini-btn" data-at-act="toggle_private" data-sec="${secKey}" data-id="${escapeHtml(it.id)}">${icon(it.privateOnly ? "globe" : "lock", 12)}<span>${it.privateOnly ? "设为公开给伙伴" : "仅个人可见"}</span></button>
                                <button class="gb-mini-btn" data-at-act="delete" data-sec="${secKey}" data-id="${escapeHtml(it.id)}" title="删除">${icon("x", 12)}</button>
                              </div>`
                        }
                      </div>`;
                    })
                    .join("")
                : `<div style="padding:16px;text-align:center;color:var(--fg-3);font-size:12px;">暂无条目</div>`
            }
          </div>`;
        }).join("")}
      </div>
    </div>
  `;
}

export function bindAtlasView({ app, state, renderMain, openDrawerFor, showToast }) {
  const host = document.getElementById("gb-stage-scroll");
  if (!host) return;

  host.querySelector("#atlas-tog-past")?.addEventListener("click", () => {
    state.atlasShowPast = !state.atlasShowPast;
    renderMain();
  });
  host.querySelector("#atlas-add-open")?.addEventListener("click", () => {
    state.atlasAddMode = !state.atlasAddMode;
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
    const res = await app.callServerTool({
      name: "app_persona",
      arguments: {
        action: "add",
        section: host.querySelector("#atlas-new-sec")?.value || "traits",
        title,
        detail: detail || title,
        privateOnly: Boolean(host.querySelector("#atlas-new-priv")?.checked),
      },
    });
    state.atlas = res.structuredContent?.atlas || state.atlas;
    state.atlasAddMode = false;
    renderMain();
    showToast("🪞 已添加到我的画像");
  });

  host.querySelector("#atlas-propose")?.addEventListener("click", async () => {
    state.atlasLoading = true;
    renderMain();
    try {
      const res = await app.callServerTool({ name: "app_persona", arguments: { action: "propose" } });
      state.atlas = res.structuredContent?.atlas || state.atlas;
      showToast("✨ 已整理最近变化，看看准不准");
    } finally {
      state.atlasLoading = false;
      renderMain();
    }
  });

  host.querySelector("#atlas-prop-all")?.addEventListener("click", async () => {
    const ids = (state.atlas?.pendingProposal?.changes || []).map((c) => c.id);
    const res = await app.callServerTool({ name: "app_persona", arguments: { action: "apply", acceptIds: ids, rejectIds: [] } });
    state.atlas = res.structuredContent?.atlas || state.atlas;
    renderMain();
    showToast("✅ 已全部更新到我的画像！");
  });
  host.querySelectorAll("[data-prop-acc]").forEach((b) =>
    b.addEventListener("click", async () => {
      const res = await app.callServerTool({ name: "app_persona", arguments: { action: "apply", acceptIds: [b.dataset.propAcc], rejectIds: [] } });
      state.atlas = res.structuredContent?.atlas || state.atlas;
      renderMain();
    })
  );
  host.querySelectorAll("[data-prop-rej]").forEach((b) =>
    b.addEventListener("click", async () => {
      const res = await app.callServerTool({ name: "app_persona", arguments: { action: "apply", acceptIds: [], rejectIds: [b.dataset.propRej] } });
      state.atlas = res.structuredContent?.atlas || state.atlas;
      renderMain();
    })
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
    const res = await app.callServerTool({
      name: "app_persona",
      arguments: {
        action: "correct",
        section: btn.dataset.sec,
        itemId: btn.dataset.id,
        title: host.querySelector("#atlas-ed-title")?.value.trim(),
        detail: host.querySelector("#atlas-ed-detail")?.value.trim(),
        userNote: host.querySelector("#atlas-ed-note")?.value.trim(),
      },
    });
    state.atlas = res.structuredContent?.atlas || state.atlas;
    state.atlasEditId = null;
    renderMain();
    showToast("✓ 已同步你的认知校准");
  });

  host.querySelectorAll("[data-at-act]").forEach((b) =>
    b.addEventListener("click", async () => {
      const res = await app.callServerTool({
        name: "app_persona",
        arguments: { action: b.dataset.atAct, section: b.dataset.sec, itemId: b.dataset.id },
      });
      state.atlas = res.structuredContent?.atlas || state.atlas;
      renderMain();
    })
  );

  host.querySelectorAll("[data-ev-open]").forEach((b) =>
    b.addEventListener("click", () => openDrawerFor({ relPath: b.dataset.evOpen }))
  );
}
