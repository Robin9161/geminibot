import { icon } from "../icons.js";
import { getLocalNow, getLocalWeekday, getSystemTimezone, isValidTimezone } from "../lib/time.mjs";
import { escapeHtml, sanitizeHexColor, sanitizeImageSrc } from "./markdown.js";
import { saveThreadDraft } from "./state.js";

export const IS_MAC =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");

export const SHORTCUT_CMD = IS_MAC ? "⌘K" : "Ctrl+K";
export const SHORTCUT_PRIVACY = IS_MAC ? "⌘⇧H" : "Ctrl+Shift+H";
export const SHORTCUT_PASTE = IS_MAC ? "⌘V" : "Ctrl+V";

export function getShortcutCmd() {
  const isMac =
    typeof navigator !== "undefined" &&
    /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || "");
  return isMac ? "⌘K" : "Ctrl+K";
}

export const ACCENT_MAP = {
  "#E87D3E": ["rgba(232,125,62,0.14)", "rgba(232,125,62,0.36)"],
  "#10B981": ["rgba(16,185,129,0.14)", "rgba(16,185,129,0.36)"],
  "#6366F1": ["rgba(99,102,241,0.15)", "rgba(99,102,241,0.36)"],
  "#EC4899": ["rgba(236,72,153,0.14)", "rgba(236,72,153,0.36)"],
};

const ERROR_CODE_LABELS = {
  RECOVERY_MODE_READONLY: "当前处于只读恢复模式，已拒绝写入；请在系统体检中从备份恢复。",
  INVALID_PARAMS: "请求参数校验失败，请检查输入内容。",
  FORBIDDEN_PATH: "无权访问该路径或文件类型不受支持。",
  READ_ONLY: "当前视图为只读内容，不允许直接覆盖保存。",
  INVALID_TIMEZONE: "指定的时区名称无效。",
  TARGET_OVERRIDE_NOT_ALLOWED: "安全限制：测试与同步仅允许使用已保存的配置。",
  ALREADY_BOUND: "当前已绑定主人账号，如需重新配对请先解除绑定。",
};

/**
 * 从异常对象或 MCP 工具响应中提取清晰可读的中文错误信息。
 */
export function extractErrorMessage(errOrRes, fallback = "操作失败，请稍后重试") {
  if (!errOrRes) return fallback;
  if (typeof errOrRes === "string") return errOrRes.trim() || fallback;

  const sc = errOrRes.structuredContent;
  if (sc && typeof sc === "object") {
    if (typeof sc.message === "string" && sc.message.trim()) return sc.message.trim();
    if (Array.isArray(sc.details) && sc.details.length) {
      const first = sc.details[0];
      const detailMsg = typeof first === "string" ? first : first?.message || first?.path;
      if (detailMsg) return String(detailMsg);
    }
    if (typeof sc.error === "string" && sc.error.trim()) {
      return ERROR_CODE_LABELS[sc.error] || sc.error.trim();
    }
  }

  if (Array.isArray(errOrRes.content) && errOrRes.content[0]?.text) {
    return String(errOrRes.content[0].text).trim() || fallback;
  }

  if (typeof errOrRes.message === "string" && errOrRes.message.trim()) {
    const raw = errOrRes.message.trim();
    return ERROR_CODE_LABELS[raw] || raw;
  }
  return fallback;
}

/**
 * 校验外部传入数据或媒体 URL 安全性，防止原型链污染或非法载荷。
 */
export function isSafeData(val) {
  if (val === null || val === undefined) return false;
  if (typeof val === "string") {
    if (/^(javascript|vbscript):/i.test(val.trim())) return false;
    if (/^data:/i.test(val.trim())) return Boolean(sanitizeImageSrc(val));
    return true;
  }
  if (typeof val !== "object") return true;
  const blocked = new Set(["__proto__", "constructor", "prototype"]);
  const check = (obj, depth = 0) => {
    if (depth > 8 || obj === null || typeof obj !== "object") return true;
    for (const k of Object.keys(obj)) {
      if (blocked.has(k)) return false;
      if (!check(obj[k], depth + 1)) return false;
    }
    return true;
  };
  return check(val);
}

