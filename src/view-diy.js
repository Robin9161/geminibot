import { icon } from "./icons.js";
import { getSystemTimezone, isValidTimezone } from "./lib/time.mjs";
import { callTool } from "./ui/api.js";
import { openConfirmDialog, renderViewFeedback, showToast as defaultShowToast } from "./ui/common.js";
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
  const routines = (state.bots || []).filter((b) => !b.archived && b.routine);
  const usage = state.quotaUsage;
  const tab = state.diyTab || "appearance";
  const diyLoad = state.diyLoading || {};
  const diyErr = state.diyErrors || {};

  return `
    <div class="gb-stage-inner" style="display:flex;flex-direction:column;gap:18px;">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;">
        <div style="display:flex;align-items:center;gap:10px;min-width:0;">
          <button type="button" id="btn-mobile-sb-open" class="gb-icon-btn gb-mobile-menu-btn" title="打开侧边栏" aria-label="打开侧边栏">${icon("panelOpen", 16)}</button>
          <div style="min-width:0;">
            <h1 class="gb-row-inline" style="margin:0;font-size:20px;font-weight:700;">${icon("sliders", 20)}<span>DIY 设置</span></h1>
            <div style="font-size:12.5px;color:var(--fg-2);margin-top:4px;">改外观、填资料、设定时任务、选模型、连飞书和 NAS 备份</div>
          </div>
        </div>
        <div style="display:flex;gap:6px;">
          <button type="button" id="diy-export-json" class="gb-btn">${icon("download", 14)}<span>导出配置模板</span></button>
        </div>
      </div>

      <div class="gb-seg" role="tablist" aria-label="DIY 设置分类" style="width:fit-content;max-width:100%;flex-wrap:wrap;">
        <button type="button" role="tab" aria-selected="${tab === "appearance" ? "true" : "false"}" class="gb-seg-btn ${tab === "appearance" ? "active" : ""}" data-diy-tab="appearance">${icon("palette", 13)}<span>外观</span></button>
        <button type="button" role="tab" aria-selected="${tab === "profile" ? "true" : "false"}" class="gb-seg-btn ${tab === "profile" ? "active" : ""}" data-diy-tab="profile">${icon("user", 13)}<span>我的资料</span></button>
        <button type="button" role="tab" aria-selected="${tab === "routines" ? "true" : "false"}" class="gb-seg-btn ${tab === "routines" ? "active" : ""}" data-diy-tab="routines">${icon("clock", 13)}<span>定时任务</span></button>
        <button type="button" role="tab" aria-selected="${tab === "models" ? "true" : "false"}" class="gb-seg-btn ${tab === "models" ? "active" : ""}" data-diy-tab="models">${icon("cpu", 13)}<span>模型设置</span></button>
        <button type="button" role="tab" aria-selected="${tab === "feishu" ? "true" : "false"}" class="gb-seg-btn ${tab === "feishu" ? "active" : ""}" data-diy-tab="feishu">${icon("smartphone", 13)}<span>连飞书</span></button>
        <button type="button" role="tab" aria-selected="${tab === "nas" ? "true" : "false"}" class="gb-seg-btn ${tab === "nas" ? "active" : ""}" data-diy-tab="nas">${icon("hardDrive", 13)}<span>NAS 备份</span></button>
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
                <button type="button" id="diy-save-mods" class="gb-btn gb-btn-primary" style="margin-top:10px;">${icon("check", 14)}<span>保存模块名称</span></button>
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
              <div><span class="gb-field-label">通用沟通要求</span><textarea id="prof-rules" class="gb-input" rows="3">${escapeHtml(profile.globalRules || "")}</textarea></div>
              <div><button type="button" id="diy-save-prof" class="gb-btn gb-btn-primary">${icon("check", 14)}<span>保存资料</span></button></div>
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
                usageStats: {},
              };
              const stats = Object.values(routing.usageStats || {}).sort((a, b) => (b.calls || 0) - (a.calls || 0));
              return `<div class="gb-card" style="display:flex;flex-direction:column;gap:14px;">
                <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
                  <div style="min-width:0;flex:1 1 240px;">
                    <div style="font-weight:700;font-size:13px;">默认模型</div>
                    <div style="font-size:11.5px;color:var(--fg-2);">每个角色可以在自己的「设定」里单独选模型；没单独选的会用这里的默认模型。</div>
                  </div>
                  <select id="diy-def-model" class="gb-input gb-select-fit-sm" aria-label="选择全局默认模型">
                    ${(state.models || []).map((m) => `<option value="${escapeHtml(m.id)}" ${studio.defaultModel === m.id ? "selected" : ""}>${escapeHtml(m.label)}</option>`).join("")}
                  </select>
                </div>

                <div style="border-top:1px solid var(--bd);padding-top:12px;">
                  <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;gap:8px;flex-wrap:wrap;">
                    <span class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("barChart", 15)}<span>模型额度余量</span></span>
                    <button type="button" id="diy-refresh-usage" class="gb-mini-btn" ${diyLoad.models ? "disabled" : ""}>${icon("refresh", 12)}<span>${diyLoad.models ? "刷新中…" : "刷新额度"}</span></button>
                  </div>
                  ${
                    diyLoad.models && !usage
                      ? renderViewFeedback({ loading: true, loadingText: "正在查询模型额度…" })
                      : diyErr.models
                      ? renderViewFeedback({ error: diyErr.models, errorTitle: "配额查询失败", retryId: "diy-usage-retry" })
                      : usage?.ok && usage.mode === "local_counter" && !usage.quotaKnown
                      ? `<div style="padding:12px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);color:var(--fg-2);font-size:12px;">
                          <strong>本地计数模式：</strong>${escapeHtml(usage.note || "当前 CLI 未返回远端配额明细，以下仅展示本地调用统计。")}
                        </div>`
                      : usage?.ok
                      ? `<div class="gb-form-2col">
                          <div style="padding:11px;border-radius:11px;background:var(--bg-1);border:1px solid var(--bd);">
                            <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:6px;"><strong>Gemini 4 额度</strong><span>本周剩余 ${usage.geminiWeekly ?? "--"}%</span></div>
                            <div style="height:6px;border-radius:99px;background:var(--bg-3);overflow:hidden;"><div style="height:100%;width:${usage.geminiWeekly ?? 0}%;background:#3B82F6;"></div></div>
                            <div style="font-size:11px;color:var(--fg-3);margin-top:5px;">5 小时窗口剩余：${usage.geminiFiveHour ?? "--"}%（适合搜资料、做调研）</div>
                          </div>
                          <div style="padding:11px;border-radius:11px;background:var(--bg-1);border:1px solid var(--bd);">
                            <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:6px;"><strong>Claude 5.5 额度</strong><span style="color:#10B981;">本周剩余 ${usage.claudeWeekly ?? "--"}%</span></div>
                            <div style="height:6px;border-radius:99px;background:var(--bg-3);overflow:hidden;"><div style="height:100%;width:${usage.claudeWeekly ?? 0}%;background:#10B981;"></div></div>
                            <div style="font-size:11px;color:var(--fg-3);margin-top:5px;">5 小时窗口剩余：${usage.claudeFiveHour ?? "--"}%（适合写日记、改文章）</div>
                          </div>
                        </div>`
                      : `<div style="padding:12px;border-radius:10px;background:var(--bg-1);color:var(--fg-2);font-size:12px;">${usage?.error ? `读取配额失败：${escapeHtml(usage.error)}` : "点右上角「刷新额度」查看当前可用余量。"}</div>`
                  }
                </div>

                <div style="border-top:1px solid var(--bd);padding-top:12px;display:flex;flex-direction:column;gap:9px;">
                  <div class="gb-row-inline" style="font-weight:700;font-size:13px;">${icon("zap", 15)}<span>额度不足时自动切换</span></div>
                  <label style="display:flex;align-items:center;gap:7px;font-size:12.5px;cursor:pointer;">
                    <input type="checkbox" id="diy-auto-fb" ${routing.autoFallback !== false ? "checked" : ""} />
                    当 Gemini 池周余量低于阈值时，自动平移新对话至 Claude 独立池（手动在输入框选中的模型不覆盖）
                  </label>
                  <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
                    <label style="font-size:12px;">触发阈值：<strong id="diy-fb-th-lbl">${routing.geminiThreshold ?? 20}%</strong>
                      <input type="range" id="diy-fb-th" min="10" max="45" step="5" value="${routing.geminiThreshold ?? 20}" style="vertical-align:middle;margin-left:6px;accent-color:var(--accent);" />
                    </label>
                    <select id="diy-fb-mod" class="gb-input gb-select-fit-sm" aria-label="选择兜底模型">
                      ${(state.models || []).filter((m) => m.pool === "claude").map((m) => `<option value="${escapeHtml(m.id)}" ${routing.fallbackModel === m.id ? "selected" : ""}>兜底：${escapeHtml(m.label)}</option>`).join("")}
                    </select>
                    <button type="button" id="diy-save-routing" class="gb-btn gb-btn-primary">保存路由规则</button>
                  </div>
                  ${
                    stats.length
                      ? `<div style="padding-top:8px;border-top:1px dashed var(--bd);">
                          <div class="gb-row-inline" style="font-size:11.5px;font-weight:600;color:var(--fg-2);margin-bottom:6px;">${icon("barChart", 13)}<span>各角色模型调用统计</span></div>
                          <div style="display:flex;gap:8px;flex-wrap:wrap;">
                            ${stats.slice(0, 6).map((st) => `<span class="gb-badge-sm">${escapeHtml(st.botName)} · 共${st.calls || 0}次 (G:${st.geminiCalls || 0}/C:${st.claudeCalls || 0}${st.gptCalls ? `/GPT:${st.gptCalls}` : ""}${st.otherCalls ? `/他:${st.otherCalls}` : ""})</span>`).join("")}
                          </div>
                        </div>`
                      : ""
                  }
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

                ${diyLoad.feishu ? `<div style="font-size:12px;color:var(--fg-2);">正在同步飞书状态…</div>` : ""}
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
                <div style="display:flex;gap:10px;flex-wrap:wrap;">
                  <button type="button" id="fs-test" class="gb-btn">${icon("zap", 14)}<span>测试凭据</span></button>
                  <button type="button" id="fs-save" class="gb-btn gb-btn-primary">${icon("link", 14)}<span>保存并连接</span></button>
                  <button type="button" id="fs-push-test" class="gb-btn">${icon("send", 14)}<span>发一条测试消息</span></button>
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

                ${diyLoad.nas ? `<div style="font-size:12px;color:var(--fg-2);">正在探测 NAS 环境与挂载状态…</div>` : ""}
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
                        ${nasEnv.mountedVolumes?.length ? `<div style="display:flex;gap:5px;flex-wrap:wrap;font-size:11px;align-items:center;"><span style="color:var(--fg-3);">检测到当前已挂载：</span>${nasEnv.mountedVolumes.map((v) => `<button type="button" class="gb-mini-btn" data-pick-vol="${escapeHtml(v)}/GeminiBot">${escapeHtml(v)}</button>`).join("")}</div>` : ""}
                      </div>`
                    : `<div class="gb-form-4col" style="padding:10px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);">
                        <div><span class="gb-field-label">NAS 主机/Tailscale IP</span><input id="nas-ssh-host" class="gb-input" value="${escapeHtml(nc.sshHost || "")}" placeholder="100.x.x.x" /></div>
                        <div><span class="gb-field-label">用户名</span><input id="nas-ssh-user" class="gb-input" value="${escapeHtml(nc.sshUser || "")}" /></div>
                        <div><span class="gb-field-label">端口</span><input id="nas-ssh-port" class="gb-input" value="${escapeHtml(nc.sshPort ?? 22)}" /></div>
                        <div><span class="gb-field-label">NAS 远程路径</span><input id="nas-ssh-dir" class="gb-input" value="${escapeHtml(nc.sshRemoteDir || "/volume1/GeminiBot")}" /></div>
                      </div>`
                }

                <div style="display:flex;gap:14px;flex-wrap:wrap;align-items:center;">
                  <label style="font-size:12.5px;display:flex;align-items:center;gap:6px;cursor:pointer;"><input type="checkbox" id="nas-en" ${nc.enabled ? "checked" : ""} /> 启用自动镜像同步</label>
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
                  <button type="button" id="nas-sync" class="gb-btn gb-btn-primary">${icon("refresh", 14)}<span>立即备份到 NAS</span></button>
                </div>

                <div style="font-size:11.5px;color:var(--fg-2);padding:8px 10px;border-radius:9px;background:var(--bg-1);">
                  本地源目录：<code>${escapeHtml(nasEnv.workspacePath || "~/GeminiBot-Workspace")}</code><br/>
                  上次同步：${savedNc.lastSyncAt ? `${escapeHtml(savedNc.lastSyncAt)} · ${escapeHtml(savedNc.lastStatus || "")}` : "尚未执行过同步"}
                  ${savedNc.lastError ? `<div style="color:#F87171;margin-top:3px;">最近错误：${escapeHtml(savedNc.lastError)}</div>` : ""}
                </div>
              </div>`;
            })()
          : ""
      }
    </div>
  `;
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
  state.diyLoading ||= { models: false, feishu: false, nas: false };
  state.diyErrors ||= { models: "", feishu: "", nas: "" };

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

  const loadModelsTab = async (force = false) => {
    state.diyLoading.models = true;
    state.diyErrors.models = "";
    renderMain();
    try {
      const res = await callTool(
        app,
        "app_studio_config",
        { action: "get_usage", ...(force ? { force: true } : {}) },
        { silent: true }
      );
      if (!res.ok) {
        state.diyErrors.models = res.error || "配额查询失败";
        showToast(`⚠️ ${state.diyErrors.models}`);
      } else {
        state.quotaUsage = res.data;
        state.diyErrors.models = "";
      }
    } finally {
      state.diyLoading.models = false;
      if (state.view === "diy" && state.diyTab === "models") renderMain();
    }
  };

  const loadFeishuTab = async () => {
    state.diyLoading.feishu = true;
    state.diyErrors.feishu = "";
    try {
      const res = await callTool(app, "app_feishu", { action: "status" }, { silent: true });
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
      if (state.view === "diy" && state.diyTab === "feishu") renderMain();
    }
  };

  const loadNasTab = async () => {
    state.diyLoading.nas = true;
    state.diyErrors.nas = "";
    try {
      const res = await callTool(app, "app_nas_backup", { action: "status" }, { silent: true });
      if (!res.ok) {
        state.diyErrors.nas = res.error || "探测 NAS 状态失败";
      } else {
        if (res.data?.env) state.nasEnv = res.data.env;
        state.diyErrors.nas = "";
      }
    } finally {
      state.diyLoading.nas = false;
      if (state.view === "diy" && state.diyTab === "nas") renderMain();
    }
  };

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
        renderMain();
        void loadFeishuTab();
        return;
      }
      if (state.diyTab === "nas") {
        renderMain();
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
      const res = await callTool(
        app,
        "app_studio_config",
        { action: "update_studio", data: { theme: b.dataset.setSkin } },
        { actionLabel: "切换主题皮肤", showToast }
      );
      if (!res.ok) return;
      await refreshBootstrap();
      renderAll();
    });
  });

  host.querySelectorAll("[data-set-acc]").forEach((b) => {
    b.addEventListener("click", async () => {
      const res = await callTool(
        app,
        "app_studio_config",
        { action: "update_studio", data: { accent: b.dataset.setAcc } },
        { actionLabel: "切换强调色", showToast }
      );
      if (!res.ok) return;
      await refreshBootstrap();
      renderAll();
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
    b.addEventListener("click", async () => {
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

  host.querySelector("#diy-save-mods")?.addEventListener("click", async () => {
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
    await refreshBootstrap();
    renderAll();
    showToast("✓ 模块名称已保存");
  });

  host.querySelector("#diy-save-prof")?.addEventListener("click", async () => {
    const userProfile = {
      nickname: host.querySelector("#prof-nick")?.value.trim() || "你",
      role: host.querySelector("#prof-role")?.value.trim() || "",
      currentFocus: host.querySelector("#prof-focus")?.value.trim() || "",
      globalRules: host.querySelector("#prof-rules")?.value.trim() || "",
    };
    const res = await callTool(
      app,
      "app_studio_config",
      { action: "update_studio", data: { userProfile } },
      { actionLabel: "保存个人资料", showToast }
    );
    if (!res.ok) return;
    await refreshBootstrap();
    showToast("✓ 已更新全角色共享个人底账");
  });

  host.querySelector("#diy-tog-vac")?.addEventListener("click", async () => {
    const res = await callTool(
      app,
      "app_routine_center",
      { action: "toggle_vacation" },
      { actionLabel: "切换休假模式", showToast }
    );
    if (!res.ok) return;
    await refreshBootstrap();
    renderAll();
  });

  host.querySelectorAll("[data-rt-edit]").forEach((b) =>
    b.addEventListener("click", () => openBotArchiveCard(b.dataset.rtEdit))
  );
  host.querySelectorAll("[data-rt-run]").forEach((b) => {
    b.addEventListener("click", async () => {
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
  host.querySelector("#diy-save-routing")?.addEventListener("click", async () => {
    const modelRouting = {
      autoFallback: Boolean(host.querySelector("#diy-auto-fb")?.checked),
      geminiThreshold: Number(host.querySelector("#diy-fb-th")?.value || 20),
      fallbackModel: host.querySelector("#diy-fb-mod")?.value || "claude-sonnet-5-5-medium",
    };
    const res = await callTool(
      app,
      "app_studio_config",
      { action: "update_studio", data: { modelRouting } },
      { actionLabel: "保存路由规则", showToast }
    );
    if (!res.ok) return;
    await refreshBootstrap();
    showToast("✓ 已保存双池智能路由策略");
  });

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
    host.querySelector(id)?.addEventListener("input", saveFeishuDraftFromDom);
    host.querySelector(id)?.addEventListener("change", saveFeishuDraftFromDom);
  }

  host.querySelector("#fs-pair-gen")?.addEventListener("click", async () => {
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
        if (res.data?.status) state.feishuStatus = res.data.status;
        await refreshBootstrap();
        renderMain();
        showToast("🔓 已解除飞书主人绑定");
      },
    });
  });

  host.querySelector("#fs-test")?.addEventListener("click", async () => {
    const d = collectFeishu();
    const res = await callTool(
      app,
      "app_feishu",
      { action: "test", data: d },
      { actionLabel: "测试飞书凭据", showToast }
    );
    if (!res.ok) return;
    showToast(`✅ ${res.data?.message || "连接测试通过"}`);
  });

  host.querySelector("#fs-save")?.addEventListener("click", async () => {
    const d = collectFeishu();
    const res = await callTool(
      app,
      "app_feishu",
      { action: "save", data: d },
      { actionLabel: "保存飞书配置", showToast }
    );
    if (!res.ok) return;
    state.diyDrafts.feishu = null;
    state.feishuStatus = res.data?.status || state.feishuStatus;
    if (res.data?.daemonStatus) state.daemonStatus = res.data.daemonStatus;
    await refreshBootstrap();
    renderMain();
    showToast(state.feishuStatus?.connected ? "🟢 飞书长连接已成功在线！" : "已保存飞书配置");
  });

  host.querySelector("#fs-push-test")?.addEventListener("click", async () => {
    const res = await callTool(
      app,
      "app_feishu",
      { action: "push_test" },
      { actionLabel: "推送飞书测试消息", showToast }
    );
    if (!res.ok) return;
    showToast("📤 已推送测试卡片到飞书！");
  });

  host.querySelector("#fs-daemon-start")?.addEventListener("click", async () => {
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
    state.daemonStatus = res.data?.daemonStatus || state.daemonStatus;
    state.feishuStatus = res.data?.status || state.feishuStatus;
    await refreshBootstrap();
    renderMain();
    showToast("🚀 已安装并启动开机常驻后台守护！");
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
      schedule: cur.schedule || "manual",
      excludeThreads: Boolean(cur.excludeThreads),
    };
  };
  for (const id of [
    "#nas-en",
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
    host.querySelector(id)?.addEventListener("input", saveNasDraftFromDom);
    host.querySelector(id)?.addEventListener("change", saveNasDraftFromDom);
  }

  host.querySelectorAll("[data-nas-mode]").forEach((b) =>
    b.addEventListener("click", () => {
      if (b.disabled) return;
      saveNasDraftFromDom();
      state.diyDrafts.nas ||= {};
      state.diyDrafts.nas.mode = b.dataset.nasMode;
      state.studio.nasBackup ||= {};
      state.studio.nasBackup.mode = b.dataset.nasMode;
      renderMain();
    })
  );
  host.querySelectorAll("[data-pick-vol]").forEach((b) =>
    b.addEventListener("click", () => {
      const inp = host.querySelector("#nas-mp");
      if (inp) {
        inp.value = b.dataset.pickVol;
        saveNasDraftFromDom();
      }
    })
  );
  const syncSavedNasIntoStudio = (payload) => {
    state.studio ||= {};
    state.studio.nasBackup = { ...(state.studio.nasBackup || {}), ...payload };
  };

  host.querySelector("#nas-test")?.addEventListener("click", async () => {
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
    renderMain();
    showToast(`✅ ${res.data?.message || "连接测试通过"}`);
  });
  host.querySelector("#nas-save")?.addEventListener("click", async () => {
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
    renderMain();
    showToast(res.data?.warning ? res.data.warning : "💾 已保存绿联 NAS 同步配置");
  });
  host.querySelector("#nas-sync")?.addEventListener("click", async () => {
    const nasPayload = collectNas();
    showToast("🔄 正在增量镜像同步到绿联 NAS…");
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
      { actionLabel: "NAS 增量同步", showToast }
    );
    if (!res.ok) return;
    await refreshBootstrap();
    state.diyDrafts.nas = null;
    renderMain();
    showToast(`✅ ${res.data?.message || "同步完成"}`);
  });

  host.querySelector("#diy-export-json")?.addEventListener("click", async () => {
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
}
