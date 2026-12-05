import { bindRemoteImageButtons, escapeHtml, renderMd } from "./ui/markdown.js";
import { icon } from "./icons.js";
import { getLocalDate, isValidTimezone } from "./lib/time.mjs";

export { escapeHtml };

function normTab(t) {
  if (t === "diaries") return "records";
  if (t === "topics") return "board";
  if (t === "daily") return "briefs";
  return t || "records";
}

export async function openDrawer({ app, state, renderDrawerDOM }, { tab, relPath, rawOverride } = {}) {
  state.drawerOpen = true;
  if (tab) state.drawerTab = normTab(tab);
  else if (relPath?.startsWith("diaries/")) state.drawerTab = "records";
  else if (relPath?.startsWith("topics/daily/")) state.drawerTab = "briefs";

  if (!state.drawerIndex) {
    const res = await app.callServerTool({ name: "app_drawer", arguments: { action: "index" } });
    state.drawerIndex = res.structuredContent;
  }

  if (rawOverride) {
    state.drawerTab = "briefs";
    state.drawerRelPath = "__inline__";
    state.drawerText = rawOverride;
    state.drawerParsedDiary = null;
    state.drawerReadOnly = false;
    state.drawerEditing = false;
    renderDrawerDOM();
    return;
  }

  if (state.drawerTab === "records" || state.drawerTab === "briefs") {
    const target =
      relPath ||
      (state.drawerTab === "records"
        ? state.drawerIndex?.diaries?.[0]?.relPath || "diaries/日记总汇编.md"
        : state.drawerIndex?.dailyReports?.[0]?.relPath);
    if (target && target !== "__inline__") {
      state.drawerRelPath = target;
      state.drawerEditing = false;
      const doc = (
        await app.callServerTool({ name: "app_drawer", arguments: { action: "read", relPath: target } })
      ).structuredContent;
      state.drawerText = doc?.text || "";
      state.drawerParsedDiary = doc?.parsedDiary || null;
      state.drawerReadOnly = Boolean(doc?.readOnly);
    }
  }
  renderDrawerDOM();
}

