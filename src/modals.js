import { AVATAR_GALLERY, renderAvatarHtml } from "./avatars-data.js";
import { icon } from "./icons.js";
import { callTool } from "./ui/api.js";
import { closeConfirmDialog, openConfirmDialog } from "./ui/common.js";
import { escapeHtml, sanitizeHexColor } from "./ui/markdown.js";

function compressUploadToJpeg(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        const size = 224;
        const c = document.createElement("canvas");
        c.width = size;
        c.height = size;
        const ctx = c.getContext("2d");
        const minSide = Math.min(img.width, img.height);
        const sx = (img.width - minSide) / 2;
        const sy = (img.height - minSide) / 2;
        ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);
        resolve(c.toDataURL("image/jpeg", 0.82));
      };
      img.onerror = () => reject(new Error("图片解码失败"));
      img.src = reader.result;
    };
    reader.onerror = () => reject(reader.error || new Error("读取图片文件失败"));
    reader.readAsDataURL(file);
  });
}

export function getCmdEntries(state, query = "") {
  const q = String(query || "").trim().toLowerCase();
  return [
    { iconName: "sun", title: "回到「今日」", sub: "随手记 · 我的伙伴 · 最近记录", act: "view:today" },
    { iconName: "user", title: "打开「我的画像」", sub: "整理的个人特点 · 手动修改 · 出处核对", act: "view:atlas" },
    { iconName: "calendar", title: "打开「阅历」", sub: "按天翻看 · 跨天总结 · 月度统计", act: "view:calendar" },
    { iconName: "sliders", title: "打开「DIY 设置」", sub: "外观皮肤 · 我的资料 · 连飞书 · NAS 备份", act: "view:diy" },
    ...(state.groups || []).map((g) => ({
      iconName: "users",
      title: `群聊：${g.name}`,
      sub: g.mode === "pipeline" ? "按顺序接力" : "自由讨论",
      act: `grp:${g.id}`,
    })),
    ...(state.bots || [])
      .filter((b) => !b.archived)
      .map((b) => ({
        iconName: "message",
        title: `对话：${b.name}`,
        sub: `${b.speciesLabel || ""} · ${b.tagline || ""}`,
        act: `bot:${b.id}`,
      })),
  ].filter((e) => !q || `${e.title} ${e.sub}`.toLowerCase().includes(q));
}

export function renderCmdResultsHtml(entries, selIdx = 0) {
  if (!entries.length) {
    return `<div style="padding:20px;text-align:center;font-size:12px;color:var(--fg-3);">未匹配到相关伙伴或页面</div>`;
  }
  const safeIdx = Math.max(0, Math.min(selIdx, entries.length - 1));
  return entries
    .map((e, idx) => {
      const isSel = idx === safeIdx;
      return `<button type="button" id="cmd-opt-${idx}" role="option" aria-selected="${isSel ? "true" : "false"}" class="gb-preset-card gb-cmd-item ${isSel ? "sel" : ""}" data-cmd-idx="${idx}" data-cmd-act="${escapeHtml(e.act)}" style="padding:8px 10px;gap:10px;">
        <span class="gb-cmd-ico">${icon(e.iconName, 15)}</span>
        <div style="min-width:0;">
          <div style="font-weight:600;font-size:12.5px;">${escapeHtml(e.title)}</div>
          <div style="font-size:11px;color:var(--fg-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(e.sub)}</div>
        </div>
      </button>`;
    })
    .join("");
}

export function renderConfirmDialog(state) {
  const dlg = state?.confirmDialog;
  if (!dlg) return "";
  return `<div class="gb-modal-mask gb-confirm-mask" id="gb-confirm-mask" style="z-index:75;">
    <div class="gb-modal" role="dialog" aria-modal="true" aria-labelledby="gb-confirm-title" style="width:min(420px, 100%);">
      <div class="gb-modal-head">
        <span id="gb-confirm-title" class="gb-row-inline">${dlg.danger ? icon("trash", 15) : icon("shield", 15)}<span>${escapeHtml(dlg.title || "确认操作")}</span></span>
        <button type="button" id="gb-confirm-x" class="gb-mini-btn" aria-label="关闭确认框">✕</button>
      </div>
      <div class="gb-modal-body" style="font-size:13px;line-height:1.65;color:var(--fg-1);">
        <p style="margin:0;">${escapeHtml(dlg.message || "确认继续执行此操作吗？")}</p>
      </div>
      <div class="gb-modal-foot">
        <span></span>
        <div style="display:flex;gap:8px;">
          <button type="button" id="gb-confirm-cancel" class="gb-btn" ${dlg.busy ? "disabled" : ""}>${escapeHtml(dlg.cancelLabel || "取消")}</button>
          <button type="button" id="gb-confirm-ok" class="gb-btn ${dlg.danger ? "gb-btn-danger" : "gb-btn-primary"}" ${dlg.busy ? "disabled" : ""}>${dlg.busy ? "处理中…" : escapeHtml(dlg.confirmLabel || "确认")}</button>
        </div>
      </div>
    </div>
  </div>`;
}

