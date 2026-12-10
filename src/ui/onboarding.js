import { ROLE_PACKS } from "../lib/role-packs.mjs";
import { getSystemTimezone, isValidTimezone } from "../lib/time.mjs";
import { icon } from "../icons.js";
import { callTool } from "./api.js";
import {
  attachFocusTrap,
  getFocusableElements,
  manageDialogFocus,
  showToast as defaultShowToast,
} from "./common.js";
import { escapeHtml } from "./markdown.js";

const ONB_TIMEZONE_PRESETS = [
  ["", "跟随系统时区"],
  ["Asia/Shanghai", "Asia/Shanghai (UTC+8 中国标准时间)"],
  ["Asia/Tokyo", "Asia/Tokyo (UTC+9 日本标准时间)"],
  ["Asia/Singapore", "Asia/Singapore (UTC+8 新加坡时间)"],
  ["Asia/Hong_Kong", "Asia/Hong_Kong (UTC+8 香港时间)"],
  ["Europe/London", "Europe/London (伦敦时间)"],
  ["America/New_York", "America/New_York (美东时间)"],
  ["America/Los_Angeles", "America/Los_Angeles (美西时间)"],
  ["UTC", "UTC (协调世界时)"],
];

export function shouldShowOnboarding(state) {
  if (!state || state.recoveryMode) return false;
  if (state.onboardingForceOpen) return true;
  if (state.bootLoading || state.bootError) return false;
  const st = state.studio;
  if (!st || typeof st !== "object" || Object.keys(st).length === 0) return false;
  return !st.onboardingCompleted && !st.onboardingDismissed;
}

function getDraft(state) {
  const studio = state.studio || {};
  const prof = studio.userProfile || {};
  if (!state.onboardingDraft) {
    state.onboardingDraft = {
      nickname: prof.nickname || "你",
      timezone: typeof studio.timezone === "string" ? studio.timezone : "",
      currentFocus: prof.currentFocus || "",
      briefFocus: studio.briefFocus || "",
      q1: "",
      q2: "",
      q3: "",
      selectedPacks: [],
      mdSourceDir: "",
      interviewResult: null,
      mdImportResult: null,
      packInstallResult: null,
    };
  }
  return state.onboardingDraft;
}

