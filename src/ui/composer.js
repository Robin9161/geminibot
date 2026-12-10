import { renderAvatarHtml } from "../avatars-data.js";
import { icon } from "../icons.js";
import { callTool, mergeMessagesById } from "./api.js";
import {
  botById,
  getActiveEntity,
  scrollToBottom,
  SHORTCUT_PASTE,
  showToast,
  withButtonBusy,
} from "./common.js";
import { escapeHtml, sanitizeImageSrc } from "./markdown.js";
import {
  hydrateThreadDraft,
  removeMessageFromThreadState,
  setCachedThreadSnapshot,
  setThreadDraft,
} from "./state.js";

export function renderRefChips(state) {
  const el = typeof document !== "undefined" ? document.getElementById("gb-ref-chips") : null;
  if (!el) return;
  const refs = state.pendingRefs?.[state.activeThreadId] || [];
  el.innerHTML = refs
    .map(
      (r, i) =>
        `<span class="gb-ref-chip">#${escapeHtml(r.kind)}: ${escapeHtml(String(r.label || "").slice(0, 18))} <button type="button" data-del-ref="${i}" aria-label="移除引用" style="border:none;background:none;color:inherit;cursor:pointer;">×</button></span>`
    )
    .join("");
  el.querySelectorAll("[data-del-ref]").forEach((b) =>
    b.addEventListener("click", () => {
      refs.splice(Number(b.dataset.delRef), 1);
      renderRefChips(state);
    })
  );
}

export function renderAttachmentChips(state) {
  const el = typeof document !== "undefined" ? document.getElementById("gb-att-chips") : null;
  if (!el) return;
  const atts = state.pendingAttachments?.[state.activeThreadId] || [];
  el.innerHTML = atts
    .map((a, i) => {
      const safeAttUrl = sanitizeImageSrc(a.previewDataUrl);
      const name = String(a.name || "附件");
      return safeAttUrl
        ? `<span class="gb-att-chip"><img src="${escapeHtml(safeAttUrl)}" alt="${escapeHtml(name)}" /><span>${escapeHtml(name)}</span><button type="button" data-del-att="${i}" aria-label="移除附件" style="border:none;background:none;color:inherit;cursor:pointer;">×</button></span>`
        : `<span class="gb-att-chip">${a.kind === "url" ? "🔗" : "📎"} <span>${escapeHtml(name.slice(0, 22))}</span><button type="button" data-del-att="${i}" aria-label="移除附件" style="border:none;background:none;color:inherit;cursor:pointer;">×</button></span>`;
    })
    .join("");
  el.querySelectorAll("[data-del-att]").forEach((b) =>
    b.addEventListener("click", () => {
      atts.splice(Number(b.dataset.delAtt), 1);
      renderAttachmentChips(state);
    })
  );
}