export function getFrontendTz(state) {
  const tz = state?.studio?.timezone;
  return tz && isValidTimezone(tz) ? tz : getSystemTimezone();
}

export function fmtDateKey(ts, state) {
  if (!ts) return "";
  const { date } = getLocalNow(ts, getFrontendTz(state));
  return `${date} ${getLocalWeekday(date)}`;
}

export function fmtHM(ts, state) {
  if (!ts) return "";
  return getLocalNow(ts, getFrontendTz(state)).hhmm;
}

export function fmtGreeting(state) {
  const h = Number(getLocalNow(Date.now(), getFrontendTz(state)).hour);
  return h < 11 ? "早上好" : h < 14 ? "中午好" : h < 18 ? "下午好" : "晚上好";
}

export function applyStudioTheme(state) {
  if (typeof document === "undefined") return;
  const root = document.getElementById("app");
  if (!root) return;
  const skin = state?.studio?.theme === "paper" ? "paper" : "graphite";
  root.setAttribute("data-skin", skin);
  root.classList.toggle("gb-privacy-mask", Boolean(state?.privacyMode));
  const acc = sanitizeHexColor(state?.studio?.accent, "#E87D3E");
  const [soft, glow] = ACCENT_MAP[acc] || ["rgba(232,125,62,0.14)", "rgba(232,125,62,0.36)"];
  root.style.setProperty("--accent", acc);
  root.style.setProperty("--accent-soft", soft);
  root.style.setProperty("--accent-glow", glow);
}

export function botById(state, id) {
  return (state?.bots || []).find((b) => b.id === id);
}

export function getActiveEntity(state) {
  if (!state) return null;
  return state.activeIsGroup
    ? (state.groups || []).find((g) => g.id === state.activeThreadId) || null
    : (state.bots || []).find((b) => b.id === state.activeThreadId) || null;
}

/**
 * 基于职责能力与 drawerKind 匹配可用伙伴（跳过已归档伙伴，不依赖写死中文名）。
 */
export function findBotByRole(bots = [], role = "topic", { fallbackFirst = false } = {}) {
  const pool = (Array.isArray(bots) ? bots : []).filter((b) => b && !b.archived);
  if (!pool.length) return null;
  const hasCap = (b, caps) =>
    Array.isArray(b.capabilities) && caps.some((c) => b.capabilities.includes(c));
  const rules = {
    topic: (b) => b.drawerKind === "topic" || hasCap(b, ["topic", "board", "briefs"]) || /topic|board|intel/i.test(String(b.id || "")),
    diary: (b) => b.drawerKind === "diary" || hasCap(b, ["diary", "records"]) || /diary|journal/i.test(String(b.id || "")),
    reflect: (b) => b.drawerKind === "reflect" || hasCap(b, ["reflect"]) || /reflect/i.test(String(b.id || "")),
  };
  const fn = rules[role];
  const matched = fn ? pool.find(fn) : null;
  if (matched) return matched;
  return fallbackFirst ? pool[0] : null;
}

/**
 * 一键跳转反思师进行基于客观事实的决策/承诺偏差复盘（预填草稿并附带原文件引用）。
 */