export function renderOnboardingModal(state) {
  if (!shouldShowOnboarding(state)) return "";
  const step = Math.max(1, Math.min(4, Number(state.onboardingStep || 1)));
  const draft = getDraft(state);
  const packs = Array.isArray(state.rolePacks) && state.rolePacks.length ? state.rolePacks : ROLE_PACKS;
  const existingBotIds = new Set((state.bots || []).map((b) => b.id));
  const health = state.health || {};
  const checks = Array.isArray(health.checks) ? health.checks : [];
  const cliCheck = checks.find((c) => c.id === "cli") || health.agyCli || null;
  const quotaCheck = checks.find((c) => c.id === "quota") || null;

  const stepsMeta = [
    [1, "环境检查"],
    [2, "个人与早报"],
    [3, "轻访谈画像"],
    [4, "角色包与导入"],
  ];

  let bodyHtml = "";
  if (step === 1) {
    const cliOk = cliCheck ? Boolean(cliCheck.ok) : false;
    const cliDetail = cliCheck?.detail || (health.agyCli?.ok ? `就绪 (${health.agyCli.bin})` : "尚未检测（点击下方一键复检）");
    const quotaWarn = Boolean(quotaCheck?.warn || (quotaCheck && quotaCheck.ok === false));
    const quotaDetail = quotaCheck?.detail || "尚未获取到配额与授权明细，可点击「一键复检」实时探测";
    bodyHtml = `
      <div class="gb-onb-panel">
        <div class="gb-onb-lead">
          欢迎来到 <strong>GeminiBot Studio</strong>。系统默认只装入「日记师」与「反思师」两位核心伙伴，所有数据都留在你的本机工作区；先确认本地 CLI 运行环境：
        </div>
        <div class="gb-onb-check-list">
          <div class="gb-onb-check-row ${cliOk ? "ok" : "warn"}">
            <div style="min-width:0;flex:1;">
              <div style="font-weight:700;font-size:13px;">Antigravity CLI 可用性</div>
              <div style="font-size:12px;color:var(--fg-2);margin-top:2px;overflow-wrap:anywhere;word-break:break-word;">${escapeHtml(cliDetail)}</div>
            </div>
            <span class="gb-badge-sm" style="color:${cliOk ? "#10B981" : "#F59E0B"};flex-shrink:0;">${cliOk ? "✓ 已就绪" : "⚠ 待检查"}</span>
          </div>
          <div class="gb-onb-check-row ${quotaWarn ? "warn" : "ok"}">
            <div style="min-width:0;flex:1;">
              <div style="font-weight:700;font-size:13px;">授权与配额状态</div>
              <div style="font-size:12px;color:var(--fg-2);margin-top:2px;overflow-wrap:anywhere;word-break:break-word;">${escapeHtml(quotaDetail)}</div>
            </div>
            <span class="gb-badge-sm" style="color:${quotaWarn ? "#F59E0B" : "#10B981"};flex-shrink:0;">${quotaWarn ? "⚠ 需留意" : "✓ 正常"}</span>
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
          <button type="button" id="onb-recheck-env" class="gb-btn" ${state.onboardingBusy ? "disabled" : ""}>
            ${icon("refresh", 14)}<span>${state.onboardingBusy ? "正在复检…" : "一键复检"}</span>
          </button>
          <span style="font-size:11.5px;color:var(--fg-3);">未完成 CLI 登录也可先跳过或浏览界面，稍后在工作台右上角「环境体检」随时处理。</span>
        </div>
      </div>
    `;
  } else if (step === 2) {
    const curTz = draft.timezone && isValidTimezone(draft.timezone) ? draft.timezone : "";
    const hasPreset = ONB_TIMEZONE_PRESETS.some(([v]) => v === curTz);
    const tzOpts = [...ONB_TIMEZONE_PRESETS];
    if (curTz && !hasPreset) tzOpts.push([curTz, `${curTz} (自定义)`]);
    bodyHtml = `
      <div class="gb-onb-panel">
        <div class="gb-form-2col">
          <div>
            <label class="gb-field-label" for="onb-nick">希望伙伴怎么称呼你</label>
            <input id="onb-nick" class="gb-input" value="${escapeHtml(draft.nickname)}" placeholder="例如：阿林 / 你" />
          </div>
          <div>
            <label class="gb-field-label" for="onb-tz">工作区时区（影响定时与日历）</label>
            <select id="onb-tz" class="gb-input">
              ${tzOpts
                .map(([val, lbl]) => {
                  const text = val === "" ? `${lbl}（${getSystemTimezone()}）` : lbl;
                  return `<option value="${escapeHtml(val)}" ${curTz === val ? "selected" : ""}>${escapeHtml(text)}</option>`;
                })
                .join("")}
            </select>
          </div>
        </div>
        <div>
          <label class="gb-field-label" for="onb-focus">近期主线 / 最想推进的事（可选）</label>
          <input id="onb-focus" class="gb-input" value="${escapeHtml(draft.currentFocus)}" placeholder="例如：养成每天 5 分钟记录习惯、完成论文初稿" />
        </div>
        <div>
          <label class="gb-field-label" for="onb-brief-focus">早报关注主题（可选）</label>
          <input id="onb-brief-focus" class="gb-input" value="${escapeHtml(draft.briefFocus)}" placeholder="例如：宏观经济与产品设计、新能源产业链（留空即不自动推送早报）" />
          <div style="font-size:11.5px;color:var(--fg-3);margin-top:4px;">留空将彻底禁用自动早报，绝不默认推送你不关心的热点领域。</div>
        </div>
      </div>
    `;
  } else if (step === 3) {
    bodyHtml = `
      <div class="gb-onb-panel">
        <div style="padding:9px 12px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);font-size:12px;color:var(--fg-2);">
          🔒 <strong>真实性原则：</strong>以下回答会先生成 <code>status: "suggested"</code> 的「待确认画像条目」，在「我（人物志）」页面由你亲自点选确认前，<strong>绝不会注入任何模型 Prompt</strong>。
        </div>
        <div>
          <label class="gb-field-label" for="onb-q1">1. 当前阶段，对你最重要的一件事是什么？</label>
          <textarea id="onb-q1" class="gb-input" rows="2" placeholder="可直接口语写 1~2 句，也可留空跳过">${escapeHtml(draft.q1)}</textarea>
        </div>
        <div>
          <label class="gb-field-label" for="onb-q2">2. 最容易让你卡住、拖延或消耗精力的习惯 / 场景是什么？</label>
          <textarea id="onb-q2" class="gb-input" rows="2" placeholder="例如：晚上刷手机停不下来、开局总想一次做太大">${escapeHtml(draft.q2)}</textarea>
        </div>
        <div>
          <label class="gb-field-label" for="onb-q3">3. 你希望伙伴用什么风格和你沟通？</label>
          <textarea id="onb-q3" class="gb-input" rows="2" placeholder="例如：少讲道理多给 3 个具体小动作；允许直说盲区但不催促">${escapeHtml(draft.q3)}</textarea>
        </div>
        ${
          draft.interviewResult
            ? `<div style="font-size:12px;color:#10B981;">✓ 已记录 ${draft.interviewResult.createdCount || 0} 条待确认画像建议，稍后可在「人物志」核对确认。</div>`
            : ""
        }
      </div>
    `;
  } else {
    const selSet = new Set(draft.selectedPacks || []);
    bodyHtml = `
      <div class="gb-onb-panel">
        <div>
          <div class="gb-field-label">按需勾选场景角色包（不强制绑定；随时可在 DIY 补充安装）</div>
          <div class="gb-onb-pack-grid">
            ${packs
              .map((pk) => {
                const allInstalled = (pk.bots || []).every((b) => existingBotIds.has(b.id));
                const checked = selSet.has(pk.id);
                const botNames = (pk.bots || []).map((b) => b.name).join(" + ");
                return `<label class="gb-onb-pack-card ${checked ? "active" : ""}">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;">
                    <span style="display:flex;align-items:center;gap:6px;font-weight:700;font-size:13px;">
                      <input type="checkbox" class="onb-pack-chk" value="${escapeHtml(pk.id)}" ${checked ? "checked" : ""} ${allInstalled ? "disabled" : ""} />
                      <span>${escapeHtml(pk.icon)} ${escapeHtml(pk.name)}</span>
                    </span>
                    ${allInstalled ? `<span class="gb-badge-sm" style="color:#10B981;">已安装</span>` : `<span class="gb-badge-sm">${escapeHtml(botNames)}</span>`}
                  </div>
                  <div style="font-size:11.5px;color:var(--fg-2);line-height:1.45;">${escapeHtml(pk.desc)}</div>
                </label>`;
              })
              .join("")}
          </div>
          ${
            draft.packInstallResult
              ? `<div style="font-size:12px;color:#10B981;margin-top:6px;">✓ ${escapeHtml(draft.packInstallResult)}</div>`
              : ""
          }
        </div>

        <div style="border-top:1px solid var(--bd);padding-top:12px;display:flex;flex-direction:column;gap:8px;">
          <div class="gb-field-label" style="margin:0;">可选：只读导入本地 Markdown / Obsidian 笔记目录</div>
          <div style="font-size:11.5px;color:var(--fg-2);">严格只读挂载并建立本地 FTS5 索引：<strong>绝不修改原文件夹内任何文件</strong>，自动跳过 <code>.obsidian</code>、<code>.git</code>、<code>node_modules</code> 与越界符号链接。</div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <input id="onb-md-dir" class="gb-input" style="flex:1 1 220px;min-width:0;" value="${escapeHtml(draft.mdSourceDir)}" placeholder="输入本地目录路径（如 ~/Documents/ObsidianVault）" />
            <button type="button" id="onb-md-import" class="gb-btn" ${state.onboardingBusy ? "disabled" : ""}>${icon("bookOpen", 14)}<span>${state.onboardingBusy ? "正在扫描…" : "只读导入"}</span></button>
          </div>
          ${
            draft.mdImportResult
              ? `<div style="font-size:12px;color:${draft.mdImportResult.ok ? "#10B981" : "#F87171"};">
                  ${draft.mdImportResult.ok
                    ? `✓ 已只读扫描 ${draft.mdImportResult.scannedFiles} 份文档，索引 ${draft.mdImportResult.indexedFiles} 份（跳过 ${draft.mdImportResult.skippedFiles} 项），源目录保持零改动`
                    : `⚠️ ${escapeHtml(draft.mdImportResult.message || "导入失败")}`}
                </div>`
              : ""
          }
        </div>
      </div>
    `;
  }

  return `
    <div class="gb-modal-mask" id="gb-onb-mask">
      <div class="gb-modal gb-onb-modal" role="dialog" aria-modal="true" aria-labelledby="gb-onb-title">
        <div class="gb-modal-head">
          <div style="display:flex;flex-direction:column;gap:2px;">
            <span id="gb-onb-title" style="font-weight:700;font-size:15px;">✨ 初次见面引导（${step}/4）</span>
            <span style="font-size:11.5px;color:var(--fg-2);">可随时跳过，之后可在 DIY 设置中重新打开</span>
          </div>
          <button type="button" id="onb-skip-btn" data-onb-skip class="gb-btn">跳过引导</button>
        </div>

        <div class="gb-onb-steps" role="navigation" aria-label="引导步骤">
          ${stepsMeta
            .map(([n, lbl]) => {
              const cls = n === step ? "active" : n < step ? "done" : "";
              return `<button type="button" class="gb-onb-step ${cls}" data-onb-goto="${n}">
                <span class="gb-onb-step-num">${n < step ? "✓" : n}</span>
                <span>${escapeHtml(lbl)}</span>
              </button>`;
            })
            .join("")}
        </div>

        <div class="gb-modal-body">${bodyHtml}</div>

        <div class="gb-modal-foot" style="justify-content:space-between;flex-wrap:wrap;gap:8px;">
          <div style="display:flex;gap:8px;">
            ${step > 1 ? `<button type="button" id="onb-prev-btn" class="gb-btn">← 上一步</button>` : ""}
            <button type="button" id="onb-skip-foot-btn" data-onb-skip class="gb-btn">跳过引导</button>
          </div>
          <div style="display:flex;gap:8px;">
            ${
              step < 4
                ? `<button type="button" id="onb-next-btn" class="gb-btn gb-btn-primary" ${state.onboardingBusy ? "disabled" : ""}>${step === 2 ? "保存并下一步 →" : step === 3 ? "提交访谈并下一步 →" : "下一步 →"}</button>`
                : `<button type="button" id="onb-finish-btn" class="gb-btn gb-btn-primary" ${state.onboardingBusy ? "disabled" : ""}>${icon("check", 14)}<span>完成进入工作台</span></button>`
            }
          </div>
        </div>
      </div>
    </div>
  `;
}