export function renderModal(state) {
  const confirmHtml = renderConfirmDialog(state);
  if (!state?.modal) return confirmHtml;

  let modalHtml = "";

  if (state.modal.kind === "cmd") {
    const entries = getCmdEntries(state, state.modal.query || "");
    const selIdx = Math.max(0, Math.min(Number(state.modal.selIdx || 0), Math.max(0, entries.length - 1)));
    state.modal.selIdx = selIdx;

    modalHtml = `<div class="gb-modal-mask" id="gb-modal-mask" style="align-items:flex-start;padding-top:70px;">
      <div class="gb-modal" role="dialog" aria-modal="true" aria-labelledby="gb-modal-title" style="width:min(520px, 100%);max-height:76%;">
        <h2 id="gb-modal-title" class="gb-sr-only">搜索伙伴、群聊或跳转页面</h2>
        <div class="gb-modal-head" style="gap:8px;">
          <span class="gb-ico" style="width:16px;height:16px;color:var(--fg-3);">${icon("search", 15)}</span>
          <input id="m-cmd-in" class="gb-input" role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls="cmd-results" ${entries.length ? `aria-activedescendant="cmd-opt-${selIdx}"` : ""} style="border:none;background:transparent;padding:2px 4px;" value="${escapeHtml(state.modal.query || "")}" placeholder="搜索角色、群聊，或跳转到 今日 / 阅历 / 我的画像 / DIY…" />
          <button type="button" id="btn-m-close" class="gb-mini-btn" aria-label="关闭搜索面板"><span class="gb-kbd" style="border:none;background:transparent;padding:0;">ESC</span></button>
        </div>
        <div id="cmd-results" class="gb-modal-body" role="listbox" aria-label="搜索结果" style="padding:8px;gap:4px;">
          ${renderCmdResultsHtml(entries, selIdx)}
        </div>
      </div>
    </div>`;
  } else if (state.modal.kind === "bot") {
    const isEdit = Boolean(state.modal.botId);
    const orig = isEdit ? (state.bots || []).find((b) => b.id === state.modal.botId) || {} : {};
    const curSec = (state.sections || []).find((s) => (s.botIds || []).includes(orig.id))?.id || "";
    const d = state.modal.draft || {
      name: orig.name || "",
      avatarId: orig.avatarId || "gal_coder",
      avatarDataUrl: orig.avatarDataUrl || null,
      speciesLabel: orig.speciesLabel || "潮玩新伙伴",
      statusQuote: orig.statusQuote || "「随时在工位待命，把你想推进的事务丢过来吧。」",
      color: orig.color || "#E87D3E",
      tagline: orig.tagline || "",
      drawerKind: orig.drawerKind || "none",
      sectionId: curSec,
      modelId: orig.modelId || state.studio?.defaultModel || "gemini-4-neon-medium",
      permissionTier: orig.permissionTier || "note",
      mountedDirs: [...(orig.mountedDirs || [])],
      styleSamples: JSON.parse(JSON.stringify(orig.styleSamples || [])),
      kbDirs: [...(orig.kbDirs || [])],
      shareGlobalProfile: orig.shareGlobalProfile !== false,
      concise: orig.styleSliders?.concise ?? 60,
      blunt: orig.styleSliders?.blunt ?? 55,
      capsulesText: (orig.quickCapsules || []).join("\n"),
      systemPrompt: orig.systemPrompt || "",
      routineEnabled: Boolean(orig.routine?.enabled),
      routineTime: orig.routine?.time || "22:00",
      routinePrompt: orig.routine?.prompt || "",
    };
    state.modal.draft = d;

    modalHtml = `<div class="gb-modal-mask" id="gb-modal-mask">
      <div class="gb-modal" role="dialog" aria-modal="true" aria-labelledby="gb-modal-title">
        <div class="gb-modal-head">
          <span id="gb-modal-title">${isEdit ? `🧸 角色设定 · ${escapeHtml(orig.name)}` : "✨ 新建伙伴"}</span>
          <button type="button" id="btn-m-close" class="gb-mini-btn" aria-label="关闭弹窗">✕</button>
        </div>
        <div class="gb-modal-body">
          <div class="gb-form-row" style="gap:14px;align-items:center;padding:12px;border-radius:14px;background:var(--bg-1);border:1px solid var(--bd);">
            <div>${renderAvatarHtml({ ...d, id: orig.id || "new" }, 84, false)}</div>
            <div style="flex:1;min-width:0;display:flex;flex-direction:column;gap:6px;">
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                <strong style="font-size:15px;">${escapeHtml(d.name || "未命名伙伴")}</strong>
                <span class="gb-badge-sm" style="color:${sanitizeHexColor(d.color, "#E87D3E")};">${escapeHtml(d.speciesLabel || "新伙伴")}</span>
              </div>
              <div style="padding:7px 10px;border-radius:9px;background:var(--bg-2);border-left:3px solid ${sanitizeHexColor(d.color, "#E87D3E")};font-size:12px;color:var(--fg-1);">
                ${escapeHtml(d.statusQuote || "「随时待命中…」")}
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button type="button" id="m-avatar-upload-btn" class="gb-mini-btn">📤 上传头像图</button>
                <input type="file" id="m-avatar-file" accept="image/*" style="display:none;" />
                ${d.avatarDataUrl ? `<button type="button" id="m-avatar-reset" class="gb-mini-btn">恢复默认头像</button>` : ""}
              </div>
            </div>
          </div>

          ${
            !isEdit
              ? `<div>
                  <span class="gb-field-label">从现成模板快速创建（创建后可自由修改）</span>
                  <div class="gb-preset-grid" style="max-height:175px;overflow-y:auto;">
                    ${(state.presets || [])
                      .map(
                        (p) => `<button type="button" class="gb-preset-card" data-preset="${escapeHtml(p.id)}">
                          ${renderAvatarHtml({ avatarId: p.avatarId, color: p.color }, 28)}
                          <div style="min-width:0;">
                            <div style="font-weight:700;font-size:12px;">${escapeHtml(p.name)}</div>
                            <div style="font-size:11px;color:var(--fg-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(p.tagline)}</div>
                          </div>
                        </button>`
                      )
                      .join("")}
                  </div>
                </div>`
              : ""
          }

          <div>
            <span class="gb-field-label">选一个头像形象</span>
            <div style="display:flex;gap:7px;overflow-x:auto;padding-bottom:4px;">
              ${AVATAR_GALLERY.map(
                (g) => `<button type="button" data-av-pick="${escapeHtml(g.id)}" style="flex-shrink:0;padding:4px;border-radius:12px;border:2px solid ${!d.avatarDataUrl && d.avatarId === g.id ? "var(--accent)" : "var(--bd)"};background:var(--bg-1);cursor:pointer;display:flex;flex-direction:column;align-items:center;gap:3px;width:62px;">
                  ${renderAvatarHtml({ avatarId: g.id, color: g.color }, 40)}
                  <span style="font-size:10px;color:var(--fg-2);white-space:nowrap;">${escapeHtml(g.roleHint)}</span>
                </button>`
              ).join("")}
            </div>
          </div>

          <div class="gb-form-3col">
            <div>
              <span class="gb-field-label">角色名称</span>
              <input id="m-bot-name" class="gb-input" value="${escapeHtml(d.name)}" placeholder="如：选题师 / 程序员" />
            </div>
            <div>
              <span class="gb-field-label">所属分组</span>
              <select id="m-bot-sec" class="gb-input">
                <option value="">默认分组</option>
                ${(state.sections || []).map((s) => `<option value="${escapeHtml(s.id)}" ${d.sectionId === s.id ? "selected" : ""}>${escapeHtml(s.icon || "📁")} ${escapeHtml(s.name)}</option>`).join("")}
              </select>
            </div>
            <div>
              <span class="gb-field-label">关联记录类型</span>
              <select id="m-bot-drawer" class="gb-input">
                <option value="none" ${d.drawerKind === "none" ? "selected" : ""}>通用</option>
                <option value="diary" ${d.drawerKind === "diary" ? "selected" : ""}>日记与笔记</option>
                <option value="topic" ${d.drawerKind === "topic" ? "selected" : ""}>看板与简报</option>
                <option value="reflect" ${d.drawerKind === "reflect" ? "selected" : ""}>复盘</option>
              </select>
            </div>
          </div>

          <div class="gb-form-model" style="padding:10px;border-radius:11px;background:var(--bg-1);border:1px solid var(--bd);">
            <div>
              <span class="gb-field-label">🧠 使用模型（Gemini 4 与 Claude 5.5）</span>
              <select id="m-bot-model" class="gb-input">
                ${(state.models || []).map((m) => `<option value="${escapeHtml(m.id)}" ${d.modelId === m.id ? "selected" : ""}>${escapeHtml(m.label)} · ${escapeHtml(m.pool === "claude" ? "Claude" : "Gemini")}</option>`).join("")}
              </select>
            </div>
            <label style="display:flex;align-items:center;gap:6px;font-size:12px;padding:7px 8px;cursor:pointer;">
              <input type="checkbox" id="m-bot-share-prof" ${d.shareGlobalProfile ? "checked" : ""} />
              🌐 带上「我的资料」
            </label>
          </div>

          <div style="padding:10px;border-radius:11px;background:var(--bg-1);border:1px solid var(--bd);display:flex;flex-direction:column;gap:8px;">
            <span class="gb-field-label" style="margin:0;">🛡️ 权限设置（默认隔离运行）</span>
            <div class="gb-form-3col">
              ${[
                ["note", "🟢 纯净笔记级", "仅聊天与写记忆"],
                ["intel", "🟡 联网情报级", "可联网禁改代码"],
                ["sandbox", "🔵 沙箱执行级", "独立沙箱+挂目录"],
              ]
                .map(
                  ([tid, tLabel, tSub]) => `<button type="button" data-tier-pick="${tid}" style="padding:7px 8px;border-radius:9px;border:1px solid ${d.permissionTier === tid ? "var(--accent)" : "var(--bd)"};background:${d.permissionTier === tid ? "var(--accent-soft)" : "var(--bg-2)"};text-align:left;cursor:pointer;">
                  <div style="font-size:11.5px;font-weight:700;color:var(--fg-0);">${tLabel}</div>
                  <div style="font-size:10.5px;color:var(--fg-2);">${tSub}</div>
                </button>`
                )
                .join("")}
            </div>
            ${
              d.permissionTier === "sandbox"
                ? `<div style="display:flex;flex-direction:column;gap:6px;padding-top:4px;border-top:1px dashed var(--bd);">
                    <div style="font-size:11px;color:var(--accent);">📂 按需授权挂载外部工作目录（通过 --add-dir 安全暴露给该角色）：</div>
                    <div style="display:flex;flex-wrap:wrap;gap:5px;">
                      ${(d.mountedDirs || []).map((md, idx) => `<span class="gb-ref-chip">${escapeHtml(md)} <button type="button" data-dir-del="${idx}" aria-label="移除挂载目录" style="border:none;background:none;color:inherit;cursor:pointer;">×</button></span>`).join("")}
                    </div>
                    <div class="gb-form-row">
                      <input id="m-dir-in" class="gb-input" style="padding:4px 8px;font-size:11.5px;flex:1;min-width:0;" placeholder="输入本机绝对路径或 ~/Documents/... 按需挂载" />
                      <button type="button" id="m-dir-add" class="gb-mini-btn">授权挂载</button>
                    </div>
                  </div>`
                : ""
            }
          </div>

          <div class="gb-form-2col">
            <div style="padding:8px 10px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);">
              <div style="display:flex;justify-content:space-between;font-size:11.5px;"><span>表达篇幅</span><span>${d.concise}% 凝练</span></div>
              <input type="range" id="m-sl-concise" min="10" max="95" value="${d.concise}" style="width:100%;accent-color:var(--accent);" />
            </div>
            <div style="padding:8px 10px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);">
              <div style="display:flex;justify-content:space-between;font-size:11.5px;"><span>沟通锐度</span><span>${d.blunt}% 犀利</span></div>
              <input type="range" id="m-sl-blunt" min="10" max="95" value="${d.blunt}" style="width:100%;accent-color:var(--accent);" />
            </div>
          </div>

          <div>
            <span class="gb-field-label">一句话分工简介</span>
            <input id="m-bot-tag" class="gb-input" value="${escapeHtml(d.tagline)}" />
          </div>
          <div>
            <span class="gb-field-label">专属输入框快捷胶囊（每行一个，最多 4 个）</span>
            <textarea id="m-bot-caps" class="gb-input" rows="2">${escapeHtml(d.capsulesText)}</textarea>
          </div>
          <div>
            <span class="gb-field-label">角色人设（System Prompt）</span>
            <textarea id="m-bot-prompt" class="gb-input" rows="4">${escapeHtml(d.systemPrompt)}</textarea>
          </div>

          <div style="border:1px solid var(--bd);border-radius:10px;padding:9px 11px;background:var(--bg-1);display:flex;flex-direction:column;gap:8px;">
            <span class="gb-field-label" style="margin:0;">📚 个人文风样本与只读知识库（去 AI 味 · 对话前按相关性自动注入参考）</span>
            <div style="display:flex;flex-wrap:wrap;gap:5px;">
              ${(d.styleSamples || []).map((s, idx) => `<span class="gb-ref-chip">📝 ${escapeHtml(s.title)} <button type="button" data-ss-del="${idx}" aria-label="删除样本" style="border:none;background:none;color:inherit;cursor:pointer;">×</button></span>`).join("")}
            </div>
            <div class="gb-form-sample">
              <input id="m-ss-title" class="gb-input" style="padding:4px 7px;font-size:11.5px;" placeholder="样本标题" />
              <textarea id="m-ss-text" class="gb-input" rows="1" style="padding:4px 7px;font-size:11.5px;" placeholder="贴一段你最满意的原话或文章风格片段…"></textarea>
              <button type="button" id="m-ss-add" class="gb-mini-btn">+ 样本</button>
            </div>
            <div style="display:flex;flex-wrap:wrap;gap:5px;">
              ${(d.kbDirs || []).map((kdir, idx) => `<span class="gb-ref-chip">🗂️ ${escapeHtml(kdir)} <button type="button" data-kb-del="${idx}" aria-label="移除知识库" style="border:none;background:none;color:inherit;cursor:pointer;">×</button></span>`).join("")}
            </div>
            <div class="gb-form-row">
              <input id="m-kb-in" class="gb-input" style="padding:4px 7px;font-size:11.5px;flex:1;min-width:0;" placeholder="挂载只读私有知识库目录（如 ~/Documents/ObsidianVault）" />
              <button type="button" id="m-kb-add" class="gb-mini-btn">+ 知识库</button>
            </div>
          </div>

          <div style="border:1px solid var(--bd);border-radius:10px;padding:9px 11px;background:var(--bg-1);">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
              <label style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;cursor:pointer;">
                <input type="checkbox" id="m-rt-on" ${d.routineEnabled ? "checked" : ""} />
                ⏰ 启用每日自动例行任务（按工作室配置时区）
              </label>
              <div style="display:flex;gap:6px;align-items:center;">
                <input type="time" id="m-rt-time" class="gb-input" style="width:105px;padding:3px 7px;" value="${escapeHtml(d.routineTime)}" />
                ${isEdit ? `<button type="button" id="btn-rt-now" class="gb-mini-btn" style="color:var(--accent)">▶️ 立即试跑</button>` : ""}
              </div>
            </div>
            <input id="m-rt-prompt" class="gb-input" style="margin-top:6px;font-size:12px;" value="${escapeHtml(d.routinePrompt)}" placeholder="留空按默认动作执行，也可自定义每日例行指令…" />
          </div>
        </div>
        <div class="gb-modal-foot" style="flex-wrap:wrap;">
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            ${
              isEdit
                ? `<button type="button" id="btn-b-pin" class="gb-btn">${orig.pinned ? "取消置顶" : "📌 置顶"}</button>
                   <button type="button" id="btn-b-arch" class="gb-btn">${orig.archived ? "唤醒" : "归档"}</button>
                   <button type="button" id="btn-b-del" class="gb-btn gb-btn-danger">${icon("trash", 13)}<span>删除</span></button>`
                : ""
            }
          </div>
          <div style="display:flex;gap:6px;">
            <button type="button" id="btn-m-cancel" class="gb-btn">取消</button>
            <button type="button" id="btn-b-save" class="gb-btn gb-btn-primary">${isEdit ? "保存设定" : "领养并创建"}</button>
          </div>
        </div>
      </div>
    </div>`;
  } else if (state.modal.kind === "group") {
    const isEdit = Boolean(state.modal.groupId);
    const grp = isEdit
      ? (state.groups || []).find((g) => g.id === state.modal.groupId) || {}
      : { name: "", mode: "discuss", description: "", memberIds: [] };
    const sel = new Set(grp.memberIds || []);
    modalHtml = `<div class="gb-modal-mask" id="gb-modal-mask">
      <div class="gb-modal" role="dialog" aria-modal="true" aria-labelledby="gb-modal-title">
        <div class="gb-modal-head">
          <span id="gb-modal-title">${isEdit ? `👥 群设置：${escapeHtml(grp.name)}` : "👥 拉群协作"}</span>
          <button type="button" id="btn-m-close" class="gb-mini-btn" aria-label="关闭弹窗">✕</button>
        </div>
        <div class="gb-modal-body">
          <div class="gb-form-row">
            <div style="flex:1;min-width:0;">
              <span class="gb-field-label">群名称</span>
              <input id="m-g-name" class="gb-input" value="${escapeHtml(grp.name)}" placeholder="如：核心生产流水线群" />
            </div>
            <div class="gb-col-fixed-sm">
              <span class="gb-field-label">群协作秩序模式</span>
              <select id="m-g-mode" class="gb-input">
                <option value="discuss" ${grp.mode !== "pipeline" ? "selected" : ""}>💬 自由讨论（挑1-2人精炼答）</option>
                <option value="pipeline" ${grp.mode === "pipeline" ? "selected" : ""}>⛓️ 流水线接力（可视化分步成稿）</option>
              </select>
            </div>
          </div>
          <div>
            <span class="gb-field-label">群目标与协作说明</span>
            <textarea id="m-g-desc" class="gb-input" rows="2">${escapeHtml(grp.description)}</textarea>
          </div>
          <div>
            <span class="gb-field-label">勾选群成员（流水线模式下将按顺序依次接力）</span>
            <div class="gb-preset-grid" style="max-height:230px;overflow-y:auto;">
              ${(state.bots || [])
                .map(
                  (b) => `<label class="gb-preset-card" style="padding:6px 9px;">
                    <input type="checkbox" class="m-g-mem" value="${escapeHtml(b.id)}" ${sel.has(b.id) ? "checked" : ""} />
                    ${renderAvatarHtml(b, 26)}
                    <span style="font-size:12.5px;font-weight:600;">${escapeHtml(b.name)}</span>
                  </label>`
                )
                .join("")}
            </div>
          </div>
        </div>
        <div class="gb-modal-foot">
          <div>${isEdit ? `<button type="button" id="btn-g-del" class="gb-btn gb-btn-danger">${icon("trash", 13)}<span>解散群聊</span></button>` : ""}</div>
          <div style="display:flex;gap:6px;">
            <button type="button" id="btn-m-cancel" class="gb-btn">取消</button>
            <button type="button" id="btn-g-save" class="gb-btn gb-btn-primary">${isEdit ? "保存" : "创建群聊"}</button>
          </div>
        </div>
      </div>
    </div>`;
  } else if (state.modal.kind === "forward") {
    modalHtml = `<div class="gb-modal-mask" id="gb-modal-mask">
      <div class="gb-modal" role="dialog" aria-modal="true" aria-labelledby="gb-modal-title" style="width:min(420px, 100%);">
        <div class="gb-modal-head">
          <span id="gb-modal-title">↗ 转发内容给伙伴或群聊处理</span>
          <button type="button" id="btn-m-close" class="gb-mini-btn" aria-label="关闭弹窗">✕</button>
        </div>
        <div class="gb-modal-body">
          <input id="m-fwd-note" class="gb-input" placeholder="附言指令（可选，如：按此帮我出1分钟口播分镜）" />
          <div style="max-height:260px;overflow-y:auto;display:flex;flex-direction:column;gap:4px;">
            ${(state.groups || [])
              .map(
                (g) => `<button type="button" class="gb-preset-card" data-fwd-target="${escapeHtml(g.id)}" data-isg="1">
                  <span>👥</span><span style="font-weight:600;">${escapeHtml(g.name)}</span>
                </button>`
              )
              .join("")}
            ${(state.bots || [])
              .filter((b) => !b.archived)
              .map(
                (b) => `<button type="button" class="gb-preset-card" data-fwd-target="${escapeHtml(b.id)}" data-isg="0">
                  ${renderAvatarHtml(b, 24)}
                  <span style="font-weight:600;">${escapeHtml(b.name)}</span>
                </button>`
              )
              .join("")}
          </div>
        </div>
      </div>
    </div>`;
  } else if (state.modal.kind === "section") {
    modalHtml = `<div class="gb-modal-mask" id="gb-modal-mask">
      <div class="gb-modal" role="dialog" aria-modal="true" aria-labelledby="gb-modal-title" style="width:min(360px, 100%);">
        <div class="gb-modal-head">
          <span id="gb-modal-title">📁 新建侧边栏业务板块</span>
          <button type="button" id="btn-m-close" class="gb-mini-btn" aria-label="关闭弹窗">✕</button>
        </div>
        <div class="gb-modal-body">
          <div style="display:flex;gap:8px;">
            <input id="m-sec-icon" class="gb-input" style="width:62px;text-align:center;" value="📂" aria-label="板块图标" />
            <input id="m-sec-name" class="gb-input" placeholder="如：技术研发 / 投资研究 / 学习成长" />
          </div>
        </div>
        <div class="gb-modal-foot">
          <span></span>
          <div style="display:flex;gap:6px;">
            <button type="button" id="btn-m-cancel" class="gb-btn">取消</button>
            <button type="button" id="btn-sec-save" class="gb-btn gb-btn-primary">创建板块</button>
          </div>
        </div>
      </div>
    </div>`;
  } else if (state.modal.kind === "health") {
    const hl = state.health || { overall: "ok", checks: [], missedRoutines: [] };
    const recInfo = hl.recoveryInfo || state.recoveryInfo || null;
    const isRec = Boolean(state.recoveryMode || hl.recoveryMode);
    const backups = Array.isArray(recInfo?.backups) ? recInfo.backups : [];
    modalHtml = `<div class="gb-modal-mask" id="gb-modal-mask">
      <div class="gb-modal" role="dialog" aria-modal="true" aria-labelledby="gb-modal-title" style="width:min(540px, 100%);">
        <div class="gb-modal-head">
          <span id="gb-modal-title">🩺 环境与状态检查</span>
          <button type="button" id="btn-m-close" class="gb-mini-btn" aria-label="关闭弹窗">✕</button>
        </div>
        <div class="gb-modal-body">
          ${
            state.modal.loading
              ? `<div class="gb-state-card" role="status" style="padding:14px;"><div class="gb-shimmer" style="margin:0 auto 8px;"></div><div style="font-size:12px;color:var(--fg-2);">正在执行环境检查与实时配额刷新…</div></div>`
              : ""
          }
          ${
            state.modal.error
              ? `<div style="padding:9px 11px;border-radius:9px;background:rgba(239,68,68,0.12);border:1px solid rgba(239,68,68,0.45);font-size:12px;color:#FCA5A5;" role="alert">⚠️ ${escapeHtml(state.modal.error)}</div>`
              : ""
          }
          ${
            isRec && recInfo
              ? `<div style="padding:11px 12px;border-radius:10px;background:rgba(239,68,68,0.12);border:1px solid rgba(239,68,68,0.45);display:flex;flex-direction:column;gap:8px;">
                  <div style="font-weight:700;font-size:12.5px;color:#FCA5A5;">🛡️ 只读恢复模式已启动（禁止自动覆盖原数据）</div>
                  <div style="font-size:11.5px;color:var(--fg-2);line-height:1.5;word-break:break-all;">
                    损坏文件：<code>${escapeHtml(recInfo.filePath || "")}</code><br/>
                    隔离副本：<code>${escapeHtml(recInfo.quarantinePath || "")}</code>
                  </div>
                  ${
                    backups.length
                      ? `<div style="display:flex;flex-direction:column;gap:6px;margin-top:2px;">
                          <div style="font-size:11.5px;font-weight:600;">可用轮转备份（点击恢复）：</div>
                          ${backups
                            .map(
                              (b) => `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;padding:6px 9px;border-radius:8px;background:var(--bg-1);border:1px solid var(--bd);font-size:11.5px;">
                                <span><code>${escapeHtml(b.name)}</code> · ${Math.max(1, Math.round((b.size || 0) / 1024))} KB</span>
                                <button type="button" class="gb-btn gb-btn-primary" data-restore-bak="${escapeHtml(b.name)}">恢复此备份</button>
                              </div>`
                            )
                            .join("")}
                        </div>`
                      : `<div style="font-size:11.5px;color:var(--fg-3);">未发现可用的 <code>.bak.*</code> 轮转备份，请手动检查隔离副本文件。</div>`
                  }
                </div>`
              : ""
          }
          ${(hl.checks || [])
            .map(
              (c) => `<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:10px;padding:9px 11px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);">
                <div>
                  <div style="font-weight:700;font-size:12.5px;">${!c.ok ? "🔴" : c.warn ? "🟡" : "🟢"} ${escapeHtml(c.label)}</div>
                  <div style="font-size:11.5px;color:var(--fg-2);margin-top:2px;">${escapeHtml(c.detail)}</div>
                </div>
              </div>`
            )
            .join("")}
          ${
            hl.missedRoutines?.length
              ? `<div style="padding:10px 12px;border-radius:10px;background:rgba(245,158,11,0.12);border:1px solid rgba(245,158,11,0.5);display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                  <span style="font-size:12px;">有 ${hl.missedRoutines.length} 个例行推送尚未完成（${hl.missedRoutines.map((m) => escapeHtml(m.name)).join("、")}）</span>
                  <button type="button" id="m-hl-missed" class="gb-btn gb-btn-primary">▶️ 立即补跑</button>
                </div>`
              : ""
          }
          <div style="font-size:11.5px;color:var(--fg-3);line-height:1.6;">
            💡 如果遇到登录失效：请在终端运行一次 <code>agy</code> 或 <code>agy usage</code> 检查并恢复登录状态；如果 Gemini 额度紧张，可在「DIY → 模型设置」开启自动切到 Claude。
          </div>
        </div>
        <div class="gb-modal-foot">
          <span></span>
          <div style="display:flex;gap:6px;">
            <button type="button" id="m-hl-refresh" class="gb-btn">🔄 重新体检（含配额）</button>
            <button type="button" id="btn-m-cancel" class="gb-btn gb-btn-primary">完成</button>
          </div>
        </div>
      </div>
    </div>`;
  }

  return modalHtml + confirmHtml;
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getFocusableElements(container) {
  if (!container) return [];
  return [...container.querySelectorAll(FOCUSABLE_SELECTOR)].filter((el) => {
    if (el.disabled) return false;
    if (el.getAttribute("aria-hidden") === "true") return false;
    return true;
  });
}

