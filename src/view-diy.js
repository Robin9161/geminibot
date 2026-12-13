import { icon } from "./icons.js";
import { summarizeQuotaBreakdown } from "./lib/quota-core.mjs";
import { buildManualUpgradeGuide, getRecentReleaseNotes } from "./lib/release-notes.mjs";
import { ROLE_PACKS } from "./lib/role-packs.mjs";
import { getLocalDate, getSystemTimezone, isValidTimezone } from "./lib/time.mjs";
import { APP_VERSION } from "./lib/version.mjs";
import { callTool } from "./ui/api.js";
import {
  applyStudioTheme,
  openConfirmDialog,
  renderViewFeedback,
  showToast as defaultShowToast,
  withButtonBusy,
} from "./ui/common.js";
import { escapeHtml } from "./ui/markdown.js";

const TIMEZONE_PRESETS = [
  ["", "跟随系统时区"],
  ["Asia/Shanghai", "Asia/Shanghai (UTC+8 中国标准时间)"],
  ["Asia/Tokyo", "Asia/Tokyo (UTC+9 日本标准时间)"],
  ["Asia/Singapore", "Asia/Singapore (UTC+8 新加坡时间)"],
  ["Asia/Hong_Kong", "Asia/Hong_Kong (UTC+8 香港时间)"],
  ["Europe/London", "Europe/London (伦敦时间)"],
  ["Europe/Berlin", "Europe/Berlin (中欧时间)"],
  ["America/New_York", "America/New_York (美东时间)"],
  ["America/Los_Angeles", "America/Los_Angeles (美西时间)"],
  ["UTC", "UTC (协调世界时)"],
];

const ACCENT_PRESETS = [
  ["#E87D3E", "rgba(232, 125, 62, 0.14)", "rgba(232, 125, 62, 0.36)", "琥珀暖橙"],
  ["#10B981", "rgba(16, 185, 129, 0.14)", "rgba(16, 185, 129, 0.36)", "翡翠青绿"],
  ["#6366F1", "rgba(99, 102, 241, 0.15)", "rgba(99, 102, 241, 0.36)", "暮靛深蓝"],
  ["#EC4899", "rgba(236, 72, 153, 0.14)", "rgba(236, 72, 153, 0.36)", "蔷薇莓粉"],
];

