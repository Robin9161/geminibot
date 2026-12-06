import { escapeHtml } from "./drawer.js";
import { bindRemoteImageButtons, renderMd } from "./ui/markdown.js";

function renderTokenDiffHtml(oldText, newText) {
  const tokenize = (s) => {
    const raw = String(s || "");
    const tokens = raw.length > 1800
      ? raw.split(/(\n+)/) // line-level for very long drafts to keep UI sub-5ms
      : raw.match(/[\u4e00-\u9fa5]|[A-Za-z0-9_]+|\s+|[^\s]/g) || [];
    return tokens;
  };
  const a = tokenize(oldText).slice(0, 420);
  const b = tokenize(newText).slice(0, 420);
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const chunks = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      chunks.push({ type: "eq", text: a[i] });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      chunks.push({ type: "del", text: a[i++] });
    } else {
      chunks.push({ type: "ins", text: b[j++] });
    }
  }
  while (i < n) chunks.push({ type: "del", text: a[i++] });
  while (j < m) chunks.push({ type: "ins", text: b[j++] });

  const merged = [];
  for (const c of chunks) {
    const prev = merged[merged.length - 1];
    if (prev && prev.type === c.type) prev.text += c.text;
    else merged.push({ ...c });
  }
  return merged
    .map((c) => {
      const esc = escapeHtml(c.text);
      if (c.type === "del") return `<del class="gb-diff-del">${esc}</del>`;
      if (c.type === "ins") return `<ins class="gb-diff-ins">${esc}</ins>`;
      return esc;
    })
    .join("");
}