function captureDomToDraft(host, state) {
  const draft = getDraft(state);
  const nick = host.querySelector("#onb-nick");
  if (nick) draft.nickname = nick.value.trim() || "你";
  const tz = host.querySelector("#onb-tz");
  if (tz) draft.timezone = tz.value;
  const focus = host.querySelector("#onb-focus");
  if (focus) draft.currentFocus = focus.value.trim();
  const briefFocus = host.querySelector("#onb-brief-focus");
  if (briefFocus) draft.briefFocus = briefFocus.value.trim();
  const q1 = host.querySelector("#onb-q1");
  if (q1) draft.q1 = q1.value;
  const q2 = host.querySelector("#onb-q2");
  if (q2) draft.q2 = q2.value;
  const q3 = host.querySelector("#onb-q3");
  if (q3) draft.q3 = q3.value;
  const chks = host.querySelectorAll(".onb-pack-chk");
  if (chks.length) {
    draft.selectedPacks = [...chks].filter((c) => c.checked && !c.disabled).map((c) => c.value);
  }
  const mdDir = host.querySelector("#onb-md-dir");
  if (mdDir) draft.mdSourceDir = mdDir.value.trim();
  return draft;
}

export async function dismissOnboarding({
  app = null,
  state,
  renderAll = null,
  refreshBootstrap = null,
  showToast = defaultShowToast,
} = {}) {
  if (!state) return;
  state.onboardingForceOpen = false;
  state.onboardingBusy = false;
  state.studio ||= {};
  state.studio.onboardingDismissed = true;
  renderAll?.();
  if (app) {
    await callTool(
      app,
      "app_studio_config",
      { action: "update_studio", data: { onboardingDismissed: true } },
      { silent: true }
    ).catch(() => {});
  }
  await refreshBootstrap?.();
  showToast?.("已跳过首次引导（可在 DIY 设置中随时重新打开）");
}