export function renderDrawerInner(state, activeBot) {
  if (!state.drawerOpen) return "";
  const idx = state.drawerIndex || { diaries: [], dailyReports: [], topicCards: [], artifacts: [] };
  const mods = state.studio?.modules || {
    records: { icon: "📓", name: "记录与日记" },
    board: { icon: "🗂️", name: "看板" },
    briefs: { icon: "📰", name: "简报库" },
  };
  const tab = normTab(state.drawerTab);
  let subBar = "";
  let bodyHtml = "";

  if (state.drawerSearchHits !== null) {
    bodyHtml = state.drawerSearchHits.length
      ? state.drawerSearchHits
          .map(
            (h) => `<div style="padding:9px;border-radius:10px;background:var(--bg-2);border:1px solid var(--bd);margin-bottom:8px;cursor:pointer;" data-hit="${escapeHtml(h.relPath)}">
              <div style="font-weight:600;font-size:12.5px;">${escapeHtml(h.title)} <span style="color:var(--fg-2);font-weight:400;">· ${escapeHtml(h.group)}</span></div>
              <div style="font-size:11.5px;color:var(--fg-2);margin-top:3px;">${escapeHtml(h.snippet)}</div>
            </div>`
          )
          .join("")
      : `<div style="text-align:center;color:var(--fg-2);padding:28px;">未搜索到匹配记录</div>`;
  } else if (tab === "records") {
    const chips = [
      ...(idx.diaries || []).map((d) => ({ rel: d.relPath, label: d.date ? d.date.slice(5) : d.fileName })),
      { rel: "diaries/日记总汇编.md", label: "总汇编" },
    ];
    const isReadOnly = Boolean(state.drawerReadOnly);
    const hasDual = Boolean(state.drawerParsedDiary?.verbatim);
    const canMoodRate = !isReadOnly && Boolean(state.drawerRelPath?.startsWith("diaries/entries/"));
    const curMood = state.drawerParsedDiary?.mood ?? null;
    const MOOD_TEXTS = { 1: "1 很糟", 2: "2 偏累", 3: "3 平稳", 4: "4 挺好", 5: "5 很棒" };
    subBar = `
      <div class="gb-timeline-strip">
        ${chips.map((c) => `<button class="gb-day-chip ${c.rel === state.drawerRelPath ? "active" : ""}" data-drel="${escapeHtml(c.rel)}">${escapeHtml(c.label)}</button>`).join("")}
      </div>
      <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
        <div class="gb-seg" style="width:auto;">
          <button class="gb-seg-btn ${state.diaryViewMode !== "verbatim" && (!state.drawerEditing || isReadOnly) ? "active" : ""}" data-dmode="polished">${isReadOnly ? "只读汇总" : "整理稿"}</button>
          ${hasDual ? `<button class="gb-seg-btn ${state.diaryViewMode === "verbatim" && !state.drawerEditing ? "active" : ""}" data-dmode="verbatim">我的原话</button>` : ""}
          ${isReadOnly ? "" : `<button class="gb-seg-btn ${state.drawerEditing ? "active" : ""}" data-dmode="edit">编辑</button>`}
        </div>
        ${isReadOnly ? `<span class="gb-badge-sm">只读按需生成</span>` : state.drawerEditing ? `<button id="btn-d-save" class="gb-mini-btn" style="color:var(--accent)">保存</button>` : ""}
      </div>
      ${
        canMoodRate
          ? `<div style="display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;padding:6px 9px;border-radius:9px;background:var(--bg-2);border:1px solid var(--bd);">
              <span style="font-size:11.5px;color:var(--fg-2);">情绪自评</span>
              <div style="display:flex;gap:4px;flex-wrap:wrap;">
                ${[1, 2, 3, 4, 5]
                  .map(
                    (n) => `<button class="gb-mini-btn ${curMood === n ? "active" : ""}" style="${curMood === n ? "border-color:var(--accent);color:var(--accent);background:var(--accent-soft);" : ""}padding:0 7px;height:24px;font-size:11px;" data-drawer-mood="${n}" title="${MOOD_TEXTS[n]}">${n}</button>`
                  )
                  .join("")}
              </div>
            </div>`
          : ""
      }`;

    if (state.drawerEditing && !isReadOnly) {
      bodyHtml = `<textarea id="gb-d-editor" class="gb-input" style="height:calc(100vh - 210px);font-family:monospace;">${escapeHtml(state.drawerText)}</textarea>`;
    } else if (hasDual && state.diaryViewMode === "verbatim") {
      const pd = state.drawerParsedDiary;
      bodyHtml = `<div class="gb-privacy-blur"><h1>${escapeHtml(pd.title)} · 语音/文字原话</h1>${renderMd(pd.verbatim)}</div>`;
    } else if (hasDual) {
      const pd = state.drawerParsedDiary;
      const tagPills = (pd.tags || []).map((t) => `<span class="gb-badge-sm">#${escapeHtml(t)}</span>`).join(" ");
      bodyHtml = `<div class="gb-privacy-blur"><h1>${escapeHtml(pd.title)}</h1><div style="margin-bottom:10px;">${tagPills}</div>${renderMd(pd.polished)}</div>`;
    } else {
      bodyHtml = renderMd(state.drawerText || "");
    }
  } else if (tab === "board") {
    const showDone = Boolean(state.showDoneTopics);
    const cards = (idx.topicCards || []).filter((c) => (showDone ? ["done", "published"].includes(c.status) : c.status !== "done"));
    const STAGE_LABELS = {
      todo: ["💡 灵感待定", "var(--fg-2)"],
      drafting: ["✍️ 写稿推进", "#F59E0B"],
      ready: ["📦 定稿待发", "#6366F1"],
      published: ["🚀 已发布", "#10B981"],
      done: ["✓ 已完结", "var(--fg-3)"],
    };
    subBar = `
      <div style="display:flex;gap:6px;">
        <input id="gb-new-topic-in" class="gb-input" style="padding:5px 9px;font-size:12px;" placeholder="+ 随手记一条新卡片，回车添加…" />
        <button id="btn-toggle-done-tp" class="gb-mini-btn">${showDone ? "看进行中" : "已发布/完结"}</button>
      </div>`;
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
                  <select class="gb-mini-btn" data-tp-stage="${escapeHtml(c.id)}" style="padding:2px 6px;font-size:11px;">
                    <option value="todo" ${st === "todo" ? "selected" : ""}>💡 待定</option>
                    <option value="drafting" ${st === "drafting" ? "selected" : ""}>✍️ 写稿中</option>
                    <option value="ready" ${st === "ready" ? "selected" : ""}>📦 待发布</option>
                    <option value="published" ${st === "published" ? "selected" : ""}>🚀 已发布</option>
                    <option value="done" ${st === "done" ? "selected" : ""}>✓ 完结</option>
                  </select>
                  <button class="gb-mini-btn" data-tp-del="${escapeHtml(c.id)}">×</button>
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
                <button class="gb-mini-btn" data-tp-canvas="${escapeHtml(c.id)}">${icon("fileText", 12)}<span>画布</span></button>
                <button class="gb-mini-btn" data-tp-outline="${escapeHtml(c.title)}">${icon("edit", 12)}<span>深化</span></button>
                <button class="gb-mini-btn" data-tp-group="${escapeHtml(c.title)}">${icon("gitBranch", 12)}<span>群聊</span></button>
                <button class="gb-mini-btn" data-tp-met-tog="${escapeHtml(c.id)}">${icon("barChart", 12)}<span>复盘</span></button>
              </div>
              ${
                isMetOpen
                  ? `<div style="margin-top:8px;padding:8px;border-radius:9px;background:var(--bg-1);border:1px solid var(--accent);display:flex;flex-direction:column;gap:6px;">
                      <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px;">
                        <input id="tp-m-views-${escapeHtml(c.id)}" class="gb-input" style="padding:4px 7px;font-size:11.5px;" value="${escapeHtml(c.metrics?.views ?? "")}" placeholder="阅读/播放量" />
                        <input id="tp-m-likes-${escapeHtml(c.id)}" class="gb-input" style="padding:4px 7px;font-size:11.5px;" value="${escapeHtml(c.metrics?.likes ?? "")}" placeholder="点赞/互动数" />
                      </div>
                      <input id="tp-m-refl-${escapeHtml(c.id)}" class="gb-input" style="padding:4px 7px;font-size:11.5px;" value="${escapeHtml(c.metrics?.reflection ?? "")}" placeholder="一句话复盘（如：数据曲线开篇完播最高）" />
                      <button class="gb-btn gb-btn-primary" style="font-size:11.5px;padding:4px 8px;" data-tp-met-save="${escapeHtml(c.id)}">${icon("refresh", 12)}<span>保存数据并回流喂给选题师 & 反思师</span></button>
                    </div>`
                  : ""
              }
            </div>`;
          })
          .join("")
      : `<div style="text-align:center;color:var(--fg-2);padding:24px;">暂无卡片</div>`;
  } else if (tab === "briefs") {
    const chips = (idx.dailyReports || []).slice(0, 30);
    subBar = `<div class="gb-timeline-strip">
      ${chips.map((d) => `<button class="gb-day-chip ${d.relPath === state.drawerRelPath ? "active" : ""}" data-drel="${escapeHtml(d.relPath)}">${escapeHtml(d.date ? d.date.slice(5) : d.fileName.slice(0, 10))}</button>`).join("")}
    </div>`;
    bodyHtml = renderMd(state.drawerText || "_选择一期简报查看_");
  } else if (tab === "artifacts") {
    const arts = idx.artifacts || [];
    subBar = `<div style="font-size:11.5px;color:var(--fg-2);">对话或流水线点「存成品」的定稿，独立沉淀于此方便随时取用。</div>`;
    bodyHtml = arts.length
      ? arts
          .map(
            (a) => `<div style="padding:10px;border-radius:11px;background:var(--bg-2);border:1px solid var(--bd);margin-bottom:8px;">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:4px;">
                <span class="gb-badge-sm" style="color:var(--accent)">${icon("star", 11)}<span>${escapeHtml(a.sourceRoleName || a.category)}</span></span>
                <div style="display:flex;gap:4px;">
                  <button class="gb-mini-btn" data-art-canvas="${escapeHtml(a.id)}">${icon("fileText", 12)}<span>画布精修</span></button>
                  <button class="gb-mini-btn" data-art-read="${escapeHtml(a.id)}">阅读</button>
                  <button class="gb-mini-btn" data-art-copy="${escapeHtml(a.id)}">复制</button>
                  <button class="gb-mini-btn" data-art-del="${escapeHtml(a.id)}">${icon("x", 12)}</button>
                </div>
              </div>
              <div style="font-weight:700;font-size:13px;">${escapeHtml(a.title)}</div>
              <div style="font-size:11.5px;color:var(--fg-2);margin-top:3px;">${escapeHtml(a.content.slice(0, 90))}…</div>
            </div>`
          )
          .join("")
      : `<div style="text-align:center;color:var(--fg-2);padding:26px;">暂无成品沉淀<br/><span style="font-size:11px;">在任意对话气泡或流水线成稿点「存成品」即可收入</span></div>`;
  } else if (tab === "memories") {
    const tz = state.studio?.timezone && isValidTimezone(state.studio.timezone) ? state.studio.timezone : undefined;
    const todayIso = getLocalDate(Date.now(), tz);
    const mems = activeBot?.memories || [];
    const pendingMems = activeBot?.pendingMemories || [];
    subBar = `<div style="font-size:11.5px;color:var(--fg-2);">「${escapeHtml(activeBot?.name || "当前角色")}」职能专属记忆（只记录本职责口味与合作默契）：</div>
      <div style="display:flex;gap:5px;">
        <input id="gb-new-mem-in" class="gb-input" style="padding:5px 9px;font-size:12px;flex:1;" placeholder="+ 新增职能偏好（回车保存）…" />
        <select id="gb-mem-exp" class="gb-input" style="width:92px;padding:4px 6px;font-size:11px;">
          <option value="long">长期有效</option>
          <option value="7">7天短期</option>
          <option value="30">30天阶段</option>
        </select>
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
                  <button class="gb-mini-btn" data-d-pm-act="approve_memory" data-d-pm-id="${escapeHtml(pid)}" data-d-pm-text="${escapeHtml(ptxt)}" style="color:#10B981;">✓ 确认</button>
                  <button class="gb-mini-btn" data-d-pm-act="reject_memory" data-d-pm-id="${escapeHtml(pid)}" data-d-pm-text="${escapeHtml(ptxt)}">× 忽略</button>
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
              <button class="gb-mini-btn" data-mem-del="${idxM}">${icon("x", 12)}</button>
            </div>`;
          })
          .join("")
      : !pendingMems.length
      ? `<div style="text-align:center;color:var(--fg-2);padding:24px;">暂无职能记忆，在消息上点赞/踩或在此补充即可</div>`
      : "";
    bodyHtml = pendingHtml + memListHtml;
  }

  return `
    <div class="gb-drawer-top">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
        <div class="gb-seg" style="flex:1;">
          <button class="gb-seg-btn ${tab === "records" ? "active" : ""}" data-dtab="records">${icon("bookOpen", 13)}<span>记录</span></button>
          <button class="gb-seg-btn ${tab === "board" ? "active" : ""}" data-dtab="board">${icon("kanban", 13)}<span>看板</span></button>
          <button class="gb-seg-btn ${tab === "briefs" ? "active" : ""}" data-dtab="briefs">${icon("newspaper", 13)}<span>简报</span></button>
          <button class="gb-seg-btn ${tab === "artifacts" ? "active" : ""}" data-dtab="artifacts">${icon("star", 13)}<span>成品</span></button>
          ${activeBot ? `<button class="gb-seg-btn ${tab === "memories" ? "active" : ""}" data-dtab="memories">${icon("brain", 13)}<span>${(activeBot.memories || []).length}${(activeBot.pendingMemories || []).length ? `+${activeBot.pendingMemories.length}` : ""}</span></button>` : ""}
        </div>
        <button id="btn-drawer-close" class="gb-icon-btn" title="关闭">${icon("x", 15)}</button>
      </div>
      <div style="display:flex;gap:6px;">
        <input id="gb-drawer-search" class="gb-input" style="padding:7px 11px;font-size:12.5px;" value="${escapeHtml(state.drawerQuery)}" placeholder="搜索记录、看板、简报…" />
        ${state.drawerSearchHits !== null ? `<button id="btn-d-clear" class="gb-mini-btn">清除</button>` : ""}
      </div>
      ${state.drawerSearchHits === null ? subBar : ""}
    </div>
    <div class="gb-drawer-body" id="gb-drawer-body">${bodyHtml}</div>
  `;
}

export function bindDrawerDOM({ app, state, activeBot, renderDrawerDOM, dispatchToTarget, openCanvas, refreshBootstrap, showToast }) {
  const host = document.getElementById("gb-drawer-host");
  if (!host || !state.drawerOpen) return;

  host.querySelector("#btn-drawer-close")?.addEventListener("click", () => { state.drawerOpen = false; renderDrawerDOM(); });
  host.querySelectorAll("[data-dtab]").forEach((b) => b.addEventListener("click", () => { state.drawerSearchHits = null; openDrawer({ app, state, renderDrawerDOM }, { tab: b.dataset.dtab }); }));
  host.querySelectorAll("[data-drel]").forEach((b) => b.addEventListener("click", () => openDrawer({ app, state, renderDrawerDOM }, { tab: state.drawerTab, relPath: b.dataset.drel })));
  host.querySelectorAll("[data-dmode]").forEach((b) => b.addEventListener("click", () => {
    const m = b.dataset.dmode;
    if (m === "edit") {
      if (state.drawerReadOnly) return;
      state.drawerEditing = true;
    } else {
      state.drawerEditing = false;
      state.diaryViewMode = m;
    }
    renderDrawerDOM();
  }));
  host.querySelectorAll("[data-drawer-mood]").forEach((b) =>
    b.addEventListener("click", async () => {
      if (!state.drawerRelPath || state.drawerReadOnly) return;
      const n = Number(b.dataset.drawerMood);
      const cur = state.drawerParsedDiary?.mood ?? null;
      const nextMood = cur === n ? null : n;
      const res = await app.callServerTool({
        name: "app_drawer",
        arguments: { action: "set_diary_mood", relPath: state.drawerRelPath, mood: nextMood },
      });
      const sc = res.structuredContent || {};
      if (sc.ok === false) {
        showToast("⚠️ " + (sc.message || "保存情绪自评失败"));
        return;
      }
      state.drawerIndex = null;
      await openDrawer({ app, state, renderDrawerDOM }, { tab: state.drawerTab, relPath: state.drawerRelPath });
      showToast(nextMood ? `✓ 已记录情绪自评 ${nextMood}/5` : "已清除情绪自评");
    })
  );
  host.querySelector("#btn-d-save")?.addEventListener("click", async () => {
    if (state.drawerReadOnly) return showToast("只读汇总视图不允许覆盖保存");
    const val = host.querySelector("#gb-d-editor")?.value ?? "";
    const res = await app.callServerTool({ name: "app_drawer", arguments: { action: "save", relPath: state.drawerRelPath, content: val } });
    if (res.structuredContent?.ok === false) {
      showToast("⚠️ " + (res.structuredContent?.message || "保存失败"));
      return;
    }
    state.drawerEditing = false;
    await openDrawer({ app, state, renderDrawerDOM }, { tab: state.drawerTab, relPath: state.drawerRelPath });
    showToast("已保存修改");
  });

  const sIn = host.querySelector("#gb-drawer-search");
  sIn?.addEventListener("keydown", async (e) => {
    if (e.key !== "Enter") return;
    state.drawerQuery = sIn.value.trim();
    if (!state.drawerQuery) { state.drawerSearchHits = null; renderDrawerDOM(); return; }
    const res = await app.callServerTool({ name: "app_drawer", arguments: { action: "search", query: state.drawerQuery } });
    state.drawerSearchHits = res.structuredContent?.results || [];
    renderDrawerDOM();
  });
  host.querySelector("#btn-d-clear")?.addEventListener("click", () => { state.drawerQuery = ""; state.drawerSearchHits = null; renderDrawerDOM(); });
  host.querySelectorAll("[data-hit]").forEach((el) => el.addEventListener("click", async () => {
    const rel = el.dataset.hit;
    state.drawerSearchHits = null;
    const doc = (await app.callServerTool({ name: "app_drawer", arguments: { action: "read", relPath: rel } })).structuredContent;
    openDrawer({ app, state, renderDrawerDOM }, { rawOverride: `# ${rel}\n\n${doc?.text || ""}` });
  }));

  const tpIn = host.querySelector("#gb-new-topic-in");
  tpIn?.addEventListener("keydown", async (e) => {
    if (e.key !== "Enter" || e.isComposing || !tpIn.value.trim()) return;
    await app.callServerTool({ name: "app_drawer", arguments: { action: "topic_add", data: { title: tpIn.value.trim() } } });
    state.drawerIndex = (await app.callServerTool({ name: "app_drawer", arguments: { action: "index" } })).structuredContent;
    await refreshBootstrap();
    renderDrawerDOM();
    showToast("已加入看板");
  });
  host.querySelector("#btn-toggle-done-tp")?.addEventListener("click", () => { state.showDoneTopics = !state.showDoneTopics; renderDrawerDOM(); });
  host.querySelectorAll("[data-tp-stage]").forEach((sel) => sel.addEventListener("change", async () => {
    const res = await app.callServerTool({ name: "app_drawer", arguments: { action: "topic_update", topicId: sel.dataset.tpStage, data: { status: sel.value } } });
    state.drawerIndex.topicCards = res.structuredContent?.topicCards || [];
    await refreshBootstrap();
    renderDrawerDOM();
  }));
  host.querySelectorAll("[data-tp-met-tog]").forEach((b) => b.addEventListener("click", () => {
    state.topicMetricId = state.topicMetricId === b.dataset.tpMetTog ? null : b.dataset.tpMetTog;
    renderDrawerDOM();
  }));
  host.querySelectorAll("[data-tp-met-save]").forEach((b) => b.addEventListener("click", async () => {
    const tid = b.dataset.tpMetSave;
    const views = Number(host.querySelector(`#tp-m-views-${tid}`)?.value || 0);
    const likes = Number(host.querySelector(`#tp-m-likes-${tid}`)?.value || 0);
    const reflection = host.querySelector(`#tp-m-refl-${tid}`)?.value.trim() || "";
    const res = await app.callServerTool({
      name: "app_drawer",
      arguments: {
        action: "topic_update",
        topicId: tid,
        data: { status: "published", feedbackToBots: true, metrics: { views, likes, reflection } },
      },
    });
    state.drawerIndex.topicCards = res.structuredContent?.topicCards || [];
    state.topicMetricId = null;
    await refreshBootstrap();
    renderDrawerDOM();
    showToast("🔄 已记录真实发布表现，并自动回流给「选题师」与「反思师」！");
  }));
  host.querySelectorAll("[data-tp-canvas]").forEach((b) => b.addEventListener("click", () => {
    const card = (state.drawerIndex?.topicCards || []).find((x) => x.id === b.dataset.tpCanvas);
    if (card && openCanvas) {
      openCanvas({ title: card.title, content: `# ${card.title}\n\n**分类**：${card.category}\n**切入要点**：${card.note || "待补充"}\n\n---\n\n`, topicId: card.id, sourceRoleName: "选题看板" });
    }
  }));
  host.querySelectorAll("[data-tp-done]").forEach((b) => b.addEventListener("click", async () => {
    const res = await app.callServerTool({ name: "app_drawer", arguments: { action: "topic_status", topicId: b.dataset.tpDone, status: b.dataset.st } });
    state.drawerIndex.topicCards = res.structuredContent?.topicCards || [];
    await refreshBootstrap();
    renderDrawerDOM();
  }));
  host.querySelectorAll("[data-tp-del]").forEach((b) => b.addEventListener("click", async () => {
    const res = await app.callServerTool({ name: "app_drawer", arguments: { action: "topic_delete", topicId: b.dataset.tpDel } });
    state.drawerIndex.topicCards = res.structuredContent?.topicCards || [];
    await refreshBootstrap();
    renderDrawerDOM();
  }));
  host.querySelectorAll("[data-tp-outline]").forEach((b) => b.addEventListener("click", () => {
    const topicBot = state.bots.find((x) => !x.archived && x.drawerKind === "topic") || state.bots[0];
    if (topicBot) dispatchToTarget(topicBot.id, false, `请帮我把看板卡片《${b.dataset.tpOutline}》深化拆成可落地的结构方案与前3步动作。`);
  }));
  host.querySelectorAll("[data-tp-group]").forEach((b) => b.addEventListener("click", () => {
    const grp = state.groups[0];
    if (grp) dispatchToTarget(grp.id, true, `请大家协同推进这个卡片：《${b.dataset.tpGroup}》，按分工接力给到可落地定稿。`);
  }));

  host.querySelectorAll("[data-art-canvas]").forEach((b) => b.addEventListener("click", () => {
    const art = (state.drawerIndex?.artifacts || []).find((x) => x.id === b.dataset.artCanvas);
    if (art && openCanvas) openCanvas({ title: art.title, content: art.content, sourceRoleName: art.sourceRoleName || "成品库" });
  }));

  host.querySelectorAll("[data-art-read]").forEach((b) => b.addEventListener("click", () => {
    const art = (state.drawerIndex?.artifacts || []).find((x) => x.id === b.dataset.artRead);
    if (art) openDrawer({ app, state, renderDrawerDOM }, { rawOverride: `# ${art.title}\n\n${art.content}` });
  }));
  host.querySelectorAll("[data-art-copy]").forEach((b) => b.addEventListener("click", async () => {
    const art = (state.drawerIndex?.artifacts || []).find((x) => x.id === b.dataset.artCopy);
    if (art) { await navigator.clipboard?.writeText(art.content); showToast("已复制成品全文"); }
  }));
  host.querySelectorAll("[data-art-del]").forEach((b) => b.addEventListener("click", async () => {
    const res = await app.callServerTool({ name: "app_drawer", arguments: { action: "artifact_delete", artifactId: b.dataset.artDel } });
    state.drawerIndex.artifacts = res.structuredContent?.artifacts || [];
    await refreshBootstrap();
    renderDrawerDOM();
  }));

  const memIn = host.querySelector("#gb-new-mem-in");
  memIn?.addEventListener("keydown", async (e) => {
    if (e.key !== "Enter" || e.isComposing || !memIn.value.trim() || !activeBot) return;
    const expVal = host.querySelector("#gb-mem-exp")?.value || "long";
    let item = memIn.value.trim();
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
    await app.callServerTool({ name: "app_manage_bot", arguments: { action: "update_memories", botId: activeBot.id, data: { memories: next } } });
    await refreshBootstrap();
    renderDrawerDOM();
    showToast("已添加本角色职能记忆");
  });
  host.querySelectorAll("[data-mem-del]").forEach((b) => b.addEventListener("click", async () => {
    if (!activeBot) return;
    const next = (activeBot.memories || []).filter((_, i) => i !== Number(b.dataset.memDel));
    await app.callServerTool({ name: "app_manage_bot", arguments: { action: "update_memories", botId: activeBot.id, data: { memories: next } } });
    await refreshBootstrap();
    renderDrawerDOM();
  }));
  host.querySelectorAll("[data-d-pm-act]").forEach((b) => b.addEventListener("click", async () => {
    if (!activeBot) return;
    const act = b.dataset.dPmAct;
    await app.callServerTool({
      name: "app_manage_bot",
      arguments: {
        action: act,
        botId: activeBot.id,
        memoryId: b.dataset.dPmId || undefined,
        text: b.dataset.dPmText || undefined,
      },
    });
    await refreshBootstrap();
    renderDrawerDOM();
    showToast(act === "approve_memory" ? "✓ 已确认写入职能记忆" : "已忽略该条待确认记忆");
  }));
  host.querySelectorAll("a").forEach((a) => a.addEventListener("click", (e) => {
    const href = a.getAttribute("href") || "";
    if (href.startsWith("http://") || href.startsWith("https://")) { e.preventDefault(); app.openLink({ url: href }).catch(() => {}); }
  }));
  bindRemoteImageButtons(host);
}