function formatForPlatform(content, fmt) {
  const s = String(content || "").trim();
  if (fmt === "teleprompter") {
    return s
      .replace(/^#+\s*/gm, "")
      .replace(/\*\*([^*]+)\*\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/^[-*]\s+/gm, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }
  if (fmt === "xhs") {
    return s
      .replace(/^###?\s+(.+)$/gm, "✨ $1")
      .replace(/^[-*]\s+/gm, "▫️ ")
      .replace(/\*\*([^*]+)\*\*/g, "「$1」")
      .trim();
  }
  if (fmt === "zhihu") {
    return s.replace(/\n{3,}/g, "\n\n").trim();
  }
  return s;
}

export function renderCanvasPane(state) {
  const doc = state.activeCanvasDoc;
  if (!doc) return "";
  const vers = doc.versions || [];
  const allDocs = state.canvasDocs || [doc];
  const sel = state.canvasSelection || { start: 0, end: 0, text: "" };
  const diff = state.canvasDiff;
  const preview = Boolean(state.canvasPreview);

  return `
    <div class="gb-canvas-pane" id="gb-canvas-pane">
      <div class="gb-canvas-head">
        <input id="cvs-title" class="gb-input" style="font-weight:700;font-size:13.5px;flex:1;min-width:120px;" value="${escapeHtml(doc.title)}" />
        <div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap;">
          <button id="cvs-tog-mode" class="gb-mini-btn">${preview ? "✍️ 编辑" : "📖 预览"}</button>
          <button id="cvs-save" class="gb-mini-btn" style="color:var(--accent);">💾 存版本</button>
          <button id="cvs-to-art" class="gb-mini-btn">⭐ 入成品库</button>
          <button id="cvs-close" class="gb-mini-btn">✕</button>
        </div>
      </div>

      <div class="gb-canvas-sub">
        <div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap;">
          ${
            allDocs.length > 1
              ? `<select id="cvs-doc-sel" class="gb-mini-btn" style="max-width:130px;" title="切换近期草稿">
                  ${allDocs.map((d) => `<option value="${escapeHtml(d.id)}" ${d.id === doc.id ? "selected" : ""}>📄 ${escapeHtml(d.title)}</option>`).join("")}
                </select>`
              : ""
          }
          <select id="cvs-ver-sel" class="gb-mini-btn" style="max-width:165px;">
            ${vers.map((v, i) => `<option value="${escapeHtml(v.id)}">v${vers.length - i} · ${escapeHtml(v.label)} (${escapeHtml(v.timeLabel?.slice(5) || "")})</option>`).join("")}
          </select>
          ${vers.length > 1 ? `<button id="cvs-ver-restore" class="gb-mini-btn">回滚</button>` : ""}
        </div>
        <div style="display:flex;gap:4px;align-items:center;">
          <select id="cvs-fmt-sel" class="gb-mini-btn">
            <option value="md">复制 Markdown</option>
            <option value="zhihu">专栏 / 长文排版</option>
            <option value="xhs">小红书笔记</option>
            <option value="teleprompter">提词器纯文本</option>
          </select>
          <button id="cvs-copy-fmt" class="gb-mini-btn">📋 复制</button>
        </div>
      </div>

      <div class="gb-canvas-body">
        ${
          preview
            ? `<div class="gb-bubble" style="max-width:none;height:100%;overflow-y:auto;">${renderMd(doc.content || "")}</div>`
            : `<textarea id="cvs-editor" class="gb-canvas-editor" placeholder="在这里直接编辑，或在上方鼠标划选一段文字再点击下方局部重写…">${escapeHtml(doc.content || "")}</textarea>`
        }
      </div>

      ${
        diff
          ? `<div class="gb-diff-box">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
                <strong style="font-size:12px;color:var(--accent);">✨ AI 逐词红绿对照 Diff（确认后写入画布）</strong>
                <div style="display:flex;gap:5px;">
                  <button id="cvs-diff-cancel" class="gb-mini-btn">放弃</button>
                  <button id="cvs-diff-apply" class="gb-mini-btn" style="color:#10B981;font-weight:700;">✅ 替换确认</button>
                </div>
              </div>
              <div class="gb-diff-rich">${renderTokenDiffHtml(diff.oldText, diff.newText)}</div>
            </div>`
          : ""
      }

      <div class="gb-canvas-rw">
        <div style="display:flex;justify-content:space-between;align-items:center;font-size:11px;color:var(--fg-2);">
          <span>${sel.text ? `🎯 已划选 ${sel.text.length} 字（仅局部重写该段）` : "💡 鼠标划选任意段落可局部改写；未划选则润色全篇"}</span>
          <span>${(doc.content || "").length} 字</span>
        </div>
        <div style="display:flex;gap:5px;flex-wrap:wrap;">
          <button class="gb-mini-btn" data-cvs-preset="改写得更犀利直接、少废话，直击核心冲突">✨ 更犀利</button>
          <button class="gb-mini-btn" data-cvs-preset="保留结论，但补充1个更有画面感的具体细节或案例">📖 加案例</button>
          <button class="gb-mini-btn" data-cvs-preset="改写成自然流畅、像朋友聊天的口语提词器风格">🗣️ 改口语</button>
          <button class="gb-mini-btn" data-cvs-preset="精简压缩约30%篇幅，只留最有力量的话">✂️ 精简30%</button>
        </div>
        <div style="display:flex;gap:6px;">
          <input id="cvs-rw-in" class="gb-input" style="padding:5px 9px;font-size:12px;" placeholder="输入自定义改写指令（如：把开头第一句改成反问句）…" />
          <button id="cvs-rw-go" class="gb-btn gb-btn-primary" ${state.canvasRewriting ? "disabled" : ""} style="flex-shrink:0;">
            ${state.canvasRewriting ? "⏳ 改写中…" : "⚡ AI 重写"}
          </button>
        </div>
      </div>
    </div>
  `;
}

export function bindCanvasPane({ app, state, renderMain, refreshBootstrap, showToast }) {
  const pane = document.getElementById("gb-canvas-pane");
  if (!pane || !state.activeCanvasDoc) return;
  const doc = state.activeCanvasDoc;

  const ed = pane.querySelector("#cvs-editor");
  const syncSelection = () => {
    if (!ed) return;
    doc.content = ed.value;
    const s = ed.selectionStart || 0;
    const e = ed.selectionEnd || 0;
    state.canvasSelection = {
      start: s,
      end: e,
      text: e > s ? ed.value.slice(s, e) : "",
    };
  };
  ed?.addEventListener("input", () => { doc.content = ed.value; });
  ed?.addEventListener("mouseup", () => { syncSelection(); });
  ed?.addEventListener("keyup", () => { syncSelection(); });

  pane.querySelector("#cvs-close")?.addEventListener("click", () => {
    state.activeCanvasDoc = null;
    state.canvasDiff = null;
    renderMain();
  });
  pane.querySelector("#cvs-tog-mode")?.addEventListener("click", () => {
    state.canvasPreview = !state.canvasPreview;
    renderMain();
  });
  pane.querySelector("#cvs-doc-sel")?.addEventListener("change", async (e) => {
    const res = await app.callServerTool({ name: "app_canvas", arguments: { action: "open", docId: e.target.value } });
    if (res.structuredContent?.doc) {
      state.activeCanvasDoc = res.structuredContent.doc;
      state.canvasDiff = null;
      renderMain();
    }
  });

  pane.querySelector("#cvs-save")?.addEventListener("click", async () => {
    const title = pane.querySelector("#cvs-title")?.value.trim() || doc.title;
    const content = ed ? ed.value : doc.content;
    const res = await app.callServerTool({
      name: "app_canvas",
      arguments: { action: "save", docId: doc.id, title, content, label: "手动保存快照" },
    });
    state.activeCanvasDoc = res.structuredContent?.doc || doc;
    renderMain();
    showToast("💾 已保存新版本快照");
  });

  pane.querySelector("#cvs-ver-restore")?.addEventListener("click", async () => {
    const vid = pane.querySelector("#cvs-ver-sel")?.value;
    if (!vid) return;
    const res = await app.callServerTool({
      name: "app_canvas",
      arguments: { action: "restore", docId: doc.id, versionId: vid },
    });
    state.activeCanvasDoc = res.structuredContent?.doc || doc;
    state.canvasDiff = null;
    renderMain();
    showToast("🕰️ 已回滚到选定版本");
  });

  pane.querySelector("#cvs-copy-fmt")?.addEventListener("click", async () => {
    const fmt = pane.querySelector("#cvs-fmt-sel")?.value || "md";
    const formatted = formatForPlatform(ed ? ed.value : doc.content, fmt);
    await navigator.clipboard?.writeText(formatted);
    showToast("📋 已按目标平台排版复制到剪贴板");
  });

  pane.querySelector("#cvs-to-art")?.addEventListener("click", async () => {
    const title = pane.querySelector("#cvs-title")?.value.trim() || doc.title;
    const content = ed ? ed.value : doc.content;
    await app.callServerTool({
      name: "app_drawer",
      arguments: {
        action: "artifact_add",
        data: { title, category: "画布定稿", content, sourceRoleName: doc.sourceRoleName || "协同画布" },
      },
    });
    state.drawerIndex = null;
    await refreshBootstrap();
    showToast("⭐ 已定稿存入「成品库」！");
  });

  const runRewrite = async (instruction) => {
    syncSelection();
    const sel = state.canvasSelection || { start: 0, end: 0, text: "" };
    state.canvasRewriting = true;
    renderMain();
    try {
      const res = await app.callServerTool({
        name: "app_canvas",
        arguments: {
          action: "rewrite",
          title: doc.title,
          content: doc.content,
          selectedText: sel.text,
          instruction,
        },
      });
      const newText = res.structuredContent?.rewrittenText || "";
      if (newText) {
        state.canvasDiff = {
          isPartial: Boolean(sel.text),
          start: sel.start,
          end: sel.end,
          oldText: sel.text || doc.content,
          newText,
          instruction,
        };
      }
    } finally {
      state.canvasRewriting = false;
      renderMain();
    }
  };

  pane.querySelectorAll("[data-cvs-preset]").forEach((b) =>
    b.addEventListener("click", () => runRewrite(b.dataset.cvsPreset))
  );
  pane.querySelector("#cvs-rw-go")?.addEventListener("click", () => {
    const ins = pane.querySelector("#cvs-rw-in")?.value.trim();
    if (!ins) return showToast("请先输入或点击快捷改写指令");
    runRewrite(ins);
  });

  pane.querySelector("#cvs-diff-cancel")?.addEventListener("click", () => {
    state.canvasDiff = null;
    renderMain();
  });
  pane.querySelector("#cvs-diff-apply")?.addEventListener("click", async () => {
    const df = state.canvasDiff;
    if (!df) return;
    const nextContent = df.isPartial
      ? doc.content.slice(0, df.start) + df.newText + doc.content.slice(df.end)
      : df.newText;
    const res = await app.callServerTool({
      name: "app_canvas",
      arguments: {
        action: "save",
        docId: doc.id,
        title: doc.title,
        content: nextContent,
        label: `AI重写: ${df.instruction.slice(0, 14)}`,
      },
    });
    state.activeCanvasDoc = res.structuredContent?.doc || doc;
    state.canvasDiff = null;
    state.canvasSelection = { start: 0, end: 0, text: "" };
    renderMain();
    showToast("✅ 已替换并保存新版本");
  });
  bindRemoteImageButtons(pane);
}