export function bindOnboardingModal({
  app,
  state,
  renderAll,
  refreshBootstrap,
  showToast = defaultShowToast,
} = {}) {
  const host = document.getElementById("gb-onboarding-host");
  if (!host) return;
  if (!shouldShowOnboarding(state)) {
    manageDialogFocus(host, false, "");
    return;
  }

  const dialogEl = host.querySelector(".gb-modal") || host.querySelector('[role="dialog"]');
  const handleSkip = () => {
    void dismissOnboarding({ app, state, renderAll, refreshBootstrap, showToast });
  };
  attachFocusTrap(dialogEl, handleSkip);

  const curStep = Math.max(1, Math.min(4, Number(state.onboardingStep || 1)));
  manageDialogFocus(host, true, `onb:${curStep}`, () => {
    const firstInput = dialogEl?.querySelector("input:not([type=hidden]), select, textarea");
    return (
      firstInput ||
      dialogEl?.querySelector("#onb-next-btn, #onb-finish-btn") ||
      getFocusableElements(dialogEl)[0]
    );
  });

  const persistCurrentStep2 = async (draft) => {
    const res = await callTool(
      app,
      "app_studio_config",
      {
        action: "update_studio",
        data: {
          userProfile: {
            ...(state.studio?.userProfile || {}),
            nickname: draft.nickname || "你",
            currentFocus: draft.currentFocus || "",
          },
          timezone: draft.timezone ?? "",
          briefFocus: draft.briefFocus || "",
        },
      },
      { actionLabel: "保存个人引导设置", showToast }
    );
    if (res.ok && res.data?.studio) {
      state.studio = res.data.studio;
    }
    return res.ok;
  };

  const persistStep3Interview = async (draft) => {
    const answers = [
      { question: "当前最重要关注", answer: String(draft.q1 || "").trim(), section: "traits" },
      { question: "高频卡点场景", answer: String(draft.q2 || "").trim(), section: "patterns" },
      { question: "偏好沟通风格", answer: String(draft.q3 || "").trim(), section: "taste" },
    ].filter((x) => x.answer);
    if (!answers.length) return true;
    const res = await callTool(
      app,
      "app_persona",
      { action: "onboarding_interview", answers },
      { actionLabel: "保存访谈到待确认画像", showToast }
    );
    if (res.ok) {
      draft.interviewResult = { createdCount: res.data?.createdCount ?? answers.length };
      if (res.data?.atlas) state.atlas = res.data.atlas;
    }
    return res.ok;
  };

  host.querySelectorAll("[data-onb-skip]").forEach((btn) =>
    btn.addEventListener("click", handleSkip)
  );

  host.querySelectorAll("[data-onb-goto]").forEach((btn) =>
    btn.addEventListener("click", () => {
      captureDomToDraft(host, state);
      state.onboardingStep = Number(btn.dataset.onbGoto) || 1;
      renderAll?.();
    })
  );

  host.querySelector("#onb-prev-btn")?.addEventListener("click", () => {
    captureDomToDraft(host, state);
    state.onboardingStep = Math.max(1, Number(state.onboardingStep || 1) - 1);
    renderAll?.();
  });

  host.querySelector("#onb-recheck-env")?.addEventListener("click", async () => {
    state.onboardingBusy = true;
    renderAll?.();
    try {
      const res = await callTool(
        app,
        "app_health",
        { action: "check", forceRefresh: true },
        { actionLabel: "环境复检", showToast }
      );
      if (res.ok && res.data?.health) {
        state.health = res.data.health;
        showToast("✓ 已更新本地 CLI 与授权状态");
      }
    } finally {
      state.onboardingBusy = false;
      renderAll?.();
    }
  });

  host.querySelector("#onb-next-btn")?.addEventListener("click", async () => {
    const curStep = Number(state.onboardingStep || 1);
    const draft = captureDomToDraft(host, state);
    if (curStep === 2) {
      state.onboardingBusy = true;
      renderAll?.();
      const ok = await persistCurrentStep2(draft);
      state.onboardingBusy = false;
      if (!ok) {
        renderAll?.();
        return;
      }
    } else if (curStep === 3) {
      state.onboardingBusy = true;
      renderAll?.();
      const ok = await persistStep3Interview(draft);
      state.onboardingBusy = false;
      if (!ok) {
        renderAll?.();
        return;
      }
    }
    state.onboardingStep = Math.min(4, curStep + 1);
    renderAll?.();
  });

  host.querySelectorAll(".onb-pack-chk").forEach((chk) =>
    chk.addEventListener("change", () => {
      captureDomToDraft(host, state);
      const card = chk.closest(".gb-onb-pack-card");
      card?.classList.toggle("active", chk.checked);
    })
  );

  host.querySelector("#onb-md-import")?.addEventListener("click", async () => {
    const draft = captureDomToDraft(host, state);
    if (!draft.mdSourceDir) {
      showToast("⚠️ 请先填写本地 Markdown / Obsidian 目录路径");
      return;
    }
    state.onboardingBusy = true;
    renderAll?.();
    try {
      const res = await callTool(
        app,
        "app_studio_config",
        { action: "import_markdown", sourceDir: draft.mdSourceDir },
        { silent: true }
      );
      if (res.ok) {
        draft.mdImportResult = res.data;
        if (Array.isArray(res.data?.bots)) state.bots = res.data.bots;
        showToast(`✓ 已只读索引 ${res.data?.indexedFiles ?? 0} 份文档`);
      } else {
        draft.mdImportResult = { ok: false, message: res.error || res.data?.message || "导入失败" };
        showToast(`⚠️ ${draft.mdImportResult.message}`);
      }
    } finally {
      state.onboardingBusy = false;
      renderAll?.();
    }
  });

  host.querySelector("#onb-finish-btn")?.addEventListener("click", async () => {
    const draft = captureDomToDraft(host, state);
    state.onboardingBusy = true;
    renderAll?.();
    try {
      let totalAdded = 0;
      for (const pid of draft.selectedPacks || []) {
        const res = await callTool(
          app,
          "app_studio_config",
          { action: "install_role_pack", packId: pid },
          { actionLabel: `安装角色包 ${pid}`, showToast }
        );
        if (res.ok) {
          totalAdded += (res.data?.addedBots || []).length;
        }
      }
      const updRes = await callTool(
        app,
        "app_studio_config",
        { action: "update_studio", data: { onboardingCompleted: true, onboardingDismissed: false } },
        { actionLabel: "完成首次引导", showToast }
      );
      if (updRes.ok) {
        state.onboardingForceOpen = false;
        state.studio ||= {};
        state.studio.onboardingCompleted = true;
        await refreshBootstrap?.();
        showToast(totalAdded > 0 ? `✨ 已完成引导并装配 ${totalAdded} 位伙伴！` : "✨ 已完成首次引导，祝记录愉快！");
      }
    } finally {
      state.onboardingBusy = false;
      renderAll?.();
    }
  });
}