function attachFocusTrap(dialogEl, onEscape) {
  if (!dialogEl) return;
  dialogEl.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onEscape?.();
      return;
    }
    if (e.key !== "Tab") return;
    const focusables = getFocusableElements(dialogEl);
    if (!focusables.length) {
      e.preventDefault();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = dialogEl.ownerDocument?.activeElement;
    if (e.shiftKey) {
      if (!dialogEl.contains(active) || active === first) {
        e.preventDefault();
        last.focus();
      }
    } else if (!dialogEl.contains(active) || active === last) {
      e.preventDefault();
      first.focus();
    }
  });
}

const hostFocusTracker = new WeakMap();

export function bindModalDOM({ app, state, renderModalHost, renderAll, refreshBootstrap, selectThread, setView, showToast }) {
  const host = document.getElementById("gb-modal-host");
  if (!host) return;

  const hasAnyDialog = Boolean(state?.modal || state?.confirmDialog);
  let tracker = hostFocusTracker.get(host);
  if (!tracker) {
    tracker = { returnEl: null, lastDialogSig: "" };
    hostFocusTracker.set(host, tracker);
  }

  if (!hasAnyDialog) {
    const ret = tracker.returnEl;
    tracker.returnEl = null;
    tracker.lastDialogSig = "";
    if (ret && ret.isConnected && typeof ret.focus === "function") {
      try {
        ret.focus();
      } catch {}
    }
    return;
  }

  if (!tracker.returnEl) {
    const active = document.activeElement;
    if (active && !host.contains(active)) {
      tracker.returnEl = active;
    }
  }

  const closeModal = () => {
    state.modal = null;
    renderModalHost();
  };

  // 1) 优先绑定顶层确认框 (#gb-confirm-mask)
  const confirmMask = host.querySelector("#gb-confirm-mask");
  if (confirmMask && state.confirmDialog) {
    const dlg = state.confirmDialog;
    const cancelConfirm = () => {
      if (dlg.busy) return;
      const onCancel = dlg.onCancel;
      closeConfirmDialog(state, renderModalHost);
      onCancel?.();
    };
    confirmMask.querySelector("#gb-confirm-x")?.addEventListener("click", cancelConfirm);
    confirmMask.querySelector("#gb-confirm-cancel")?.addEventListener("click", cancelConfirm);
    confirmMask.addEventListener("click", (e) => {
      if (e.target.id === "gb-confirm-mask") cancelConfirm();
    });
    confirmMask.querySelector("#gb-confirm-ok")?.addEventListener("click", async () => {
      if (dlg.busy) return;
      dlg.busy = true;
      renderModalHost();
      try {
        await dlg.onConfirm?.();
      } finally {
        if (state.confirmDialog === dlg) {
          closeConfirmDialog(state, renderModalHost);
        }
      }
    });

    const confirmDialogEl = confirmMask.querySelector('[role="dialog"]');
    attachFocusTrap(confirmDialogEl, cancelConfirm);
    const sig = `confirm:${dlg.title}`;
    if (tracker.lastDialogSig !== sig) {
      tracker.lastDialogSig = sig;
      const focusTarget = confirmMask.querySelector("#gb-confirm-cancel") || getFocusableElements(confirmDialogEl)[0];
      focusTarget?.focus();
    }
  }

  if (!state.modal) return;

  const modalMask = host.querySelector("#gb-modal-mask");
  const modalDialogEl = modalMask?.querySelector('[role="dialog"]');
  if (modalMask) {
    modalMask.querySelector("#btn-m-close")?.addEventListener("click", closeModal);
    modalMask.querySelector("#btn-m-cancel")?.addEventListener("click", closeModal);
    modalMask.addEventListener("click", (e) => {
      if (e.target.id === "gb-modal-mask") closeModal();
    });
    attachFocusTrap(modalDialogEl, closeModal);
  }

  const curModalSig = `${state.modal.kind}:${state.modal.botId || state.modal.groupId || ""}`;
  if (!confirmMask && tracker.lastDialogSig !== curModalSig) {
    tracker.lastDialogSig = curModalSig;
    if (state.modal.kind === "cmd") {
      host.querySelector("#m-cmd-in")?.focus();
    } else {
      const focusables = getFocusableElements(modalDialogEl);
      const firstInput = modalDialogEl?.querySelector("input:not([type=hidden]), select, textarea");
      (firstInput || focusables[0])?.focus();
    }
  }

  if (state.modal.kind === "cmd") {
    const inp = host.querySelector("#m-cmd-in");
    const resultsEl = host.querySelector("#cmd-results");

    const bindResultItems = () => {
      resultsEl?.querySelectorAll("[data-cmd-act]").forEach((b) => {
        b.addEventListener("click", async () => {
          const act = b.dataset.cmdAct;
          closeModal();
          if (act.startsWith("view:")) setView(act.slice(5));
          else if (act.startsWith("grp:")) await selectThread(act.slice(4), true, true);
          else if (act.startsWith("bot:")) await selectThread(act.slice(4), false, true);
        });
      });
    };

    const syncCmdSelectionDOM = (entries) => {
      if (!resultsEl || !entries.length) return;
      const idx = Math.max(0, Math.min(Number(state.modal.selIdx || 0), entries.length - 1));
      state.modal.selIdx = idx;
      resultsEl.querySelectorAll("[data-cmd-idx]").forEach((el) => {
        const isSel = Number(el.dataset.cmdIdx) === idx;
        el.classList.toggle("sel", isSel);
        el.setAttribute("aria-selected", isSel ? "true" : "false");
      });
      const activeBtn = resultsEl.querySelector(`#cmd-opt-${idx}`);
      if (activeBtn) {
        inp?.setAttribute("aria-activedescendant", activeBtn.id);
        activeBtn.scrollIntoView?.({ block: "nearest" });
      }
    };

    const refreshCmdResultsOnly = () => {
      const entries = getCmdEntries(state, state.modal.query || "");
      const idx = Math.max(0, Math.min(Number(state.modal.selIdx || 0), Math.max(0, entries.length - 1)));
      state.modal.selIdx = idx;
      if (resultsEl) {
        resultsEl.innerHTML = renderCmdResultsHtml(entries, idx);
        bindResultItems();
      }
      if (entries.length) {
        inp?.setAttribute("aria-activedescendant", `cmd-opt-${idx}`);
      } else {
        inp?.removeAttribute("aria-activedescendant");
      }
    };

    let isComposing = false;
    inp?.addEventListener("compositionstart", () => {
      isComposing = true;
    });
    inp?.addEventListener("compositionend", () => {
      isComposing = false;
      state.modal.query = inp.value;
      state.modal.selIdx = 0;
      refreshCmdResultsOnly();
    });
    inp?.addEventListener("input", (e) => {
      if (isComposing || e.isComposing) return;
      state.modal.query = inp.value;
      state.modal.selIdx = 0;
      refreshCmdResultsOnly();
    });
    inp?.addEventListener("keydown", async (e) => {
      if (isComposing || e.isComposing || e.keyCode === 229) return;
      const entries = getCmdEntries(state, state.modal.query || "");
      if (e.key === "ArrowDown") {
        e.preventDefault();
        if (!entries.length) return;
        state.modal.selIdx = ((state.modal.selIdx || 0) + 1) % entries.length;
        syncCmdSelectionDOM(entries);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        if (!entries.length) return;
        state.modal.selIdx = ((state.modal.selIdx || 0) - 1 + entries.length) % entries.length;
        syncCmdSelectionDOM(entries);
      } else if (e.key === "Enter") {
        e.preventDefault();
        if (!entries.length) return;
        const chosen = entries[Math.max(0, Math.min(state.modal.selIdx || 0, entries.length - 1))];
        if (!chosen) return;
        const act = chosen.act;
        closeModal();
        if (act.startsWith("view:")) setView(act.slice(5));
        else if (act.startsWith("grp:")) await selectThread(act.slice(4), true, true);
        else if (act.startsWith("bot:")) await selectThread(act.slice(4), false, true);
      }
    });
    bindResultItems();
    return;
  }

  if (state.modal.kind === "bot") {
    const syncDraft = () => {
      const d = state.modal.draft;
      d.name = host.querySelector("#m-bot-name")?.value || "";
      d.sectionId = host.querySelector("#m-bot-sec")?.value || "";
      d.drawerKind = host.querySelector("#m-bot-drawer")?.value || "none";
      d.modelId = host.querySelector("#m-bot-model")?.value || d.modelId;
      d.shareGlobalProfile = Boolean(host.querySelector("#m-bot-share-prof")?.checked);
      d.concise = Number(host.querySelector("#m-sl-concise")?.value || d.concise);
      d.blunt = Number(host.querySelector("#m-sl-blunt")?.value || d.blunt);
      d.tagline = host.querySelector("#m-bot-tag")?.value || "";
      d.capsulesText = host.querySelector("#m-bot-caps")?.value || "";
      d.systemPrompt = host.querySelector("#m-bot-prompt")?.value || "";
      d.routineEnabled = Boolean(host.querySelector("#m-rt-on")?.checked);
      d.routineTime = host.querySelector("#m-rt-time")?.value || "22:00";
      d.routinePrompt = host.querySelector("#m-rt-prompt")?.value || "";
    };

    host.querySelectorAll("[data-preset]").forEach((b) => {
      b.addEventListener("click", () => {
        syncDraft();
        const p = (state.presets || []).find((x) => x.id === b.dataset.preset);
        if (!p) return;
        Object.assign(state.modal.draft, {
          name: p.name,
          avatarId: p.avatarId || "gal_coder",
          avatarDataUrl: null,
          speciesLabel: p.speciesLabel || "潮玩新伙伴",
          color: p.color,
          tagline: p.tagline,
          drawerKind: p.drawerKind,
          modelId: p.defaultModel || state.modal.draft.modelId,
          permissionTier: p.permissionTier || "note",
          capsulesText: (p.quickCapsules || []).join("\n"),
          systemPrompt: p.systemPrompt,
        });
        renderModalHost();
      });
    });

    host.querySelectorAll("[data-av-pick]").forEach((b) => {
      b.addEventListener("click", () => {
        syncDraft();
        const g = AVATAR_GALLERY.find((x) => x.id === b.dataset.avPick);
        state.modal.draft.avatarId = b.dataset.avPick;
        state.modal.draft.avatarDataUrl = null;
        if (g) {
          state.modal.draft.speciesLabel = g.species;
          state.modal.draft.color = g.color;
        }
        renderModalHost();
      });
    });

    host.querySelector("#m-avatar-upload-btn")?.addEventListener("click", () => {
      host.querySelector("#m-avatar-file")?.click();
    });
    host.querySelector("#m-avatar-file")?.addEventListener("change", async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      syncDraft();
      try {
        state.modal.draft.avatarDataUrl = await compressUploadToJpeg(f);
        renderModalHost();
        showToast("已载入本地自定义头像");
      } catch (err) {
        showToast(`⚠️ 头像载入失败：${err?.message || "格式不受支持"}`);
      }
    });

    host.querySelector("#m-avatar-reset")?.addEventListener("click", () => {
      syncDraft();
      state.modal.draft.avatarDataUrl = null;
      renderModalHost();
    });

    host.querySelectorAll("[data-tier-pick]").forEach((b) => {
      b.addEventListener("click", () => {
        syncDraft();
        state.modal.draft.permissionTier = b.dataset.tierPick;
        renderModalHost();
      });
    });

    host.querySelector("#m-dir-add")?.addEventListener("click", () => {
      syncDraft();
      const val = host.querySelector("#m-dir-in")?.value.trim();
      if (val && !state.modal.draft.mountedDirs.includes(val)) {
        state.modal.draft.mountedDirs.push(val);
        renderModalHost();
      }
    });

    host.querySelectorAll("[data-dir-del]").forEach((b) => {
      b.addEventListener("click", () => {
        syncDraft();
        state.modal.draft.mountedDirs.splice(Number(b.dataset.dirDel), 1);
        renderModalHost();
      });
    });

    host.querySelector("#m-ss-add")?.addEventListener("click", () => {
      syncDraft();
      const title = host.querySelector("#m-ss-title")?.value.trim() || "文风参考";
      const content = host.querySelector("#m-ss-text")?.value.trim();
      if (!content) return showToast("请先粘贴样本内容");
      state.modal.draft.styleSamples.push({ id: `ss-${Date.now()}`, title, content });
      renderModalHost();
    });
    host.querySelectorAll("[data-ss-del]").forEach((b) =>
      b.addEventListener("click", () => {
        syncDraft();
        state.modal.draft.styleSamples.splice(Number(b.dataset.ssDel), 1);
        renderModalHost();
      })
    );
    host.querySelector("#m-kb-add")?.addEventListener("click", () => {
      syncDraft();
      const val = host.querySelector("#m-kb-in")?.value.trim();
      if (val && !state.modal.draft.kbDirs.includes(val)) {
        state.modal.draft.kbDirs.push(val);
        renderModalHost();
      }
    });
    host.querySelectorAll("[data-kb-del]").forEach((b) =>
      b.addEventListener("click", () => {
        syncDraft();
        state.modal.draft.kbDirs.splice(Number(b.dataset.kbDel), 1);
        renderModalHost();
      })
    );

    host.querySelector("#btn-rt-now")?.addEventListener("click", async () => {
      const bid = state.modal.botId;
      const res = await callTool(app, "app_manage_bot", { action: "run_routine_now", botId: bid }, { actionLabel: "立即试跑", showToast });
      if (!res.ok) return;
      closeModal();
      await selectThread(bid, false, true);
      showToast("⏰ 已触发立即执行例行任务！");
    });

    host.querySelector("#btn-b-save")?.addEventListener("click", async () => {
      syncDraft();
      const d = state.modal.draft;
      if (!d.name.trim()) return showToast("请输入职能名称");
      const isEdit = Boolean(state.modal.botId);
      const orig = (state.bots || []).find((x) => x.id === state.modal.botId);
      const quickCapsules = d.capsulesText
        .split(/\n+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 4);
      const routine = {
        enabled: d.routineEnabled,
        time: d.routineTime || "22:00",
        kind: orig?.routine?.kind || (d.drawerKind === "topic" ? "morning_brief" : "diary_checkin"),
        prompt: d.routinePrompt.trim(),
        label: `每日 ${d.routineTime} 例行`,
        lastRunDate: orig?.routine?.lastRunDate || null,
      };
      const payload = {
        ...d,
        styleSliders: { concise: d.concise, blunt: d.blunt },
        quickCapsules,
        routine,
      };
      const res = await callTool(
        app,
        "app_manage_bot",
        { action: isEdit ? "update" : "create", ...(isEdit ? { botId: state.modal.botId } : {}), data: payload },
        { actionLabel: "保存角色设定", showToast }
      );
      if (!res.ok) return;
      closeModal();
      await refreshBootstrap();
      renderAll();
      if (!isEdit && res.data?.bot?.id) await selectThread(res.data.bot.id, false, true);
      showToast(isEdit ? "档案设定已保存" : `已领养「${d.name}」`);
    });

    for (const [id, act, msg] of [
      ["#btn-b-pin", "toggle_pin", "已更新置顶"],
      ["#btn-b-arch", "toggle_archive", "已更新归档状态"],
    ]) {
      host.querySelector(id)?.addEventListener("click", async () => {
        const bid = state.modal.botId;
        const res = await callTool(app, "app_manage_bot", { action: act, botId: bid }, { actionLabel: "更新角色状态", showToast });
        if (!res.ok) return;
        closeModal();
        await refreshBootstrap();
        renderAll();
        showToast(msg);
      });
    }

    host.querySelector("#btn-b-del")?.addEventListener("click", () => {
      const bid = state.modal.botId;
      const targetBot = (state.bots || []).find((x) => x.id === bid);
      openConfirmDialog(state, renderModalHost, {
        title: "删除伙伴",
        message: `确定要永久删除伙伴「${targetBot?.name || bid}」及其全部对话历史吗？此操作不可撤销。`,
        confirmLabel: "确认删除",
        danger: true,
        onConfirm: async () => {
          const res = await callTool(app, "app_manage_bot", { action: "delete", botId: bid }, { actionLabel: "删除角色", showToast });
          if (!res.ok) return;
          state.modal = null;
          await refreshBootstrap();
          setView("today");
          showToast("已删除角色");
        },
      });
    });
  }

  if (state.modal.kind === "group") {
    host.querySelector("#btn-g-save")?.addEventListener("click", async () => {
      const memberIds = [...host.querySelectorAll(".m-g-mem:checked")].map((x) => x.value);
      const name = host.querySelector("#m-g-name")?.value.trim() || "";
      if (!name || !memberIds.length) return showToast("请填写群名并至少勾选1名成员");
      const data = {
        name,
        mode: host.querySelector("#m-g-mode")?.value || "discuss",
        description: host.querySelector("#m-g-desc")?.value.trim() || "",
        memberIds,
      };
      const isEdit = Boolean(state.modal.groupId);
      const res = await callTool(
        app,
        "app_manage_group",
        { action: isEdit ? "update" : "create", ...(isEdit ? { groupId: state.modal.groupId } : {}), data },
        { actionLabel: "保存群聊", showToast }
      );
      if (!res.ok) return;
      closeModal();
      await refreshBootstrap();
      renderAll();
      if (!isEdit && res.data?.group?.id) await selectThread(res.data.group.id, true, true);
      showToast("群聊已保存");
    });

    host.querySelector("#btn-g-del")?.addEventListener("click", () => {
      const gid = state.modal.groupId;
      const grp = (state.groups || []).find((g) => g.id === gid);
      openConfirmDialog(state, renderModalHost, {
        title: "解散群聊",
        message: `确定要永久解散群聊「${grp?.name || gid}」并清除其聊天记录吗？此操作不可撤销。`,
        confirmLabel: "确认解散",
        danger: true,
        onConfirm: async () => {
          const res = await callTool(app, "app_manage_group", { action: "delete", groupId: gid }, { actionLabel: "解散群聊", showToast });
          if (!res.ok) return;
          state.modal = null;
          await refreshBootstrap();
          setView("today");
          showToast("已解散群聊");
        },
      });
    });
  }

  if (state.modal.kind === "forward") {
    host.querySelectorAll("[data-fwd-target]").forEach((b) => {
      b.addEventListener("click", async () => {
        const note = host.querySelector("#m-fwd-note")?.value.trim();
        const tid = b.dataset.fwdTarget;
        const isG = b.dataset.isg === "1";
        const full = note ? `${note}\n\n---\n转发内容：\n${state.modal.text}` : state.modal.text;
        const res = await callTool(
          app,
          "app_msg_action",
          { action: "forward", targetId: tid, targetIsGroup: isG, text: full },
          { actionLabel: "转发消息", showToast }
        );
        if (!res.ok) return;
        closeModal();
        await selectThread(tid, isG, true);
        showToast("已转发并开始处理！");
      });
    });
  }

  if (state.modal.kind === "section") {
    host.querySelector("#btn-sec-save")?.addEventListener("click", async () => {
      const name = host.querySelector("#m-sec-name")?.value.trim();
      const secIcon = host.querySelector("#m-sec-icon")?.value.trim() || "📂";
      if (!name) return showToast("请输入板块名称");
      const res = await callTool(app, "app_manage_section", { action: "create", data: { name, icon: secIcon } }, { actionLabel: "创建板块", showToast });
      if (!res.ok) return;
      closeModal();
      await refreshBootstrap();
      renderAll();
      showToast(`已创建板块「${name}」`);
    });
  }

  if (state.modal.kind === "health") {
    host.querySelectorAll("[data-restore-bak]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const backupName = btn.dataset.restoreBak;
        if (!backupName) return;
        openConfirmDialog(state, renderModalHost, {
          title: "确认从备份恢复",
          message: `将使用备份文件「${backupName}」覆盖当前状态文件并解除只读恢复模式，是否确定继续？`,
          confirmLabel: "确认恢复",
          danger: true,
          onConfirm: async () => {
            const res = await callTool(app, "app_health", { action: "restore_backup", backupName }, { actionLabel: "恢复备份", showToast });
            if (!res.ok) return;
            state.modal = null;
            await refreshBootstrap();
            renderAll();
            showToast(`✅ 已从 ${backupName} 恢复并解除只读保护`);
          },
        });
      });
    });
    host.querySelector("#m-hl-refresh")?.addEventListener("click", async () => {
      state.modal.loading = true;
      state.modal.error = "";
      renderModalHost();
      const res = await callTool(app, "app_health", { action: "check", forceRefresh: true }, { silent: true });
      if (!state.modal || state.modal.kind !== "health") return;
      state.modal.loading = false;
      if (!res.ok) {
        state.modal.error = res.error;
        showToast(`⚠️ 体检刷新失败：${res.error}`);
      } else {
        state.health = res.data?.health || state.health;
        state.recoveryMode = Boolean(state.health?.recoveryMode);
        state.recoveryInfo = state.health?.recoveryInfo || null;
        showToast("✓ 体检与配额已更新");
      }
      renderModalHost();
    });
    host.querySelector("#m-hl-missed")?.addEventListener("click", async () => {
      const res = await callTool(app, "app_health", { action: "run_missed_routines" }, { actionLabel: "补跑例行任务", showToast });
      if (!res.ok) return;
      closeModal();
      await refreshBootstrap();
      renderAll();
      showToast(`⏰ 已后台补跑：${(res.data?.started || []).join("、")}`);
    });
  }
}