export async function startReflectReviewForDecision({ state, selectThread, showToast: notify = showToast }, rec) {
  if (!state || !rec) return false;
  const reflectBot = findBotByRole(state.bots, "reflect", { fallbackFirst: false });
  if (!reflectBot) {
    notify?.("⚠️ 当前没有可用的反思师角色，请先新建或从归档区恢复「反思师」后再发起偏差复盘");
    return false;
  }
  const kindLabels = { decision: "重要决策", prediction: "概率预测", commitment: "个人承诺" };
  const statusLabels = { open: "待复盘", reviewed: "已复盘", fulfilled: "已兑现", missed: "未兑现", cancelled: "已取消" };
  const kLbl = kindLabels[rec.kind] || rec.kind || "决策";
  const sLbl = statusLabels[rec.status] || rec.status || "待复盘";
  const draftLines = [
    `请帮我基于以下客观事实，复盘预期前提与实际结果的偏差来源（如信息盲区、乐观偏误、精力约束等）：`,
    `- 条目：${rec.title}（${kLbl}｜预设置信度 ${rec.confidencePct ?? 70}%｜计划复盘日 ${rec.reviewAt || ""}）`,
    `- 当前状态：${sLbl}${rec.outcome === true ? "（已命中/已兑现）" : rec.outcome === false ? "（未命中/未兑现）" : ""}`,
  ];
  if (rec.outcomeNote) draftLines.push(`- 实际结果：${rec.outcomeNote}`);
  if (rec.deviationNote) draftLines.push(`- 偏差线索：${rec.deviationNote}`);
  if (rec.body) draftLines.push(`- 当初依据：${String(rec.body).slice(0, 300)}`);
  const draftText = draftLines.join("\n");

  state.drafts ||= {};
  state.drafts[reflectBot.id] = draftText;
  saveThreadDraft(reflectBot.id, draftText);

  state.pendingRefs ||= {};
  const existingRefs = Array.isArray(state.pendingRefs[reflectBot.id]) ? state.pendingRefs[reflectBot.id] : [];
  // 切换复盘对象时先清除先前挂载的“决策”引用，避免前一条目的文档被带入新会话
  state.pendingRefs[reflectBot.id] = existingRefs.filter((x) => x && x.kind !== "决策");
  if (rec.relPath) {
    state.pendingRefs[reflectBot.id].push({
      id: rec.relPath,
      kind: "决策",
      label: rec.title || rec.relPath,
      date: rec.createdAt || "",
      relPath: rec.relPath,
      snippet: rec.outcomeNote || rec.deviationNote || rec.body || rec.title,
      fullText: draftText,
    });
  }

  if (typeof selectThread === "function") {
    await selectThread(reflectBot.id, false, true);
  }
  notify?.(`🪞 已将「${rec.title}」的事实上下文带入反思师草稿`);
  return true;
}

/**
 * 基于某天 AI 协作复盘一键跳转反思师发起深度追问（预填追问草稿并挂载复盘正文引用）。
 */
export async function startFollowupChatForAiWorkReview({ state, selectThread, showToast: notify = showToast }, review) {
  if (!state || !review) return false;
  const targetBot = findBotByRole(state.bots, "reflect", { fallbackFirst: true });
  if (!targetBot) {
    notify?.("⚠️ 当前没有可用的对话伙伴，请先新建或唤醒角色后再追问");
    return false;
  }

  const fm = review.frontmatter || review;
  const dateStr = review.date || fm.date || "";
  const problems = Array.isArray(fm.problemTitles) ? fm.problemTitles.filter(Boolean).slice(0, 3) : [];
  const actions = Array.isArray(fm.actionItems) ? fm.actionItems.filter(Boolean).slice(0, 3) : [];

  const draftLines = [
    `请结合 ${dateStr} 的《每日 AI 协作复盘》，站在第一性原理帮我继续往下拆解一个具体卡点，给到我明天可直接落地的防踩坑动作：`,
  ];
  if (fm.oneLineSummary) draftLines.push(`- 当日一句话总结：${fm.oneLineSummary}`);
  if (problems.length) draftLines.push(`- 重点问题：${problems.join("；")}`);
  if (actions.length) draftLines.push(`- 拟改进动作：${actions.join("；")}`);
  draftLines.push(`我最想先深挖的问题是：`);
  const draftText = draftLines.join("\n");

  state.drafts ||= {};
  state.drafts[targetBot.id] = draftText;
  saveThreadDraft(targetBot.id, draftText);

  state.pendingRefs ||= {};
  const existingRefs = Array.isArray(state.pendingRefs[targetBot.id]) ? state.pendingRefs[targetBot.id] : [];
  state.pendingRefs[targetBot.id] = existingRefs.filter((x) => x && x.kind !== "AI复盘");
  if (review.relPath) {
    state.pendingRefs[targetBot.id].push({
      id: review.relPath,
      kind: "AI复盘",
      label: `${dateStr} AI 协作复盘`,
      date: dateStr,
      relPath: review.relPath,
      snippet: fm.oneLineSummary || problems[0] || `${dateStr} AI 协作复盘`,
      fullText: String(review.body || draftText).slice(0, 1800),
    });
  }

  if (typeof selectThread === "function") {
    await selectThread(targetBot.id, false, true);
  }
  notify?.(`🧭 已将 ${dateStr} AI 协作复盘上下文带入「${targetBot.name}」草稿`);
  return true;
}