export function applyFloatPick(state, idx) {
  const input = document.getElementById("gb-chat-input");
  const item = state.floatPop?.items?.[idx];
  if (!input || !item) return;
  const pos = input.selectionStart ?? input.value.length;
  if (state.floatPop.kind === "mention") {
    input.value = input.value.slice(0, pos).replace(/@[^\s@]*$/, `@${item.name} `) + input.value.slice(pos);
    setThreadDraft(state, state.activeThreadId, input.value);
  } else {
    input.value = input.value.slice(0, pos).replace(/#[^\s#]*$/, "") + input.value.slice(pos);
    setThreadDraft(state, state.activeThreadId, input.value);
    state.pendingRefs ||= {};
    state.pendingRefs[state.activeThreadId] ||= [];
    if (!state.pendingRefs[state.activeThreadId].some((x) => x.id === item.id)) {
      state.pendingRefs[state.activeThreadId].push(item);
    }
    renderRefChips(state);
  }
  state.floatPop = null;
  renderFloatPop(state, input);
  input.focus();
}

export function renderFloatPop(state, inputEl = null) {
  const pop = typeof document !== "undefined" ? document.getElementById("gb-float-pop") : null;
  const inp = inputEl || (typeof document !== "undefined" ? document.getElementById("gb-chat-input") : null);
  if (!pop) return;
  const items = state.floatPop?.items || [];
  if (!items.length) {
    pop.style.display = "none";
    pop.innerHTML = "";
    inp?.setAttribute("aria-expanded", "false");
    inp?.removeAttribute("aria-activedescendant");
    return;
  }
  const safeIdx = Math.max(0, Math.min(Number(state.floatPop.idx || 0), items.length - 1));
  state.floatPop.idx = safeIdx;
  pop.style.display = "block";
  inp?.setAttribute("aria-expanded", "true");
  inp?.setAttribute("aria-activedescendant", `gb-pop-opt-${safeIdx}`);

  pop.innerHTML = items
    .map((it, idx) => {
      const isSel = idx === safeIdx;
      return state.floatPop.kind === "mention"
        ? `<button type="button" id="gb-pop-opt-${idx}" role="option" aria-selected="${isSel ? "true" : "false"}" class="gb-pop-item ${isSel ? "sel" : ""}" data-pick-pop="${idx}">${renderAvatarHtml(it, 22)}<strong>${escapeHtml(it.name)}</strong><span style="color:var(--fg-2);font-size:11px;">${escapeHtml(it.speciesLabel || "")}</span></button>`
        : `<button type="button" id="gb-pop-opt-${idx}" role="option" aria-selected="${isSel ? "true" : "false"}" class="gb-pop-item ${isSel ? "sel" : ""}" data-pick-pop="${idx}"><span class="gb-badge-sm">${escapeHtml(it.kind)}</span><span style="font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(it.label)}</span></button>`;
    })
    .join("");

  const activeOpt = pop.querySelector(`#gb-pop-opt-${safeIdx}`);
  activeOpt?.scrollIntoView?.({ block: "nearest" });

  pop.querySelectorAll("[data-pick-pop]").forEach((el) =>
    el.addEventListener("mousedown", (e) => {
      e.preventDefault();
      applyFloatPick(state, Number(el.dataset.pickPop));
    })
  );
}

export async function sendText(ctx, overrideText, opts = {}) {
  const {
    app,
    state,
    renderMessagesDOM,
    renderPipeRailDOM,
    renderSidebarDOM,
    schedulePoll,
    resetPollActivity,
  } = ctx;

  const tid = opts.threadId || state.activeThreadId;
  if (!tid) return { ok: false, error: "未选定对话" };
  const isGroup = opts.isGroup !== undefined ? Boolean(opts.isGroup) : Boolean(state.activeIsGroup);
  const isCurrentThread = () => state.view === "chat" && state.activeThreadId === tid;

  const domInput = typeof document !== "undefined" ? document.getElementById("gb-chat-input") : null;
  const sendBtn = typeof document !== "undefined" ? document.getElementById("btn-send") : null;

  const isDirectOverride = overrideText !== undefined;
  const rawInputValue = isDirectOverride
    ? ""
    : opts.rawText !== undefined
    ? String(opts.rawText)
    : isCurrentThread() && domInput
    ? domInput.value
    : state.drafts?.[tid] || "";
  const text = (isDirectOverride ? String(overrideText) : rawInputValue).trim();
  const attachments = isDirectOverride
    ? []
    : opts.attachments
    ? [...opts.attachments]
    : [...(state.pendingAttachments?.[tid] || [])];
  const refs = opts.refs ? [...opts.refs] : [...(state.pendingRefs?.[tid] || [])];

  if (!text && !attachments.length) return { ok: false, error: "内容为空" };

  const modelOverride = opts.modelOverride !== undefined ? opts.modelOverride : state.modelOverrides?.[tid] || null;
  const activeCanvas = state.activeCanvasDoc
    ? {
        docId: state.activeCanvasDoc.id,
        title: state.activeCanvasDoc.title,
        content: state.activeCanvasDoc.content,
      }
    : null;

  const optId = `__opt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const optMsg = {
    id: optId,
    sender: "user",
    text: text || "请分析附件",
    ts: Date.now(),
    ...(attachments.length ? { attachments } : {}),
    optimistic: true,
  };

  const didOptimisticClear = isCurrentThread() && !isDirectOverride;
  if (isCurrentThread()) {
    state.messages = [...(state.messages || []), optMsg];
    setCachedThreadSnapshot(state, tid, {
      messages: state.messages,
      hasMore: state.threadHasMore,
      totalCount: Math.max(Number(state.threadTotalCount || 0) + 1, state.messages.length),
      activeJob: state.activeJob,
    });
    if (!isDirectOverride) {
      state.drafts ||= {};
      state.drafts[tid] = "";
      state.pendingAttachments ||= {};
      state.pendingAttachments[tid] = [];
      if (domInput && domInput.isConnected) {
        domInput.value = "";
        domInput.style.height = "auto";
      }
      renderAttachmentChips(state);
    }
    state.pendingRefs ||= {};
    state.pendingRefs[tid] = [];
    renderRefChips(state);
    state.floatPop = null;
    renderFloatPop(state, domInput);
    renderMessagesDOM?.();
    scrollToBottom();
  }

  let prevSendHtml = "";
  if (sendBtn && isCurrentThread()) {
    prevSendHtml = sendBtn.innerHTML;
    sendBtn.disabled = true;
    sendBtn.classList.add("is-busy");
    sendBtn.setAttribute("aria-busy", "true");
    sendBtn.innerHTML = `<span class="gb-spinner" aria-hidden="true"></span><span>发送中…</span>`;
  }
  if (isCurrentThread()) {
    state.chatSending = true;
    state.chatSendingThreadId = tid;
    renderMessagesDOM?.();
    scrollToBottom();
  }
  let res;
  try {
    res = await callTool(
      app,
      "app_chat_send",
      {
        threadId: tid,
        isGroup,
        text: text || "请分析附件",
        modelOverride,
        refs,
        attachments,
        activeCanvas,
        ...(opts.forceOverride ? { forceOverride: true } : {}),
      },
      {
        actionLabel: "发送消息",
        showToast,
        onRetry: () =>
          sendText(ctx, isDirectOverride ? overrideText : undefined, {
            threadId: tid,
            isGroup,
            rawText: rawInputValue,
            attachments,
            refs,
            modelOverride,
          }),
      }
    );
  } finally {
    if (state.chatSendingThreadId === tid) {
      state.chatSending = false;
      state.chatSendingThreadId = "";
    }
    if (sendBtn && sendBtn.isConnected && isCurrentThread()) {
      sendBtn.disabled = false;
      sendBtn.classList.remove("is-busy");
      sendBtn.removeAttribute("aria-busy");
      if (prevSendHtml) sendBtn.innerHTML = prevSendHtml;
    }
  }

  removeMessageFromThreadState(state, tid, optId);

  const readNewTypedWhileInFlight = () => {
    if (isDirectOverride) return "";
    if (!didOptimisticClear) {
      const cur = state.drafts?.[tid] || "";
      return cur !== rawInputValue ? cur : "";
    }
    const curInp = typeof document !== "undefined" ? document.getElementById("gb-chat-input") : null;
    return isCurrentThread() && curInp?.isConnected ? curInp.value : state.drafts?.[tid] || "";
  };

  // 发送失败时回滚乐观气泡，并严格保留原会话 tid 的全部草稿、引用与附件
  if (!res.ok) {
    if (res.data?.error === "REMOTE_DEVICE_BUSY") {
      showToast(res.error || "该会话正在其他设备运行中", {
        actionLabel: "强制接管",
        onAction: () =>
          void sendText(ctx, isDirectOverride ? overrideText : undefined, {
            threadId: tid,
            isGroup,
            rawText: rawInputValue,
            attachments,
            refs,
            modelOverride,
            forceOverride: true,
          }),
      });
    }
    const curInput = typeof document !== "undefined" ? document.getElementById("gb-chat-input") : null;
    const typedWhileSending = readNewTypedWhileInFlight();
    const restoredDraft =
      typedWhileSending && typedWhileSending !== rawInputValue
        ? `${rawInputValue}\n${typedWhileSending}`
        : rawInputValue;

    if (!isDirectOverride) {
      setThreadDraft(state, tid, restoredDraft);
      state.pendingAttachments ||= {};
      state.pendingAttachments[tid] = attachments;
    }
    state.pendingRefs ||= {};
    state.pendingRefs[tid] = refs;
    if (isCurrentThread()) {
      if (!isDirectOverride) {
        if (curInput && curInput.isConnected) curInput.value = restoredDraft;
        renderAttachmentChips(state);
      }
      renderRefChips(state);
      renderMessagesDOM?.();
    }
    return res;
  }

  const curInput = typeof document !== "undefined" ? document.getElementById("gb-chat-input") : null;
  const typedWhileSending = readNewTypedWhileInFlight();

  // 确认工具调用成功后清空原会话 tid 的内存草稿、引用、附件与 localStorage（保留飞行期间用户新敲的后续字句）
  if (!isDirectOverride) {
    setThreadDraft(state, tid, typedWhileSending || "");
    state.pendingAttachments ||= {};
    if (!state.pendingAttachments[tid]?.length) state.pendingAttachments[tid] = [];
  }
  state.pendingRefs ||= {};
  if (!state.pendingRefs[tid]?.length) state.pendingRefs[tid] = [];

  const out = res.data || {};
  if (out.queued) showToast(isCurrentThread() ? "已排入队列，当前回复结束后立即接续" : "原会话消息已排入队列");

  if (!isCurrentThread()) {
    if (out.userMsg && state.threadCache?.has(tid)) {
      const prevSnap = state.threadCache.get(tid);
      setCachedThreadSnapshot(state, tid, {
        ...prevSnap,
        messages: mergeMessagesById(prevSnap.messages, [out.userMsg]),
        activeJob: out.activeJob || prevSnap.activeJob,
      });
    }
    if (out.activeJob) {
      state.activeJobs ||= {};
      state.activeJobs[tid] = out.activeJob;
    }
    renderSidebarDOM?.();
    return res;
  }

  if (!isDirectOverride) {
    if (curInput && curInput.isConnected && !typedWhileSending) {
      curInput.value = "";
      curInput.style.height = "auto";
    }
    renderAttachmentChips(state);
  }
  renderRefChips(state);
  state.floatPop = null;
  renderFloatPop(state, curInput);

  if (out.userMsg) {
    state.messages = mergeMessagesById(state.messages, [out.userMsg]);
  }
  state.activeJob = out.activeJob || state.activeJob;
  setCachedThreadSnapshot(state, tid, {
    messages: state.messages,
    hasMore: state.threadHasMore,
    totalCount: Math.max(Number(state.threadTotalCount || 0), state.messages.length),
    activeJob: state.activeJob,
  });
  resetPollActivity?.();
  renderMessagesDOM?.();
  renderPipeRailDOM?.();
  renderSidebarDOM?.();
  scrollToBottom();
  schedulePoll?.();
  return res;
}

export async function uploadBrowserFile({ app, state, file }) {
  const tid = state.activeThreadId;
  if (!file || !tid) return { ok: false };
  try {
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(reader.error || new Error(`读取文件 ${file.name || ""} 失败`));
      reader.readAsDataURL(file);
    });
    const uploadToast = showToast(`📎 正在装载 ${file.name || "文件"}…`, { type: "loading", sticky: true });
    const res = await callTool(
      app,
      "app_upload_attachment",
      {
        name: file.name || "pasted.png",
        mime: file.type || "application/octet-stream",
        base64,
      },
      { actionLabel: "上传附件", showToast }
    );
    uploadToast?.dismiss?.();
    if (!res.ok) return res;
    const att = res.data?.attachment;
    if (att) {
      state.pendingAttachments ||= {};
      state.pendingAttachments[tid] ||= [];
      state.pendingAttachments[tid].push(att);
      if (state.view === "chat" && state.activeThreadId === tid) {
        renderAttachmentChips(state);
      }
      showToast(`✓ 已附加 ${att.name}`);
    }
    return res;
  } catch (err) {
    const msg = err?.message || "读取文件失败";
    showToast(`⚠️ 附件处理失败：${msg}`);
    return { ok: false, error: msg };
  }
}

let speechRec = null;

export function renderInputDOM(ctx) {
  const { app, state } = ctx;
  const host = document.getElementById("gb-input-host");
  const ent = getActiveEntity(state);
  if (!host || !ent) return;

  const tid = state.activeThreadId;
  const draftText = hydrateThreadDraft(state, tid);
  const capsules = !state.activeIsGroup && ent.quickCapsules?.length ? ent.quickCapsules : [];
  const curModel =
    state.modelOverrides?.[tid] ||
    (!state.activeIsGroup ? ent.modelId : "") ||
    state.studio?.defaultModel ||
    "gemini-4-neon-medium";

  host.innerHTML = `
    <div class="gb-input-inner">
      <div id="gb-float-pop" class="gb-float-pop" role="listbox" aria-label="伙伴与资料快捷引用" style="display:none;"></div>
      ${capsules.length ? `<div class="gb-capsule-row"><div style="display:flex;gap:6px;flex-wrap:wrap;">${capsules.map((c) => `<button type="button" class="gb-pill-btn" data-qcap="${escapeHtml(c)}">${escapeHtml(c)}</button>`).join("")}</div></div>` : ""}
      ${
        state.urlBarOpen
          ? `<div style="display:flex;gap:6px;margin-bottom:8px;align-items:center;flex-wrap:wrap;">
              <input id="inp-url-fetch" class="gb-input" style="flex:1;min-width:180px;padding:7px 11px;font-size:12.5px;" value="${escapeHtml(state.pendingUrlInput || "")}" placeholder="粘贴 https:// 文章或资讯链接，回车自动抓取正文摘要…" />
              <button type="button" id="btn-url-go" class="gb-btn gb-btn-primary">抓取</button>
              <button type="button" id="btn-url-close" class="gb-icon-btn" title="关闭" aria-label="关闭网页抓取输入框">${icon("x", 15)}</button>
            </div>`
          : ""
      }
      <input type="file" id="inp-att-file" multiple accept="image/*,.pdf,.txt,.md,.csv,.mp3,.m4a,.wav" style="display:none;" />
      <div class="gb-input-box" id="gb-input-box">
        ${state.activeCanvasDoc ? `<div class="gb-canvas-link-bar"><span class="gb-badge-sm gb-badge-wrap" style="color:var(--accent);">${icon("fileText", 12)}<span>已联动协同画布《${escapeHtml(state.activeCanvasDoc.title)}》· 直接聊天即可改稿生成 Diff</span></span></div>` : ""}
        <div id="gb-ref-chips" style="display:flex;gap:5px;flex-wrap:wrap;"></div>
        <div id="gb-att-chips" style="display:flex;gap:5px;flex-wrap:wrap;"></div>
        <textarea id="gb-chat-input" class="gb-textarea" rows="1" role="combobox" aria-autocomplete="list" aria-haspopup="listbox" aria-expanded="false" aria-controls="gb-float-pop" placeholder="给 ${escapeHtml(ent.name)} 发消息（支持 ${SHORTCUT_PASTE} 粘贴截图 / 拖入文件、@ 召唤伙伴、# 引用资料）…">${escapeHtml(draftText)}</textarea>
        <div class="gb-input-foot" style="flex-wrap:wrap;">
          <div class="gb-composer-tools">
            <button type="button" id="btn-ins-at" class="gb-tool-ghost" title="召唤其他伙伴 (@)">${icon("atSign", 13)}<span>伙伴</span></button>
            <button type="button" id="btn-ins-ref" class="gb-tool-ghost" title="引用已有资料 (#)">${icon("hash", 13)}<span>资料</span></button>
            <button type="button" id="btn-att-file" class="gb-tool-ghost" title="上传图片、文档或音频">${icon("paperclip", 13)}<span>文件</span></button>
            <button type="button" id="btn-att-url" class="gb-tool-ghost ${state.urlBarOpen ? "active" : ""}" title="抓取网页正文">${icon("link", 13)}<span>网页</span></button>
          </div>
          <div style="display:flex;gap:6px;align-items:center;">
            <select id="sel-chat-model" class="gb-mini-btn" style="padding:0 8px;" title="本轮临时切换大脑模型" aria-label="选择本轮对话模型">
              ${(state.models || []).map((m) => `<option value="${escapeHtml(m.id)}" ${curModel === m.id ? "selected" : ""}>${escapeHtml(m.shortLabel)}</option>`).join("")}
            </select>
            <button type="button" id="btn-mic" class="gb-icon-btn ${state.recording ? "gb-mic-recording" : ""}" title="${state.recording ? "正在听写（点击停止）" : "语音听写"}" aria-label="语音听写" aria-pressed="${state.recording ? "true" : "false"}">${icon("mic", 15)}</button>
            <button type="button" id="btn-send" class="gb-btn gb-btn-primary">${icon("send", 13)}<span>发送</span></button>
          </div>
        </div>
      </div>
    </div>
  `;

  renderRefChips(state);
  renderAttachmentChips(state);

  host.querySelectorAll("[data-qcap]").forEach((b) =>
    b.addEventListener("click", () => void withButtonBusy(b, "发送中…", () => sendText(ctx, b.dataset.qcap)))
  );
  host.querySelector("#sel-chat-model")?.addEventListener("change", (e) => {
    state.modelOverrides ||= {};
    state.modelOverrides[tid] = e.target.value;
    showToast(`本对话已临时切换为 ${e.target.options[e.target.selectedIndex].text.replace("🧠 ", "")}`);
  });

  host.querySelector("#btn-att-file")?.addEventListener("click", () => host.querySelector("#inp-att-file")?.click());
  host.querySelector("#inp-att-file")?.addEventListener("change", async (e) => {
    for (const f of [...(e.target.files || [])]) await uploadBrowserFile({ app, state, file: f });
    e.target.value = "";
  });
  host.querySelector("#btn-att-url")?.addEventListener("click", () => {
    state.urlBarOpen = !state.urlBarOpen;
    renderInputDOM(ctx);
  });
  host.querySelector("#btn-url-close")?.addEventListener("click", () => {
    state.urlBarOpen = false;
    state.pendingUrlInput = "";
    renderInputDOM(ctx);
  });

  const urlInp = host.querySelector("#inp-url-fetch");
  urlInp?.addEventListener("input", () => {
    state.pendingUrlInput = urlInp.value;
  });

  const doFetchUrl = async () => {
    const fetchTid = tid;
    const u = host.querySelector("#inp-url-fetch")?.value.trim();
    if (!u) return showToast("⚠️ 请先粘贴网页链接");
    const urlBtn = host.querySelector("#btn-url-go");
    return withButtonBusy(
      urlBtn,
      "抓取中…",
      async () => {
        state.pendingUrlInput = u;
        const res = await callTool(app, "app_fetch_url", { url: u }, { actionLabel: "抓取网页", showToast });
        if (!res.ok) return;
        const att = res.data?.attachment;
        if (att) {
          state.pendingAttachments ||= {};
          state.pendingAttachments[fetchTid] ||= [];
          state.pendingAttachments[fetchTid].push(att);
          state.urlBarOpen = false;
          state.pendingUrlInput = "";
          if (state.view === "chat" && state.activeThreadId === fetchTid) {
            renderInputDOM(ctx);
          }
          showToast(`✓ 已抓取《${att.name}》`);
        }
      },
      { loadingToast: "🔗 正在抓取网页正文…", showToast }
    );
  };
  host.querySelector("#btn-url-go")?.addEventListener("click", doFetchUrl);
  urlInp?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) doFetchUrl();
  });

  const inBox = host.querySelector("#gb-input-box");
  inBox?.addEventListener("dragover", (e) => {
    e.preventDefault();
    inBox.style.borderColor = "var(--accent)";
  });
  inBox?.addEventListener("dragleave", () => {
    inBox.style.borderColor = "";
  });
  inBox?.addEventListener("drop", async (e) => {
    e.preventDefault();
    inBox.style.borderColor = "";
    for (const f of [...(e.dataTransfer?.files || [])]) await uploadBrowserFile({ app, state, file: f });
  });

  const input = host.querySelector("#gb-chat-input");
  const resize = () => {
    if (!input) return;
    input.style.height = "auto";
    input.style.height = Math.min(input.scrollHeight, 140) + "px";
  };
  resize();

  input?.addEventListener("paste", async (e) => {
    const items = [...(e.clipboardData?.items || [])];
    for (const it of items) {
      if (it.kind === "file") {
        const f = it.getAsFile();
        if (f) {
          e.preventDefault();
          await uploadBrowserFile({ app, state, file: f });
        }
      }
    }
  });

  host.querySelector("#btn-ins-at")?.addEventListener("click", () => {
    if (!input) return;
    input.value += "@";
    input.focus();
    input.dispatchEvent(new Event("input"));
  });
  host.querySelector("#btn-ins-ref")?.addEventListener("click", () => {
    if (!input) return;
    input.value += "#";
    input.focus();
    input.dispatchEvent(new Event("input"));
  });

  let refQuerySeq = 0;
  input?.addEventListener("input", async () => {
    setThreadDraft(state, tid, input.value);
    resize();
    const pos = input.selectionStart ?? input.value.length;
    const pre = input.value.slice(0, pos);
    const mAt = pre.match(/@([^\s@]*)$/);
    const mRef = pre.match(/#([^\s#]*)$/);
    if (mAt) {
      const q = mAt[1].toLowerCase();
      const pool = state.activeIsGroup
        ? (getActiveEntity(state)?.memberIds || []).map((id) => botById(state, id)).filter(Boolean)
        : (state.bots || []).filter((b) => !b.archived && b.id !== tid);
      state.floatPop = {
        kind: "mention",
        items: pool.filter((b) => !q || String(b.name || "").toLowerCase().includes(q)),
        idx: 0,
      };
      renderFloatPop(state, input);
    } else if (mRef) {
      const seq = ++refQuerySeq;
      const res = await callTool(
        app,
        "app_drawer",
        { action: "ref_search", query: mRef[1] },
        { silent: true }
      );
      if (seq !== refQuerySeq || state.activeThreadId !== tid) return;
      if (!res.ok) {
        state.floatPop = null;
        renderFloatPop(state, input);
        return;
      }
      state.floatPop = { kind: "ref", items: res.data?.refs || [], idx: 0 };
      renderFloatPop(state, input);
    } else if (state.floatPop) {
      state.floatPop = null;
      renderFloatPop(state, input);
    }
  });

  input?.addEventListener("keydown", (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (state.floatPop?.items?.length) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        state.floatPop.idx = (state.floatPop.idx + 1) % state.floatPop.items.length;
        renderFloatPop(state, input);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        state.floatPop.idx = (state.floatPop.idx - 1 + state.floatPop.items.length) % state.floatPop.items.length;
        renderFloatPop(state, input);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        applyFloatPick(state, state.floatPop.idx);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        state.floatPop = null;
        renderFloatPop(state, input);
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      sendText(ctx);
    }
  });

  host.querySelector("#btn-send")?.addEventListener("click", () => sendText(ctx));
  const micBtn = host.querySelector("#btn-mic");
  const syncMicBtn = () => {
    if (!micBtn || !micBtn.isConnected) return;
    micBtn.classList.toggle("gb-mic-recording", Boolean(state.recording));
    micBtn.setAttribute("aria-pressed", state.recording ? "true" : "false");
    micBtn.title = state.recording ? "正在听写（点击停止）" : "语音听写";
  };
  micBtn?.addEventListener("click", () => {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) return showToast("请直接按 Ctrl+M 唤起原生语音听写");
    if (state.recording && speechRec) {
      try {
        speechRec.stop();
      } catch {}
      state.recording = false;
      syncMicBtn();
      showToast("🎤 已停止语音听写");
      return;
    }
    try {
      speechRec = new SR();
      speechRec.lang = "zh-CN";
      speechRec.continuous = true;
      speechRec.onresult = (ev) => {
        const finalChunks = [];
        for (let idx = ev.resultIndex || 0; idx < ev.results.length; idx++) {
          const r = ev.results[idx];
          if (r?.isFinal && r[0]?.transcript) {
            finalChunks.push(String(r[0].transcript).trim());
          }
        }
        const t = finalChunks.filter(Boolean).join("");
        if (t && input) {
          input.value = (input.value ? input.value + " " : "") + t;
          setThreadDraft(state, tid, input.value);
          resize();
        }
      };
      speechRec.onerror = () => {
        state.recording = false;
        syncMicBtn();
        showToast("⚠️ 语音听写发生错误，请检查麦克风权限");
      };
      speechRec.onend = () => {
        state.recording = false;
        syncMicBtn();
      };
      speechRec.start();
      state.recording = true;
      syncMicBtn();
      showToast("🎤 正在听写中文语音（再点麦克风停止）", { type: "loading", sticky: false, duration: 3500 });
    } catch (err) {
      state.recording = false;
      syncMicBtn();
      showToast(`⚠️ 启动语音听写失败：${err?.message || "设备不可用"}`);
    }
  });
}
