import { icon } from "./icons.js";
import { getLocalDate, isValidTimezone } from "./lib/time.mjs";
import { callTool, refreshDrawerIndex as apiRefreshDrawerIndex } from "./ui/api.js";
import {
  findBotByRole,
  openConfirmDialog,
  pickWorkflowGroup,
  renderViewFeedback,
  showToast as defaultShowToast,
  withButtonBusy,
} from "./ui/common.js";
import { bindRemoteImageButtons, escapeHtml, renderMdCached } from "./ui/markdown.js";

export { escapeHtml };

function normTab(t) {
  if (t === "diaries") return "records";
  if (t === "topics") return "board";
  if (t === "daily") return "briefs";
  return t || "records";
}

function stripLeadingFrontmatter(raw) {
  const s = String(raw || "");
  const m = s.match(/^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/);
  return m ? s.slice(m[0].length).trimStart() : s;
}

export async function openDrawer(
  { app, state, renderDrawerDOM, showToast = defaultShowToast },
  { tab, relPath, rawOverride, forceRefreshIndex = false } = {}
) {
  state.drawerOpen = true;
  state.drawerDocError = "";
  if (tab) state.drawerTab = normTab(tab);
  else if (relPath?.startsWith("diaries/")) state.drawerTab = "records";
  else if (relPath && relPath !== "__inline__") state.drawerTab = "briefs";

  if (!state.drawerIndex || forceRefreshIndex) {
    state.drawerLoading = true;
    renderDrawerDOM();
    await apiRefreshDrawerIndex({ app, state });
  }

  if (rawOverride) {
    state.drawerTab = "briefs";
    state.drawerRelPath = "__inline__";
    state.drawerText = rawOverride;
    state.drawerParsedDiary = null;
    state.drawerReadOnly = false;
    state.drawerEditing = false;
    state.drawerLoading = false;
    state.drawerDocError = "";
    renderDrawerDOM();
    return;
  }

  const openSeq = (state.drawerOpenSeq = (state.drawerOpenSeq || 0) + 1);
  if (state.drawerTab === "records" || state.drawerTab === "briefs") {
    const target =
      relPath ||
      (state.drawerTab === "records"
        ? state.drawerIndex?.diaries?.[0]?.relPath || "diaries/日记总汇编.md"
        : state.drawerIndex?.dailyReports?.[0]?.relPath);
    if (target && target !== "__inline__") {
      state.drawerRelPath = target;
      state.drawerEditing = false;
      state.drawerLoading = true;
      renderDrawerDOM();
      const res = await callTool(
        app,
        "app_drawer",
        { action: "read", relPath: target },
        { silent: true }
      );
      if (openSeq !== state.drawerOpenSeq || !state.drawerOpen) return;
      state.drawerLoading = false;
      if (!res.ok) {
        state.drawerText = "";
        state.drawerParsedDiary = null;
        state.drawerReadOnly = false;
        state.drawerDocError = res.error || "读取文档失败";
        showToast?.(`⚠️ ${state.drawerDocError}`);
      } else {
        const doc = res.data || {};
        const isReadOnlySystemDoc = /^(digests|reviews\/decisions)\//i.test(String(target || ""));
        state.drawerText = isReadOnlySystemDoc ? stripLeadingFrontmatter(doc.text || "") : doc.text || "";
        state.drawerParsedDiary = doc.parsedDiary || null;
        state.drawerReadOnly = Boolean(doc.readOnly || isReadOnlySystemDoc);
        state.drawerEditing = false;
        state.drawerDocError = "";
      }
    } else {
      state.drawerRelPath = null;
      state.drawerText = "";
      state.drawerParsedDiary = null;
      state.drawerReadOnly = false;
      state.drawerEditing = false;
      state.drawerLoading = false;
      state.drawerDocError = "";
    }
  } else {
    state.drawerLoading = false;
  }
  renderDrawerDOM();
}