/**
 * 判断会话实体是否主关联看板/选题抽屉（兼容能力标识与群聊成员能力）。
 */
export function isTopicEntity(ent, state) {
  if (!ent) return false;
  if (ent.drawerKind === "topic") return true;
  if (Array.isArray(ent.capabilities) && (ent.capabilities.includes("board") || ent.capabilities.includes("topic"))) {
    return true;
  }
  if (state?.activeIsGroup && Array.isArray(ent.memberIds)) {
    const members = ent.memberIds.map((id) => botById(state, id)).filter(Boolean);
    return members.some((m) => m.drawerKind === "topic" || (Array.isArray(m.capabilities) && m.capabilities.includes("board")));
  }
  return false;
}

/**
 * 从群聊列表中选出合适的工作流群组（优先显式指定 / 当前群 / 流水线群 / 最近活跃群），绝不隐式假设 groups[0] 必存在。
 */
export function pickWorkflowGroup(state, preferredId = null) {
  const groups = (state?.groups || []).filter((g) => g && !g.archived);
  if (!groups.length) return null;
  if (preferredId) {
    const found = groups.find((g) => g.id === preferredId);
    if (found) return found;
  }
  if (state?.activeIsGroup && state?.activeThreadId) {
    const cur = groups.find((g) => g.id === state.activeThreadId);
    if (cur) return cur;
  }
  const sorted = [...groups].sort(
    (a, b) =>
      Number(b.mode === "pipeline") - Number(a.mode === "pipeline") ||
      (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)
  );
  return sorted[0] || null;
}

export function isNearBottom(boxEl) {
  const box = boxEl || (typeof document !== "undefined" ? document.getElementById("gb-messages") : null);
  return !box || box.scrollHeight - box.scrollTop - box.clientHeight < 110;
}

export function scrollToBottom(boxEl) {
  const run = () => {
    const box = boxEl || (typeof document !== "undefined" ? document.getElementById("gb-messages") : null);
    if (box) box.scrollTop = box.scrollHeight;
  };
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(run);
  } else {
    run();
  }
}

export function updateJumpBtn(state) {
  if (typeof document === "undefined") return;
  const btn = document.getElementById("gb-jump-btn");
  if (btn) btn.style.display = state?.hasUnreadBelow ? "inline-flex" : "none";
}

let toastSeq = 0;

function inferToastType(text, explicitType) {
  if (explicitType) return explicitType;
  const s = String(text || "").trim();
  if (/^(❌|🔴)/.test(s) || /失败|异常|错误/.test(s.slice(0, 16))) return "error";
  if (/^⚠️/.test(s)) return "warning";
  if (/^(🔄|⏳)|正在(?:同步|备份|抓取|装载|采集|加载|检测|连接|测试|保存|发送|处理|执行|检查|下载)/.test(s)) return "loading";
  if (/^(✅|✓|🎉|✨|💾|📋|📌|⭐|👍|🔑|🔐|📸|♻️|🪞|🌿|⚡)/.test(s)) return "success";
  return "info";
}