export function renderDiyView(state) {
  const studio = state.studio || {};
  const profile = studio.userProfile || {};
  const mods = studio.modules || {};
  const packs = Object.values(state.industryPacks || {});
  const rolePacks = Array.isArray(state.rolePacks) && state.rolePacks.length ? state.rolePacks : ROLE_PACKS;
  const existingBotIds = new Set((state.bots || []).map((b) => b.id));
  const routines = (state.bots || []).filter((b) => !b.archived && b.routine);
  const usage = state.quotaUsage;
  const tab = state.diyTab || "appearance";
  const diyLoad = state.diyLoading || {};
  const diyErr = state.diyErrors || {};
  const diyDirty = state.diyDirty || {};
  const dirtyPill = (key) =>
    `<span id="diy-dirty-${key}" class="gb-dirty-pill" style="display:${diyDirty[key] ? "inline-flex" : "none"};">● 有未保存改动</span>`;

  return `
    <div class="gb-stage-inner" style="display:flex;flex-direction:column;gap:18px;">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;">
        <div style="display:flex;align-items:center;gap:10px;min-width:0;">
          <button type="button" id="btn-mobile-sb-open" class="gb-icon-btn gb-mobile-menu-btn" title="打开侧边栏" aria-label="打开侧边栏">${icon("panelOpen", 16)}</button>
          <div style="min-width:0;">
            <h1 class="gb-row-inline" style="margin:0;font-size:20px;font-weight:700;">${icon("sliders", 20)}<span>DIY 设置</span></h1>
            <div style="font-size:12.5px;color:var(--fg-2);margin-top:4px;">改外观、填资料、装角色包、额度预算与隐私数据边界</div>
          </div>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;">
          <button type="button" id="diy-reopen-onboarding" class="gb-btn">${icon("sparkles", 14)}<span>重新打开新手引导</span></button>
          <button type="button" id="diy-export-json" class="gb-btn">${icon("download", 14)}<span>导出配置模板</span></button>
        </div>
      </div>

      <div class="gb-seg" role="tablist" aria-label="DIY 设置分类" style="width:fit-content;max-width:100%;flex-wrap:wrap;">
        <button type="button" role="tab" aria-selected="${tab === "appearance" ? "true" : "false"}" class="gb-seg-btn ${tab === "appearance" ? "active" : ""}" data-diy-tab="appearance">${icon("palette", 13)}<span>外观</span></button>
        <button type="button" role="tab" aria-selected="${tab === "profile" ? "true" : "false"}" class="gb-seg-btn ${tab === "profile" ? "active" : ""}" data-diy-tab="profile">${icon("user", 13)}<span>我的资料</span></button>
        <button type="button" role="tab" aria-selected="${tab === "routines" ? "true" : "false"}" class="gb-seg-btn ${tab === "routines" ? "active" : ""}" data-diy-tab="routines">${icon("clock", 13)}<span>定时任务</span></button>
        <button type="button" role="tab" aria-selected="${tab === "models" ? "true" : "false"}" class="gb-seg-btn ${tab === "models" ? "active" : ""}" data-diy-tab="models">${icon("cpu", 13)}<span>额度与模型</span></button>
        <button type="button" role="tab" aria-selected="${tab === "feishu" ? "true" : "false"}" class="gb-seg-btn ${tab === "feishu" ? "active" : ""}" data-diy-tab="feishu">${icon("smartphone", 13)}<span>连飞书</span></button>
        <button type="button" role="tab" aria-selected="${tab === "nas" ? "true" : "false"}" class="gb-seg-btn ${tab === "nas" ? "active" : ""}" data-diy-tab="nas">${icon("hardDrive", 13)}<span>NAS 与多设备</span></button>
        <button type="button" role="tab" aria-selected="${tab === "privacy" ? "true" : "false"}" class="gb-seg-btn ${tab === "privacy" ? "active" : ""}" data-diy-tab="privacy">${icon("shield", 13)}<span>隐私与数据边界</span></button>
        <button type="button" role="tab" aria-selected="${tab === "updates" ? "true" : "false"}" class="gb-seg-btn ${tab === "updates" ? "active" : ""}" data-diy-tab="updates" style="position:relative;">${icon("download", 13)}<span>版本与更新</span>${state.updateInfo?.showBadge ? `<span class="gb-upd-dot" style="position:static;margin-left:2px;"></span>` : ""}</button>
      </div>

      ${
        tab === "appearance"
          ? `<div class="gb-card" style="display:flex;flex-direction:column;gap:14px;">
              <div style="display:flex;flex-wrap:wrap;gap:16px;align-items:center;justify-content:space-between;">
                <div>
                  <div class="gb-field-label">视觉主题皮肤</div>
                  <div style="display:flex;gap:7px;flex-wrap:wrap;">
                    <button type="button" class="gb-pill-btn ${studio.theme !== "paper" ? "active" : ""}" data-set-skin="graphite">${icon("moon", 13)}<span>深石墨黑</span></button>
                    <button type="button" class="gb-pill-btn ${studio.theme === "paper" ? "active" : ""}" data-set-skin="paper">${icon("sun", 13)}<span>暖纸白</span></button>
                  </div>
                </div>
                <div>
                  <div class="gb-field-label">主题强调色</div>
                  <div style="display:flex;gap:7px;flex-wrap:wrap;">
                    ${ACCENT_PRESETS.map(
                      ([hex, _soft, _glow, name]) => `<button type="button" class="gb-pill-btn ${studio.accent === hex ? "active" : ""}" data-set-acc="${hex}">
                        <span style="width:10px;height:10px;border-radius:99px;background:${hex};display:inline-block;"></span><span>${name}</span>
                      </button>`
                    ).join("")}
                  </div>
                </div>
              </div>

              <div style="border-top:1px solid var(--bd);padding-top:12px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;">
                <div style="min-width:0;">
                  <div class="gb-field-label" style="margin-bottom:2px;">工作室时区（定时任务、日志与时间线按此格式化）</div>
                  <div style="font-size:11.5px;color:var(--fg-2);">当前宿主系统时区：<code>${escapeHtml(getSystemTimezone())}</code></div>
                </div>
                <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;max-width:100%;">
                  <select id="diy-timezone" class="gb-input gb-select-fit" aria-label="选择工作室时区">
                    ${(() => {
                      const curTz = typeof studio.timezone === "string" && isValidTimezone(studio.timezone) ? studio.timezone.trim() : "";
                      const hasPreset = TIMEZONE_PRESETS.some(([val]) => val === curTz);
                      const opts = [...TIMEZONE_PRESETS];
                      if (curTz && !hasPreset) opts.push([curTz, `${curTz} (自定义)`]);
                      return opts
                        .map(([val, lbl]) => {
                          const label = val === "" ? `${lbl}（${getSystemTimezone()}）` : lbl;
                          return `<option value="${escapeHtml(val)}" ${curTz === val ? "selected" : ""}>${escapeHtml(label)}</option>`;
                        })
                        .join("");
                    })()}
                  </select>
                </div>
              </div>

              <div style="border-top:1px solid var(--bd);padding-top:12px;">
                <div class="gb-field-label">一键套用场景模板（只改模块名称，不会删掉已有记录）</div>
                <div class="gb-preset-grid">
                  ${packs
                    .map(
                      (pk) => `<button type="button" class="gb-preset-card" data-apply-pack="${escapeHtml(pk.id)}" style="${studio.industryPreset === pk.id ? "border-color:var(--accent);background:var(--accent-soft);" : ""}">
                        <span class="gb-cmd-ico">${escapeHtml(pk.icon)}</span>
                        <div style="min-width:0;">
                          <div style="font-weight:700;font-size:12.5px;">${escapeHtml(pk.name)}</div>
                          <div style="font-size:11px;color:var(--fg-2);">${escapeHtml(pk.desc)}</div>
                        </div>
                      </button>`
                    )
                    .join("")}
                </div>
              </div>

              <div style="border-top:1px solid var(--bd);padding-top:12px;">
                <div class="gb-field-label">场景角色包（幂等增量安装，绝不覆盖你已有定制角色）</div>
                <div class="gb-preset-grid">
                  ${rolePacks
                    .map((pk) => {
                      const installed = (pk.bots || []).every((b) => existingBotIds.has(b.id));
                      return `<button type="button" class="gb-preset-card" data-install-role-pack="${escapeHtml(pk.id)}" style="${installed ? "border-color:rgba(16,185,129,0.45);" : ""}">
                        <span class="gb-cmd-ico">${escapeHtml(pk.icon)}</span>
                        <div style="min-width:0;flex:1;">
                          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
                            <strong style="font-size:12.5px;">${escapeHtml(pk.name)}</strong>
                            <span class="gb-badge-sm" style="color:${installed ? "#10B981" : "var(--accent)"};">${installed ? "已装入" : "+ 安装"}</span>
                          </div>
                          <div style="font-size:11px;color:var(--fg-2);margin-top:2px;">${escapeHtml(pk.desc)}</div>
                        </div>
                      </button>`;
                    })
                    .join("")}
                </div>
              </div>

              <div style="border-top:1px solid var(--bd);padding-top:12px;">
                <div class="gb-field-label">自定义 4 个模块名称</div>
                <div class="gb-form-4col">
                  ${["records", "board", "briefs", "reflect"]
                    .map((k) => {
                      const m = mods[k] || {};
                      return `<div style="padding:9px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);">
                        <div style="font-size:11px;color:var(--fg-3);margin-bottom:4px;">模块 (${k})</div>
                        <input class="gb-input" data-mod-name="${k}" value="${escapeHtml(m.name || "")}" />
                      </div>`;
                    })
                    .join("")}
                </div>
                <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:10px;">
                  <button type="button" id="diy-save-mods" class="gb-btn gb-btn-primary">${icon("check", 14)}<span>保存模块名称</span></button>
                  ${dirtyPill("appearance")}
                </div>
              </div>
            </div>`
          : ""
      }

      ${
        tab === "profile"
          ? `<div class="gb-card" style="display:flex;flex-direction:column;gap:14px;">
              <div style="font-size:12.5px;color:var(--fg-2);">这里填的内容会带给开启共享的所有伙伴，不用每次重新自我介绍。</div>
              <div class="gb-form-2col">
                <div><span class="gb-field-label">希望伙伴怎么称呼你</span><input id="prof-nick" class="gb-input" value="${escapeHtml(profile.nickname || "你")}" /></div>
                <div><span class="gb-field-label">你的职业 / 在做的事</span><input id="prof-role" class="gb-input" value="${escapeHtml(profile.role || "")}" /></div>
              </div>
              <div><span class="gb-field-label">最近在忙什么（目标、重点）</span><input id="prof-focus" class="gb-input" value="${escapeHtml(profile.currentFocus || "")}" /></div>
              <div>
                <span class="gb-field-label">早报关注主题（可选；留空即不自动推送早报）</span>
                <input id="prof-brief-focus" class="gb-input" value="${escapeHtml(studio.briefFocus || "")}" placeholder="例如：宏观经济与产品设计、新能源产业链" />
              </div>
              <div><span class="gb-field-label">通用沟通要求</span><textarea id="prof-rules" class="gb-input" rows="3">${escapeHtml(profile.globalRules || "")}</textarea></div>
              <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;"><button type="button" id="diy-save-prof" class="gb-btn gb-btn-primary">${icon("check", 14)}<span>保存资料</span></button>${dirtyPill("profile")}</div>
            </div>`
          : ""
      }

      ${
        tab === "routines"
          ? `<div class="gb-card" style="display:flex;flex-direction:column;gap:12px;">
              <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;padding:10px 12px;border-radius:11px;background:var(--bg-1);border:1px solid var(--bd);">
                <div style="min-width:0;">
                  <div class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("clock", 15)}<span>休假 / 免打扰模式</span></div>
                  <div style="font-size:11.5px;color:var(--fg-2);margin-top:2px;">开启后暂停所有每日定时任务，回来再关掉就行。</div>
                </div>
                <button type="button" id="diy-tog-vac" class="gb-btn ${studio.vacationMode ? "gb-btn-primary" : ""}">${studio.vacationMode ? "休假开启中（点此恢复）" : "当前正常（点此休假）"}</button>
              </div>
              <div style="padding:10px 12px;border-radius:11px;background:var(--bg-1);border:1px solid var(--bd);display:flex;flex-direction:column;gap:8px;">
                <div style="font-weight:700;font-size:13px;">📰 早报关注主题（<code>studio.briefFocus</code>）</div>
                <div style="font-size:11.5px;color:var(--fg-2);">只有填写了关注主题（或角色单独写明指令）时，<code>morning_brief</code> 早报才会触发；留空则彻底禁用默认早报。</div>
                <div style="display:flex;gap:8px;flex-wrap:wrap;">
                  <input id="diy-brief-focus" class="gb-input" style="flex:1 1 220px;min-width:0;" value="${escapeHtml(studio.briefFocus || "")}" placeholder="留空不推送；输入如：宏观经济与产品设计" />
                  <button type="button" id="diy-save-brief-focus" class="gb-btn gb-btn-primary">${icon("check", 14)}<span>保存早报主题</span></button>
                </div>
              </div>
              ${(() => {
                const aiw = studio.aiWorkReview || {};
                const srcs = aiw.sources || {};
                const models = Array.isArray(state.models) && state.models.length
                  ? state.models
                  : [{ id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" }];
                const curModel = aiw.modelId || "claude-opus-5-5-high";
                return `<div style="padding:11px 13px;border-radius:11px;background:var(--bg-1);border:1px solid var(--bd);display:flex;flex-direction:column;gap:10px;">
                  <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
                    <div class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("brain", 15)}<span>每日 AI 协作复盘（多工具 · 多设备）</span></div>
                    ${aiw.lastAutoRunDate ? `<span class="gb-badge-sm">上次自动复盘：${escapeHtml(aiw.lastAutoRunDate)}</span>` : ""}
                  </div>
                  <div style="display:flex;gap:14px;flex-wrap:wrap;font-size:12px;">
                    <label style="display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" id="diy-aiw-enabled" ${aiw.enabled !== false ? "checked" : ""} /> 启用 AI 协作采集</label>
                    <label style="display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" id="diy-aiw-auto" ${aiw.autoNightly !== false ? "checked" : ""} /> 每晚自动复盘（集群幂等）</label>
                    <label style="display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" id="diy-aiw-feishu" ${aiw.autoPushFeishu !== false ? "checked" : ""} /> 自动推飞书精简摘要</label>
                  </div>
                  <div class="gb-form-2col">
                    <div>
                      <label class="gb-field-label" for="diy-aiw-time">每晚触发时间（工作室时区）</label>
                      <input id="diy-aiw-time" type="time" class="gb-input" value="${escapeHtml(aiw.scheduleTime || "22:30")}" />
                    </div>
                    <div>
                      <label class="gb-field-label" for="diy-aiw-model">复盘深度模型（推荐 Opus / High）</label>
                      <select id="diy-aiw-model" class="gb-input">
                        ${models.map((m) => `<option value="${escapeHtml(m.id)}" ${m.id === curModel ? "selected" : ""}>${escapeHtml(m.label || m.id)}</option>`).join("")}
                      </select>
                    </div>
                  </div>
                  <div>
                    <div class="gb-field-label">纳入采集的数据源</div>
                    <div style="display:flex;gap:12px;flex-wrap:wrap;font-size:12px;">
                      <label style="display:flex;align-items:center;gap:5px;cursor:pointer;"><input type="checkbox" id="diy-aiw-src-antigravity" ${srcs.antigravity !== false ? "checked" : ""} /> Antigravity</label>
                      <label style="display:flex;align-items:center;gap:5px;cursor:pointer;"><input type="checkbox" id="diy-aiw-src-geminibot" ${srcs.geminibot !== false ? "checked" : ""} /> GeminiBot 对话</label>
                      <label style="display:flex;align-items:center;gap:5px;cursor:pointer;"><input type="checkbox" id="diy-aiw-src-codex" ${srcs.codex !== false ? "checked" : ""} /> Codex CLI</label>
                      <label style="display:flex;align-items:center;gap:5px;cursor:pointer;"><input type="checkbox" id="diy-aiw-src-claudeCode" ${srcs.claudeCode !== false ? "checked" : ""} /> Claude Code</label>
                      <label style="display:flex;align-items:center;gap:5px;cursor:pointer;"><input type="checkbox" id="diy-aiw-src-cursor" ${srcs.cursor !== false ? "checked" : ""} /> Cursor</label>
                    </div>
                  </div>
                  <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
                    <button type="button" id="diy-aiw-save" class="gb-btn gb-btn-primary">${icon("check", 13)}<span>保存复盘设置</span></button>
                    <button type="button" id="diy-aiw-sync-now" class="gb-btn">${icon("refresh", 13)}<span>立即同步本机快照</span></button>
                    ${dirtyPill("routines")}
                  </div>
                </div>`;
              })()}
              <div style="display:flex;flex-direction:column;gap:8px;">
                ${
                  routines.length
                    ? routines
                        .map(
                          (b) => `
                  <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;padding:10px 12px;border-radius:11px;background:var(--bg-1);border:1px solid var(--bd);gap:10px;">
                    <div style="min-width:0;">
                      <div style="display:flex;align-items:center;gap:8px;font-weight:700;font-size:13px;flex-wrap:wrap;"><span>${escapeHtml(b.name)}</span><span class="gb-badge-sm">${b.routine.enabled ? `${icon("clock", 11)}<span>每日 ${escapeHtml(b.routine.time)}</span>` : "已暂停"}</span></div>
                      <div style="font-size:11.5px;color:var(--fg-2);margin-top:2px;">上次自动运行日期：${escapeHtml(b.routine.lastRunDate || "暂未触发")}</div>
                    </div>
                    <div style="display:flex;gap:6px;flex-wrap:wrap;">
                      <button type="button" class="gb-mini-btn" data-rt-edit="${escapeHtml(b.id)}">调整时间</button>
                      <button type="button" class="gb-mini-btn" data-rt-run="${escapeHtml(b.id)}" style="color:var(--accent);">${icon("play", 12)}<span>立即执行一次</span></button>
                    </div>
                  </div>`
                        )
                        .join("")
                    : renderViewFeedback({
                        empty: true,
                        emptyTitle: "暂无已配置的定时任务伙伴",
                        emptyDesc: "在任意伙伴「设定」中开启每日例行任务即可在此统一管理。",
                      })
                }
              </div>
            </div>`
          : ""
      }

      ${
        tab === "models"
          ? (() => {
              const routing = studio.modelRouting || {
                autoFallback: true,
                geminiThreshold: 20,
                fallbackModel: "claude-sonnet-5-5-medium",
                backgroundModel: "gemini-4-neon-low",
                dailyBudgetCap: null,
                dailyBackgroundCap: 20,
                usageStats: {},
                dailyUsage: {},
              };
              const breakdown =
                usage?.breakdown ||
                state.quotaSummary ||
                summarizeQuotaBreakdown({ studio, bots: state.bots || [] }, { days: 14, today: getLocalDate() });
              const budget = breakdown.budget || {};
              const customModels = Array.isArray(studio.customModels) ? studio.customModels : [];
              const lowTierOptions = (state.models || []).filter(
                (m) => m && !/-(?:high|xhigh|medium)$/i.test(m.id) && (m.tier === "low" || /-low$/i.test(m.id))
              );
              const taskLabels = [
                ["chat", "对话"],
                ["routine", "例行"],
                ["digest", "摘要"],
                ["atlas", "画像"],
                ["rewrite", "改写"],
                ["compare", "对比"],
                ["other", "其他"],
              ];
              const trendMax = Math.max(1, ...(breakdown.trend || []).map((t) => Number(t.totalCalls || 0)));
              return `<div class="gb-card" style="display:flex;flex-direction:column;gap:14px;">
                ${
                  budget.pausedByBudget
                    ? `<div role="alert" style="padding:11px 13px;border-radius:10px;background:rgba(245,158,11,0.14);border:1px solid rgba(245,158,11,0.55);color:#F59E0B;font-size:12.5px;line-height:1.5;">
                        ⏸️ <strong>预算熔断已生效：</strong>${escapeHtml(budget.pausedReason || "达到每日预算上限后自动暂停后台例行与自动提案（手动对话将展示提醒）")}。次日日期变更将自动恢复，或调整下方预算上限立即解除。
                      </div>`
                    : ""
                }

                <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
                  <div style="min-width:0;flex:1 1 240px;">
                    <div style="font-weight:700;font-size:13px;">默认对话模型</div>
                    <div style="font-size:11.5px;color:var(--fg-2);">每个角色可以在自己的「设定」里单独选模型；后台自动任务已强制收敛到低档模型以省额度。</div>
                  </div>
                  <select id="diy-def-model" class="gb-input gb-select-fit-sm" aria-label="选择全局默认模型">
                    ${(state.models || []).map((m) => `<option value="${escapeHtml(m.id)}" ${studio.defaultModel === m.id ? "selected" : ""}>${escapeHtml(m.label)}</option>`).join("")}
                  </select>
                </div>

                <div style="border-top:1px solid var(--bd);padding-top:12px;">
                  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;gap:8px;flex-wrap:wrap;">
                    <span class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("barChart", 15)}<span>模型额度余量与今日预算水位</span></span>
                    <button type="button" id="diy-refresh-usage" class="gb-mini-btn" ${diyLoad.models ? "disabled" : ""}>${icon("refresh", 12)}<span>${diyLoad.models ? "刷新中…" : "刷新额度"}</span></button>
                  </div>
                  ${
                    diyLoad.models && !usage
                      ? renderViewFeedback({ loading: true, loadingText: "正在查询模型额度…" })
                      : diyErr.models
                      ? renderViewFeedback({ error: diyErr.models, errorTitle: "配额查询失败", retryId: "diy-usage-retry" })
                      : usage?.ok && usage.mode === "local_counter" && !usage.quotaKnown
                      ? `<div style="padding:12px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);color:var(--fg-2);font-size:12px;">
                          <strong>本地计数模式：</strong>${escapeHtml(usage.note || "当前 CLI 未返回远端配额明细，以下展示本地真实调用透视。")}
                        </div>`
                      : usage?.ok
                      ? `<div class="gb-form-2col">
                          <div style="padding:11px;border-radius:11px;background:var(--bg-1);border:1px solid var(--bd);">
                            <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:6px;"><strong>Gemini 4 额度</strong><span>本周剩余 ${usage.geminiWeekly ?? "--"}%</span></div>
                            <div style="height:6px;border-radius:99px;background:var(--bg-3);overflow:hidden;"><div style="height:100%;width:${usage.geminiWeekly ?? 0}%;background:#3B82F6;"></div></div>
                            <div style="font-size:11px;color:var(--fg-3);margin-top:5px;">5 小时窗口剩余：${usage.geminiFiveHour ?? "--"}%</div>
                          </div>
                          <div style="padding:11px;border-radius:11px;background:var(--bg-1);border:1px solid var(--bd);">
                            <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:6px;"><strong>Claude 5.5 额度</strong><span style="color:#10B981;">本周剩余 ${usage.claudeWeekly ?? "--"}%</span></div>
                            <div style="height:6px;border-radius:99px;background:var(--bg-3);overflow:hidden;"><div style="height:100%;width:${usage.claudeWeekly ?? 0}%;background:#10B981;"></div></div>
                            <div style="font-size:11px;color:var(--fg-3);margin-top:5px;">5 小时窗口剩余：${usage.claudeFiveHour ?? "--"}%</div>
                          </div>
                        </div>`
                      : `<div style="padding:12px;border-radius:10px;background:var(--bg-1);color:var(--fg-2);font-size:12px;">${usage?.error ? `读取配额失败：${escapeHtml(usage.error)}` : "点右上角「刷新额度」查看当前可用余量。"}</div>`
                  }

                  <div class="gb-form-3col" style="margin-top:10px;">
                    <div style="padding:10px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);">
                      <div style="font-size:11px;color:var(--fg-3);">今日总调用 / 总上限</div>
                      <div style="font-size:18px;font-weight:800;margin-top:3px;">${breakdown.todayUsage?.totalCalls || 0} <span style="font-size:12px;font-weight:500;color:var(--fg-2);">/ ${budget.dailyBudgetCap ?? "不限"}</span></div>
                    </div>
                    <div style="padding:10px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);">
                      <div style="font-size:11px;color:var(--fg-3);">今日后台自动任务 / 上限</div>
                      <div style="font-size:18px;font-weight:800;margin-top:3px;color:${budget.pausedByBudget ? "#F59E0B" : "var(--fg-0)"};">${breakdown.todayUsage?.backgroundCalls || 0} <span style="font-size:12px;font-weight:500;color:var(--fg-2);">/ ${budget.dailyBackgroundCap ?? "不限"}</span></div>
                    </div>
                    <div style="padding:10px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);">
                      <div style="font-size:11px;color:var(--fg-3);">累计记录调用</div>
                      <div style="font-size:18px;font-weight:800;margin-top:3px;">${breakdown.totals?.calls || 0}</div>
                    </div>
                  </div>
                  ${
                    breakdown.todayUsage?.byDevice && Object.keys(breakdown.todayUsage.byDevice).length > 0
                      ? `<div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;align-items:center;">
                          <span style="font-size:11.5px;color:var(--fg-2);">今日按设备分桶：</span>
                          ${Object.values(breakdown.todayUsage.byDevice)
                            .map(
                              (d) =>
                                `<span class="gb-badge-sm">${escapeHtml(d.deviceName || d.deviceId)} · ${d.calls} 次（后台 ${d.backgroundCalls || 0}）</span>`
                            )
                            .join("")}
                        </div>`
                      : ""
                  }
                </div>

                <div style="border-top:1px solid var(--bd);padding-top:12px;display:flex;flex-direction:column;gap:9px;">
                  <div class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("zap", 15)}<span>路由策略、后台低档强制与每日预算上限</span></div>
                  <label style="display:flex;align-items:center;gap:7px;font-size:12.5px;cursor:pointer;">
                    <input type="checkbox" id="diy-auto-fb" ${routing.autoFallback !== false ? "checked" : ""} />
                    当 Gemini 池周余量低于阈值时，自动平移新对话至 Claude 独立池（手动选中的模型不覆盖）
                  </label>
                  <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
                    <label style="font-size:12px;">触发阈值：<strong id="diy-fb-th-lbl">${routing.geminiThreshold ?? 20}%</strong>
                      <input type="range" id="diy-fb-th" min="10" max="45" step="5" value="${routing.geminiThreshold ?? 20}" style="vertical-align:middle;margin-left:6px;accent-color:var(--accent);" />
                    </label>
                    <select id="diy-fb-mod" class="gb-input gb-select-fit-sm" aria-label="选择兜底模型">
                      ${(state.models || []).filter((m) => m.pool === "claude").map((m) => `<option value="${escapeHtml(m.id)}" ${routing.fallbackModel === m.id ? "selected" : ""}>兜底：${escapeHtml(m.label)}</option>`).join("")}
                    </select>
                  </div>
                  <div class="gb-form-3col">
                    <div>
                      <label class="gb-field-label" for="diy-cap-total">每日总调用上限（0/空=不限）</label>
                      <input id="diy-cap-total" type="number" min="0" class="gb-input" value="${routing.dailyBudgetCap ?? ""}" placeholder="例如 50" />
                    </div>
                    <div>
                      <label class="gb-field-label" for="diy-cap-bg">每日后台任务上限（0/空=不限）</label>
                      <input id="diy-cap-bg" type="number" min="0" class="gb-input" value="${routing.dailyBackgroundCap ?? ""}" placeholder="默认 20" />
                    </div>
                    <div>
                      <label class="gb-field-label" for="diy-bg-model">后台自动任务低档模型</label>
                      <select id="diy-bg-model" class="gb-input">
                        ${(lowTierOptions.length ? lowTierOptions : [{ id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" }]).map((m) => `<option value="${escapeHtml(m.id)}" ${(routing.backgroundModel || "gemini-4-neon-low") === m.id ? "selected" : ""}>${escapeHtml(m.label)}</option>`).join("")}
                      </select>
                    </div>
                  </div>
                  <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
                    <button type="button" id="diy-save-routing" class="gb-btn gb-btn-primary">保存路由与预算策略</button>
                    ${dirtyPill("models")}
                    <span style="font-size:11.5px;color:var(--fg-2);">达到每日预算上限后自动暂停后台例行与自动提案（手动对话将展示提醒）</span>
                  </div>
                </div>

                <div style="border-top:1px solid var(--bd);padding-top:12px;display:flex;flex-direction:column;gap:10px;">
                  <div class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("barChart", 15)}<span>角色 × 任务类型 × 近 14 天趋势透视</span></div>
                  ${
                    (breakdown.bots || []).length
                      ? `<div style="overflow-x:auto;">
                          <table class="gb-quota-table">
                            <thead>
                              <tr>
                                <th>角色</th>
                                ${taskLabels.map(([, lbl]) => `<th>${lbl}</th>`).join("")}
                                <th>模型池 (G/C/GPT/他)</th>
                                <th>合计</th>
                              </tr>
                            </thead>
                            <tbody>
                              ${(breakdown.bots || [])
                                .map(
                                  (b) => `<tr>
                                    <td><strong>${escapeHtml(b.botName)}</strong></td>
                                    ${taskLabels.map(([k]) => `<td>${b.byTask?.[k] || 0}</td>`).join("")}
                                    <td style="font-size:11px;color:var(--fg-2);">${b.byPool.gemini}/${b.byPool.claude}/${b.byPool.gpt}/${b.byPool.other}</td>
                                    <td><strong>${b.calls}</strong></td>
                                  </tr>`
                                )
                                .join("")}
                            </tbody>
                            <tfoot>
                              <tr>
                                <td><strong>总计</strong></td>
                                ${taskLabels.map(([k]) => `<td><strong>${breakdown.totals?.byTask?.[k] || 0}</strong></td>`).join("")}
                                <td style="font-size:11px;">${breakdown.totals.geminiCalls}/${breakdown.totals.claudeCalls}/${breakdown.totals.gptCalls}/${breakdown.totals.otherCalls}</td>
                                <td><strong>${breakdown.totals.calls}</strong></td>
                              </tr>
                            </tfoot>
                          </table>
                        </div>`
                      : `<div style="font-size:12px;color:var(--fg-3);">暂无调用流水，开始对话或执行任务后这里将展示多维用量矩阵。</div>`
                  }

                  <div>
                    <div style="font-size:11.5px;font-weight:600;color:var(--fg-2);margin-bottom:6px;">近 14 天每日调用趋势（橙柱：总调用，紫底标注：后台自动任务）</div>
                    <div class="gb-trend-bars">
                      ${(breakdown.trend || [])
                        .map((day) => {
                          const hPct = day.totalCalls > 0 ? Math.max(14, Math.round((day.totalCalls / trendMax) * 100)) : 4;
                          return `<div class="gb-trend-col" title="${escapeHtml(day.date)}：总 ${day.totalCalls} 次 / 后台 ${day.backgroundCalls} 次">
                            <span style="font-size:10px;color:var(--fg-2);">${day.totalCalls || ""}</span>
                            <div class="gb-trend-bar-track">
                              <div class="gb-trend-bar-fill" style="height:${hPct}%;"></div>
                            </div>
                            <span style="font-size:9.5px;color:var(--fg-3);">${escapeHtml(day.date.slice(5))}</span>
                          </div>`;
                        })
                        .join("")}
                    </div>
                  </div>
                </div>

                ${(() => {
                  const pkStats =
                    usage?.blindPkStats ||
                    state.blindPkStats ||
                    studio.modelRouting?.blindPkStats ||
                    null;
                  const totalPk = Number(pkStats?.totalBattles || 0);
                  const cWins = Number(pkStats?.winsByPool?.claude || 0);
                  const gWins = Number(pkStats?.winsByPool?.gemini || 0);
                  const ties = Number(pkStats?.tieCount || 0);
                  return `<div style="border-top:1px solid var(--bd);padding-top:12px;display:flex;flex-direction:column;gap:8px;">
                    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
                      <div class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("sparkles", 14)}<span>双模型匿名盲盒擂台 · 你的真实口味胜率榜</span></div>
                      <span class="gb-badge-sm" style="color:var(--accent);">累计盲测 ${totalPk} 场</span>
                    </div>
                    ${
                      totalPk > 0
                        ? `<div class="gb-form-3col" style="gap:8px;">
                            <div style="padding:9px 11px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);">
                              <div style="font-size:11px;color:var(--fg-3);">Claude 盲选胜出</div>
                              <div style="font-size:18px;font-weight:800;color:var(--accent);margin-top:2px;">${cWins} 场</div>
                            </div>
                            <div style="padding:9px 11px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);">
                              <div style="font-size:11px;color:var(--fg-3);">Gemini 盲选胜出</div>
                              <div style="font-size:18px;font-weight:800;color:#8B5CF6;margin-top:2px;">${gWins} 场</div>
                            </div>
                            <div style="padding:9px 11px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);">
                              <div style="font-size:11px;color:var(--fg-3);">旗鼓相当（平局）</div>
                              <div style="font-size:18px;font-weight:800;color:#10B981;margin-top:2px;">${ties} 场</div>
                            </div>
                          </div>`
                        : `<div style="font-size:12px;color:var(--fg-3);">在任意伙伴回复气泡上点击「🎲 盲盒PK」，即可开启双模型匿名左右盲测，统计你最吃哪家模型的文风与推理。</div>`
                    }
                  </div>`;
                })()}

                <div style="border-top:1px solid var(--bd);padding-top:12px;display:flex;flex-direction:column;gap:8px;">
                  <div style="font-weight:700;font-size:13px;">自定义可用模型列表（不再受内置清单限制）</div>
                  ${
                    customModels.length
                      ? `<div style="display:flex;gap:6px;flex-wrap:wrap;">
                          ${customModels
                            .map(
                              (m) => `<span class="gb-ref-chip">${escapeHtml(m.label || m.id)} (${escapeHtml(m.id)} · ${escapeHtml(m.tier || "medium")}) <button type="button" data-del-custom-model="${escapeHtml(m.id)}" aria-label="移除自定义模型" style="border:none;background:none;color:inherit;cursor:pointer;">×</button></span>`
                            )
                            .join("")}
                        </div>`
                      : `<div style="font-size:11.5px;color:var(--fg-3);">尚未添加自定义模型。如你的 CLI 已开通新模型，可在下方添加。</div>`
                  }
                  <div class="gb-form-4col">
                    <input id="diy-cm-id" class="gb-input" placeholder="模型 ID（如 gemini-4-pro-high）" />
                    <input id="diy-cm-label" class="gb-input" placeholder="显示名称（如 Pro High）" />
                    <select id="diy-cm-pool" class="gb-input" aria-label="自定义模型族">
                      <option value="gemini">gemini</option>
                      <option value="claude">claude</option>
                      <option value="gpt">gpt</option>
                      <option value="other">other</option>
                    </select>
                    <div style="display:flex;gap:6px;">
                      <select id="diy-cm-tier" class="gb-input" aria-label="自定义模型档位">
                        <option value="low">low</option>
                        <option value="medium" selected>medium</option>
                        <option value="high">high</option>
                        <option value="xhigh">xhigh</option>
                      </select>
                      <button type="button" id="diy-cm-add" class="gb-mini-btn" style="flex-shrink:0;">+ 添加</button>
                    </div>
                  </div>
                </div>
              </div>`;
            })()
          : ""
      }

      ${
        tab === "feishu"
          ? (() => {
              const fsCfg = studio.feishu || {};
              const fsDraft = state.diyDrafts?.feishu || {};
              const curAppId = fsDraft.appId !== undefined ? fsDraft.appId : fsCfg.appId || "";
              const curSecret =
                fsDraft.appSecret !== undefined
                  ? fsDraft.appSecret
                  : fsCfg.appSecret || state.feishuHasSecret
                  ? "••••••"
                  : "";
              const curEnabled = fsDraft.enabled !== undefined ? fsDraft.enabled : Boolean(fsCfg.enabled);
              const curPush = fsDraft.autoPushBriefs !== undefined ? fsDraft.autoPushBriefs : fsCfg.autoPushBriefs !== false;
              const curAllowGrp = fsDraft.allowGroupChat !== undefined ? fsDraft.allowGroupChat : Boolean(fsCfg.allowGroupChat);

              const fSt = state.feishuStatus || { state: "disconnected" };
              const dm = state.daemonStatus || fSt.daemon || { installed: false, running: false };
              const activeFsId = fsCfg.activeBotId ?? fSt.activeBotId ?? "";
              const activeFsBot = activeFsId ? (state.bots || []).find((b) => b.id === activeFsId) : null;
              return `<div class="gb-card" style="display:flex;flex-direction:column;gap:16px;">
                <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
                  <div>
                    <div class="gb-row-inline" style="font-weight:700;font-size:14.5px;">${icon("smartphone", 16)}<span>连飞书（长连接 · 主控模式）</span></div>
                    <div style="font-size:12.5px;color:var(--fg-2);margin-top:3px;">不用自己买服务器。默认由主控接待并转给合适角色，支持卡片按钮一键切换、底部菜单以及图片、语音和文件。</div>
                  </div>
                  <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
                    <span class="gb-badge-sm" style="color:var(--accent);">${icon(activeFsBot ? "lock" : "sliders", 11)}<span>${activeFsBot ? `当前锁定：${escapeHtml(activeFsBot.name)}` : "当前：主控模式"}</span></span>
                    <span class="gb-badge-sm" style="color:#10B981;">${icon("shield", 11)}<span>Secret 独立隔离存储</span></span>
                    <span class="gb-badge-sm" style="color:${fSt.connected ? "#10B981" : fSt.state === "error" ? "#EF4444" : "var(--fg-2)"};">
                      ${fSt.connected ? (fSt.managedByDaemon ? "● 后台运行中" : "● 已连接") : fSt.state === "error" ? "● 连接异常" : "○ 未连接"}
                    </span>
                  </div>
                </div>

                ${diyLoad.feishu ? `<div class="gb-inline-loading-bar" role="status" style="width:fit-content;"><span class="gb-spinner" aria-hidden="true"></span><span>正在同步飞书状态…</span></div>` : ""}
                ${
                  diyErr.feishu
                    ? `<div style="padding:8px 10px;border-radius:9px;background:rgba(239,68,68,0.1);color:#F87171;font-size:12px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;" role="alert">
                        <span>状态查询失败：${escapeHtml(diyErr.feishu)}</span>
                        <button type="button" id="diy-feishu-retry" class="gb-mini-btn">重试</button>
                      </div>`
                    : ""
                }
                ${fSt.lastError ? `<div style="padding:8px 10px;border-radius:9px;background:rgba(239,68,68,0.1);color:#F87171;font-size:12px;">最近错误：${escapeHtml(fSt.lastError)}</div>` : ""}

                <div class="gb-form-2col">
                  <div><span class="gb-field-label">飞书 App ID</span><input id="fs-appid" class="gb-input" value="${escapeHtml(curAppId)}" placeholder="cli_xxxxxxxxxx" /></div>
                  <div><span class="gb-field-label">飞书 App Secret（独立存系统安全目录，绝不入工作区）</span><input id="fs-secret" type="password" class="gb-input" value="${escapeHtml(curSecret)}" placeholder="填入 App Secret" /></div>
                </div>
                <div style="font-size:11px;color:var(--fg-3);">密钥存储位置：Windows 保存在 <code>%APPDATA%\\geminibot\\secrets.json</code>（<code>icacls</code> 仅当前用户可读）；macOS/Linux 保存在 <code>~/.config/geminibot/secrets.json</code>（权限 <code>0600</code>）。</div>
                <div style="display:flex;gap:18px;flex-wrap:wrap;align-items:center;font-size:12.5px;">
                  <label style="display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" id="fs-enabled" ${curEnabled ? "checked" : ""} /> 启用长连接收发手机消息</label>
                  <label style="display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" id="fs-push" ${curPush ? "checked" : ""} /> 每日简报生成后发到飞书</label>
                  <label style="display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" id="fs-allow-group" ${curAllowGrp ? "checked" : ""} /> 允许已绑定主人在群聊触发（默认仅限私聊）</label>
                </div>

                ${(() => {
                  const owners = Array.isArray(fsCfg.ownerOpenIds) ? fsCfg.ownerOpenIds.filter(Boolean) : [];
                  const pair = state.feishuPairCode?.active ? state.feishuPairCode : fSt.pairCode?.active ? fSt.pairCode : null;
                  const maskId = (id) => (id.length > 10 ? `${id.slice(0, 6)}...${id.slice(-4)}` : id);
                  return `<div style="padding:12px 14px;border-radius:11px;background:var(--bg-1);border:1px solid ${owners.length ? "rgba(16,185,129,0.35)" : "var(--accent)"};display:flex;flex-direction:column;gap:8px;">
                    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
                      <div style="font-size:12.5px;font-weight:700;">
                        ${owners.length
                          ? `🔐 已绑定主人（${owners.map((o) => escapeHtml(maskId(o))).join("、")}）· 会话：${escapeHtml(fsCfg.defaultChatId || fSt.defaultChatId || "已绑定")}`
                          : "🔒 尚未绑定主人账号（默认拒绝一切外部飞书消息与按钮回调）"}
                      </div>
                      <div style="display:flex;gap:8px;">
                        ${owners.length
                          ? `<button type="button" id="fs-unbind" class="gb-mini-btn gb-btn-danger">${icon("x", 12)}<span>解除主人绑定</span></button>`
                          : `<button type="button" id="fs-pair-gen" class="gb-mini-btn" style="color:var(--accent);font-weight:700;">${icon("key", 12)}<span>生成配对码</span></button>`}
                      </div>
                    </div>
                    ${pair && !owners.length
                      ? `<div style="padding:8px 10px;border-radius:8px;background:var(--accent-soft);font-size:12.5px;">
                          配对码：<strong style="font-size:16px;letter-spacing:2px;color:var(--accent);">${escapeHtml(pair.code)}</strong>（10 分钟内单次有效）<br/>
                          请在飞书私聊给机器人发送：<code>/绑定 ${escapeHtml(pair.code)}</code>
                        </div>`
                      : ""}
                  </div>`;
                })()}
                <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;">
                  <button type="button" id="fs-test" class="gb-btn">${icon("zap", 14)}<span>测试凭据</span></button>
                  <button type="button" id="fs-save" class="gb-btn gb-btn-primary">${icon("link", 14)}<span>保存并连接</span></button>
                  <button type="button" id="fs-push-test" class="gb-btn">${icon("send", 14)}<span>发一条测试消息</span></button>
                  ${dirtyPill("feishu")}
                </div>

                <div style="padding:14px 16px;border-radius:12px;background:var(--bg-1);border:1px solid var(--bd);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;">
                  <div style="min-width:0;flex:1 1 240px;">
                    <div class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("cpu", 15)}<span>开机自动驻留后台服务（macOS LaunchAgent / Windows 计划任务）</span></div>
                    <div style="font-size:12px;color:var(--fg-2);margin-top:3px;">开启后，关掉 Antigravity 也能收发手机飞书消息和定时备份到 NAS（当前：${dm.running ? `● 运行中 PID ${dm.pid}` : dm.installed ? "○ 已安装等待启动" : "未开启"}）。</div>
                  </div>
                  <div style="display:flex;gap:8px;flex-wrap:wrap;">
                    <button type="button" id="fs-daemon-start" class="gb-btn gb-btn-primary">${icon("refresh", 14)}<span>${dm.running ? "重启后台服务" : "开启开机运行"}</span></button>
                    ${dm.installed || dm.running ? `<button type="button" id="fs-daemon-stop" class="gb-btn">${icon("x", 14)}<span>停止服务</span></button>` : ""}
                  </div>
                </div>

                <div style="padding:14px 16px;border-radius:12px;background:var(--bg-1);border:1px solid var(--bd);font-size:12px;color:var(--fg-2);line-height:1.75;">
                  <strong>3 步接入清单（飞书开放平台 open.feishu.cn 免费自建企业应用）：</strong><br/>
                  1. 添加应用能力 → 开启<strong>「机器人」</strong>；权限管理勾选 <code>im:message</code>、<code>im:message:send_as_bot</code>、<code>im:resource</code>；<br/>
                  2. 事件与回调 → 事件配置与回调配置均选<strong>「使用长连接」</strong>，订阅事件 <code>im.message.receive_v1</code>、<code>application.bot.menu_v6</code> 与卡片回调 <code>card.action.trigger</code>；<br/>
                  3. 发布版本（1.0 个人可见即可）→ 在上方点击「生成配对码」，并在飞书私聊里发送 <code>/绑定 6位数字</code> 完成主人身份验证绑定！
                </div>
              </div>`;
            })()
          : ""
      }

      ${
        tab === "nas"
          ? (() => {
              const savedNc = studio.nasBackup || { mode: "webdav", schedule: "manual", webdavRemoteDir: "/GeminiBot" };
              const nc = { ...savedNc, ...(state.diyDrafts?.nas || {}) };
              const nasEnv = state.nasEnv || {
                hasUgreenApp: false,
                mountedVolumes: [],
                workspacePath: "",
                platform: "",
                hasRsync: true,
                hasSsh: true,
              };
              const sshDisabled = nasEnv.platform === "win32" && !nasEnv.hasRsync;
              const mode = nc.mode || "webdav";
              return `<div class="gb-card" style="display:flex;flex-direction:column;gap:16px;">
                <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
                  <div>
                    <div class="gb-row-inline" style="font-weight:700;font-size:14.5px;">${icon("hardDrive", 16)}<span>绿联 / 通用 NAS 备份（本地一份 + NAS 一份）</span></div>
                    <div style="font-size:12.5px;color:var(--fg-2);margin-top:3px;">不打包加密，直接在 NAS 里保留原来的日记、选题、状态和附件文件夹。在家或在外都能一键或定时备份。</div>
                  </div>
                  <div style="display:flex;gap:6px;flex-wrap:wrap;">
                    <span class="gb-badge-sm" style="color:#10B981;">${icon("shield", 11)}<span>已排除 .secrets.local.json</span></span>
                    ${nasEnv.hasUgreenApp ? `<span class="gb-badge-sm" style="color:#10B981;">${icon("check", 11)}<span>已安装绿联云</span></span>` : ""}
                  </div>
                </div>

                ${diyLoad.nas ? `<div class="gb-inline-loading-bar" role="status" style="width:fit-content;"><span class="gb-spinner" aria-hidden="true"></span><span>正在探测 NAS 环境与挂载状态…</span></div>` : ""}
                ${
                  diyErr.nas
                    ? `<div style="padding:8px 10px;border-radius:9px;background:rgba(239,68,68,0.1);color:#F87171;font-size:12px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;" role="alert">
                        <span>状态探测失败：${escapeHtml(diyErr.nas)}</span>
                        <button type="button" id="diy-nas-retry" class="gb-mini-btn">重试</button>
                      </div>`
                    : ""
                }

                <div>
                  <span class="gb-field-label">选择连接绿联 NAS 的方式</span>
                  <div class="gb-form-3col">
                    ${[
                      ["webdav", "globe", "WebDAV 远程直连", "外网/DDNS/Tailscale 直接增量同步（默认）"],
                      ["mount", "folder", "挂载盘或绿联同步目录", "支持 SMB 挂载盘 / 绿联云同步文件夹"],
                      ["ssh", "lock", "SSH + rsync 极速镜像", sshDisabled ? "Windows 需安装 rsync（WSL/MSYS2/cwRsync）后可用" : "外网 Tailscale / SSH 端口免密高速同步"],
                    ]
                      .map(([mid, mIco, mLbl, mSub]) => {
                        const isDisabled = mid === "ssh" && sshDisabled;
                        return `<button type="button" data-nas-mode="${mid}" ${isDisabled ? "disabled" : ""} style="padding:10px 12px;border-radius:11px;border:1px solid ${mode === mid ? "var(--accent)" : "var(--bd)"};background:${mode === mid ? "var(--accent-soft)" : "var(--bg-1)"};text-align:left;cursor:${isDisabled ? "not-allowed" : "pointer"};opacity:${isDisabled ? "0.52" : "1"};">
                          <div class="gb-row-inline" style="font-size:12.5px;font-weight:700;">${icon(mIco, 14)}<span>${mLbl}</span></div>
                          <div style="font-size:11.5px;color:var(--fg-2);margin-top:4px;">${mSub}</div>
                        </button>`;
                      })
                      .join("")}
                  </div>
                  ${sshDisabled ? `<div style="margin-top:6px;font-size:11.5px;color:#F59E0B;">💡 当前 Windows 环境未检测到 <code>rsync</code>，已禁用「SSH + rsync」模式，建议使用「WebDAV」或「挂载盘/绿联云同步目录」（纯 Node 增量同步）。</div>` : ""}
                </div>

                ${
                  mode === "webdav"
                    ? `<div style="display:flex;flex-direction:column;gap:8px;padding:10px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);">
                        <div class="gb-form-nas-wd">
                          <div><span class="gb-field-label">绿联 NAS WebDAV 地址（UGOS Pro 控制面板 → 文件服务开启）</span><input id="nas-wd-url" class="gb-input" value="${escapeHtml(nc.webdavUrl || "")}" placeholder="https://你的DDNS或TailscaleIP:5006" /></div>
                          <div><span class="gb-field-label">NAS 目标文件夹</span><input id="nas-wd-dir" class="gb-input" value="${escapeHtml(nc.webdavRemoteDir || "/GeminiBot")}" /></div>
                        </div>
                        <div class="gb-form-2col">
                          <div><span class="gb-field-label">绿联账号</span><input id="nas-wd-user" class="gb-input" value="${escapeHtml(nc.webdavUser || "")}" /></div>
                          <div><span class="gb-field-label">密码（存系统安全密钥文件）</span><input id="nas-wd-pass" type="password" class="gb-input" value="${escapeHtml(nc.webdavPass === "••••••" || nc.webdavPass ? nc.webdavPass : "")}" /></div>
                        </div>
                        <div>
                          <span class="gb-field-label">TLS 证书 SHA-256 指纹（可选，使用自签名 HTTPS 证书时推荐填写以固定验证）</span>
                          <input id="nas-wd-fp" class="gb-input" value="${escapeHtml(nc.tlsCertFingerprint || "")}" placeholder="例如：AB:CD:EF:...（64位十六进制 SHA-256 指纹）" />
                        </div>
                        <label style="font-size:12px;display:flex;align-items:center;gap:6px;cursor:pointer;color:var(--fg-2);">
                          <input type="checkbox" id="nas-allow-self-signed" ${nc.allowSelfSigned === true ? "checked" : ""} /> 允许未校验证书的自签名 HTTPS（不推荐，建议优先填写上方证书指纹）
                        </label>
                        ${String(nc.webdavUrl || "").trim().toLowerCase().startsWith("http://") && (nc.webdavUser || nc.webdavPass)
                          ? `<div style="padding:7px 10px;border-radius:8px;background:rgba(245,158,11,0.14);color:#F59E0B;font-size:11.5px;">⚠️ 明文风险警告：当前 WebDAV 使用明文 <code>http://</code> 传输账号密码，建议切换为 <code>https://</code> 并配置证书指纹。</div>`
                          : ""}
                      </div>`
                    : mode === "mount"
                    ? `<div style="display:flex;flex-direction:column;gap:8px;padding:10px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);">
                        <div><span class="gb-field-label">目标路径（macOS SMB 如 <code>/Volumes/Home/GeminiBot</code>，Windows 映射盘如 <code>Z:\\GeminiBot</code>，或「绿联云」同步文件夹）</span><input id="nas-mp" class="gb-input" value="${escapeHtml(nc.mountPath || "")}" placeholder="/Volumes/Home/GeminiBot 或 Z:\\GeminiBot" /></div>
                        ${nasEnv.mountedVolumes?.length ? `<div style="display:flex;gap:5px;flex-wrap:wrap;font-size:11px;align-items:center;"><span style="color:var(--fg-3);">检测到当前已挂载：</span>${nasEnv.mountedVolumes.map((v) => {
                          const isWinVol = nasEnv.platform === "win32" || /^[A-Za-z]:/.test(v) || v.includes("\\");
                          const targetVolPath = isWinVol
                            ? `${v.replace(/[\\/]+$/, "")}\\GeminiBot`
                            : `${v.replace(/\/+$/, "")}/GeminiBot`;
                          return `<button type="button" class="gb-mini-btn" data-pick-vol="${escapeHtml(targetVolPath)}">${escapeHtml(v)}</button>`;
                        }).join("")}</div>` : ""}
                      </div>`
                    : `<div class="gb-form-4col" style="padding:10px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);">
                        <div><span class="gb-field-label">NAS 主机/Tailscale IP</span><input id="nas-ssh-host" class="gb-input" value="${escapeHtml(nc.sshHost || "")}" placeholder="100.x.x.x" /></div>
                        <div><span class="gb-field-label">用户名</span><input id="nas-ssh-user" class="gb-input" value="${escapeHtml(nc.sshUser || "")}" /></div>
                        <div><span class="gb-field-label">端口</span><input id="nas-ssh-port" class="gb-input" value="${escapeHtml(nc.sshPort ?? 22)}" /></div>
                        <div><span class="gb-field-label">NAS 远程路径</span><input id="nas-ssh-dir" class="gb-input" value="${escapeHtml(nc.sshRemoteDir || "/volume1/GeminiBot")}" /></div>
                      </div>`
                }

                <div class="gb-form-2col">
                  <div>
                    <span class="gb-field-label">同步工作模式</span>
                    <select id="nas-sync-mode" class="gb-input" aria-label="同步工作模式">
                      <option value="backup" ${nc.syncMode !== "bidirectional" ? "selected" : ""}>单向镜像备份（本机 → NAS）</option>
                      <option value="bidirectional" ${nc.syncMode === "bidirectional" ? "selected" : ""}>多设备双向无损同步（Win ↔ NAS ↔ Mac 实时互通）</option>
                    </select>
                  </div>
                  <div>
                    <span class="gb-field-label">大附件按需下载阈值</span>
                    <select id="nas-lazy-thresh" class="gb-input" aria-label="大附件按需阈值">
                      <option value="524288" ${Number(nc.lazyAttachmentThresholdBytes) === 524288 ? "selected" : ""}>512 KB 以上按需加载</option>
                      <option value="1048576" ${!nc.lazyAttachmentThresholdBytes || Number(nc.lazyAttachmentThresholdBytes) === 1048576 ? "selected" : ""}>1 MB 以上按需加载（推荐）</option>
                      <option value="5242880" ${Number(nc.lazyAttachmentThresholdBytes) === 5242880 ? "selected" : ""}>5 MB 以上按需加载</option>
                    </select>
                  </div>
                </div>

                <div style="display:flex;gap:14px;flex-wrap:wrap;align-items:center;">
                  <label style="font-size:12.5px;display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" id="nas-en" ${nc.enabled ? "checked" : ""} /> 启用自动同步</label>
                  <select id="nas-sched" class="gb-input gb-select-fit-sm" aria-label="同步频率">
                    <option value="manual" ${nc.schedule === "manual" ? "selected" : ""}>仅手动点同步</option>
                    <option value="6h" ${nc.schedule === "6h" ? "selected" : ""}>每 6 小时自动增量镜像</option>
                    <option value="daily" ${nc.schedule === "daily" ? "selected" : ""}>每日自动增量镜像</option>
                  </select>
                </div>

                <div style="display:flex;flex-direction:column;gap:4px;padding:9px 11px;border-radius:9px;background:var(--bg-1);border:1px solid var(--bd);">
                  <label style="font-size:12.5px;display:flex;align-items:center;gap:6px;cursor:pointer;">
                    <input type="checkbox" id="nas-exclude-threads" ${nc.excludeThreads ? "checked" : ""} /> 排除对话记录（threads/）
                  </label>
                  <div style="font-size:11.5px;color:var(--fg-2);">开启同步默认会备份本地全部对话记录（不加密）；如仅需同步日记、选题与画布文档，可勾选此项排除对话历史。</div>
                </div>

                <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
                  <button type="button" id="nas-test" class="gb-btn">${icon("zap", 14)}<span>测试连接</span></button>
                  <button type="button" id="nas-save" class="gb-btn">${icon("check", 14)}<span>保存配置</span></button>
                  <button type="button" id="nas-sync" class="gb-btn gb-btn-primary">${icon("refresh", 14)}<span>${nc.syncMode === "bidirectional" ? "立即双向同步" : "立即备份到 NAS"}</span></button>
                  ${dirtyPill("nas")}
                </div>

                <div style="font-size:11.5px;color:var(--fg-2);padding:8px 10px;border-radius:9px;background:var(--bg-1);">
                  本地源目录：<code>${escapeHtml(nasEnv.workspacePath || "~/GeminiBot-Workspace")}</code><br/>
                  上次同步：${savedNc.lastSyncAt ? `${escapeHtml(savedNc.lastSyncAt)} · ${escapeHtml(savedNc.lastStatus || "")}` : "尚未执行过同步"}
                  ${savedNc.lastError ? `<div style="color:#F87171;margin-top:3px;">最近错误：${escapeHtml(savedNc.lastError)}</div>` : ""}
                </div>

                ${
                  state.clusterSummary?.clusterMismatch || String(savedNc.lastError || "").includes("串库")
                    ? `<div role="alert" style="padding:10px 12px;border-radius:10px;background:rgba(245,158,11,0.14);border:1px solid rgba(245,158,11,0.5);color:#F59E0B;font-size:12px;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                        <span>⚠️ 检测到 NAS 共享目录与本机当前工作区处于不同集群 ID（已自动保护不覆写）。确认无误后可强制合并接入：</span>
                        <button type="button" id="nas-force-join" class="gb-mini-btn">确认合并加入集群</button>
                      </div>`
                    : ""
                }

                ${
                  (state.syncConflicts || []).length
                    ? `<div style="border-top:1px solid var(--bd);padding-top:12px;display:flex;flex-direction:column;gap:8px;">
                        <div style="font-weight:700;font-size:13px;color:#F59E0B;">⚠️ 检测到 ${state.syncConflicts.length} 份双侧并发修改冲突副本（未丢弃任何内容）</div>
                        ${state.syncConflicts
                          .map(
                            (c) => `<div style="padding:8px 10px;border-radius:9px;background:var(--bg-1);border:1px solid var(--bd);display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                              <div style="font-size:12px;min-width:0;">
                                <strong>${escapeHtml(c.conflictRelPath)}</strong>
                                <div style="font-size:11px;color:var(--fg-3);">原文件：<code>${escapeHtml(c.originalRelPath)}</code></div>
                              </div>
                              <div style="display:flex;gap:5px;flex-wrap:wrap;">
                                <button type="button" class="gb-mini-btn" data-resolve-conflict="${escapeHtml(c.conflictRelPath)}" data-res-mode="keep_remote">保留远端主本</button>
                                <button type="button" class="gb-mini-btn" data-resolve-conflict="${escapeHtml(c.conflictRelPath)}" data-res-mode="keep_local">用本地副本覆盖</button>
                                <button type="button" class="gb-mini-btn" data-resolve-conflict="${escapeHtml(c.conflictRelPath)}" data-res-mode="keep_both">两者保留归档</button>
                              </div>
                            </div>`
                          )
                          .join("")}
                      </div>`
                    : ""
                }
              </div>

              ${(() => {
                const devData = state.devicesData || {};
                const devIdentity = devData.deviceIdentity || { deviceId: state.clusterSummary?.deviceId || "", name: state.clusterSummary?.deviceName || "", aliases: state.clusterSummary?.aliases || [] };
                const feishuRole = devData.feishuRole || state.clusterSummary?.feishuRole || "primary";
                const holdingHost = Boolean(devData.holdingFeishuHost ?? state.clusterSummary?.holdingFeishuHost);
                const lease = devData.lease || state.clusterSummary?.lease || null;
                const devList = Array.isArray(devData.devices) ? devData.devices : [];
                return `<div class="gb-card" style="display:flex;flex-direction:column;gap:14px;">
                  <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
                    <div>
                      <div class="gb-row-inline" style="font-weight:700;font-size:14.5px;">${icon("smartphone", 16)}<span>多设备协同与飞书主控管理</span></div>
                      <div style="font-size:12px;color:var(--fg-2);margin-top:3px;">查看全部个人设备在线状态，支持飞书 <code>@设备名 任务</code> 定向派单、90s 主控无缝容灾与加密配对迁移。</div>
                    </div>
                    <button type="button" id="dev-takeover-host" class="gb-mini-btn" ${holdingHost ? "disabled" : ""}>${holdingHost ? "👑 当前即飞书主控" : "⚡ 立即接管飞书主控"}</button>
                  </div>

                  <div class="gb-form-3col">
                    <div>
                      <span class="gb-field-label">本机设备名称（飞书 @设备名 用，不含空格/@）</span>
                      <input id="dev-name" class="gb-input" value="${escapeHtml(devIdentity.name || "")}" placeholder="例如 家里Win / MacBook" />
                    </div>
                    <div>
                      <span class="gb-field-label">别名（英文逗号分隔）</span>
                      <input id="dev-aliases" class="gb-input" value="${escapeHtml((devIdentity.aliases || []).join(", "))}" placeholder="Win, 台式机" />
                    </div>
                    <div>
                      <span class="gb-field-label">本机飞书长连接角色</span>
                      <select id="dev-feishu-role" class="gb-input" aria-label="本机飞书角色">
                        <option value="primary" ${feishuRole === "primary" ? "selected" : ""}>Primary · 首选飞书主控（推荐主力桌面端）</option>
                        <option value="standby" ${feishuRole === "standby" ? "selected" : ""}>Standby · 备援主控（主控掉线>90s接管）</option>
                        <option value="worker" ${feishuRole === "worker" ? "selected" : ""}>Worker · 纯执行节点（只响应 @设备名 派单）</option>
                      </select>
                    </div>
                  </div>

                  <div style="display:flex;gap:8px;flex-wrap:wrap;">
                    <button type="button" id="dev-rename-save" class="gb-btn">${icon("check", 14)}<span>保存设备名与别名</span></button>
                    <button type="button" id="dev-role-save" class="gb-btn">${icon("sliders", 14)}<span>应用飞书角色</span></button>
                  </div>

                  ${
                    devList.length
                      ? `<div style="border-top:1px solid var(--bd);padding-top:10px;display:flex;flex-direction:column;gap:6px;">
                          <div style="font-size:12px;font-weight:700;">集群设备清单（${devList.length} 台）</div>
                          ${devList
                            .map((d) => {
                              const isHost = lease?.hostDeviceId === d.deviceId || d.holdingFeishuHost;
                              return `<div style="padding:8px 10px;border-radius:9px;background:var(--bg-1);border:1px solid var(--bd);display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                                <div style="font-size:12px;">
                                  <strong>${d.online ? "🟢" : "⚪"} ${escapeHtml(d.name)}</strong>
                                  ${d.isSelf ? `<span class="gb-badge-sm" style="margin-left:4px;">本机</span>` : ""}
                                  ${isHost ? `<span class="gb-badge-sm" style="margin-left:4px;color:var(--accent);">👑 飞书主控</span>` : ""}
                                  ${d.isPrimaryHost ? `<span class="gb-badge-sm" style="margin-left:4px;">首选主控</span>` : ""}
                                  <div style="font-size:11px;color:var(--fg-3);margin-top:2px;">ID: <code>${escapeHtml(d.deviceId)}</code> · 平台: ${escapeHtml(d.platform || "-")} · 角色: ${escapeHtml(d.feishuRole || "primary")}${d.aliases?.length ? ` · 别名: ${escapeHtml(d.aliases.join(" / "))}` : ""}</div>
                                </div>
                                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                                  ${!d.isPrimaryHost ? `<button type="button" class="gb-mini-btn" data-set-primary-dev="${escapeHtml(d.deviceId)}" ${d.feishuRole === "worker" ? 'disabled title="worker 节点（未配飞书凭据）不可设为首选主控"' : ""}>设为首选主控</button>` : ""}
                                  ${!d.isSelf ? `<button type="button" class="gb-mini-btn" style="color:#F87171;" data-revoke-dev="${escapeHtml(d.deviceId)}" data-revoke-name="${escapeHtml(d.name)}">吊销踢出</button>` : ""}
                                </div>
                              </div>`;
                            })
                            .join("")}
                        </div>`
                      : ""
                  }

                  <div style="border-top:1px solid var(--bd);padding-top:10px;display:flex;flex-direction:column;gap:8px;">
                    <div class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("key", 14)}<span>加密配对迁移包（新设备快速迁移 NAS 密码与飞书凭据，15 分钟有效）</span></div>
                    <div class="gb-form-2col">
                      <div style="display:flex;flex-direction:column;gap:6px;">
                        <span class="gb-field-label">导出本机加密配对包</span>
                        <div style="display:flex;gap:6px;flex-wrap:wrap;">
                          <input id="pair-exp-pass" type="password" class="gb-input" style="flex:1;" placeholder="设置临时口令（至少 6 位）" />
                          <button type="button" id="dev-pair-export" class="gb-btn">导出</button>
                        </div>
                        ${
                          state.exportedPairingBundle
                            ? `<textarea id="pair-exp-out" class="gb-input" rows="2" readonly style="font-size:11px;">${escapeHtml(state.exportedPairingBundle)}</textarea>`
                            : ""
                        }
                      </div>
                      <div style="display:flex;flex-direction:column;gap:6px;">
                        <span class="gb-field-label">在新设备解密导入</span>
                        <textarea id="pair-imp-bundle" class="gb-input" rows="2" style="font-size:11px;" placeholder="粘贴 GBPAIR1... 配对包字符串"></textarea>
                        <div style="display:flex;gap:6px;flex-wrap:wrap;">
                          <input id="pair-imp-pass" type="password" class="gb-input" style="flex:1;" placeholder="输入导出时设置的口令" />
                          <button type="button" id="dev-pair-import" class="gb-btn gb-btn-primary">导入配对</button>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>`;
              })()}
            `;
            })()
          : ""
      }

      ${
        tab === "privacy"
          ? (() => {
              const privCount = (state.drawerIndex?.diaries || []).filter((d) => d.private).length;
              return `<div class="gb-card" style="display:flex;flex-direction:column;gap:14px;">
                <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
                  <div>
                    <div class="gb-row-inline" style="font-weight:700;font-size:14.5px;">${icon("shield", 16)}<span>隐私与数据边界透明说明</span></div>
                    <div style="font-size:12px;color:var(--fg-2);margin-top:3px;">明确区分「仅存本机」「发给本机 CLI 模型上下文」与「显式触发外发」三条边界。</div>
                  </div>
                  <span class="gb-badge-sm" style="color:#F59E0B;">🔒 当前已保护 ${privCount} 篇私密日记</span>
                </div>

                <div class="gb-privacy-section">
                  <div style="font-weight:700;font-size:13px;margin-bottom:6px;">① 仅存本机工作区与系统密钥区的数据（绝不主动外传）</div>
                  <table class="gb-quota-table">
                    <thead><tr><th>数据类型</th><th>存储位置</th><th>安全与隔离说明</th></tr></thead>
                    <tbody>
                      <tr><td><strong>私密日记（<code>private: true</code>）</strong></td><td><code>diaries/entries/*.md</code></td><td>全链路硬排除出对话引用、周期摘要、人物志提案、月度洞察、言行对照与飞书推送。</td></tr>
                      <tr><td><strong>全文检索库</strong></td><td><code>state/.index.sqlite</code></td><td>仅在本地进行 SQLite FTS5 分词检索；启用 <code>excludePrivate</code> 时 SQL 层直接过滤私密日记。</td></tr>
                      <tr><td><strong>密钥与凭据</strong></td><td>系统密钥目录 <code>secrets.json</code></td><td>Windows 使用 <code>icacls</code> 仅当前用户可读，macOS/Linux 使用 <code>0600</code>，绝不写入工作区 JSON。</td></tr>
                      <tr><td><strong>对话与画像原档</strong></td><td><code>threads/*.jsonl</code>、<code>state/persona-atlas.json</code></td><td>完整落盘在本地工作区目录，采用文件锁 + 原子写防损坏。</td></tr>
                      <tr><td><strong>AI 协作复盘快照</strong></td><td><code>state/ai-work-snapshots/*.json</code>、<code>reviews/ai-work/*.md</code></td><td>仅在开启对应开关时读取本机 AI 工具日志；导出前自动剥离系统标签并脱敏 API Key/Token/私钥，数据全程保留在本机工作区与用户自有 NAS，绝不上传第三方服务。</td></tr>
                    </tbody>
                  </table>
                </div>

                <div class="gb-privacy-section">
                  <div style="font-weight:700;font-size:13px;margin-bottom:6px;">② 发送给本机 <code>agy</code> CLI 的上下文范围与不可信隔离</div>
                  <table class="gb-quota-table">
                    <thead><tr><th>触发场景</th><th>发送范围</th><th>隔离边界</th></tr></thead>
                    <tbody>
                      <tr><td><strong>角色私聊 / 群聊</strong></td><td>当前角色人设、近期对话窗口、<strong>已确认</strong>人物志条目、授权知识库检索命中片段</td><td>外部文档/网页/知识库内容严格包裹于 <code>&lt;untrusted&gt;</code> 标签内防提示词注入；绝不携带 <code>private: true</code> 日记及未确认 <code>suggested</code> 画像。</td></tr>
                      <tr><td><strong>自动摘要 / 周日提案 / 叙事</strong></td><td>强制收敛到低档模型，仅读取公开日记、公开时间线与复盘记录</td><td>跳过所有 <code>private: true</code> 日记，且受每日总预算 / 后台预算上限护栏保护。</td></tr>
                    </tbody>
                  </table>
                </div>

                <div class="gb-privacy-section">
                  <div style="font-weight:700;font-size:13px;margin-bottom:6px;">③ 外部服务外发边界（必须由主人显式配置或授权触发）</div>
                  <table class="gb-quota-table">
                    <thead><tr><th>外发通道</th><th>触发与鉴权条件</th><th>传输约束</th></tr></thead>
                    <tbody>
                      <tr><td><strong>飞书连接</strong></td><td>需开启配置、使用长连接并由主人在「连飞书」生成 <strong>6 位单次配对码</strong> 私聊发送 <code>/绑定</code> 完成认主</td><td>未绑定主人前默认拒绝全部外部消息与回调；今日简报卡片始终过滤 <code>private: true</code> 日记。</td></tr>
                      <tr><td><strong>绿联 NAS 镜像备份</strong></td><td>仅当用户在「NAS 备份」手动触发或开启定时任务后执行</td><td>纯文件增量复制 / WebDAV 断点续传，严禁任何 <code>--delete</code> 删除参数；支持勾选排除 <code>threads/</code> 对话流水。</td></tr>
                    </tbody>
                  </table>
                </div>
              </div>`;
            })()
          : ""
      }

      ${
        tab === "updates"
          ? (() => {
              const info = state.updateInfo || {};
              const curVer = info.currentVersion || APP_VERSION;
              const latest = info.latest || null;
              const hasUpdate = Boolean(info.hasUpdate && latest?.version);
              const pendingVer = info.pendingReloadVersion || "";
              const historyNotes = Array.isArray(info.recentReleaseNotes) && info.recentReleaseNotes.length
                ? info.recentReleaseNotes
                : getRecentReleaseNotes(6);
              const manualGuide = info.manualGuide || buildManualUpgradeGuide({ version: hasUpdate ? latest.version : curVer });
              const errMsg = state.updateInstallError || info.lastError || "";

              return `<div style="display:flex;flex-direction:column;gap:16px;">
                <div class="gb-card" style="display:flex;flex-direction:column;gap:14px;">
                  <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
                    <div>
                      <div class="gb-row-inline" style="font-weight:700;font-size:15px;">${icon("download", 16)}<span>版本更新与功能汇报</span></div>
                      <div style="font-size:12px;color:var(--fg-2);margin-top:3px;">当前运行 <strong>v${escapeHtml(curVer)}</strong>${info.lastCheckedAt ? ` · 上次检查：${escapeHtml(new Date(info.lastCheckedAt).toLocaleString())}` : " · 尚未完成远端检测"}</div>
                    </div>
                    <div style="display:flex;gap:8px;flex-wrap:wrap;">
                      <button type="button" id="diy-upd-whatsnew" class="gb-btn">${icon("sparkles", 13)}<span>查看本版功能汇报</span></button>
                      <button type="button" id="diy-upd-check" class="gb-btn${state.updateChecking ? " is-busy" : ""}" ${state.updateChecking || state.updateInstalling ? "disabled" : ""} aria-busy="${state.updateChecking ? "true" : "false"}">${state.updateChecking ? `<span class="gb-spinner" aria-hidden="true"></span>` : icon("refresh", 13)}<span>${state.updateChecking ? "检查中…" : "立即检查更新"}</span></button>
                      ${
                        hasUpdate && !pendingVer && info.canAutoUpdate
                          ? `<button type="button" id="diy-upd-apply" class="gb-btn gb-btn-primary${state.updateInstalling ? " is-busy" : ""}" ${state.updateInstalling ? "disabled" : ""} aria-busy="${state.updateInstalling ? "true" : "false"}">${state.updateInstalling ? `<span class="gb-spinner" aria-hidden="true"></span>` : icon("download", 13)}<span>${state.updateInstalling ? "下载校验中…" : `⚡ 一键更新到 v${escapeHtml(latest.version)}`}</span></button>`
                          : ""
                      }
                    </div>
                  </div>

                  ${
                    pendingVer
                      ? `<div class="gb-upd-hero success">
                          <div style="font-weight:700;font-size:13.5px;">✅ 已安全安装 v${escapeHtml(pendingVer)}（SHA-256 校验通过）</div>
                          <div style="font-size:12px;color:var(--fg-1);line-height:1.6;">原有 <code>mcp_config.json</code> 和个人数据已原样保留。请前往 Antigravity 插件管理页把 GeminiBot 开关关闭再开启一次，即可切换至新版本。</div>
                        </div>`
                      : hasUpdate
                      ? `<div class="gb-upd-hero accent">
                          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                            <strong style="font-size:14px;">🚀 发现新版本 v${escapeHtml(latest.version)} · ${escapeHtml(latest.title || "")}</strong>
                            <button type="button" id="diy-upd-open-modal" class="gb-mini-btn" style="color:var(--accent);">打开完整更新弹窗 →</button>
                          </div>
                          ${latest.summary ? `<div style="font-size:12.5px;color:var(--fg-1);line-height:1.55;">${escapeHtml(latest.summary)}</div>` : ""}
                          ${
                            Array.isArray(latest.highlights) && latest.highlights.length
                              ? `<div class="gb-upd-highlights" style="margin-top:4px;">${latest.highlights.map((h) => `<div class="gb-upd-hl-item">${escapeHtml(h)}</div>`).join("")}</div>`
                              : ""
                          }
                        </div>`
                      : `<div class="gb-upd-hero neutral">
                          <div style="font-size:13px;font-weight:600;">✓ 当前已是最新版本 v${escapeHtml(curVer)}</div>
                          <div style="font-size:12px;color:var(--fg-2);">开启下方自动检查后，每当发布新版本都会在左下角温和提醒并推送功能汇报。</div>
                        </div>`
                  }

                  ${
                    errMsg
                      ? `<div role="alert" style="padding:10px 12px;border-radius:10px;background:rgba(239,68,68,0.08);border:1px solid rgba(239,68,68,0.4);color:#F87171;font-size:12px;">⚠️ ${escapeHtml(errMsg)}</div>`
                      : ""
                  }

                  <div style="border-top:1px solid var(--bd);padding-top:12px;display:flex;flex-direction:column;gap:10px;">
                    <label style="display:flex;align-items:center;gap:8px;font-size:12.5px;cursor:pointer;">
                      <input type="checkbox" id="diy-upd-auto" ${info.autoCheck !== false ? "checked" : ""} />
                      <span>后台自动检测更新（每 6 小时静默检查一次，断网/弱网零阻塞，不上传任何本地数据）</span>
                    </label>
                    <div style="display:flex;flex-direction:column;gap:5px;">
                      <label for="diy-upd-mirror" class="gb-field-label" style="margin:0;">可选：自定义备用更新源镜像 URL（仅 HTTPS，适合公司内网或 GitHub 较慢时使用）</label>
                      <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
                        <input id="diy-upd-mirror" type="url" class="gb-input" style="flex:1 1 280px;" value="${escapeHtml(info.mirrorManifestUrl || "")}" placeholder="留空默认官方 GitHub Releases，或填 https://.../release-manifest.json" />
                        <button type="button" id="diy-upd-save-prefs" class="gb-btn ${diyDirty.updates ? "gb-btn-primary" : ""}">保存更新设置</button>
                        ${dirtyPill("updates")}
                      </div>
                    </div>
                    <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;font-size:11.5px;color:var(--fg-3);">
                      <span>兜底升级：</span>
                      <button type="button" id="diy-upd-copy-agy" class="gb-mini-btn">✨ 复制给 Antigravity 的升级指令</button>
                      <button type="button" id="diy-upd-copy-mac" class="gb-mini-btn">📋 Mac 命令</button>
                      <button type="button" id="diy-upd-copy-win" class="gb-mini-btn">📋 Windows 命令</button>
                      <a href="${escapeHtml(manualGuide.releaseUrl)}" target="_blank" rel="noopener noreferrer" class="gb-mini-btn" style="text-decoration:none;">🔗 GitHub Releases</a>
                    </div>
                  </div>
                </div>

                <div class="gb-card" style="display:flex;flex-direction:column;gap:12px;">
                  <div class="gb-row-inline" style="font-weight:700;font-size:14px;">${icon("bookOpen", 15)}<span>近期版本功能汇报档案</span></div>
                  <div style="display:flex;flex-direction:column;gap:10px;">
                    ${historyNotes
                      .map(
                        (item) => `<div style="padding:12px 14px;border-radius:11px;background:var(--bg-1);border:1px solid ${item.version === curVer ? "color-mix(in srgb,var(--accent) 48%,var(--bd))" : "var(--bd)"};display:flex;flex-direction:column;gap:6px;">
                          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                            <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;">
                              <strong style="font-size:13.5px;">v${escapeHtml(item.version)} · ${escapeHtml(item.title)}</strong>
                              ${item.version === curVer ? `<span class="gb-badge-sm" style="color:var(--accent);">当前版本</span>` : ""}
                            </div>
                            <span style="font-size:11px;color:var(--fg-3);">${escapeHtml(item.date || "")}</span>
                          </div>
                          ${item.summary ? `<div style="font-size:12px;color:var(--fg-2);line-height:1.5;">${escapeHtml(item.summary)}</div>` : ""}
                          <div style="display:flex;flex-direction:column;gap:4px;margin-top:2px;">
                            ${(item.highlights || []).map((h) => `<div style="font-size:12px;color:var(--fg-1);line-height:1.45;">${escapeHtml(h)}</div>`).join("")}
                          </div>
                        </div>`
                      )
                      .join("")}
                  </div>
                </div>
              </div>`;
            })()
          : ""
      }
    </div>
  `;
}

export async function loadDiyTabData({ app, state, renderMain, showToast = defaultShowToast, tab = state?.diyTab, force = false } = {}) {
  if (!state) return;
  state.diyLoading ||= { models: false, feishu: false, nas: false };
  state.diyErrors ||= { models: "", feishu: "", nas: "" };

  if (tab === "models") {
    state.diyLoading.models = true;
    state.diyErrors.models = "";
    renderMain?.();
    try {
      const res = await callTool(
        app,
        "app_studio_config",
        { action: "get_usage", ...(force ? { force: true } : {}) },
        { silent: true, trackActivity: true, actionLabel: "查询模型配额" }
      );
      if (!res.ok) {
        state.diyErrors.models = res.error || "配额查询失败";
        showToast?.(`⚠️ ${state.diyErrors.models}`);
      } else {
        state.quotaUsage = res.data;
        if (res.data?.blindPkStats) state.blindPkStats = res.data.blindPkStats;
        state.diyErrors.models = "";
      }
    } finally {
      state.diyLoading.models = false;
      if (state.view === "diy" && state.diyTab === "models") renderMain?.();
    }
    return;
  }

  if (tab === "feishu") {
    state.diyLoading.feishu = true;
    state.diyErrors.feishu = "";
    renderMain?.();
    try {
      const res = await callTool(app, "app_feishu", { action: "status" }, { silent: true, trackActivity: true, actionLabel: "检查飞书状态" });
      if (!res.ok) {
        state.diyErrors.feishu = res.error || "获取飞书状态失败";
      } else {
        if (res.data?.status) state.feishuStatus = res.data.status;
        if (res.data?.daemonStatus) state.daemonStatus = res.data.daemonStatus;
        if (res.data?.config) state.feishuHasSecret = Boolean(res.data.config.appSecret);
        state.diyErrors.feishu = "";
      }
    } finally {
      state.diyLoading.feishu = false;
      if (state.view === "diy" && state.diyTab === "feishu") renderMain?.();
    }
    return;
  }

  if (tab === "nas") {
    state.diyLoading.nas = true;
    state.diyErrors.nas = "";
    renderMain?.();
    try {
      const [res, devRes] = await Promise.all([
        callTool(app, "app_nas_backup", { action: "status" }, { silent: true, trackActivity: true, actionLabel: "探测 NAS 状态" }),
        callTool(app, "app_devices", { action: "list" }, { silent: true }),
      ]);
      if (!res.ok) {
        state.diyErrors.nas = res.error || "探测 NAS 状态失败";
      } else {
        if (res.data?.env) state.nasEnv = res.data.env;
        if (res.data?.clusterStatus) state.clusterSummary = res.data.clusterStatus;
        state.syncConflicts = Array.isArray(res.data?.conflicts) ? res.data.conflicts : [];
        state.diyErrors.nas = "";
      }
      if (devRes.ok) {
        state.devicesData = devRes.data;
        if (devRes.data?.status) state.clusterSummary = devRes.data.status;
      }
    } finally {
      state.diyLoading.nas = false;
      if (state.view === "diy" && state.diyTab === "nas") renderMain?.();
    }
  }
}

export function bindDiyView(ctx) {
  const {
    app,
    state,
    renderAll,
    renderMain,
    renderModalHost = null,
    openConfirm = null,
    refreshBootstrap,
    openBotArchiveCard,
    selectThread,
    showToast = defaultShowToast,
    renderSidebarDOM,
  } = ctx;
  const host = document.getElementById("gb-stage-scroll");
  if (!host) return;

  const confirmAction = (opts) => {
    if (typeof openConfirm === "function") return openConfirm(opts);
    return openConfirmDialog(state, renderModalHost, opts);
  };

  state.diyDrafts ||= { feishu: null, nas: null };
  state.diyDirty ||= { appearance: false, profile: false, routines: false, models: false, feishu: false, nas: false, updates: false };
  state.diyLoading ||= { models: false, feishu: false, nas: false };
  state.diyErrors ||= { models: "", feishu: "", nas: "" };

  const setDiyDirty = (sectionKey, isDirty = true) => {
    state.diyDirty ||= {};
    state.diyDirty[sectionKey] = Boolean(isDirty);
    const pill = host.querySelector(`#diy-dirty-${sectionKey}`);
    if (pill) pill.style.display = isDirty ? "inline-flex" : "none";
    if (sectionKey === "updates") {
      host.querySelector("#diy-upd-save-prefs")?.classList.toggle("gb-btn-primary", Boolean(isDirty));
    }
  };
  host.querySelectorAll("[data-mod-name]").forEach((el) => el.addEventListener("input", () => setDiyDirty("appearance", true)));
  for (const id of ["#prof-nick", "#prof-role", "#prof-focus", "#prof-brief-focus", "#prof-rules"]) {
    host.querySelector(id)?.addEventListener("input", () => setDiyDirty("profile", true));
  }
  for (const id of ["#diy-aiw-enabled", "#diy-aiw-auto", "#diy-aiw-feishu", "#diy-aiw-time", "#diy-aiw-model", "#diy-aiw-src-antigravity", "#diy-aiw-src-geminibot", "#diy-aiw-src-codex", "#diy-aiw-src-claudeCode", "#diy-aiw-src-cursor"]) {
    host.querySelector(id)?.addEventListener("change", () => setDiyDirty("routines", true));
    host.querySelector(id)?.addEventListener("input", () => setDiyDirty("routines", true));
  }
  for (const id of ["#diy-auto-fb", "#diy-fb-th", "#diy-fb-mod", "#diy-cap-total", "#diy-cap-bg", "#diy-bg-model"]) {
    host.querySelector(id)?.addEventListener("change", () => setDiyDirty("models", true));
    host.querySelector(id)?.addEventListener("input", () => setDiyDirty("models", true));
  }
  for (const id of ["#diy-upd-auto", "#diy-upd-mirror"]) {
    host.querySelector(id)?.addEventListener("change", () => setDiyDirty("updates", true));
    host.querySelector(id)?.addEventListener("input", () => setDiyDirty("updates", true));
  }

  const saveFeishuDraftFromDom = () => {
    const appIdEl = host.querySelector("#fs-appid");
    if (!appIdEl) return null;
    const draft = {
      enabled: Boolean(host.querySelector("#fs-enabled")?.checked),
      appId: appIdEl.value.trim(),
      appSecret: host.querySelector("#fs-secret")?.value ?? "",
      autoPushBriefs: Boolean(host.querySelector("#fs-push")?.checked),
      allowGroupChat: Boolean(host.querySelector("#fs-allow-group")?.checked),
    };
    state.diyDrafts.feishu = draft;
    return draft;
  };

  const saveNasDraftFromDom = () => {
    const enEl = host.querySelector("#nas-en");
    if (!enEl) return null;
    const prev = state.diyDrafts.nas || {};
    const mode = prev.mode || state.studio?.nasBackup?.mode || "webdav";
    const next = {
      ...prev,
      enabled: Boolean(enEl.checked),
      mode,
      syncMode: host.querySelector("#nas-sync-mode")?.value || prev.syncMode || state.studio?.nasBackup?.syncMode || "backup",
      lazyAttachmentThresholdBytes:
        Number(host.querySelector("#nas-lazy-thresh")?.value || prev.lazyAttachmentThresholdBytes || 1048576),
      schedule: host.querySelector("#nas-sched")?.value || prev.schedule || "manual",
      excludeThreads: Boolean(host.querySelector("#nas-exclude-threads")?.checked),
    };
    if (host.querySelector("#nas-wd-url")) next.webdavUrl = host.querySelector("#nas-wd-url").value.trim();
    if (host.querySelector("#nas-wd-dir")) next.webdavRemoteDir = host.querySelector("#nas-wd-dir").value.trim() || "/GeminiBot";
    if (host.querySelector("#nas-wd-user")) next.webdavUser = host.querySelector("#nas-wd-user").value.trim();
    if (host.querySelector("#nas-wd-pass")) next.webdavPass = host.querySelector("#nas-wd-pass").value;
    if (host.querySelector("#nas-wd-fp")) next.tlsCertFingerprint = host.querySelector("#nas-wd-fp").value.trim();
    if (host.querySelector("#nas-allow-self-signed")) {
      next.allowSelfSigned = Boolean(host.querySelector("#nas-allow-self-signed").checked);
    }
    if (host.querySelector("#nas-mp")) next.mountPath = host.querySelector("#nas-mp").value.trim();
    if (host.querySelector("#nas-ssh-host")) next.sshHost = host.querySelector("#nas-ssh-host").value.trim();
    if (host.querySelector("#nas-ssh-user")) next.sshUser = host.querySelector("#nas-ssh-user").value.trim();
    if (host.querySelector("#nas-ssh-port")) next.sshPort = Number(host.querySelector("#nas-ssh-port").value || 22);
    if (host.querySelector("#nas-ssh-dir")) {
      next.sshRemoteDir = host.querySelector("#nas-ssh-dir").value.trim() || "/volume1/GeminiBot";
    }
    state.diyDrafts.nas = next;
    return next;
  };

  host.querySelector("#btn-mobile-sb-open")?.addEventListener("click", () => {
    state.mobileSidebarOpen = true;
    renderSidebarDOM?.();
  });

  const loadModelsTab = (force = false) => loadDiyTabData({ app, state, renderMain, showToast, tab: "models", force });
  const loadFeishuTab = () => loadDiyTabData({ app, state, renderMain, showToast, tab: "feishu" });
  const loadNasTab = () => loadDiyTabData({ app, state, renderMain, showToast, tab: "nas" });

  host.querySelector("#diy-reopen-onboarding")?.addEventListener("click", () => {
    state.onboardingStep = 1;
    state.onboardingForceOpen = true;
    renderAll?.();
  });

  host.querySelectorAll("[data-install-role-pack]").forEach((b) => {
    b.addEventListener("click", () => {
      const packId = b.dataset.installRolePack;
      void withButtonBusy(b, "安装中…", async () => {
        const res = await callTool(
          app,
          "app_studio_config",
          { action: "install_role_pack", packId },
          { actionLabel: "安装场景角色包", showToast }
        );
        if (!res.ok) return;
        await refreshBootstrap();
        renderAll();
        const added = (res.data?.addedBots || []).length;
        showToast(added > 0 ? `✨ 已安装「${res.data?.pack?.name || packId}」，新增 ${added} 位伙伴！` : `✓「${res.data?.pack?.name || packId}」中的角色均已存在，未覆盖你的定制设定`);
      });
    });
  });

  host.querySelectorAll("[data-diy-tab]").forEach((b) => {
    b.addEventListener("click", () => {
      if (state.diyTab === "feishu") saveFeishuDraftFromDom();
      if (state.diyTab === "nas") saveNasDraftFromDom();
      state.diyTab = b.dataset.diyTab;
      if (state.diyTab === "models" && !state.quotaUsage) {
        void loadModelsTab(false);
        return;
      }
      if (state.diyTab === "feishu") {
        void loadFeishuTab();
        return;
      }
      if (state.diyTab === "nas") {
        void loadNasTab();
        return;
      }
      renderMain();
    });
  });

  host.querySelector("#diy-usage-retry")?.addEventListener("click", () => void loadModelsTab(true));
  host.querySelector("#diy-feishu-retry")?.addEventListener("click", () => void loadFeishuTab());
  host.querySelector("#diy-nas-retry")?.addEventListener("click", () => void loadNasTab());

  host.querySelectorAll("[data-set-skin]").forEach((b) => {
    b.addEventListener("click", async () => {
      const nextSkin = b.dataset.setSkin;
      const prevSkin = state.studio?.theme === "paper" ? "paper" : "graphite";
      if (nextSkin === prevSkin) return;
      state.studio = { ...(state.studio || {}), theme: nextSkin };
      applyStudioTheme(state);
      renderAll?.();
      const res = await callTool(
        app,
        "app_studio_config",
        { action: "update_studio", data: { theme: nextSkin } },
        { actionLabel: "切换主题皮肤", showToast }
      );
      if (!res.ok) {
        state.studio = { ...(state.studio || {}), theme: prevSkin };
        applyStudioTheme(state);
        renderAll?.();
        return;
      }
      showToast(nextSkin === "paper" ? "☀️ 已切换为暖纸白主题" : "🌙 已切换为深石墨黑主题");
    });
  });

  host.querySelectorAll("[data-set-acc]").forEach((b) => {
    b.addEventListener("click", async () => {
      const nextAcc = b.dataset.setAcc;
      const prevAcc = state.studio?.accent || "#E87D3E";
      if (nextAcc === prevAcc) return;
      state.studio = { ...(state.studio || {}), accent: nextAcc };
      applyStudioTheme(state);
      renderAll?.();
      const res = await callTool(
        app,
        "app_studio_config",
        { action: "update_studio", data: { accent: nextAcc } },
        { actionLabel: "切换强调色", showToast }
      );
      if (!res.ok) {
        state.studio = { ...(state.studio || {}), accent: prevAcc };
        applyStudioTheme(state);
        renderAll?.();
        return;
      }
      showToast("🎨 已更新主题强调色");
    });
  });

  host.querySelector("#diy-timezone")?.addEventListener("change", async (e) => {
    const res = await callTool(
      app,
      "app_studio_config",
      { action: "update_studio", data: { timezone: e.target.value } },
      { actionLabel: "更新时区", showToast }
    );
    if (!res.ok) {
      renderMain();
      return;
    }
    await refreshBootstrap();
    renderAll();
    showToast(e.target.value ? `✓ 已切换时区为 ${e.target.value}` : "✓ 已恢复为跟随系统时区");
  });

  host.querySelectorAll("[data-apply-pack]").forEach((b) => {
    b.addEventListener("click", () => {
      void withButtonBusy(b, "切换中…", async () => {
        const res = await callTool(
          app,
          "app_studio_config",
          { action: "apply_industry_pack", packId: b.dataset.applyPack },
          { actionLabel: "套用场景模板", showToast }
        );
        if (!res.ok) return;
        await refreshBootstrap();
        renderAll();
        showToast("已切换通用模块名称方案！");
      });
    });
  });

  host.querySelector("#diy-save-mods")?.addEventListener("click", (ev) => {
    void withButtonBusy(ev.currentTarget, "保存中…", async () => {
      const nextMods = JSON.parse(JSON.stringify(state.studio?.modules || {}));
      host.querySelectorAll("[data-mod-name]").forEach((inp) => {
        nextMods[inp.dataset.modName] ||= {};
        nextMods[inp.dataset.modName].name = inp.value.trim() || inp.dataset.modName;
      });
      const res = await callTool(
        app,
        "app_studio_config",
        { action: "update_studio", data: { modules: nextMods } },
        { actionLabel: "保存模块名称", showToast }
      );
      if (!res.ok) return;
      setDiyDirty("appearance", false);
      await refreshBootstrap();
      renderAll();
      showToast("✓ 模块名称已保存");
    });
  });

  host.querySelector("#diy-save-prof")?.addEventListener("click", (ev) => {
    void withButtonBusy(ev.currentTarget, "保存中…", async () => {
      const userProfile = {
        nickname: host.querySelector("#prof-nick")?.value.trim() || "你",
        role: host.querySelector("#prof-role")?.value.trim() || "",
        currentFocus: host.querySelector("#prof-focus")?.value.trim() || "",
        globalRules: host.querySelector("#prof-rules")?.value.trim() || "",
      };
      const briefEl = host.querySelector("#prof-brief-focus");
      const payloadData = {
        userProfile,
        ...(briefEl ? { briefFocus: briefEl.value.trim() } : {}),
      };
      const res = await callTool(
        app,
        "app_studio_config",
        { action: "update_studio", data: payloadData },
        { actionLabel: "保存个人资料", showToast }
      );
      if (!res.ok) return;
      setDiyDirty("profile", false);
      await refreshBootstrap();
      showToast("✓ 已更新全角色共享个人底账");
    });
  });

  host.querySelector("#diy-save-brief-focus")?.addEventListener("click", (ev) => {
    void withButtonBusy(ev.currentTarget, "保存中…", async () => {
      const briefFocus = host.querySelector("#diy-brief-focus")?.value.trim() || "";
      const res = await callTool(
        app,
        "app_studio_config",
        { action: "update_studio", data: { briefFocus } },
        { actionLabel: "保存早报关注主题", showToast }
      );
      if (!res.ok) return;
      await refreshBootstrap();
      renderMain();
      showToast(briefFocus ? `✓ 已更新早报关注主题为「${briefFocus}」` : "✓ 已清空早报关注主题（将不再自动推送默认早报）");
    });
  });

  host.querySelector("#diy-tog-vac")?.addEventListener("click", (ev) => {
    void withButtonBusy(ev.currentTarget, "切换中…", async () => {
      const res = await callTool(
        app,
        "app_routine_center",
        { action: "toggle_vacation" },
        { actionLabel: "切换休假模式", showToast }
      );
      if (!res.ok) return;
      await refreshBootstrap();
      renderAll();
      showToast(state.studio?.vacationMode ? "🌴 已开启休假免打扰模式（定时任务暂停）" : "✅ 已关闭休假模式，恢复每日定时任务");
    });
  });

  host.querySelector("#diy-aiw-save")?.addEventListener("click", (ev) => {
    void withButtonBusy(ev.currentTarget, "保存中…", async () => {
      const aiWorkReview = {
        enabled: Boolean(host.querySelector("#diy-aiw-enabled")?.checked),
        autoNightly: Boolean(host.querySelector("#diy-aiw-auto")?.checked),
        autoPushFeishu: Boolean(host.querySelector("#diy-aiw-feishu")?.checked),
        scheduleTime: host.querySelector("#diy-aiw-time")?.value.trim() || "22:30",
        modelId: host.querySelector("#diy-aiw-model")?.value || "claude-opus-5-5-high",
        sources: {
          antigravity: Boolean(host.querySelector("#diy-aiw-src-antigravity")?.checked),
          geminibot: Boolean(host.querySelector("#diy-aiw-src-geminibot")?.checked),
          codex: Boolean(host.querySelector("#diy-aiw-src-codex")?.checked),
          claudeCode: Boolean(host.querySelector("#diy-aiw-src-claudeCode")?.checked),
          cursor: Boolean(host.querySelector("#diy-aiw-src-cursor")?.checked),
        },
      };
      const res = await callTool(
        app,
        "app_studio_config",
        { action: "update_studio", data: { aiWorkReview } },
        { actionLabel: "保存每日 AI 协作复盘设置", showToast }
      );
      if (!res.ok) return;
      setDiyDirty("routines", false);
      await refreshBootstrap();
      renderMain();
      showToast("✅ 已保存每日 AI 协作复盘设置");
    });
  });

  host.querySelector("#diy-aiw-sync-now")?.addEventListener("click", (ev) => {
    void withButtonBusy(
      ev.currentTarget,
      "采集中…",
      async () => {
        const res = await callTool(
          app,
          "app_insights",
          { action: "ai_work_sync_snapshot", force: true },
          { actionLabel: "同步本机 AI 协作快照", showToast }
        );
        if (!res.ok) return;
        await refreshBootstrap();
        showToast(res.data?.empty ? "✓ 本机今日暂无活跃 AI 协作记录" : "✅ 已完成本机 AI 协作快照同步");
      },
      { loadingToast: "🔄 正在扫描本机 AI 协作日志…", showToast }
    );
  });

  host.querySelectorAll("[data-rt-edit]").forEach((b) =>
    b.addEventListener("click", () => openBotArchiveCard(b.dataset.rtEdit))
  );
  host.querySelectorAll("[data-rt-run]").forEach((b) => {
    b.addEventListener("click", () => {
      void withButtonBusy(b, "触发中…", async () => {
        const res = await callTool(
          app,
          "app_routine_center",
          { action: "run_now", botId: b.dataset.rtRun },
          { actionLabel: "执行例行任务", showToast }
        );
        if (!res.ok) return;
        showToast("⏰ 已触发立即执行例行任务！");
        await selectThread(b.dataset.rtRun, false, true);
      });
    });
  });

  host.querySelector("#diy-def-model")?.addEventListener("change", async (e) => {
    const res = await callTool(
      app,
      "app_studio_config",
      { action: "update_studio", data: { defaultModel: e.target.value } },
      { actionLabel: "更新默认模型", showToast }
    );
    if (!res.ok) return;
    await refreshBootstrap();
    showToast("✓ 已更新全局默认模型");
  });

  host.querySelector("#diy-refresh-usage")?.addEventListener("click", async () => {
    await loadModelsTab(true);
    if (!state.diyErrors.models) {
      showToast(state.quotaUsage?.mode === "local_counter" ? "✓ 已切换为本地计数模式" : "✓ 已刷新双池配额");
    }
  });

  host.querySelector("#diy-fb-th")?.addEventListener("input", (e) => {
    const lbl = host.querySelector("#diy-fb-th-lbl");
    if (lbl) lbl.textContent = `${e.target.value}%`;
  });
  host.querySelector("#diy-save-routing")?.addEventListener("click", (ev) => {
    void withButtonBusy(ev.currentTarget, "保存中…", async () => {
      const parseCap = (id) => {
        const el = host.querySelector(id);
        if (!el) return undefined;
        const v = String(el.value || "").trim();
        if (!v || Number(v) <= 0) return null;
        return Math.floor(Number(v));
      };
      const capTotal = parseCap("#diy-cap-total");
      const capBg = parseCap("#diy-cap-bg");
      const bgModel = host.querySelector("#diy-bg-model")?.value;
      const modelRouting = {
        autoFallback: Boolean(host.querySelector("#diy-auto-fb")?.checked),
        geminiThreshold: Number(host.querySelector("#diy-fb-th")?.value || 20),
        fallbackModel: host.querySelector("#diy-fb-mod")?.value || "claude-sonnet-5-5-medium",
        ...(bgModel ? { backgroundModel: bgModel } : {}),
        ...(capTotal !== undefined ? { dailyBudgetCap: capTotal } : {}),
        ...(capBg !== undefined ? { dailyBackgroundCap: capBg } : {}),
      };
      const res = await callTool(
        app,
        "app_studio_config",
        { action: "update_studio", data: { modelRouting } },
        { actionLabel: "保存路由与预算规则", showToast }
      );
      if (!res.ok) return;
      setDiyDirty("models", false);
      if (res.data?.quotaSummary) state.quotaSummary = res.data.quotaSummary;
      if (state.quotaUsage && res.data?.quotaSummary) {
        state.quotaUsage.breakdown = res.data.quotaSummary;
        state.quotaUsage.budget = res.data.quotaSummary.budget;
      }
      await refreshBootstrap();
      renderMain();
      showToast("✓ 已保存路由与每日预算策略");
    });
  });

  host.querySelector("#diy-cm-add")?.addEventListener("click", (ev) => {
    const id = host.querySelector("#diy-cm-id")?.value.trim();
    if (!id) {
      showToast("⚠️ 请填写自定义模型 ID");
      return;
    }
    void withButtonBusy(ev.currentTarget, "添加中…", async () => {
      const label = host.querySelector("#diy-cm-label")?.value.trim() || id;
      const pool = host.querySelector("#diy-cm-pool")?.value || "other";
      const tier = host.querySelector("#diy-cm-tier")?.value || "medium";
      const prev = Array.isArray(state.studio?.customModels) ? [...state.studio.customModels] : [];
      const next = [...prev.filter((m) => m.id !== id), { id, label, shortLabel: label, pool, tier, desc: "用户自定义模型" }];
      const res = await callTool(
        app,
        "app_studio_config",
        { action: "update_studio", data: { customModels: next } },
        { actionLabel: "添加自定义模型", showToast }
      );
      if (!res.ok) return;
      await refreshBootstrap();
      renderMain();
      showToast(`✓ 已添加自定义模型 ${label}`);
    });
  });

  host.querySelectorAll("[data-del-custom-model]").forEach((b) =>
    b.addEventListener("click", () => {
      void withButtonBusy(b, "", async () => {
        const targetId = b.dataset.delCustomModel;
        const next = (Array.isArray(state.studio?.customModels) ? state.studio.customModels : []).filter(
          (m) => m.id !== targetId
        );
        const res = await callTool(
          app,
          "app_studio_config",
          { action: "update_studio", data: { customModels: next } },
          { actionLabel: "删除自定义模型", showToast }
        );
        if (!res.ok) return;
        await refreshBootstrap();
        renderMain();
        showToast("✓ 已移除自定义模型");
      });
    })
  );

  // Feishu bridge bindings (with draft preservation across re-renders)
  const collectFeishu = () => {
    const draft = saveFeishuDraftFromDom();
    return (
      draft || {
        enabled: Boolean(host.querySelector("#fs-enabled")?.checked),
        appId: host.querySelector("#fs-appid")?.value.trim() || "",
        appSecret: host.querySelector("#fs-secret")?.value.trim() || "",
        autoPushBriefs: Boolean(host.querySelector("#fs-push")?.checked),
        allowGroupChat: Boolean(host.querySelector("#fs-allow-group")?.checked),
      }
    );
  };
  for (const id of ["#fs-appid", "#fs-secret", "#fs-enabled", "#fs-push", "#fs-allow-group"]) {
    host.querySelector(id)?.addEventListener("input", () => {
      saveFeishuDraftFromDom();
      setDiyDirty("feishu", true);
    });
    host.querySelector(id)?.addEventListener("change", () => {
      saveFeishuDraftFromDom();
      setDiyDirty("feishu", true);
    });
  }

  host.querySelector("#fs-pair-gen")?.addEventListener("click", (ev) => {
    void withButtonBusy(ev.currentTarget, "生成中…", async () => {
      saveFeishuDraftFromDom();
      const res = await callTool(
        app,
        "app_feishu",
        { action: "generate_pair_code" },
        { actionLabel: "生成配对码", showToast }
      );
      if (!res.ok) return;
      const sc = res.data || {};
      state.feishuPairCode = { active: true, code: sc.code, expiresAt: sc.expiresAt };
      renderMain();
      showToast(`🔑 配对码已生成：${sc.code}（10 分钟内有效）`);
    });
  });

  host.querySelector("#fs-unbind")?.addEventListener("click", () => {
    confirmAction({
      title: "解除飞书主人绑定",
      message: "解除后，当前已绑定的飞书账号将无法继续在飞书端唤醒机器人与执行任务，需重新配对才可使用，是否继续？",
      confirmLabel: "确认解绑",
      danger: true,
      onConfirm: async () => {
        const res = await callTool(
          app,
          "app_feishu",
          { action: "unbind_owner" },
          { actionLabel: "解除主人绑定", showToast }
        );
        if (!res.ok) return;
        state.feishuPairCode = null;
        state.diyDrafts.feishu = null;
        setDiyDirty("feishu", false);
        if (res.data?.status) state.feishuStatus = res.data.status;
        await refreshBootstrap();
        renderMain();
        showToast("🔓 已解除飞书主人绑定");
      },
    });
  });

  host.querySelector("#fs-test")?.addEventListener("click", (ev) => {
    void withButtonBusy(
      ev.currentTarget,
      "测试中…",
      async () => {
        const d = collectFeishu();
        const res = await callTool(
          app,
          "app_feishu",
          { action: "test", data: d },
          { actionLabel: "测试飞书凭据", showToast }
        );
        if (!res.ok) return;
        showToast(`✅ ${res.data?.message || "连接测试通过"}`);
      },
      { loadingToast: "🔗 正在验证飞书应用凭据…", showToast }
    );
  });

  host.querySelector("#fs-save")?.addEventListener("click", (ev) => {
    void withButtonBusy(
      ev.currentTarget,
      "保存中…",
      async () => {
        const d = collectFeishu();
        const res = await callTool(
          app,
          "app_feishu",
          { action: "save", data: d },
          { actionLabel: "保存飞书配置", showToast }
        );
        if (!res.ok) return;
        state.diyDrafts.feishu = null;
        setDiyDirty("feishu", false);
        state.feishuStatus = res.data?.status || state.feishuStatus;
        if (res.data?.daemonStatus) state.daemonStatus = res.data.daemonStatus;
        await refreshBootstrap();
        renderMain();
        showToast(state.feishuStatus?.connected ? "🟢 飞书长连接已成功在线！" : "已保存飞书配置");
      },
      { loadingToast: "🔗 正在保存并连接飞书…", showToast }
    );
  });

  host.querySelector("#fs-push-test")?.addEventListener("click", (ev) => {
    void withButtonBusy(ev.currentTarget, "推送中…", async () => {
      const res = await callTool(
        app,
        "app_feishu",
        { action: "push_test" },
        { actionLabel: "推送飞书测试消息", showToast }
      );
      if (!res.ok) return;
      showToast("📤 已推送测试卡片到飞书！");
    });
  });

  host.querySelector("#fs-daemon-start")?.addEventListener("click", (ev) => {
    void withButtonBusy(
      ev.currentTarget,
      "启动中…",
      async () => {
        const d = collectFeishu();
        const saveRes = await callTool(
          app,
          "app_feishu",
          { action: "save", data: { ...d, enabled: true } },
          { actionLabel: "保存飞书配置", showToast }
        );
        if (!saveRes.ok) return;
        const res = await callTool(
          app,
          "app_feishu",
          { action: "daemon_start" },
          { actionLabel: "启动后台常驻服务", showToast }
        );
        if (!res.ok) return;
        state.diyDrafts.feishu = null;
        setDiyDirty("feishu", false);
        state.daemonStatus = res.data?.daemonStatus || state.daemonStatus;
        state.feishuStatus = res.data?.status || state.feishuStatus;
        await refreshBootstrap();
        renderMain();
        showToast("🚀 已安装并启动开机常驻后台守护！");
      },
      { loadingToast: "🚀 正在安装并启动后台常驻守护…", showToast }
    );
  });

  host.querySelector("#fs-daemon-stop")?.addEventListener("click", () => {
    confirmAction({
      title: "停止飞书后台常驻服务",
      message: "停止后，关闭 Antigravity 窗口期间将暂停自动接收飞书消息与定时备份任务，确定停止吗？",
      confirmLabel: "确认停止",
      danger: true,
      onConfirm: async () => {
        const res = await callTool(
          app,
          "app_feishu",
          { action: "daemon_stop" },
          { actionLabel: "停止后台常驻服务", showToast }
        );
        if (!res.ok) return;
        state.daemonStatus = res.data?.daemonStatus || state.daemonStatus;
        state.feishuStatus = res.data?.status || state.feishuStatus;
        await refreshBootstrap();
        renderMain();
        showToast("⏹ 已停止后台常驻守护");
      },
    });
  });

  // UGREEN NAS bindings (with draft preservation across mode switching & async refresh)
  const collectNas = () => {
    const saved = saveNasDraftFromDom();
    if (saved) return { ...saved };
    const cur = state.studio?.nasBackup || {};
    return {
      enabled: Boolean(cur.enabled),
      mode: cur.mode || "webdav",
      syncMode: cur.syncMode || "backup",
      lazyAttachmentThresholdBytes: Number(cur.lazyAttachmentThresholdBytes || 1048576),
      schedule: cur.schedule || "manual",
      excludeThreads: Boolean(cur.excludeThreads),
    };
  };
  for (const id of [
    "#nas-en",
    "#nas-sync-mode",
    "#nas-lazy-thresh",
    "#nas-sched",
    "#nas-exclude-threads",
    "#nas-wd-url",
    "#nas-wd-dir",
    "#nas-wd-user",
    "#nas-wd-pass",
    "#nas-wd-fp",
    "#nas-allow-self-signed",
    "#nas-mp",
    "#nas-ssh-host",
    "#nas-ssh-user",
    "#nas-ssh-port",
    "#nas-ssh-dir",
  ]) {
    host.querySelector(id)?.addEventListener("input", () => {
      saveNasDraftFromDom();
      setDiyDirty("nas", true);
    });
    host.querySelector(id)?.addEventListener("change", () => {
      saveNasDraftFromDom();
      setDiyDirty("nas", true);
    });
  }

  host.querySelectorAll("[data-nas-mode]").forEach((b) =>
    b.addEventListener("click", () => {
      if (b.disabled) return;
      saveNasDraftFromDom();
      state.diyDrafts.nas ||= {};
      state.diyDrafts.nas.mode = b.dataset.nasMode;
      state.studio.nasBackup ||= {};
      state.studio.nasBackup.mode = b.dataset.nasMode;
      setDiyDirty("nas", true);
      renderMain();
    })
  );
  host.querySelectorAll("[data-pick-vol]").forEach((b) =>
    b.addEventListener("click", () => {
      const inp = host.querySelector("#nas-mp");
      if (inp) {
        inp.value = b.dataset.pickVol;
        saveNasDraftFromDom();
        setDiyDirty("nas", true);
      }
    })
  );
  const syncSavedNasIntoStudio = (payload) => {
    state.studio ||= {};
    state.studio.nasBackup = { ...(state.studio.nasBackup || {}), ...payload };
  };

  host.querySelector("#nas-test")?.addEventListener("click", (ev) => {
    void withButtonBusy(
      ev.currentTarget,
      "测试中…",
      async () => {
        const nasPayload = collectNas();
        const saveRes = await callTool(
          app,
          "app_nas_backup",
          { action: "save", data: nasPayload },
          { actionLabel: "保存 NAS 配置", showToast }
        );
        if (!saveRes.ok) return;
        syncSavedNasIntoStudio(nasPayload);
        const res = await callTool(
          app,
          "app_nas_backup",
          { action: "test" },
          { actionLabel: "测试 NAS 连接", showToast }
        );
        if (!res.ok) return;
        await refreshBootstrap();
        state.diyDrafts.nas = null;
        setDiyDirty("nas", false);
        renderMain();
        showToast(`✅ ${res.data?.message || "连接测试通过"}`);
      },
      { loadingToast: "🔗 正在测试 NAS 连接…", showToast }
    );
  });
  host.querySelector("#nas-save")?.addEventListener("click", (ev) => {
    void withButtonBusy(ev.currentTarget, "保存中…", async () => {
      const nasPayload = collectNas();
      const res = await callTool(
        app,
        "app_nas_backup",
        { action: "save", data: nasPayload },
        { actionLabel: "保存 NAS 配置", showToast }
      );
      if (!res.ok) return;
      syncSavedNasIntoStudio(nasPayload);
      await refreshBootstrap();
      state.diyDrafts.nas = null;
      setDiyDirty("nas", false);
      renderMain();
      showToast(res.data?.warning ? res.data.warning : "💾 已保存绿联 NAS 同步配置");
    });
  });
  host.querySelector("#nas-sync")?.addEventListener("click", (ev) => {
    void withButtonBusy(
      ev.currentTarget,
      "同步中…",
      async () => {
        const nasPayload = collectNas();
        const saveRes = await callTool(
          app,
          "app_nas_backup",
          { action: "save", data: nasPayload },
          { actionLabel: "保存 NAS 配置", showToast }
        );
        if (!saveRes.ok) return;
        syncSavedNasIntoStudio(nasPayload);
        const res = await callTool(
          app,
          "app_nas_backup",
          { action: "sync_now" },
          { actionLabel: "NAS 增量同步", showToast, timeoutMs: 180_000 }
        );
        if (!res.ok) return;
        await refreshBootstrap();
        await loadNasTab();
        state.diyDrafts.nas = null;
        setDiyDirty("nas", false);
        renderAll?.();
        showToast(`✅ ${res.data?.message || "同步完成"}`);
      },
      { loadingToast: "🔄 正在与绿联 NAS 同步…", showToast }
    );
  });

  host.querySelector("#nas-force-join")?.addEventListener("click", () => {
    confirmAction({
      title: "确认加入此 NAS 集群",
      message: "将本机集群 ID 切换为共享 NAS 上的集群并执行双向无损合并。仅限接入你自己的已有 NAS 库时操作，确定继续吗？",
      confirmLabel: "确认合并加入",
      danger: true,
      onConfirm: async () => {
        const res = await callTool(
          app,
          "app_nas_backup",
          { action: "force_join_cluster" },
          { actionLabel: "加入 NAS 集群", showToast, timeoutMs: 180_000 }
        );
        if (!res.ok) return;
        await refreshBootstrap();
        await loadNasTab();
        renderAll?.();
        showToast(`✅ ${res.data?.message || "已加入集群并完成同步"}`);
      },
    });
  });

  host.querySelectorAll("[data-resolve-conflict]").forEach((b) =>
    b.addEventListener("click", () => {
      void withButtonBusy(b, "处理中…", async () => {
        const conflictRelPath = b.dataset.resolveConflict;
        const resolution = b.dataset.resMode || "keep_remote";
        const res = await callTool(
          app,
          "app_nas_backup",
          { action: "resolve_conflict", conflictRelPath, resolution },
          { actionLabel: "处理同步冲突", showToast }
        );
        if (!res.ok) return;
        await refreshBootstrap();
        await loadNasTab();
        renderAll?.();
        showToast(`✅ 冲突已处理：${res.data?.resolvedRelPath || conflictRelPath}`);
      });
    })
  );

  host.querySelector("#dev-rename-save")?.addEventListener("click", (ev) => {
    void withButtonBusy(ev.currentTarget, "保存中…", async () => {
      const name = host.querySelector("#dev-name")?.value.trim() || "";
      const aliases = (host.querySelector("#dev-aliases")?.value || "")
        .split(/[,，\n]/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await callTool(app, "app_devices", { action: "rename", name, aliases }, { actionLabel: "保存设备名", showToast });
      if (!res.ok) return;
      await refreshBootstrap();
      await loadNasTab();
      showToast(`✅ 本机已命名为「${res.data?.deviceIdentity?.name || name}」`);
    });
  });

  host.querySelector("#dev-role-save")?.addEventListener("click", (ev) => {
    void withButtonBusy(ev.currentTarget, "应用中…", async () => {
      const feishuRole = host.querySelector("#dev-feishu-role")?.value || "primary";
      const res = await callTool(app, "app_devices", { action: "set_feishu_role", feishuRole }, { actionLabel: "切换飞书角色", showToast });
      if (!res.ok) return;
      await refreshBootstrap();
      await loadNasTab();
      renderSidebarDOM?.();
      showToast(`✅ 本机飞书角色已切换为 ${feishuRole}`);
    });
  });

  host.querySelector("#dev-takeover-host")?.addEventListener("click", (ev) => {
    void withButtonBusy(
      ev.currentTarget,
      "接管中…",
      async () => {
        const res = await callTool(app, "app_devices", { action: "takeover_feishu_host" }, { actionLabel: "接管飞书主控", showToast });
        if (!res.ok) return;
        await refreshBootstrap();
        await loadNasTab();
        renderSidebarDOM?.();
        showToast("👑 本机已接管飞书长连接主控！");
      },
      { loadingToast: "⚡ 正在接管飞书主控租约…", showToast }
    );
  });

  host.querySelectorAll("[data-set-primary-dev]").forEach((b) =>
    b.addEventListener("click", () => {
      void withButtonBusy(b, "设置中…", async () => {
        const targetDeviceId = b.dataset.setPrimaryDev;
        const res = await callTool(
          app,
          "app_devices",
          { action: "set_feishu_role", targetDeviceId, feishuRole: "primary" },
          { actionLabel: "指定首选主控", showToast }
        );
        if (!res.ok) return;
        await refreshBootstrap();
        await loadNasTab();
        showToast("✅ 已更新集群首选飞书主控归属");
      });
    })
  );

  host.querySelectorAll("[data-revoke-dev]").forEach((b) =>
    b.addEventListener("click", () => {
      const targetDeviceId = b.dataset.revokeDev;
      const devName = b.dataset.revokeName || targetDeviceId;
      confirmAction({
        title: `吊销并踢出设备「${devName}」`,
        message: "吊销后该设备将不再参与飞书主控选主与设备清单显示（已同步的历史内容保留）。确定要吊销吗？",
        confirmLabel: "确认吊销",
        danger: true,
        onConfirm: async () => {
          const res = await callTool(app, "app_devices", { action: "revoke", targetDeviceId }, { actionLabel: "吊销设备", showToast });
          if (!res.ok) return;
          await refreshBootstrap();
          await loadNasTab();
          showToast(`🗑️ 已吊销设备「${devName}」`);
        },
      });
    })
  );

  host.querySelector("#dev-pair-export")?.addEventListener("click", (ev) => {
    void withButtonBusy(ev.currentTarget, "生成中…", async () => {
      const passphrase = host.querySelector("#pair-exp-pass")?.value || "";
      const res = await callTool(
        app,
        "app_devices",
        { action: "export_pairing_bundle", passphrase },
        { actionLabel: "导出加密配对包", showToast }
      );
      if (!res.ok) return;
      state.exportedPairingBundle = res.data?.bundle || "";
      try {
        await navigator.clipboard?.writeText(state.exportedPairingBundle);
      } catch {}
      renderMain();
      showToast("🔐 已生成 15 分钟有效加密配对包并尝试复制到剪贴板");
    });
  });

  host.querySelector("#dev-pair-import")?.addEventListener("click", (ev) => {
    void withButtonBusy(
      ev.currentTarget,
      "导入中…",
      async () => {
        const bundle = host.querySelector("#pair-imp-bundle")?.value.trim() || "";
        const passphrase = host.querySelector("#pair-imp-pass")?.value || "";
        const res = await callTool(
          app,
          "app_devices",
          { action: "import_pairing_bundle", bundle, passphrase },
          { actionLabel: "导入加密配对包", showToast }
        );
        if (!res.ok) return;
        state.diyDrafts.nas = null;
        state.diyDrafts.feishu = null;
        setDiyDirty("nas", false);
        setDiyDirty("feishu", false);
        await refreshBootstrap();
        await loadNasTab();
        renderAll?.();
        showToast("🎉 配对包解密导入成功，已接入集群并同步密钥！");
      },
      { loadingToast: "🔐 正在解密导入配对包…", showToast }
    );
  });

  host.querySelector("#diy-export-json")?.addEventListener("click", (ev) => {
    void withButtonBusy(ev.currentTarget, "导出中…", async () => {
      const res = await callTool(
        app,
        "app_studio_config",
        { action: "export_pack" },
        { actionLabel: "导出配置模板", showToast }
      );
      if (!res.ok) return;
      const json = res.data?.packJson || "";
      try {
        await navigator.clipboard?.writeText(json);
      } catch {}
      showToast("📦 已复制《工作室模板配置包 JSON》到剪贴板！");
    });
  });

  // 版本与更新设置交互
  host.querySelector("#diy-upd-whatsnew")?.addEventListener("click", () => {
    state.modal = { kind: "update", mode: "whats_new" };
    renderModalHost?.();
  });
  host.querySelector("#diy-upd-open-modal")?.addEventListener("click", () => {
    state.updateInstallError = "";
    state.modal = { kind: "update", mode: "update" };
    renderModalHost?.();
  });
  host.querySelector("#diy-upd-check")?.addEventListener("click", async () => {
    if (state.updateChecking) return;
    state.updateChecking = true;
    state.updateInstallError = "";
    renderMain();
    try {
      const res = await callTool(
        app,
        "app_studio_config",
        { action: "check_update", force: true },
        { silent: true, trackActivity: true, actionLabel: "检查版本更新" }
      );
      if (res.data?.updateInfo) state.updateInfo = res.data.updateInfo;
      if (!res.ok) {
        state.updateInstallError = res.error || res.data?.error || "检查更新失败";
        showToast(`⚠️ ${state.updateInstallError}`);
      } else if (state.updateInfo?.hasUpdate) {
        showToast(`🚀 发现新版本 v${state.updateInfo.latest.version}！`);
      } else {
        showToast(`✓ 当前已是最新版本 v${state.updateInfo?.currentVersion || APP_VERSION}`);
      }
    } finally {
      state.updateChecking = false;
      renderAll?.();
    }
  });
  host.querySelector("#diy-upd-apply")?.addEventListener("click", async () => {
    if (state.updateInstalling) return;
    state.updateInstalling = true;
    state.updateInstallError = "";
    renderMain();
    try {
      const res = await callTool(
        app,
        "app_studio_config",
        { action: "apply_update" },
        { silent: true, trackActivity: true, actionLabel: "下载并校验新版安装包" }
      );
      if (res.data?.updateInfo) state.updateInfo = res.data.updateInfo;
      if (!res.ok || res.data?.ok === false) {
        state.updateInstallError = res.data?.error || res.error || "自动更新失败";
        showToast(`⚠️ ${state.updateInstallError}`);
      } else {
        showToast(`✅ v${res.data?.installedVersion || ""} 已安全安装！请在插件页开关重载一次生效`);
      }
    } finally {
      state.updateInstalling = false;
      renderAll?.();
    }
  });
  host.querySelector("#diy-upd-save-prefs")?.addEventListener("click", (ev) => {
    void withButtonBusy(ev.currentTarget, "保存中…", async () => {
      const autoCheck = Boolean(host.querySelector("#diy-upd-auto")?.checked);
      const mirrorManifestUrl = host.querySelector("#diy-upd-mirror")?.value.trim() || "";
      const res = await callTool(
        app,
        "app_studio_config",
        { action: "update_prefs", autoCheck, mirrorManifestUrl },
        { actionLabel: "保存更新设置", showToast }
      );
      if (!res.ok) return;
      setDiyDirty("updates", false);
      if (res.data?.updateInfo) state.updateInfo = res.data.updateInfo;
      renderAll?.();
      showToast("✅ 更新检测与镜像设置已保存");
    });
  });
  const diyManualGuide =
    state.updateInfo?.manualGuide ||
    buildManualUpgradeGuide({ version: state.updateInfo?.latest?.version || state.updateInfo?.currentVersion || APP_VERSION });
  const copyGuide = async (text, label) => {
    try {
      await navigator.clipboard?.writeText(text);
      showToast(`📋 已复制「${label}」！`);
    } catch {
      showToast("⚠️ 剪贴板写入失败");
    }
  };
  host.querySelector("#diy-upd-copy-agy")?.addEventListener("click", () =>
    void copyGuide(diyManualGuide.agyPrompt, "给 Antigravity 的升级指令")
  );
  host.querySelector("#diy-upd-copy-mac")?.addEventListener("click", () =>
    void copyGuide(diyManualGuide.macCommand, "Mac 终端升级命令")
  );
  host.querySelector("#diy-upd-copy-win")?.addEventListener("click", () =>
    void copyGuide(diyManualGuide.winCommand, "Windows 升级命令")
  );
}
