import { icon } from "./icons.js";
import { callTool, refreshDrawerIndex } from "./ui/api.js";
import {
  openConfirmDialog,
  renderViewFeedback,
  showToast as defaultShowToast,
  withButtonBusy,
} from "./ui/common.js";
import { bindRemoteImageButtons, escapeHtml, renderMdCached } from "./ui/markdown.js";

const DIFF_DP_CELL_LIMIT = 250_000;
const DIFF_CHUNK_LINES = 400;

function runLineLcsChunk(a, b) {
  const n = a.length;
  const m = b.length;
  if (!n && !m) return [];
  if (!n) return b.map((line) => ({ type: "ins", line }));
  if (!m) return a.map((line) => ({ type: "del", line }));

  const stride = m + 1;
  const dp = new Uint32Array((n + 1) * stride);
  for (let i = n - 1; i >= 0; i--) {
    const row = i * stride;
    const nextRow = (i + 1) * stride;
    for (let j = m - 1; j >= 0; j--) {
      if (a[i] === b[j]) {
        dp[row + j] = dp[nextRow + j + 1] + 1;
      } else {
        const down = dp[nextRow + j];
        const right = dp[row + j + 1];
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: "eq", line: a[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
      out.push({ type: "del", line: a[i++] });
    } else {
      out.push({ type: "ins", line: b[j++] });
    }
  }
  while (i < n) out.push({ type: "del", line: a[i++] });
  while (j < m) out.push({ type: "ins", line: b[j++] });
  return out;
}

/**
 * 全文按行 Diff：
 * 1) 裁剪共同前缀行与共同后缀行；
 * 2) 仅对中间差异块执行行级 LCS；
 * 3) 对超大文本分块对比，绝不静默截断 420 token 之外的末尾修改。
 */
export function computeLineDiff(oldText, newText) {
  const a = String(oldText ?? "").split("\n");
  const b = String(newText ?? "").split("\n");

  let prefixLen = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefixLen < minLen && a[prefixLen] === b[prefixLen]) {
    prefixLen++;
  }

  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    a[a.length - 1 - suffixLen] === b[b.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  const midA = a.slice(prefixLen, a.length - suffixLen);
  const midB = b.slice(prefixLen, b.length - suffixLen);

  const ops = [];
  for (let i = 0; i < prefixLen; i++) {
    ops.push({ type: "eq", line: a[i] });
  }

  if (midA.length * midB.length <= DIFF_DP_CELL_LIMIT) {
    ops.push(...runLineLcsChunk(midA, midB));
  } else {
    const maxMid = Math.max(midA.length, midB.length);
    for (let offset = 0; offset < maxMid; offset += DIFF_CHUNK_LINES) {
      const ca = midA.slice(offset, offset + DIFF_CHUNK_LINES);
      const cb = midB.slice(offset, offset + DIFF_CHUNK_LINES);
      ops.push(...runLineLcsChunk(ca, cb));
    }
  }

  for (let i = a.length - suffixLen; i < a.length; i++) {
    ops.push({ type: "eq", line: a[i] });
  }
  return ops;
}

export function renderLineDiffHtml(oldText, newText) {
  const ops = computeLineDiff(oldText, newText);
  const grouped = [];
  for (const op of ops) {
    const prev = grouped[grouped.length - 1];
    if (prev && prev.type === op.type) {
      prev.lines.push(op.line);
    } else {
      grouped.push({ type: op.type, lines: [op.line] });
    }
  }
  return grouped
    .map((g, idx) => {
      const text = g.lines.join("\n") + (idx < grouped.length - 1 ? "\n" : "");
      const esc = escapeHtml(text);
      if (g.type === "del") return `<del class="gb-diff-del">${esc}</del>`;
      if (g.type === "ins") return `<ins class="gb-diff-ins">${esc}</ins>`;
      return esc;
    })
    .join("");
}

/**
 * 局部改写锚点校验与重定位：
 * 1) 优先校验原偏移切片 doc.content.slice(start, end) === oldText；
 * 2) 若偏移发生错位，则在最新正文中检索 oldText，唯一匹配（或上下文唯一定位）时自动重锚点；
 * 3) 若找不到或存在多处歧义匹配，则返回 ok: false 拒绝覆写。
 */
export function resolvePartialAnchor(content, diff) {
  const text = String(content ?? "");
  const oldText = String(diff?.oldText ?? "");
  const start = Number(diff?.start ?? 0);
  const end = Number(diff?.end ?? 0);

  if (!oldText) {
    return { ok: false, reason: "缺少原文选区快照" };
  }
  if (start >= 0 && end >= start && text.slice(start, end) === oldText) {
    return { ok: true, start, end, reanchored: false };
  }

  const matches = [];
  let pos = 0;
  while (pos <= text.length) {
    const found = text.indexOf(oldText, pos);
    if (found === -1) break;
    matches.push(found);
    pos = found + Math.max(1, oldText.length);
  }

  if (matches.length === 1) {
    const idx = matches[0];
    return { ok: true, start: idx, end: idx + oldText.length, reanchored: true };
  }

  if (matches.length > 1) {
    const ctxBefore = String(diff?.ctxBefore || "");
    const ctxAfter = String(diff?.ctxAfter || "");
    const ctxMatches = matches.filter((idx) => {
      const beforeOk = !ctxBefore || text.slice(Math.max(0, idx - ctxBefore.length), idx) === ctxBefore;
      const afterOk = !ctxAfter || text.slice(idx + oldText.length, idx + oldText.length + ctxAfter.length) === ctxAfter;
      return beforeOk && afterOk;
    });
    if (ctxMatches.length === 1) {
      const idx = ctxMatches[0];
      return { ok: true, start: idx, end: idx + oldText.length, reanchored: true };
    }
    return { ok: false, reason: "最新正文中存在多处相同选区片段，无法自动确定替换位置" };
  }

  return { ok: false, reason: "选区原文已被修改，未找到匹配片段" };
}

export function initCanvasBaseline(doc) {
  if (!doc || typeof doc !== "object") return doc;
  doc.lastSavedTitle = doc.title ?? "";
  doc.lastSavedContent = doc.content ?? "";
  return doc;
}

export function isCanvasDirty(state) {
  const doc = state?.activeCanvasDoc;
  if (!doc) return false;
  if (state.canvasDiff) return true;
  if (doc.lastSavedContent !== undefined && doc.content !== doc.lastSavedContent) return true;
  if (doc.lastSavedTitle !== undefined && doc.title !== doc.lastSavedTitle) return true;
  return false;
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
  if (state.canvasLoading && !state.activeCanvasDoc) {
    return `<div class="gb-canvas-pane" id="gb-canvas-pane">
      <div class="gb-canvas-head">
        <strong style="font-size:13px;">协同画布</strong>
        <button type="button" id="cvs-err-close" class="gb-mini-btn" aria-label="关闭画布">✕ 关闭</button>
      </div>
      <div class="gb-canvas-body">${renderViewFeedback({
        loading: true,
        loadingText: "正在打开协同画布…",
      })}</div>
    </div>`;
  }
  if (state.canvasError && !state.activeCanvasDoc) {
    return `<div class="gb-canvas-pane" id="gb-canvas-pane">
      <div class="gb-canvas-head">
        <strong style="font-size:13px;">协同画布</strong>
        <button type="button" id="cvs-err-close" class="gb-mini-btn" aria-label="关闭画布">✕ 关闭</button>
      </div>
      <div class="gb-canvas-body">${renderViewFeedback({
        error: state.canvasError,
        errorTitle: "画布加载失败",
        retryId: "cvs-err-retry",
      })}</div>
    </div>`;
  }
  const doc = state.activeCanvasDoc;
  if (!doc) return "";
  if (doc.lastSavedContent === undefined && doc.lastSavedTitle === undefined) {
    initCanvasBaseline(doc);
  }
  const vers = doc.versions || [];
  const allDocs = state.canvasDocs || [doc];
  const sel = state.canvasSelection || { start: 0, end: 0, text: "" };
  const diff = state.canvasDiff;
  const preview = Boolean(state.canvasPreview);
  const rewriting = Boolean(state.canvasRewriting);
  const dirty = isCanvasDirty(state);

  return `
    <div class="gb-canvas-pane" id="gb-canvas-pane">
      <div class="gb-canvas-head" style="flex-wrap:wrap;">
        <input id="cvs-title" class="gb-input" style="font-weight:700;font-size:13.5px;flex:1;min-width:110px;" value="${escapeHtml(doc.title)}" ${rewriting ? "disabled" : ""} aria-label="画布文档标题" />
        <span id="cvs-dirty-badge" class="gb-badge-sm" style="display:${dirty ? "inline-flex" : "none"};color:#F59E0B;border-color:rgba(245,158,11,0.45);">未保存</span>
        ${state.canvasLoading ? `<span class="gb-inline-loading-bar" role="status"><span class="gb-spinner" aria-hidden="true"></span><span>切换草稿中…</span></span>` : ""}
        <div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap;">
          <button type="button" id="cvs-tog-mode" class="gb-mini-btn">${preview ? "✍️ 编辑" : "📖 预览"}</button>
          <button type="button" id="cvs-save" class="gb-mini-btn" style="color:var(--accent);" ${rewriting ? "disabled" : ""}>💾 存版本</button>
          <button type="button" id="cvs-to-art" class="gb-mini-btn">⭐ 入成品库</button>
          <button type="button" id="cvs-close" class="gb-mini-btn" aria-label="关闭画布">✕</button>
        </div>
      </div>

      ${
        state.canvasError
          ? `<div style="padding:7px 12px;background:rgba(239,68,68,0.1);border-bottom:1px solid rgba(239,68,68,0.35);font-size:11.5px;color:#FCA5A5;display:flex;justify-content:space-between;align-items:center;gap:8px;" role="alert">
              <span>⚠️ ${escapeHtml(state.canvasError)}</span>
              <button type="button" id="cvs-err-dismiss" class="gb-mini-btn">知道了</button>
            </div>`
          : ""
      }

      <div class="gb-canvas-sub">
        <div style="display:flex;gap:5px;align-items:center;flex-wrap:wrap;min-width:0;">
          ${
            allDocs.length > 1
              ? `<select id="cvs-doc-sel" class="gb-mini-btn" style="max-width:100%;" title="切换近期草稿" aria-label="切换画布草稿">
                  ${allDocs.map((d) => `<option value="${escapeHtml(d.id)}" ${d.id === doc.id ? "selected" : ""}>📄 ${escapeHtml(d.id === doc.id ? doc.title : d.title)}</option>`).join("")}
                </select>`
              : ""
          }
          <select id="cvs-ver-sel" class="gb-mini-btn" style="max-width:100%;" aria-label="选择历史版本">
            ${vers.map((v, i) => `<option value="${escapeHtml(v.id)}">v${vers.length - i} · ${escapeHtml(v.label)} (${escapeHtml(v.timeLabel?.slice(5) || "")})</option>`).join("")}
          </select>
          ${vers.length > 1 ? `<button type="button" id="cvs-ver-restore" class="gb-mini-btn">回滚</button>` : ""}
        </div>
        <div style="display:flex;gap:4px;align-items:center;flex-wrap:wrap;">
          <select id="cvs-fmt-sel" class="gb-mini-btn" aria-label="选择复制格式">
            <option value="md">复制 Markdown</option>
            <option value="zhihu">专栏 / 长文排版</option>
            <option value="xhs">小红书笔记</option>
            <option value="teleprompter">提词器纯文本</option>
          </select>
          <button type="button" id="cvs-copy-fmt" class="gb-mini-btn">📋 复制</button>
        </div>
      </div>

      <div class="gb-canvas-body">
        ${
          preview
            ? `<div class="gb-bubble" style="max-width:none;height:100%;overflow-y:auto;">${renderMdCached(`canvas:${doc.id}`, doc.content || "", globalThis.window, { loadedRemoteUrls: state.loadedRemoteImages })}</div>`
            : `<textarea id="cvs-editor" class="gb-canvas-editor" ${rewriting ? "readonly" : ""} aria-label="画布正文编辑器" placeholder="在这里直接编辑，或在上方鼠标划选一段文字再点击下方局部重写…">${escapeHtml(doc.content || "")}</textarea>`
        }
      </div>

      ${
        diff
          ? `<div class="gb-diff-box">
              <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;flex-wrap:wrap;gap:6px;">
                <strong style="font-size:12px;color:var(--accent);">✨ AI 按行红绿对照 Diff（确认后写入画布）</strong>
                <div style="display:flex;gap:5px;">
                  <button type="button" id="cvs-diff-cancel" class="gb-mini-btn">放弃</button>
                  <button type="button" id="cvs-diff-apply" class="gb-mini-btn" style="color:#10B981;font-weight:700;">✅ 替换确认</button>
                </div>
              </div>
              <div class="gb-diff-rich">${renderLineDiffHtml(diff.oldText, diff.newText)}</div>
            </div>`
          : ""
      }

      <div class="gb-canvas-rw">
        <div style="display:flex;justify-content:space-between;align-items:center;font-size:11px;color:var(--fg-2);gap:6px;flex-wrap:wrap;">
          <span>${sel.text ? `🎯 已划选 ${sel.text.length} 字（仅局部重写该段）` : "💡 鼠标划选任意段落可局部改写；未划选则润色全篇"}</span>
          <span id="cvs-char-count">${(doc.content || "").length} 字</span>
        </div>
        <div style="display:flex;gap:5px;flex-wrap:wrap;">
          <button type="button" class="gb-mini-btn" data-cvs-preset="改写得更犀利直接、少废话，直击核心冲突" ${rewriting ? "disabled" : ""}>✨ 更犀利</button>
          <button type="button" class="gb-mini-btn" data-cvs-preset="保留结论，但补充1个更有画面感的具体细节或案例" ${rewriting ? "disabled" : ""}>📖 加案例</button>
          <button type="button" class="gb-mini-btn" data-cvs-preset="改写成自然流畅、像朋友聊天的口语提词器风格" ${rewriting ? "disabled" : ""}>🗣️ 改口语</button>
          <button type="button" class="gb-mini-btn" data-cvs-preset="精简压缩约30%篇幅，只留最有力量的话" ${rewriting ? "disabled" : ""}>✂️ 精简30%</button>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <input id="cvs-rw-in" class="gb-input" style="flex:1;min-width:140px;padding:5px 9px;font-size:12px;" placeholder="输入自定义改写指令（如：把开头第一句改成反问句）…" ${rewriting ? "disabled" : ""} />
          <button type="button" id="cvs-rw-go" class="gb-btn gb-btn-primary" ${rewriting ? "disabled" : ""} style="flex-shrink:0;">
            ${rewriting ? "⏳ 改写中…" : "⚡ AI 重写"}
          </button>
        </div>
      </div>
    </div>
  `;
}

export function bindCanvasPane({
  app,
  state,
  renderMain,
  renderModalHost = null,
  openConfirm = null,
  refreshBootstrap,
  onRetryOpen = null,
  showToast = defaultShowToast,
}) {
  const pane = document.getElementById("gb-canvas-pane");
  if (!pane) return;

  const confirmAction = (opts) => {
    if (typeof openConfirm === "function") return openConfirm(opts);
    return openConfirmDialog(state, renderModalHost, opts);
  };

  pane.querySelector("#cvs-err-dismiss")?.addEventListener("click", () => {
    state.canvasError = "";
    renderMain();
  });
  pane.querySelector("#cvs-err-retry")?.addEventListener("click", () => {
    if (typeof onRetryOpen === "function") {
      void onRetryOpen(state.lastCanvasOpenOpts || {});
    }
  });
  pane.querySelector("#cvs-err-close")?.addEventListener("click", () => {
    state.canvasOpenSeq = (state.canvasOpenSeq || 0) + 1;
    state.canvasLoading = false;
    state.canvasError = "";
    renderMain();
  });

  if (!state.activeCanvasDoc) return;
  const doc = state.activeCanvasDoc;

  const ed = pane.querySelector("#cvs-editor");
  const titleIn = pane.querySelector("#cvs-title");
  const dirtyBadge = pane.querySelector("#cvs-dirty-badge");
  const charCountEl = pane.querySelector("#cvs-char-count");

  const updateDirtyIndicators = () => {
    if (dirtyBadge) dirtyBadge.style.display = isCanvasDirty(state) ? "inline-flex" : "none";
    if (charCountEl) charCountEl.textContent = `${(doc.content || "").length} 字`;
  };

  titleIn?.addEventListener("input", () => {
    doc.title = titleIn.value;
    const matchInList = (state.canvasDocs || []).find((d) => d.id === doc.id);
    if (matchInList) matchInList.title = doc.title;
    updateDirtyIndicators();
  });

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
    updateDirtyIndicators();
  };

  ed?.addEventListener("input", () => {
    doc.content = ed.value;
    updateDirtyIndicators();
  });
  ed?.addEventListener("mouseup", syncSelection);
  ed?.addEventListener("keyup", syncSelection);

  const performClose = () => {
    state.activeCanvasDoc = null;
    state.canvasDiff = null;
    state.canvasError = "";
    renderMain();
  };

  pane.querySelector("#cvs-close")?.addEventListener("click", () => {
    if (isCanvasDirty(state)) {
      confirmAction({
        title: "关闭画布",
        message: "当前画布还有未保存的编辑或待确认 Diff，直接关闭将丢失未保存改动，确定关闭吗？",
        confirmLabel: "丢弃并关闭",
        danger: true,
        onConfirm: performClose,
      });
      return;
    }
    performClose();
  });

  pane.querySelector("#cvs-tog-mode")?.addEventListener("click", () => {
    if (titleIn) doc.title = titleIn.value;
    if (ed) doc.content = ed.value;
    state.canvasPreview = !state.canvasPreview;
    renderMain();
  });

  const switchCanvasDoc = async (targetDocId) => {
    state.canvasLoading = true;
    state.canvasError = "";
    renderMain();
    const res = await callTool(
      app,
      "app_canvas",
      { action: "open", docId: targetDocId },
      { actionLabel: "切换草稿", showToast }
    );
    state.canvasLoading = false;
    if (!res.ok) {
      state.canvasError = res.error;
      renderMain();
      return;
    }
    if (res.data?.doc) {
      state.activeCanvasDoc = initCanvasBaseline(res.data.doc);
      if (Array.isArray(res.data.docs)) state.canvasDocs = res.data.docs;
      state.canvasDiff = null;
      state.canvasSelection = { start: 0, end: 0, text: "" };
      renderMain();
    }
  };

  pane.querySelector("#cvs-doc-sel")?.addEventListener("change", (e) => {
    const nextId = e.target.value;
    if (!nextId || nextId === doc.id) return;
    if (isCanvasDirty(state)) {
      confirmAction({
        title: "切换画布文档",
        message: "当前文档有未保存的编辑或待确认 Diff，切换文档将丢弃未保存内容，确定切换吗？",
        confirmLabel: "确认切换",
        danger: true,
        onConfirm: () => switchCanvasDoc(nextId),
        onCancel: () => {
          e.target.value = doc.id;
        },
      });
      return;
    }
    void switchCanvasDoc(nextId);
  });

  pane.querySelector("#cvs-save")?.addEventListener("click", (ev) => {
    void withButtonBusy(ev.currentTarget, "保存中…", async () => {
      const title = (titleIn ? titleIn.value : doc.title).trim() || doc.lastSavedTitle || "未命名草稿";
      const content = ed ? ed.value : doc.content;
      const res = await callTool(
        app,
        "app_canvas",
        { action: "save", docId: doc.id, title, content, label: "手动保存快照" },
        { actionLabel: "保存画布版本", showToast }
      );
      if (!res.ok) return;
      state.activeCanvasDoc = initCanvasBaseline(res.data?.doc || { ...doc, title, content });
      if (Array.isArray(res.data?.docs)) state.canvasDocs = res.data.docs;
      state.canvasError = "";
      renderMain();
      showToast("💾 已保存新版本快照");
    });
  });

  pane.querySelector("#cvs-ver-restore")?.addEventListener("click", () => {
    const vid = pane.querySelector("#cvs-ver-sel")?.value;
    if (!vid) return;
    confirmAction({
      title: "回滚历史版本",
      message: isCanvasDirty(state)
        ? "当前画布有未保存的修改或待确认 Diff，回滚版本将覆盖当前内容，确定回滚吗？"
        : "确定将画布内容回滚到所选历史版本吗？（当前快照也会保留在版本历史中）",
      confirmLabel: "确认回滚",
      danger: true,
      onConfirm: async () => {
        const res = await callTool(
          app,
          "app_canvas",
          { action: "restore", docId: doc.id, versionId: vid },
          { actionLabel: "回滚版本", showToast }
        );
        if (!res.ok) return;
        state.activeCanvasDoc = initCanvasBaseline(res.data?.doc || doc);
        if (Array.isArray(res.data?.docs)) state.canvasDocs = res.data.docs;
        state.canvasDiff = null;
        state.canvasSelection = { start: 0, end: 0, text: "" };
        renderMain();
        showToast("🕰️ 已回滚到选定版本");
      },
    });
  });

  pane.querySelector("#cvs-copy-fmt")?.addEventListener("click", async () => {
    const fmt = pane.querySelector("#cvs-fmt-sel")?.value || "md";
    const formatted = formatForPlatform(ed ? ed.value : doc.content, fmt);
    try {
      await navigator.clipboard?.writeText(formatted);
      showToast("📋 已按目标平台排版复制到剪贴板");
    } catch {
      showToast("⚠️ 剪贴板写入失败");
    }
  });

  pane.querySelector("#cvs-to-art")?.addEventListener("click", (ev) => {
    void withButtonBusy(ev.currentTarget, "存入中…", async () => {
      const title = (titleIn ? titleIn.value : doc.title).trim() || doc.lastSavedTitle || "画布定稿";
      const content = ed ? ed.value : doc.content;
      const res = await callTool(
        app,
        "app_drawer",
        {
          action: "artifact_add",
          data: { title, category: "画布定稿", content, sourceRoleName: doc.sourceRoleName || "协同画布" },
        },
        { actionLabel: "存入成品库", showToast }
      );
      if (!res.ok) return;
      await Promise.all([refreshDrawerIndex({ app, state }), refreshBootstrap?.()]);
      showToast("⭐ 已定稿存入「成品库」！");
    });
  });

  const runRewrite = async (instruction) => {
    if (titleIn) doc.title = titleIn.value;
    syncSelection();
    const sel = state.canvasSelection || { start: 0, end: 0, text: "" };
    const isPartial = Boolean(sel.text);
    const snapshotOldText = isPartial ? sel.text : doc.content;
    const ctxBefore = isPartial ? doc.content.slice(Math.max(0, sel.start - 40), sel.start) : "";
    const ctxAfter = isPartial ? doc.content.slice(sel.end, sel.end + 40) : "";

    state.canvasRewriting = true;
    state.canvasError = "";
    renderMain();
    try {
      const res = await callTool(
        app,
        "app_canvas",
        {
          action: "rewrite",
          title: doc.title,
          content: doc.content,
          selectedText: sel.text,
          instruction,
        },
        { actionLabel: "AI 改写", showToast }
      );
      if (!res.ok) {
        state.canvasError = res.error;
        return;
      }
      const newText = res.data?.rewrittenText || "";
      if (!newText) {
        state.canvasError = "模型未返回有效改写内容";
        showToast("⚠️ " + state.canvasError);
        return;
      }
      state.canvasDiff = {
        isPartial,
        start: sel.start,
        end: sel.end,
        oldText: snapshotOldText,
        ctxBefore,
        ctxAfter,
        newText,
        instruction,
      };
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

  const applyDiffAndSave = async (nextContent, df) => {
    const title = (titleIn ? titleIn.value : doc.title).trim() || doc.lastSavedTitle || "协同文稿";
    const res = await callTool(
      app,
      "app_canvas",
      {
        action: "save",
        docId: doc.id,
        title,
        content: nextContent,
        label: `AI重写: ${String(df.instruction || "润色").slice(0, 14)}`,
      },
      { actionLabel: "应用并保存改写", showToast }
    );
    if (!res.ok) return;
    state.activeCanvasDoc = initCanvasBaseline(res.data?.doc || { ...doc, title, content: nextContent });
    if (Array.isArray(res.data?.docs)) state.canvasDocs = res.data.docs;
    state.canvasDiff = null;
    state.canvasSelection = { start: 0, end: 0, text: "" };
    state.canvasError = "";
    renderMain();
    showToast("✅ 已替换并保存新版本");
  };

  pane.querySelector("#cvs-diff-apply")?.addEventListener("click", async () => {
    const df = state.canvasDiff;
    if (!df) return;
    const curContent = ed ? ed.value : doc.content;

    if (df.isPartial) {
      const anchor = resolvePartialAnchor(curContent, df);
      if (!anchor.ok) {
        showToast(`⚠️ ${anchor.reason}，请先刷新或放弃当前 Diff 后手动合并`);
        return;
      }
      const nextContent =
        curContent.slice(0, anchor.start) + df.newText + curContent.slice(anchor.end);
      await applyDiffAndSave(nextContent, df);
      return;
    }

    if (df.oldText !== undefined && curContent !== df.oldText) {
      confirmAction({
        title: "正文在改写后发生变更",
        message: "当前正文与生成 Diff 时的原文不一致，直接整篇替换将覆盖你刚修改的内容，是否仍要替换？",
        confirmLabel: "确认覆盖",
        danger: true,
        onConfirm: () => applyDiffAndSave(df.newText, df),
      });
      return;
    }

    await applyDiffAndSave(df.newText, df);
  });

  bindRemoteImageButtons(pane, (safeUrl) => {
    state.loadedRemoteImages?.add(safeUrl);
  });
}