export function dismissToast(targetSeq = null) {
  if (typeof document === "undefined") return;
  const el = document.getElementById("gb-toast");
  if (!el) return;
  if (targetSeq !== null && Number(el.dataset.toastSeq || 0) !== targetSeq) return;
  clearTimeout(el._t);
  el.classList.remove("visible");
}

export function showToast(msg, opts = {}) {
  const noopHandle = { dismiss: () => {}, update: () => {} };
  if (typeof document === "undefined") return noopHandle;
  const el = document.getElementById("gb-toast");
  if (!el) return noopHandle;

  const mySeq = ++toastSeq;
  el.dataset.toastSeq = String(mySeq);
  const text = String(msg ?? "");
  const type = inferToastType(text, opts?.type);
  const isError = type === "error" || type === "warning";
  el.setAttribute("role", isError ? "alert" : "status");
  el.setAttribute("aria-live", isError ? "assertive" : "polite");
  el.setAttribute("aria-atomic", "true");

  el.classList.remove("gb-toast-info", "gb-toast-success", "gb-toast-warning", "gb-toast-error", "gb-toast-loading");
  el.classList.add(`gb-toast-${type}`);

  const hasAction = Boolean(opts?.actionLabel && typeof opts?.onAction === "function");
  const spinnerHtml = type === "loading" ? `<span class="gb-spinner" aria-hidden="true"></span>` : "";
  if (hasAction || spinnerHtml) {
    el.innerHTML = `${spinnerHtml}<span class="gb-toast-text">${escapeHtml(text)}</span>${
      hasAction ? `<button type="button" class="gb-mini-btn gb-toast-action">${escapeHtml(opts.actionLabel)}</button>` : ""
    }`;
    if (hasAction) {
      el.querySelector(".gb-toast-action")?.addEventListener("click", () => {
        el.classList.remove("visible");
        clearTimeout(el._t);
        opts.onAction();
      });
    }
  } else {
    el.textContent = text;
  }

  el.classList.add("visible");
  clearTimeout(el._t);
  const sticky = opts?.sticky !== undefined ? Boolean(opts.sticky) : type === "loading";
  if (!sticky) {
    const defaultMs = hasAction ? 5200 : isError ? 4200 : 2800;
    const timeoutMs = Number(opts?.duration) || defaultMs;
    el._t = setTimeout(() => {
      if (Number(el.dataset.toastSeq || 0) === mySeq) {
        el.classList.remove("visible");
      }
    }, timeoutMs);
    if (typeof el._t?.unref === "function") el._t.unref();
  }

  return {
    seq: mySeq,
    dismiss: () => dismissToast(mySeq),
    update: (nextMsg, nextOpts = {}) => showToast(nextMsg, nextOpts),
  };
}

/**
 * 统一按钮异步执行态封装：
 * - 立即禁用防连点、挂载旋转 Spinner 与进行中文案
 * - 支持可选持久 loading Toast（请求结束时自动收起，不覆盖后续结果 Toast）
 * - DOM 被重绘移除后安全跳过复原，零报错
 */