export function renderDrawerInner(state, activeBot) {
  if (!state?.drawerOpen) return "";
  const idx = state.drawerIndex || { diaries: [], dailyReports: [], topicCards: [], artifacts: [] };
  const mods = state.studio?.modules || {
    records: { icon: "📓", name: "记录与日记" },
    board: { icon: "🗂️", name: "看板" },
    briefs: { icon: "📰", name: "简报库" },
  };
  const tab = normTab(state.drawerTab);
  let subBar = "";
  let bodyHtml = "";

  if (state.drawerSearching) {
    bodyHtml = renderViewFeedback({
      loading: true,
      loadingText: `正在检索「${state.drawerQuery || ""}」…`,
    });
  } else if (state.drawerSearchHits !== null && state.drawerSearchHits !== undefined) {
    if (state.drawerSearchError) {
      bodyHtml = renderViewFeedback({
        error: state.drawerSearchError,
        errorTitle: "搜索失败",
        retryId: "btn-drawer-search-retry",
      });
    } else {
      bodyHtml = state.drawerSearchHits.length
        ? state.drawerSearchHits
            .map(
              (h) => `<button type="button" class="gb-hit-btn" data-hit="${escapeHtml(h.relPath)}">
                <div style="font-weight:600;font-size:12.5px;">${h.private ? `<span style="color:#F59E0B;">🔒 私密</span> · ` : ""}${escapeHtml(h.title)} <span style="color:var(--fg-2);font-weight:400;">· ${escapeHtml(h.group)}</span></div>
                <div style="font-size:11.5px;color:var(--fg-2);margin-top:3px;">${escapeHtml(h.snippet)}</div>
              </button>`
            )
            .join("")
        : renderViewFeedback({
            empty: true,
            emptyTitle: "未搜索到匹配记录",
            emptyDesc: "试试更换关键词，或点击右上角「清除」返回列表。",
          });
    }
  } else if (state.drawerLoading) {
    bodyHtml = renderViewFeedback({ loading: true, loadingText: "正在加载档案与记录…" });
  } else if (tab === "records") {
    const chips = [
      ...(idx.diaries || []).map((d) => ({
        rel: d.relPath,
        label: `${d.private ? "🔒 " : ""}${d.date ? d.date.slice(5) : d.fileName}`,
      })),
      { rel: "diaries/日记总汇编.md", label: "总汇编" },
    ];
    const isReadOnly = Boolean(state.drawerReadOnly);
    const hasDual = Boolean(state.drawerParsedDiary?.verbatim);
    const canMoodRate = !isReadOnly && Boolean(state.drawerRelPath?.startsWith("diaries/entries/"));
    const curMood = state.drawerParsedDiary?.mood ?? null;
    const activeEntryMeta = (idx.diaries || []).find((d) => d.relPath === state.drawerRelPath);
    const isPrivateDiary = Boolean(state.drawerParsedDiary?.private ?? activeEntryMeta?.private);
    const MOOD_TEXTS = { 1: "1 很糟", 2: "2 偏累", 3: "3 平稳", 4: "4 挺好", 5: "5 很棒" };
    subBar = `
      <div class="gb-timeline-strip">
        ${chips.map((c) => `<button type="button" class="gb-day-chip ${c.rel === state.drawerRelPath ? "active" : ""}" data-drel="${escapeHtml(c.rel)}">${escapeHtml(c.label)}</button>`).join("")}
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
        <div class="gb-seg" style="width:auto;">
          <button type="button" class="gb-seg-btn ${state.diaryViewMode !== "verbatim" && (!state.drawerEditing || isReadOnly) ? "active" : ""}" data-dmode="polished">${isReadOnly ? "只读汇总" : "整理稿"}</button>
          ${hasDual ? `<button type="button" class="gb-seg-btn ${state.diaryViewMode === "verbatim" && !state.drawerEditing ? "active" : ""}" data-dmode="verbatim">我的原话</button>` : ""}
          ${isReadOnly ? "" : `<button type="button" class="gb-seg-btn ${state.drawerEditing ? "active" : ""}" data-dmode="edit">编辑</button>`}
        </div>
        ${isReadOnly ? `<span class="gb-badge-sm">只读按需生成</span>` : state.drawerEditing ? `<button type="button" id="btn-d-save" class="gb-mini-btn" style="color:var(--accent)">保存</button>` : ""}
      </div>
      ${
        canMoodRate
          ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;padding:6px 9px;border-radius:9px;background:var(--bg-2);border:1px solid var(--bd);">
              <span style="font-size:11.5px;color:var(--fg-2);">情绪自评</span>
              <div style="display:flex;gap:4px;flex-wrap:wrap;">
                ${[1, 2, 3, 4, 5]
                  .map(
                    (n) => `<button type="button" class="gb-mini-btn ${curMood === n ? "active" : ""}" style="${curMood === n ? "border-color:var(--accent);color:var(--accent);background:var(--accent-soft);" : ""}padding:0 7px;height:24px;font-size:11px;" data-drawer-mood="${n}" title="${MOOD_TEXTS[n]}">${n}</button>`
                  )
                  .join("")}
              </div>
            </div>
            <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;padding:6px 9px;border-radius:9px;background:${isPrivateDiary ? "rgba(245,158,11,0.12)" : "var(--bg-2)"};border:1px solid ${isPrivateDiary ? "rgba(245,158,11,0.45)" : "var(--bd)"};">
              <span style="font-size:11.5px;color:${isPrivateDiary ? "#F59E0B" : "var(--fg-2)"};font-weight:${isPrivateDiary ? "600" : "400"};">
                ${isPrivateDiary ? "🔒 私密（仅本地可读，绝不送模型）" : "🔓 当前可参与反思与摘要"}
              </span>
              <button type="button" id="btn-drawer-toggle-private" class="gb-mini-btn" data-drawer-private="${isPrivateDiary ? "0" : "1"}" style="height:24px;font-size:11px;">
                ${isPrivateDiary ? "设为可参与反思摘要" : "🔒 仅本地私密（不送模型）"}
              </button>
            </div>`
          : ""
      }`;

    if (state.drawerDocError) {
      bodyHtml = renderViewFeedback({
        error: state.drawerDocError,
        errorTitle: "读取记录失败",
        retryId: "btn-drawer-retry",
      });
    } else if (state.drawerEditing && !isReadOnly) {
      bodyHtml = `<textarea id="gb-d-editor" class="gb-input gb-drawer-editor" aria-label="编辑记录全文">${escapeHtml(state.drawerText)}</textarea>`;
    } else if (hasDual && state.diaryViewMode === "verbatim") {
      const pd = state.drawerParsedDiary;
      bodyHtml = `<div class="gb-privacy-blur"><h1>${isPrivateDiary ? `<span class="gb-badge-sm" style="color:#F59E0B;">🔒 私密</span> ` : ""}${escapeHtml(pd.title)} · 语音/文字原话</h1>${renderMdCached(`drawer:${state.drawerRelPath}:verbatim`, pd.verbatim, globalThis.window, { loadedRemoteUrls: state.loadedRemoteImages })}</div>`;
    } else if (hasDual) {
      const pd = state.drawerParsedDiary;
      const tagPills = (pd.tags || []).map((t) => `<span class="gb-badge-sm">#${escapeHtml(t)}</span>`).join(" ");
      bodyHtml = `<div class="gb-privacy-blur"><h1>${isPrivateDiary ? `<span class="gb-badge-sm" style="color:#F59E0B;">🔒 私密</span> ` : ""}${escapeHtml(pd.title)}</h1><div style="margin-bottom:10px;">${tagPills}</div>${renderMdCached(`drawer:${state.drawerRelPath}:polished`, pd.polished, globalThis.window, { loadedRemoteUrls: state.loadedRemoteImages })}</div>`;
    } else if (state.drawerText) {
      bodyHtml = renderMdCached(`drawer:${state.drawerRelPath || "raw"}`, state.drawerText || "", globalThis.window, {
        loadedRemoteUrls: state.loadedRemoteImages,
      });
    } else {
      bodyHtml = renderViewFeedback({
        empty: true,
        emptyTitle: "暂无记录",
        emptyDesc: "和「日记师」聊几句口语原话，会自动沉淀在这里。",
      });
    }
  } else if (tab === "board") {
    const showDone = Boolean(state.showDoneTopics);
    // 统一筛选：进行中严格排除 done 与 published，与后端 counts.topicsTodo 及 Today 保持 100% 一致
    const cards = (idx.topicCards || []).filter((c) =>
      showDone ? ["done", "published"].includes(c.status) : !["done", "published"].includes(c.status)
    );
    const groups = (state.groups || []).filter((g) => g && !g.archived);
    const activeWfGroup = pickWorkflowGroup(state, state.selectedWorkflowGroupId);
    const STAGE_LABELS = {
      todo: ["💡 灵感待定", "var(--fg-2)"],
      drafting: ["✍️ 写稿推进", "#F59E0B"],
      ready: ["📦 定稿待发", "#6366F1"],
      published: ["🚀 已发布", "#10B981"],
      done: ["✓ 已完结", "var(--fg-3)"],
    };
    subBar = `
      <div style="display:flex;gap:6px;flex-wrap:wrap;">
        <input id="gb-new-topic-in" class="gb-input" style="flex:1;min-width:120px;padding:5px 9px;font-size:12px;" placeholder="+ 随手记一条新卡片，回车添加…" />
        <button type="button" id="btn-new-topic-add" class="gb-mini-btn" style="color:var(--accent);font-weight:600;">+ 添加</button>
        <button type="button" id="btn-toggle-done-tp" class="gb-mini-btn">${showDone ? "看进行中" : "已发布/完结"}</button>
      </div>
      ${
        groups.length > 1
          ? `<div style="display:flex;align-items:center;gap:6px;font-size:11.5px;color:var(--fg-2);">
              <span>群聊推进目标：</span>
              <select id="gb-tp-group-sel" class="gb-mini-btn" style="flex:1;min-width:0;" aria-label="选择推进群聊">
                ${groups.map((g) => `<option value="${escapeHtml(g.id)}" ${activeWfGroup?.id === g.id ? "selected" : ""}>${escapeHtml(g.name)} (${g.mode === "pipeline" ? "流水线" : "自由讨论"})</option>`).join("")}
              </select>
            </div>`
          : ""
      }`;
    if (state.drawerIndexError && !(idx.topicCards || []).length) {
      bodyHtml = renderViewFeedback({
        error: state.drawerIndexError,
        errorTitle: "加载看板失败",
        retryId: "btn-drawer-retry",
      });
    } else {
      bodyHtml = cards.length
        ? cards
            .map((c) => {
              const st = c.status || "todo";
              const [stLbl, stCol] = STAGE_LABELS[st] || STAGE_LABELS.todo;
              const isMetOpen = state.topicMetricId === c.id;
              return `<div style="padding:14px;border-radius:13px;background:var(--bg-2);border:1px solid var(--bd);margin-bottom:12px;${st === "done" ? "opacity:0.65;" : ""}">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                <div style="display:flex;gap:5px;align-items:center;">
                  <span class="gb-badge-sm" style="color:var(--accent)">${escapeHtml(c.category)}</span>
                  <span class="gb-badge-sm" style="color:${stCol};">${stLbl}</span>
                </div>
                <div style="display:flex;gap:5px;align-items:center;">
                  <select class="gb-mini-btn" data-tp-stage="${escapeHtml(c.id)}" style="padding:2px 6px;font-size:11px;" aria-label="调整卡片进度">
                    <option value="todo" ${st === "todo" ? "selected" : ""}>💡 待定</option>
                    <option value="drafting" ${st === "drafting" ? "selected" : ""}>✍️ 写稿中</option>
                    <option value="ready" ${st === "ready" ? "selected" : ""}>📦 待发布</option>
                    <option value="published" ${st === "published" ? "selected" : ""}>🚀 已发布</option>
                    <option value="done" ${st === "done" ? "selected" : ""}>✓ 完结</option>
                  </select>
                  <button type="button" class="gb-mini-btn" data-tp-del="${escapeHtml(c.id)}" aria-label="删除看板卡片">${icon("trash", 12)}</button>
                </div>
              </div>
              <div style="font-weight:600;font-size:13.5px;margin:8px 0 5px;line-height:1.45;">${escapeHtml(c.title)}</div>
              ${c.note ? `<div style="font-size:12px;color:var(--fg-2);margin-bottom:8px;line-height:1.55;">${escapeHtml(c.note)}</div>` : ""}
              ${
                c.metrics
                  ? `<div class="gb-row-inline" style="font-size:11px;color:#10B981;margin-bottom:8px;padding:5px 8px;border-radius:8px;background:rgba(16,185,129,0.08);">${icon("barChart", 12)}<span>实测数据：阅读/播放 ${escapeHtml(c.metrics.views || 0)} · 点赞 ${escapeHtml(c.metrics.likes || 0)}${c.metrics.reflection ? ` · ${escapeHtml(c.metrics.reflection)}` : ""}</span></div>`
                  : ""
              }
              <div style="display:flex;gap:7px;flex-wrap:wrap;margin-top:8px;">
                <button type="button" class="gb-mini-btn" data-tp-canvas="${escapeHtml(c.id)}">${icon("fileText", 12)}<span>画布</span></button>
                <button type="button" class="gb-mini-btn" data-tp-outline="${escapeHtml(c.title)}">${icon("edit", 12)}<span>深化</span></button>
                <button type="button" class="gb-mini-btn" data-tp-group="${escapeHtml(c.title)}">${icon("gitBranch", 12)}<span>群聊</span></button>
                <button type="button" class="gb-mini-btn" data-tp-met-tog="${escapeHtml(c.id)}">${icon("barChart", 12)}<span>复盘</span></button>
              </div>
              ${
                isMetOpen
                  ? `<div style="margin-top:8px;padding:8px;border-radius:9px;background:var(--bg-1);border:1px solid var(--accent);display:flex;flex-direction:column;gap:6px;">
                      <div class="gb-form-2col" style="gap:6px;">
                        <input id="tp-m-views-${escapeHtml(c.id)}" class="gb-input" style="padding:4px 7px;font-size:11.5px;" value="${escapeHtml(c.metrics?.views ?? "")}" placeholder="阅读/播放量" />
                        <input id="tp-m-likes-${escapeHtml(c.id)}" class="gb-input" style="padding:4px 7px;font-size:11.5px;" value="${escapeHtml(c.metrics?.likes ?? "")}" placeholder="点赞/互动数" />
                      </div>
                      <input id="tp-m-refl-${escapeHtml(c.id)}" class="gb-input" style="padding:4px 7px;font-size:11.5px;" value="${escapeHtml(c.metrics?.reflection ?? "")}" placeholder="一句话复盘（如：数据曲线开篇完播最高）" />
                      <button type="button" class="gb-btn gb-btn-primary" style="font-size:11.5px;padding:4px 8px;" data-tp-met-save="${escapeHtml(c.id)}">${icon("refresh", 12)}<span>保存数据并回流喂给选题师 & 反思师</span></button>
                    </div>`
                  : ""
              }
            </div>`;
            })
            .join("")
        : renderViewFeedback({
            empty: true,
            emptyTitle: showDone ? "暂无已发布或完结卡片" : "暂无进行中卡片",
            emptyDesc: showDone ? "切换「看进行中」查看当前推进事项。" : "在上方输入框输入一句话，按回车即可新建看板卡片。",
          });
    }
  } else if (tab === "briefs") {
    const chips = (idx.dailyReports || []).slice(0, 30);
    subBar = `<div class="gb-timeline-strip">
      ${chips.map((d) => `<button type="button" class="gb-day-chip ${d.relPath === state.drawerRelPath ? "active" : ""}" data-drel="${escapeHtml(d.relPath)}">${escapeHtml(d.date ? d.date.slice(5) : d.fileName.slice(0, 10))}</button>`).join("")}
    </div>`;
    if (state.drawerDocError) {
      bodyHtml = renderViewFeedback({
        error: state.drawerDocError,
        errorTitle: "读取简报失败",
        retryId: "btn-drawer-retry",
      });
    } else if (state.drawerText) {
      const displayText = /^(digests|reviews\/decisions)\//i.test(String(state.drawerRelPath || ""))
        ? stripLeadingFrontmatter(state.drawerText)
        : state.drawerText;
      bodyHtml = renderMdCached(`drawer:${state.drawerRelPath || "brief"}`, displayText, globalThis.window, {
        loadedRemoteUrls: state.loadedRemoteImages,
      });
    } else {
      bodyHtml = renderViewFeedback({
        empty: true,
        emptyTitle: "暂无每日简报",
        emptyDesc: "点选上方历史日期，或和「选题师」对话生成新简报。",
      });
    }
  } else if (tab === "artifacts") {
    const arts = idx.artifacts || [];
    subBar = `<div style="font-size:11.5px;color:var(--fg-2);">对话或流水线点「存成品」的定稿，独立沉淀于此方便随时取用。</div>`;
    if (state.drawerIndexError && !arts.length) {
      bodyHtml = renderViewFeedback({
        error: state.drawerIndexError,
        errorTitle: "加载成品库失败",
        retryId: "btn-drawer-retry",
      });
    } else {
      bodyHtml = arts.length
        ? arts
            .map(
              (a) => `<div style="padding:10px;border-radius:11px;background:var(--bg-2);border:1px solid var(--bd);margin-bottom:8px;">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:4px;">
                <span class="gb-badge-sm" style="color:var(--accent)">${icon("star", 11)}<span>${escapeHtml(a.sourceRoleName || a.category)}</span></span>
                <div style="display:flex;gap:4px;flex-wrap:wrap;">
                  <button type="button" class="gb-mini-btn" data-art-canvas="${escapeHtml(a.id)}">${icon("fileText", 12)}<span>画布精修</span></button>
                  <button type="button" class="gb-mini-btn" data-art-read="${escapeHtml(a.id)}">阅读</button>
                  <button type="button" class="gb-mini-btn" data-art-copy="${escapeHtml(a.id)}">复制</button>
                  <button type="button" class="gb-mini-btn" data-art-del="${escapeHtml(a.id)}" aria-label="删除成品">${icon("trash", 12)}</button>
                </div>
              </div>
              <div style="font-weight:700;font-size:13px;">${escapeHtml(a.title)}</div>
              <div style="font-size:11.5px;color:var(--fg-2);margin-top:3px;">${escapeHtml(String(a.content || "").slice(0, 90))}…</div>
            </div>`
            )
            .join("")
        : renderViewFeedback({
            empty: true,
            emptyTitle: "暂无成品沉淀",
            emptyDesc: "在任意对话气泡或流水线成稿点「存成品」即可收入。",
          });
    }
  } else if (tab === "memories") {
    const tz = state.studio?.timezone && isValidTimezone(state.studio.timezone) ? state.studio.timezone : undefined;
    const todayIso = getLocalDate(Date.now(), tz);
    const mems = activeBot?.memories || [];
    const pendingMems = activeBot?.pendingMemories || [];
    subBar = `<div style="font-size:11.5px;color:var(--fg-2);">「${escapeHtml(activeBot?.name || "当前角色")}」职能专属记忆（只记录本职责口味与合作默契）：</div>
      <div style="display:flex;gap:5px;flex-wrap:wrap;">
        <input id="gb-new-mem-in" class="gb-input" style="padding:5px 9px;font-size:12px;flex:1;min-width:120px;" placeholder="+ 新增职能偏好（回车保存）…" />
        <select id="gb-mem-exp" class="gb-input" style="width:92px;padding:4px 6px;font-size:11px;" aria-label="记忆有效期">
          <option value="long">长期有效</option>
          <option value="7">7天短期</option>
          <option value="30">30天阶段</option>
        </select>
        <button type="button" id="btn-new-mem-add" class="gb-mini-btn" style="color:var(--accent);font-weight:600;">+ 添加</button>
      </div>`;
    const pendingHtml = pendingMems.length
      ? `<div style="margin-bottom:12px;padding:9px;border-radius:10px;border:1px dashed var(--accent);background:var(--accent-soft);">
          <div style="font-size:11.5px;font-weight:700;color:var(--accent);margin-bottom:6px;">⚠️ 待确认记忆（${pendingMems.length} 条 · 含外部参考资料需确认后写入）</div>
          ${pendingMems
            .map((pm) => {
              const isObj = typeof pm === "object" && pm !== null;
              const pid = isObj ? pm.id || "" : "";
              const ptxt = isObj ? pm.text || "" : String(pm || "");
              return `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 8px;border-radius:8px;background:var(--bg-2);border:1px solid var(--bd);margin-bottom:5px;font-size:12px;">
                <span style="min-width:0;word-break:break-word;">${escapeHtml(ptxt)}</span>
                <div style="display:flex;gap:4px;flex-shrink:0;">
                  <button type="button" class="gb-mini-btn" data-d-pm-act="approve_memory" data-d-pm-id="${escapeHtml(pid)}" data-d-pm-text="${escapeHtml(ptxt)}" style="color:#10B981;">✓ 确认</button>
                  <button type="button" class="gb-mini-btn" data-d-pm-act="reject_memory" data-d-pm-id="${escapeHtml(pid)}" data-d-pm-text="${escapeHtml(ptxt)}">× 忽略</button>
                </div>
              </div>`;
            })
            .join("")}
        </div>`
      : "";
    const memListHtml = mems.length
      ? mems
          .map((m, idxM) => {
            const isObj = typeof m === "object" && m !== null;
            const txt = isObj ? m.text : m;
            const exp = isObj ? m.expiresAt : null;
            const isExp = Boolean(exp && exp < todayIso);
            return `<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 9px;border-radius:9px;background:var(--bg-2);border:1px solid var(--bd);margin-bottom:6px;font-size:12px;${isExp ? "opacity:0.48;" : ""}">
              <div style="min-width:0;">
                <div class="gb-row-inline">${icon("brain", 12)}<span>${escapeHtml(txt)}</span></div>
                ${exp ? `<div style="font-size:10px;color:${isExp ? "#EF4444" : "var(--fg-3)"};margin-top:2px;">${isExp ? `已于 ${escapeHtml(exp)} 自动失效` : `有效期至 ${escapeHtml(exp)}`}</div>` : ""}
              </div>
              <button type="button" class="gb-mini-btn" data-mem-del="${idxM}" aria-label="删除此记忆">${icon("trash", 12)}</button>
            </div>`;
          })
          .join("")
      : !pendingMems.length
      ? renderViewFeedback({
          empty: true,
          emptyTitle: "暂无职能记忆",
          emptyDesc: "在消息上点赞/踩或在此补充即可沉淀角色专属偏好。",
        })
      : "";
    bodyHtml = pendingHtml + memListHtml;
  }

  return `
    <div class="gb-drawer-top">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
        <div class="gb-seg" role="tablist" aria-label="抽屉功能切换" style="flex:1;min-width:0;">
          <button type="button" role="tab" aria-selected="${tab === "records" ? "true" : "false"}" class="gb-seg-btn ${tab === "records" ? "active" : ""}" data-dtab="records">${icon("bookOpen", 13)}<span>记录</span></button>
          <button type="button" role="tab" aria-selected="${tab === "board" ? "true" : "false"}" class="gb-seg-btn ${tab === "board" ? "active" : ""}" data-dtab="board">${icon("kanban", 13)}<span>看板</span></button>
          <button type="button" role="tab" aria-selected="${tab === "briefs" ? "true" : "false"}" class="gb-seg-btn ${tab === "briefs" ? "active" : ""}" data-dtab="briefs">${icon("newspaper", 13)}<span>简报</span></button>
          <button type="button" role="tab" aria-selected="${tab === "artifacts" ? "true" : "false"}" class="gb-seg-btn ${tab === "artifacts" ? "active" : ""}" data-dtab="artifacts">${icon("star", 13)}<span>成品</span></button>
          ${activeBot ? `<button type="button" role="tab" aria-selected="${tab === "memories" ? "true" : "false"}" class="gb-seg-btn ${tab === "memories" ? "active" : ""}" data-dtab="memories">${icon("brain", 13)}<span>${(activeBot.memories || []).length}${(activeBot.pendingMemories || []).length ? `+${activeBot.pendingMemories.length}` : ""}</span></button>` : ""}
        </div>
        <button type="button" id="btn-drawer-close" class="gb-icon-btn" title="关闭 (Esc)" aria-label="关闭右侧档案抽屉">${icon("x", 15)}</button>
      </div>
      <div style="display:flex;gap:6px;">
        <input id="gb-drawer-search" class="gb-input" style="padding:7px 11px;font-size:12.5px;" value="${escapeHtml(state.drawerQuery || "")}" placeholder="搜索记录、看板、简报…" aria-label="搜索工作区档案" />
        <button type="button" id="btn-d-search-go" class="gb-mini-btn" ${state.drawerSearching ? "disabled" : ""}>${state.drawerSearching ? `<span class="gb-spinner" aria-hidden="true"></span>` : icon("search", 12)}<span>${state.drawerSearching ? "检索中" : "搜索"}</span></button>
        ${state.drawerSearchHits !== null && state.drawerSearchHits !== undefined ? `<button type="button" id="btn-d-clear" class="gb-mini-btn">清除</button>` : ""}
      </div>
      ${state.drawerSearchHits === null || state.drawerSearchHits === undefined ? subBar : ""}
    </div>
    <div class="gb-drawer-body" id="gb-drawer-body">${bodyHtml}</div>
  `;
}

export function bindDrawerDOM({
  app,
  state,
  activeBot,
  renderDrawerDOM,
  renderModalHost = null,
  renderMain = null,
  openConfirm = null,
  dispatchToTarget,
  openCanvas,
  refreshBootstrap,
  showToast = defaultShowToast,
}) {
  const host = document.getElementById("gb-drawer-host");
  if (!host || !state.drawerOpen) return;

  const confirmAction = (opts) => {
    if (typeof openConfirm === "function") return openConfirm(opts);
    return openConfirmDialog(state, renderModalHost, opts);
  };

  const syncDrawerIndex = async () => {
    await apiRefreshDrawerIndex({ app, state, renderDrawerDOM, renderMain });
  };

  host.querySelector("#btn-drawer-close")?.addEventListener("click", () => {
    state.drawerOpen = false;
    renderDrawerDOM();
    const togBtn = typeof document !== "undefined" ? document.getElementById("btn-tog-drawer") : null;
    if (togBtn) {
      togBtn.classList.remove("active");
      togBtn.setAttribute("aria-expanded", "false");
    }
  });
  host.querySelector("#btn-drawer-retry")?.addEventListener("click", () => {
    openDrawer(
      { app, state, renderDrawerDOM, showToast },
      { tab: state.drawerTab, relPath: state.drawerRelPath, forceRefreshIndex: true }
    );
  });
  host.querySelectorAll("[data-dtab]").forEach((b) =>
    b.addEventListener("click", () => {
      state.drawerSearchHits = null;
      state.drawerSearchError = "";
      openDrawer({ app, state, renderDrawerDOM, showToast }, { tab: b.dataset.dtab });
    })
  );
  host.querySelectorAll("[data-drel]").forEach((b) =>
    b.addEventListener("click", () =>
      openDrawer({ app, state, renderDrawerDOM, showToast }, { tab: state.drawerTab, relPath: b.dataset.drel })
    )
  );
  host.querySelectorAll("[data-dmode]").forEach((b) =>
    b.addEventListener("click", () => {
      const m = b.dataset.dmode;
      if (m === "edit") {
        if (state.drawerReadOnly) return;
        state.drawerEditing = true;
      } else {
        state.drawerEditing = false;
        state.diaryViewMode = m;
      }
      renderDrawerDOM();
    })
  );
  host.querySelectorAll("[data-drawer-mood]").forEach((b) =>
    b.addEventListener("click", () => {
      if (!state.drawerRelPath || state.drawerReadOnly) return;
      void withButtonBusy(b, "", async () => {
        const n = Number(b.dataset.drawerMood);
        const cur = state.drawerParsedDiary?.mood ?? null;
        const nextMood = cur === n ? null : n;
        const res = await callTool(
          app,
          "app_drawer",
          { action: "set_diary_mood", relPath: state.drawerRelPath, mood: nextMood },
          { actionLabel: "保存情绪自评", showToast }
        );
        if (!res.ok) return;
        await openDrawer(
          { app, state, renderDrawerDOM, showToast },
          { tab: state.drawerTab, relPath: state.drawerRelPath, forceRefreshIndex: true }
        );
        showToast(nextMood ? `✓ 已记录情绪自评 ${nextMood}/5` : "已清除情绪自评");
      });
    })
  );
  host.querySelector("#btn-drawer-toggle-private")?.addEventListener("click", (e) => {
    if (!state.drawerRelPath || state.drawerReadOnly) return;
    const btn = e.currentTarget;
    const nextPriv = btn?.dataset?.drawerPrivate === "1";
    void withButtonBusy(btn, "切换中…", async () => {
      const res = await callTool(
        app,
        "app_drawer",
        { action: "set_diary_private", relPath: state.drawerRelPath, private: nextPriv },
        { actionLabel: "更新日记私密状态", showToast }
      );
      if (!res.ok) return;
      await openDrawer(
        { app, state, renderDrawerDOM, showToast },
        { tab: state.drawerTab, relPath: state.drawerRelPath, forceRefreshIndex: true }
      );
      showToast(nextPriv ? "🔒 已设为仅本地私密（绝不送入模型/摘要/飞书）" : "🔓 已恢复参与反思与摘要");
    });
  });
  host.querySelector("#btn-d-save")?.addEventListener("click", (ev) => {
    if (state.drawerReadOnly) return showToast("只读汇总视图不允许覆盖保存");
    void withButtonBusy(ev.currentTarget, "保存中…", async () => {
      const val = host.querySelector("#gb-d-editor")?.value ?? "";
      const res = await callTool(
        app,
        "app_drawer",
        { action: "save", relPath: state.drawerRelPath, content: val },
        { actionLabel: "保存记录", showToast }
      );
      if (!res.ok) return;
      state.drawerEditing = false;
      await openDrawer(
        { app, state, renderDrawerDOM, showToast },
        { tab: state.drawerTab, relPath: state.drawerRelPath }
      );
      showToast("已保存修改");
    });
  });

  const runSearch = async (q) => {
    state.drawerQuery = q;
    state.drawerSearchError = "";
    if (!q) {
      state.drawerSearching = false;
      state.drawerSearchHits = null;
      renderDrawerDOM();
      return;
    }
    state.drawerSearching = true;
    renderDrawerDOM();
    try {
      const res = await callTool(
        app,
        "app_drawer",
        { action: "search", query: q },
        { silent: true, trackActivity: true, actionLabel: "搜索工作区档案" }
      );
      if (!res.ok) {
        state.drawerSearchHits = [];
        state.drawerSearchError = res.error;
        showToast(`⚠️ 搜索失败：${res.error}`);
      } else {
        state.drawerSearchHits = res.data?.results || [];
      }
    } finally {
      state.drawerSearching = false;
      renderDrawerDOM();
    }
  };

  const sIn = host.querySelector("#gb-drawer-search");
  sIn?.addEventListener("keydown", async (e) => {
    if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;
    await runSearch(sIn.value.trim());
  });
  host.querySelector("#btn-d-search-go")?.addEventListener("click", () => {
    void runSearch((sIn?.value || "").trim());
  });
  host.querySelector("#btn-drawer-search-retry")?.addEventListener("click", () => {
    void runSearch(state.drawerQuery || "");
  });
  host.querySelector("#btn-d-clear")?.addEventListener("click", () => {
    state.drawerQuery = "";
    state.drawerSearching = false;
    state.drawerSearchHits = null;
    state.drawerSearchError = "";
    renderDrawerDOM();
  });
  host.querySelectorAll("[data-hit]").forEach((el) =>
    el.addEventListener("click", () => {
      const rel = el.dataset.hit;
      void withButtonBusy(el, "打开中…", async () => {
        state.drawerSearchHits = null;
        state.drawerSearchError = "";
        const res = await callTool(
          app,
          "app_drawer",
          { action: "read", relPath: rel },
          { actionLabel: "打开命中文档", showToast }
        );
        if (!res.ok) return;
        openDrawer({ app, state, renderDrawerDOM, showToast }, { rawOverride: `# ${rel}\n\n${res.data?.text || ""}` });
      });
    })
  );

  const tpIn = host.querySelector("#gb-new-topic-in");
  const submitNewTopic = (triggerBtn = null) => {
    const title = tpIn?.value.trim() || "";
    if (!title) return showToast("⚠️ 请先输入看板卡片内容");
    void withButtonBusy(triggerBtn || host.querySelector("#btn-new-topic-add"), "添加中…", async () => {
      const res = await callTool(
        app,
        "app_drawer",
        { action: "topic_add", data: { title } },
        { actionLabel: "新增看板卡片", showToast }
      );
      if (!res.ok) return;
      if (tpIn) tpIn.value = "";
      await syncDrawerIndex();
      await refreshBootstrap?.();
      renderDrawerDOM();
      showToast("已加入看板");
    });
  };
  tpIn?.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing || e.keyCode === 229 || !tpIn.value.trim()) return;
    submitNewTopic();
  });
  host.querySelector("#btn-new-topic-add")?.addEventListener("click", (ev) => submitNewTopic(ev.currentTarget));
  host.querySelector("#btn-toggle-done-tp")?.addEventListener("click", () => {
    state.showDoneTopics = !state.showDoneTopics;
    renderDrawerDOM();
  });
  host.querySelector("#gb-tp-group-sel")?.addEventListener("change", (e) => {
    state.selectedWorkflowGroupId = e.target.value;
  });
  host.querySelectorAll("[data-tp-stage]").forEach((sel) =>
    sel.addEventListener("change", async () => {
      sel.disabled = true;
      try {
        const res = await callTool(
          app,
          "app_drawer",
          { action: "topic_update", topicId: sel.dataset.tpStage, data: { status: sel.value } },
          { actionLabel: "更新卡片进度", showToast }
        );
        if (!res.ok) {
          renderDrawerDOM();
          return;
        }
        state.drawerIndex ||= { diaries: [], dailyReports: [], topicCards: [], artifacts: [] };
        state.drawerIndex.topicCards = res.data?.topicCards || [];
        await syncDrawerIndex();
        await refreshBootstrap?.();
        renderDrawerDOM();
        showToast("✓ 已更新看板卡片进度");
      } finally {
        if (sel.isConnected) sel.disabled = false;
      }
    })
  );
  host.querySelectorAll("[data-tp-met-tog]").forEach((b) =>
    b.addEventListener("click", () => {
      state.topicMetricId = state.topicMetricId === b.dataset.tpMetTog ? null : b.dataset.tpMetTog;
      renderDrawerDOM();
    })
  );
  host.querySelectorAll("[data-tp-met-save]").forEach((b) =>
    b.addEventListener("click", () => {
      void withButtonBusy(b, "保存中…", async () => {
        const tid = b.dataset.tpMetSave;
        const views = Number(host.querySelector(`#tp-m-views-${tid}`)?.value || 0);
        const likes = Number(host.querySelector(`#tp-m-likes-${tid}`)?.value || 0);
        const reflection = host.querySelector(`#tp-m-refl-${tid}`)?.value.trim() || "";
        const res = await callTool(
          app,
          "app_drawer",
          {
            action: "topic_update",
            topicId: tid,
            data: { status: "published", feedbackToBots: true, metrics: { views, likes, reflection } },
          },
          { actionLabel: "保存复盘数据", showToast }
        );
        if (!res.ok) return;
        state.drawerIndex ||= { diaries: [], dailyReports: [], topicCards: [], artifacts: [] };
        state.drawerIndex.topicCards = res.data?.topicCards || [];
        state.topicMetricId = null;
        await syncDrawerIndex();
        await refreshBootstrap?.();
        renderDrawerDOM();
        showToast("🔄 已记录真实发布表现，并自动回流给「选题师」与「反思师」！");
      });
    })
  );
  host.querySelectorAll("[data-tp-canvas]").forEach((b) =>
    b.addEventListener("click", () => {
      const card = (state.drawerIndex?.topicCards || []).find((x) => x.id === b.dataset.tpCanvas);
      if (card && openCanvas) {
        openCanvas({
          title: card.title,
          content: `# ${card.title}\n\n**分类**：${card.category}\n**切入要点**：${card.note || "待补充"}\n\n---\n\n`,
          topicId: card.id,
          sourceRoleName: "选题看板",
        });
      }
    })
  );
  host.querySelectorAll("[data-tp-del]").forEach((b) =>
    b.addEventListener("click", () => {
      const tid = b.dataset.tpDel;
      const card = (state.drawerIndex?.topicCards || []).find((x) => x.id === tid);
      confirmAction({
        title: "删除看板卡片",
        message: `确定要删除看板卡片「${card?.title || tid}」吗？删除后无法撤销。`,
        confirmLabel: "确认删除",
        danger: true,
        onConfirm: async () => {
          const res = await callTool(
            app,
            "app_drawer",
            { action: "topic_delete", topicId: tid },
            { actionLabel: "删除看板卡片", showToast }
          );
          if (!res.ok) return;
          state.drawerIndex ||= { diaries: [], dailyReports: [], topicCards: [], artifacts: [] };
          state.drawerIndex.topicCards = res.data?.topicCards || [];
          await syncDrawerIndex();
          await refreshBootstrap?.();
          renderDrawerDOM();
          showToast("已删除看板卡片");
        },
      });
    })
  );
  host.querySelectorAll("[data-tp-outline]").forEach((b) =>
    b.addEventListener("click", () => {
      const topicBot = findBotByRole(state.bots, "topic", { fallbackFirst: false });
      if (!topicBot) {
        showToast("⚠️ 未找到负责看板/选题的可用角色，请先创建或唤醒对应伙伴");
        return;
      }
      dispatchToTarget?.(
        topicBot.id,
        false,
        `请帮我把看板卡片《${b.dataset.tpOutline}》深化拆成可落地的结构方案与前3步动作。`
      );
    })
  );
  host.querySelectorAll("[data-tp-group]").forEach((b) =>
    b.addEventListener("click", () => {
      const grp = pickWorkflowGroup(state, state.selectedWorkflowGroupId);
      if (!grp) {
        showToast("⚠️ 暂无可用协作群聊，请先在侧栏点「+」新建群聊");
        return;
      }
      dispatchToTarget?.(
        grp.id,
        true,
        `请大家协同推进这个卡片：《${b.dataset.tpGroup}》，按分工接力给到可落地定稿。`
      );
    })
  );

  host.querySelectorAll("[data-art-canvas]").forEach((b) =>
    b.addEventListener("click", () => {
      const art = (state.drawerIndex?.artifacts || []).find((x) => x.id === b.dataset.artCanvas);
      if (art && openCanvas) {
        openCanvas({ title: art.title, content: art.content, sourceRoleName: art.sourceRoleName || "成品库" });
      }
    })
  );
  host.querySelectorAll("[data-art-read]").forEach((b) =>
    b.addEventListener("click", () => {
      const art = (state.drawerIndex?.artifacts || []).find((x) => x.id === b.dataset.artRead);
      if (art) openDrawer({ app, state, renderDrawerDOM, showToast }, { rawOverride: `# ${art.title}\n\n${art.content}` });
    })
  );
  host.querySelectorAll("[data-art-copy]").forEach((b) =>
    b.addEventListener("click", async () => {
      const art = (state.drawerIndex?.artifacts || []).find((x) => x.id === b.dataset.artCopy);
      if (!art) return;
      try {
        await navigator.clipboard?.writeText(art.content);
        showToast("已复制成品全文");
      } catch {
        showToast("⚠️ 剪贴板写入失败");
      }
    })
  );
  host.querySelectorAll("[data-art-del]").forEach((b) =>
    b.addEventListener("click", () => {
      const aid = b.dataset.artDel;
      const art = (state.drawerIndex?.artifacts || []).find((x) => x.id === aid);
      confirmAction({
        title: "删除成品",
        message: `确定要删除成品「${art?.title || aid}」吗？此操作将永久删除本地文件。`,
        confirmLabel: "确认删除",
        danger: true,
        onConfirm: async () => {
          const res = await callTool(
            app,
            "app_drawer",
            { action: "artifact_delete", artifactId: aid },
            { actionLabel: "删除成品", showToast }
          );
          if (!res.ok) return;
          state.drawerIndex ||= { diaries: [], dailyReports: [], topicCards: [], artifacts: [] };
          state.drawerIndex.artifacts = res.data?.artifacts || [];
          await syncDrawerIndex();
          await refreshBootstrap?.();
          renderDrawerDOM();
          showToast("已删除成品");
        },
      });
    })
  );

  const memIn = host.querySelector("#gb-new-mem-in");
  const submitNewMem = (triggerBtn = null) => {
    if (!activeBot) return;
    const raw = memIn?.value.trim() || "";
    if (!raw) return showToast("⚠️ 请先输入要添加的职能记忆");
    void withButtonBusy(triggerBtn || host.querySelector("#btn-new-mem-add"), "添加中…", async () => {
      const expVal = host.querySelector("#gb-mem-exp")?.value || "long";
      let item = raw;
      if (expVal !== "long") {
        const days = Number(expVal);
        const tz = state.studio?.timezone && isValidTimezone(state.studio.timezone) ? state.studio.timezone : undefined;
        const expDate = getLocalDate(Date.now() + days * 86400 * 1000, tz);
        item = {
          id: `cm-${Date.now()}`,
          text: item,
          createdAt: getLocalDate(Date.now(), tz),
          expiresAt: expDate,
          kind: "short",
          source: "drawer",
          status: "active",
        };
      }
      const next = [...(activeBot.memories || []), item];
      const res = await callTool(
        app,
        "app_manage_bot",
        { action: "update_memories", botId: activeBot.id, data: { memories: next } },
        { actionLabel: "添加角色记忆", showToast }
      );
      if (!res.ok) return;
      if (memIn) memIn.value = "";
      await refreshBootstrap?.();
      renderDrawerDOM();
      showToast("已添加本角色职能记忆");
    });
  };
  memIn?.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing || e.keyCode === 229 || !memIn.value.trim() || !activeBot) return;
    submitNewMem();
  });
  host.querySelector("#btn-new-mem-add")?.addEventListener("click", (ev) => submitNewMem(ev.currentTarget));
  host.querySelectorAll("[data-mem-del]").forEach((b) =>
    b.addEventListener("click", () => {
      if (!activeBot) return;
      const idxDel = Number(b.dataset.memDel);
      const memItem = (activeBot.memories || [])[idxDel];
      const preview = typeof memItem === "object" && memItem ? memItem.text : String(memItem || "");
      confirmAction({
        title: "删除职能记忆",
        message: `确定要删除这条记忆吗？「${preview.slice(0, 60)}」`,
        confirmLabel: "确认删除",
        danger: true,
        onConfirm: async () => {
          const next = (activeBot.memories || []).filter((_, i) => i !== idxDel);
          const res = await callTool(
            app,
            "app_manage_bot",
            { action: "update_memories", botId: activeBot.id, data: { memories: next } },
            { actionLabel: "删除角色记忆", showToast }
          );
          if (!res.ok) return;
          await refreshBootstrap?.();
          renderDrawerDOM();
          showToast("已删除职能记忆");
        },
      });
    })
  );
  host.querySelectorAll("[data-d-pm-act]").forEach((b) =>
    b.addEventListener("click", () => {
      if (!activeBot) return;
      const act = b.dataset.dPmAct;
      void withButtonBusy(b, act === "approve_memory" ? "确认中…" : "忽略中…", async () => {
        const res = await callTool(
          app,
          "app_manage_bot",
          {
            action: act,
            botId: activeBot.id,
            memoryId: b.dataset.dPmId || undefined,
            text: b.dataset.dPmText || undefined,
          },
          { actionLabel: act === "approve_memory" ? "确认记忆" : "忽略记忆", showToast }
        );
        if (!res.ok) return;
        await refreshBootstrap?.();
        renderDrawerDOM();
        showToast(act === "approve_memory" ? "✓ 已确认写入职能记忆" : "已忽略该条待确认记忆");
      });
    })
  );
  host.querySelectorAll("a").forEach((a) =>
    a.addEventListener("click", (e) => {
      const href = a.getAttribute("href") || "";
      if (href.startsWith("http://") || href.startsWith("https://")) {
        e.preventDefault();
        app.openLink?.({ url: href }).catch(() => {});
      }
    })
  );
  bindRemoteImageButtons(host, (safeUrl) => {
    state.loadedRemoteImages?.add(safeUrl);
  });
}