export async function withButtonBusy(btn, busyText, fn, opts = {}) {
  if (typeof fn !== "function") return undefined;
  const el = btn && typeof btn === "object" && "disabled" in btn ? btn : null;
  if (el?.dataset?.gbBusy === "1") return undefined;

  let prevDisabled = false;
  let prevHtml = "";
  if (el) {
    prevDisabled = Boolean(el.disabled);
    prevHtml = el.innerHTML;
    el.dataset.gbBusy = "1";
    el.disabled = true;
    el.classList.add("is-busy");
    el.setAttribute("aria-busy", "true");
    if (busyText !== null && busyText !== undefined) {
      const labelHtml = busyText ? `<span>${escapeHtml(busyText)}</span>` : "";
      el.innerHTML = `<span class="gb-spinner" aria-hidden="true"></span>${labelHtml}`;
    }
  }

  const notify = typeof opts.showToast === "function" ? opts.showToast : showToast;
  const loadingToastHandle = opts.loadingToast
    ? notify(opts.loadingToast, { type: "loading", sticky: true })
    : null;

  try {
    return await fn();
  } finally {
    if (loadingToastHandle && typeof loadingToastHandle.dismiss === "function") {
      loadingToastHandle.dismiss();
    }
    if (el) {
      delete el.dataset.gbBusy;
      if (el.isConnected) {
        el.disabled = prevDisabled;
        el.classList.remove("is-busy");
        el.removeAttribute("aria-busy");
        if (busyText !== null && busyText !== undefined) {
          el.innerHTML = prevHtml;
        }
      }
    }
  }
}

const activeGlobalActivities = new Map();
let activitySeq = 0;
let activityShowTimer = null;

function syncGlobalActivityDom() {
  if (typeof document === "undefined") return;
  const count = activeGlobalActivities.size;
  const bar = document.getElementById("gb-top-progress");
  const statusEl = document.getElementById("gb-sb-activity-txt");
  const latestLabel = count > 0 ? [...activeGlobalActivities.values()].pop() || "处理中…" : "";

  if (count === 0) {
    if (activityShowTimer !== null) {
      clearTimeout(activityShowTimer);
      activityShowTimer = null;
    }
    if (bar) {
      bar.classList.remove("active");
      bar.setAttribute("aria-hidden", "true");
    }
    if (statusEl) {
      statusEl.textContent = statusEl.dataset.idleLabel || "插件就绪";
      statusEl.closest?.("#gb-sb-status")?.classList.remove("is-busy");
    }
    return;
  }

  const applyActive = () => {
    activityShowTimer = null;
    if (activeGlobalActivities.size === 0 || typeof document === "undefined") return;
    const curBar = document.getElementById("gb-top-progress");
    const curStatus = document.getElementById("gb-sb-activity-txt");
    const curLbl = [...activeGlobalActivities.values()].pop() || "处理中…";
    if (curBar) {
      curBar.classList.add("active");
      curBar.setAttribute("aria-hidden", "false");
    }
    if (curStatus) {
      curStatus.textContent = curLbl.endsWith("…") ? curLbl : `${curLbl}…`;
      curStatus.closest?.("#gb-sb-status")?.classList.add("is-busy");
    }
  };

  if (bar?.classList.contains("active")) {
    applyActive();
  } else if (activityShowTimer === null) {
    activityShowTimer = setTimeout(applyActive, 140);
    if (typeof activityShowTimer?.unref === "function") activityShowTimer.unref();
  } else if (statusEl && statusEl.closest?.("#gb-sb-status")?.classList.contains("is-busy")) {
    statusEl.textContent = latestLabel.endsWith("…") ? latestLabel : `${latestLabel}…`;
  }
}

export function beginGlobalActivity(label = "正在处理") {
  const id = ++activitySeq;
  activeGlobalActivities.set(id, String(label || "正在处理"));
  syncGlobalActivityDom();
  return id;
}

export function endGlobalActivity(id) {
  if (!activeGlobalActivities.has(id)) return;
  activeGlobalActivities.delete(id);
  syncGlobalActivityDom();
}

export function getGlobalActivityState() {
  return {
    count: activeGlobalActivities.size,
    labels: [...activeGlobalActivities.values()],
  };
}

/**
 * 打开全局无障碍确认弹窗（替代阻塞式 window.confirm）。
 */
export function openConfirmDialog(
  state,
  renderModalHost,
  {
    title = "确认操作",
    message = "确认继续执行此操作吗？",
    confirmLabel = "确认",
    cancelLabel = "取消",
    danger = true,
    onConfirm = null,
    onCancel = null,
  } = {}
) {
  if (!state) return;
  state.confirmDialog = {
    title,
    message,
    confirmLabel,
    cancelLabel,
    danger,
    busy: false,
    onConfirm,
    onCancel,
  };
  if (typeof renderModalHost === "function") {
    renderModalHost();
  }
}

export function closeConfirmDialog(state, renderModalHost) {
  if (!state) return;
  state.confirmDialog = null;
  if (typeof renderModalHost === "function") {
    renderModalHost();
  }
}

/**
 * 统一渲染视图 Loading / Empty / Error + Retry 状态卡片。
 */
export function renderViewFeedback({
  loading = false,
  error = "",
  empty = false,
  loadingText = "正在加载数据…",
  errorTitle = "加载失败",
  emptyTitle = "暂无内容",
  emptyDesc = "",
  retryId = "btn-view-retry",
  retryLabel = "重试",
  extraHtml = "",
} = {}) {
  if (loading) {
    return `<div class="gb-state-card" role="status" aria-live="polite">
      <div class="gb-shimmer" style="margin:0 auto 10px;"></div>
      <div style="font-size:13px;color:var(--fg-2);">${escapeHtml(loadingText)}</div>
    </div>`;
  }
  if (error) {
    return `<div class="gb-card gb-state-card gb-state-error" role="alert">
      <div style="font-weight:700;font-size:14px;color:#F87171;margin-bottom:6px;">${escapeHtml(errorTitle)}</div>
      <div style="font-size:12.5px;color:var(--fg-2);margin-bottom:14px;">${escapeHtml(error)}</div>
      <div style="display:flex;justify-content:center;gap:8px;flex-wrap:wrap;">
        <button type="button" id="${escapeHtml(retryId)}" class="gb-btn gb-btn-primary">${icon("refresh", 14)}<span>${escapeHtml(retryLabel)}</span></button>
        ${extraHtml}
      </div>
    </div>`;
  }
  if (empty) {
    return `<div class="gb-card gb-state-card">
      <div style="font-weight:700;font-size:13.5px;color:var(--fg-1);margin-bottom:6px;">${escapeHtml(emptyTitle)}</div>
      ${emptyDesc ? `<div style="font-size:12px;color:var(--fg-2);margin-bottom:10px;">${escapeHtml(emptyDesc)}</div>` : ""}
      ${extraHtml}
    </div>`;
  }
  return "";
}

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function getFocusableElements(container) {
  if (!container) return [];
  return [...container.querySelectorAll(FOCUSABLE_SELECTOR)].filter((el) => {
    if (el.disabled) return false;
    if (el.getAttribute("aria-hidden") === "true") return false;
    return true;
  });
}

export function attachFocusTrap(dialogEl, onEscape) {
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

/**
 * 统一追踪浮层宿主开启前的焦点、更新初焦并在关闭后自动归还焦点。
 */
export function manageDialogFocus(host, isOpen, sig, resolveInitialFocus) {
  if (!host) return null;
  let tracker = hostFocusTracker.get(host);
  if (!tracker) {
    tracker = { returnEl: null, lastDialogSig: "" };
    hostFocusTracker.set(host, tracker);
  }
  const doc = host.ownerDocument || document;
  if (!isOpen) {
    const ret = tracker.returnEl;
    tracker.returnEl = null;
    tracker.lastDialogSig = "";
    if (ret && ret.isConnected && typeof ret.focus === "function") {
      try {
        ret.focus();
      } catch {}
    }
    return tracker;
  }
  if (!tracker.returnEl) {
    const active = doc.activeElement;
    if (active && !host.contains(active)) {
      tracker.returnEl = active;
    }
  }
  if (sig && tracker.lastDialogSig !== sig) {
    tracker.lastDialogSig = sig;
    const target = typeof resolveInitialFocus === "function" ? resolveInitialFocus(host) : null;
    target?.focus?.();
  }
  return tracker;
}
