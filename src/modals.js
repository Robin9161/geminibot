import { AVATAR_GALLERY, renderAvatarHtml } from "./avatars-data.js";
import { icon } from "./icons.js";
import { ARENA_GROUP_PRESETS, buildRadarSvgMarkup, TIER_RADAR_AXES } from "./lib/arena-presets.mjs";
import { detectModelPool } from "./lib/quota-core.mjs";
import { buildManualUpgradeGuide, getRecentReleaseNotes, getReleaseNotesForVersion } from "./lib/release-notes.mjs";
import { APP_VERSION } from "./lib/version.mjs";
import { callTool } from "./ui/api.js";
import {
  applyStudioTheme,
  attachFocusTrap,
  closeConfirmDialog,
  getFocusableElements,
  manageDialogFocus,
  openConfirmDialog,
  withButtonBusy,
} from "./ui/common.js";
import { escapeHtml, renderMdCached, sanitizeHexColor } from "./ui/markdown.js";
import { setThreadDraft } from "./ui/state.js";

const MODEL_POOL_LABELS = { gemini: "Gemini", claude: "Claude", gpt: "GPT", other: "Custom" };

function formatModelPoolBadge(m) {
  const pool = m?.pool && MODEL_POOL_LABELS[m.pool] ? m.pool : detectModelPool(m?.id);
  return MODEL_POOL_LABELS[pool] || "Custom";
}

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

export async function openTierCardModal({ app, state, renderModalHost, showToast, days = 7 } = {}) {
  const safeDays = days === 30 ? 30 : 7;
  const cached = state.aiWorkTierCard && state.aiWorkTierCard.days === safeDays ? state.aiWorkTierCard : null;
  state.modal = {
    kind: "tier_card",
    days: safeDays,
    loading: true,
    error: "",
    card: cached,
  };
  renderModalHost?.();
  const res = await callTool(
    app,
    "app_insights",
    { action: "ai_work_tier_card", days: safeDays },
    { silent: true, trackActivity: true, actionLabel: `测算近 ${safeDays} 天协作段位卡` }
  );
  if (!state.modal || state.modal.kind !== "tier_card" || state.modal.days !== safeDays) return;
  state.modal.loading = false;
  if (!res.ok || !res.data?.tierCard) {
    state.modal.error = res.error || "生成 AI 协作段位卡失败";
    showToast?.(`⚠️ ${state.modal.error}`);
  } else {
    state.aiWorkTierCard = res.data.tierCard;
    state.modal.card = res.data.tierCard;
  }
  renderModalHost?.();
}

function drawRoundRectPath(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

function wrapCanvasLines(ctx, text, maxWidth, maxLines = 3) {
  const chars = [...String(text || "")];
  const lines = [];
  let cur = "";
  for (const ch of chars) {
    const test = cur + ch;
    if (ctx.measureText(test).width > maxWidth && cur) {
      lines.push(cur);
      cur = ch;
      if (lines.length >= maxLines) break;
    } else {
      cur = test;
    }
  }
  if (cur && lines.length < maxLines) lines.push(cur);
  return lines;
}

function renderTierCardPosterCanvas(card) {
  const W = 920;
  const H = 520;
  const scale = 2;
  const c = document.createElement("canvas");
  c.width = W * scale;
  c.height = H * scale;
  const ctx = c.getContext("2d");
  ctx.scale(scale, scale);

  const accent = sanitizeHexColor(card?.accentColor, "#E87D3E");
  const bgGrad = ctx.createLinearGradient(0, 0, W, H);
  bgGrad.addColorStop(0, "#0B1120");
  bgGrad.addColorStop(0.55, "#131C34");
  bgGrad.addColorStop(1, "#1A1432");
  drawRoundRectPath(ctx, 0, 0, W, H, 24);
  ctx.fillStyle = bgGrad;
  ctx.fill();

  // 边框高光
  drawRoundRectPath(ctx, 1.5, 1.5, W - 3, H - 3, 22.5);
  ctx.strokeStyle = accent;
  ctx.globalAlpha = 0.55;
  ctx.lineWidth = 2.5;
  ctx.stroke();
  ctx.globalAlpha = 1;

  const fontSans = 'system-ui, -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';

  // 顶部栏
  ctx.fillStyle = "#94A3B8";
  ctx.font = `600 13px ${fontSans}`;
  ctx.fillText(`GEMINI BOT · AI 协作流派与五维段位鉴定卡（近 ${card?.days || 7} 天脱敏实测）`, 38, 44);
  ctx.textAlign = "right";
  ctx.fillText(String(card?.generatedDate || ""), W - 38, 44);
  ctx.textAlign = "left";

  // 玩家与段位徽章
  drawRoundRectPath(ctx, 38, 66, 170, 34, 17);
  ctx.fillStyle = "rgba(255,255,255,0.08)";
  ctx.fill();
  ctx.fillStyle = accent;
  ctx.font = `800 14px ${fontSans}`;
  ctx.fillText(`🏆 ${card?.tierTitle || "A · 稳健推进派"}`, 52, 88);

  ctx.fillStyle = "#E2E8F0";
  ctx.font = `600 15px ${fontSans}`;
  ctx.fillText(`玩家：${String(card?.ownerNick || "你").slice(0, 18)}  ·  综合战力 ${card?.overallScore ?? 50} 分`, 222, 88);

  // 流派主标题
  ctx.fillStyle = "#FFFFFF";
  ctx.font = `800 32px ${fontSans}`;
  ctx.fillText(String(card?.archetype || "🎯 一杆进洞架构师"), 38, 144);

  // 战绩四宫格
  const st = card?.stats || {};
  const statBoxes = [
    ["活跃战局", `${st.sessionCount || 0} 场`, `跨 ${st.deviceCount || 1} 台设备`],
    ["驱动工具", `${st.toolCalls || 0} 次`, `每轮杠杆 ${st.toolsPerTurn || 0}x`],
    ["报错控制", `${st.errorRatePct ?? 0}%`, `累计报错 ${st.errors || 0} 次`],
    ["武器矩阵", `${(st.distinctTools || []).length || 1} 款工具`, (st.distinctTools || ["Antigravity"]).slice(0, 2).join(" / ")],
  ];
  statBoxes.forEach(([lbl, big, sub], idx) => {
    const bx = 38 + (idx % 2) * 262;
    const by = 172 + Math.floor(idx / 2) * 92;
    drawRoundRectPath(ctx, bx, by, 248, 80, 14);
    ctx.fillStyle = "rgba(255,255,255,0.05)";
    ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.09)";
    ctx.lineWidth = 1;
    ctx.stroke();

    ctx.fillStyle = "#94A3B8";
    ctx.font = `600 12px ${fontSans}`;
    ctx.fillText(lbl, bx + 16, by + 24);
    ctx.fillStyle = "#F8FAFC";
    ctx.font = `800 22px ${fontSans}`;
    ctx.fillText(big, bx + 16, by + 51);
    ctx.fillStyle = accent;
    ctx.font = `600 11.5px ${fontSans}`;
    ctx.fillText(String(sub || "").slice(0, 18), bx + 16, by + 69);
  });

  // 旁观老友毒舌锐评框
  drawRoundRectPath(ctx, 38, 366, 510, 96, 14);
  ctx.fillStyle = "rgba(232,125,62,0.10)";
  ctx.fill();
  ctx.strokeStyle = accent;
  ctx.globalAlpha = 0.4;
  ctx.stroke();
  ctx.globalAlpha = 1;

  ctx.fillStyle = accent;
  ctx.font = `700 12.5px ${fontSans}`;
  ctx.fillText("💬 旁观者老友锐评（100% 本地脱敏计算，零业务代码外泄）", 54, 390);
  ctx.fillStyle = "#F1F5F9";
  ctx.font = `500 14px ${fontSans}`;
  const roastLines = wrapCanvasLines(ctx, `「${card?.roastLine || ""}」`, 476, 2);
  roastLines.forEach((ln, i) => {
    ctx.fillText(ln, 54, 416 + i * 22);
  });

  // 右侧五维雷达图
  const rcx = 735;
  const rcy = 258;
  const rMax = 112;
  const axes = TIER_RADAR_AXES;
  const ptAt = (i, ratio) => {
    const ang = -Math.PI / 2 + (i * 2 * Math.PI) / axes.length;
    return [rcx + rMax * ratio * Math.cos(ang), rcy + rMax * ratio * Math.sin(ang)];
  };

  for (const r of [0.25, 0.5, 0.75, 1]) {
    ctx.beginPath();
    axes.forEach((_, i) => {
      const [px, py] = ptAt(i, r);
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    });
    ctx.closePath();
    ctx.strokeStyle = "rgba(255,255,255,0.14)";
    ctx.lineWidth = 1;
    ctx.stroke();
  }
  axes.forEach((_, i) => {
    const [px, py] = ptAt(i, 1);
    ctx.beginPath();
    ctx.moveTo(rcx, rcy);
    ctx.lineTo(px, py);
    ctx.strokeStyle = "rgba(255,255,255,0.12)";
    ctx.stroke();
  });

  const vals = axes.map((a) => Math.max(12, Math.min(100, Math.round(Number(card?.radar?.[a.key] ?? 50)))));
  ctx.beginPath();
  vals.forEach((v, i) => {
    const [px, py] = ptAt(i, v / 100);
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  });
  ctx.closePath();
  ctx.fillStyle = accent;
  ctx.globalAlpha = 0.28;
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.strokeStyle = accent;
  ctx.lineWidth = 2.6;
  ctx.stroke();

  vals.forEach((v, i) => {
    const [px, py] = ptAt(i, v / 100);
    ctx.beginPath();
    ctx.arc(px, py, 4.5, 0, Math.PI * 2);
    ctx.fillStyle = accent;
    ctx.fill();

    const [lx, ly] = ptAt(i, 1.26);
    ctx.font = `600 12.5px ${fontSans}`;
    ctx.textAlign = Math.abs(lx - rcx) < 12 ? "center" : lx > rcx ? "left" : "right";
    ctx.fillStyle = "#CBD5E1";
    ctx.fillText(`${axes[i].label} ${v}`, lx, ly + 4);
  });
  ctx.textAlign = "left";

  // 底部水印
  ctx.fillStyle = "#64748B";
  ctx.font = `500 12px ${fontSans}`;
  ctx.fillText("GeminiBot Studio · 装进 Antigravity 侧边栏的多角色协作与 AI 复盘工作台", 38, 494);

  return c;
}

export function getCmdEntries(state, query = "") {
  const q = String(query || "").trim().toLowerCase();
  const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
  const all = [
    {
      iconName: "sun",
      title: "回到「今日」",
      sub: "随手记 · 我的伙伴 · 最近记录",
      keywords: "today home 今日 首页 随手记",
      act: "view:today",
    },
    {
      iconName: "sparkles",
      title: "生成「AI 协作流派段位卡」",
      sub: "近 7 天多工具五维雷达 · 毒舌锐评 · 一键复制海报发群",
      keywords: "tier card radar 段位 流派 雷达 战报 晒卡",
      act: "modal:tier_card",
    },
    {
      iconName: "download",
      title: "检查版本更新与新功能汇报",
      sub: "查看本版亮点、检查 GitHub 最新版或一键安全热更新",
      keywords: "update upgrade version changelog release 更新 升级 版本 功能 汇报 日志",
      act: "modal:update",
    },
    {
      iconName: "plus",
      title: "新建 AI 伙伴 / 一句话捏人 / 领养口令",
      sub: "支持 AI 抽卡生成灵魂人设或粘贴 GBROLE1 口令一键领养",
      keywords: "new create bot role grole1 新建 角色 伙伴 捏人 抽卡 口令 领养",
      act: "modal:bot",
    },
    {
      iconName: "users",
      title: "开启「红蓝军修罗场 / 接力工坊」",
      sub: "一键组建3角色方案攻防评审团或周报脱水流水线",
      keywords: "group arena pipeline 群聊 修罗场 红蓝 接力 流水线",
      act: "modal:group",
    },
    {
      iconName: "compass",
      title: "打开「每日 AI 协作复盘」",
      sub: "汇总本机多 AI 工具实战轨迹 · 旁观者第一性原理拆解",
      keywords: "ai work review 复盘 日志 总结 效率",
      act: "view:ai_work",
    },
    {
      iconName: "user",
      title: "打开「我的画像」",
      sub: "整理的个人特点 · 手动修改 · 出处核对",
      keywords: "atlas persona profile 画像 人物志 决策 校准",
      act: "view:atlas",
    },
    {
      iconName: "calendar",
      title: "打开「阅历」",
      sub: "按天翻看 · 跨天总结 · 月度统计",
      keywords: "calendar history insights 阅历 日历 统计 月报",
      act: "view:calendar",
    },
    {
      iconName: "sliders",
      title: "打开「DIY 设置」",
      sub: "外观皮肤 · 我的资料 · 连飞书 · NAS 备份",
      keywords: "diy settings config feishu nas 设置 配置 飞书 备份 模型",
      act: "view:diy",
    },
    {
      iconName: state?.studio?.theme === "paper" ? "moon" : "sun",
      title: state?.studio?.theme === "paper" ? "切换为「深石墨」暗色主题" : "切换为「暖纸白」亮色主题",
      sub: "零延迟即时切换全局工作台视觉皮肤",
      keywords: "theme dark light paper graphite 主题 皮肤 暗色 亮色 深色 暖纸白",
      act: "act:toggle_theme",
    },
    {
      iconName: state?.privacyMode ? "eye" : "eyeOff",
      title: state?.privacyMode ? "关闭防偷窥隐私遮罩" : "开启防偷窥隐私遮罩",
      sub: "工位投屏或同事路过时一键模糊私密日记与复盘",
      keywords: "privacy blur mask 隐私 遮罩 防偷窥 模糊",
      act: "act:toggle_privacy",
    },
    ...(state.groups || []).map((g) => ({
      iconName: "users",
      title: `群聊：${g.name}`,
      sub: g.mode === "pipeline" ? "按顺序接力" : g.mode === "arena" ? "🔥 红蓝修罗场" : "自由讨论",
      keywords: `group 群 ${g.mode || ""} ${g.description || ""}`,
      act: `grp:${g.id}`,
    })),
    ...(state.bots || [])
      .filter((b) => !b.archived)
      .map((b) => ({
        iconName: "message",
        title: `对话：${b.name}`,
        sub: `${b.speciesLabel || ""} · ${b.tagline || ""}`,
        keywords: `bot chat 伙伴 对话 ${b.id || ""}`,
        act: `bot:${b.id}`,
      })),
  ];

  if (!tokens.length) return all;

  const scored = [];
  for (let i = 0; i < all.length; i++) {
    const e = all[i];
    const titleLower = e.title.toLowerCase();
    const hay = `${titleLower} ${String(e.sub || "").toLowerCase()} ${String(e.keywords || "").toLowerCase()}`;
    if (!tokens.every((tk) => hay.includes(tk))) continue;
    let score = 0;
    for (const tk of tokens) {
      if (titleLower.startsWith(tk)) score += 6;
      else if (titleLower.includes(tk)) score += 3;
      else score += 1;
    }
    scored.push({ e, score, idx: i });
  }
  scored.sort((a, b) => b.score - a.score || a.idx - b.idx);
  return scored.map((s) => s.e);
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
        <div class="gb-modal-head" style="gap:8px;flex-wrap:nowrap;">
          <span class="gb-ico" style="width:16px;height:16px;color:var(--fg-3);">${icon("search", 15)}</span>
          <input id="m-cmd-in" class="gb-input" role="combobox" aria-autocomplete="list" aria-expanded="true" aria-controls="cmd-results" ${entries.length ? `aria-activedescendant="cmd-opt-${selIdx}"` : ""} style="flex:1;width:auto;min-width:0;border:none;background:transparent;box-shadow:none;padding:2px 4px;" value="${escapeHtml(state.modal.query || "")}" placeholder="搜索角色、群聊，或跳转到 今日 / 阅历 / 我的画像 / DIY…" />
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
      speciesLabel: orig.speciesLabel || "AI 伙伴",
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
      welcomeMessage: orig.welcomeMessage || "",
      personaHighlights: [],
      suggestedRoutine: null,
      routineEnabled: Boolean(orig.routine?.enabled),
      routineTime: orig.routine?.time || "22:00",
      routinePrompt: orig.routine?.prompt || "",
    };
    state.modal.draft = d;

    const wishSamples = [
      ["📚 英语口语严师", "每天晚上9点主动抽查我英语口语的严格外教，当场纠错给地道说法"],
      ["🗡️ 毒舌方案挑刺官", "说话像罗永浩、专门挑汇报PPT和商业方案漏洞的毒舌总监"],
      ["🌙 深夜情绪日记师", "语气温和、不爱说教、善于接住情绪并帮我理清思绪的深夜日记师"],
      ["🧠 领域学习导师", "用第一性原理和费曼学习法带我啃透新领域的导师，讲透一个概念就出题抽查"],
    ];
    const refinePresets = [
      ["✨ 更立体丰满", "保留角色核心定位，把工作铁律与 2 组真实对话示范写得更立体具体、更有活人感"],
      ["🔥 更犀利敢怼", "保留专业能力，把语气调得更直接犀利、敢于当场反驳挑刺，去掉多余客套"],
      ["🫶 更温和陪伴", "保留帮助能力，把语气调得更温和共情、先接住情绪再轻声给建议"],
      ["⏰ 加每晚21点追问", "保留现有人设，加上每天晚上21:00主动追问进展与抽查的定时任务"],
    ];
    const renderAuditionCard = () => {
      const hasAudition = Boolean(
        state.modal.personaGenerated ||
          (d.personaHighlights && d.personaHighlights.length) ||
          d.welcomeMessage ||
          d.suggestedRoutine
      );
      if (!hasAudition && !isEdit) return "";
      return `<div id="m-persona-audition" class="gb-audition-card">
        ${
          state.modal.personaFallback
            ? `<div role="alert" class="gb-audition-warn">
                <span>⚠️ ${escapeHtml(state.modal.personaFallbackReason || "当前为规则保底草稿，未完成大模型深度生成")}</span>
                <button type="button" id="m-ai-retry-btn" class="gb-mini-btn" style="color:#F59E0B;border-color:rgba(245,158,11,0.45);" ${state.modal.generatingPersona ? "disabled" : ""}>🔄 重试大模型生成</button>
              </div>`
            : state.modal.personaGenerated
            ? `<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                <span style="font-size:12px;font-weight:700;color:var(--accent);">🎭 角色试镜预览（零额外耗时 · 保存后立刻生效）</span>
                ${state.modal.personaModelUsed ? `<span style="font-size:11px;color:var(--fg-3);">由 <code>${escapeHtml(state.modal.personaModelUsed)}</code> 生成${state.modal.personaDurationMs ? ` · ${(state.modal.personaDurationMs / 1000).toFixed(1)}s` : ""}</span>` : ""}
              </div>`
            : `<div style="font-size:12px;font-weight:700;color:var(--fg-0);">🪄 AI 增量丰满 / 润色当前角色人设（保留现有身份，不推倒重来）</div>`
        }
        ${
          Array.isArray(d.personaHighlights) && d.personaHighlights.length
            ? `<div class="gb-audition-hl-list">
                ${d.personaHighlights.map((hl) => `<div class="gb-audition-hl">${escapeHtml(hl)}</div>`).join("")}
              </div>`
            : ""
        }
        ${
          !isEdit && (d.welcomeMessage || state.modal.personaGenerated)
            ? `<div class="gb-audition-welcome">
                <div style="font-size:11px;font-weight:700;color:var(--fg-2);margin-bottom:4px;">💬 TA 进聊天框第一句会这样跟你打招呼（可直接微调，创建后即作为首条消息）：</div>
                <textarea id="m-bot-welcome" class="gb-input" rows="2" style="font-size:12px;line-height:1.55;" placeholder="留空则使用默认开场白…">${escapeHtml(d.welcomeMessage || "")}</textarea>
              </div>`
            : ""
        }
        ${
          d.suggestedRoutine
            ? `<div class="gb-audition-routine ${d.routineEnabled ? "is-on" : ""}">
                <div style="flex:1;min-width:180px;">
                  <div style="font-size:12px;font-weight:600;color:${d.routineEnabled ? "#10B981" : "var(--fg-1)"};">
                    ${d.routineEnabled ? `⏰ 已为你预填每日 ${escapeHtml(d.routineTime || d.suggestedRoutine.time)} 主动定时跟进` : `💡 定时主动追问建议（默认关闭，不打扰）`}
                  </div>
                  <div style="font-size:11px;color:var(--fg-2);margin-top:2px;">${escapeHtml(d.suggestedRoutine.reason || "")}</div>
                </div>
                ${
                  !d.routineEnabled
                    ? `<button type="button" id="m-ai-enable-routine" class="gb-mini-btn" style="color:var(--accent);border-color:color-mix(in srgb,var(--accent) 45%,var(--bd));">⏰ 一键开启每日 ${escapeHtml(d.suggestedRoutine.time)}</button>`
                    : `<span class="gb-badge-sm" style="color:#10B981;">✓ 已勾选（下方可改时间）</span>`
                }
              </div>`
            : ""
        }
        <div class="gb-audition-refine">
          <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center;">
            <span style="font-size:11px;color:var(--fg-3);">定向微调：</span>
            ${refinePresets
              .map(
                ([lbl, inst]) =>
                  `<button type="button" class="gb-mini-btn" data-refine-preset="${escapeHtml(inst)}" ${state.modal.generatingPersona ? "disabled" : ""}>${lbl}</button>`
              )
              .join("")}
          </div>
          <div style="display:flex;gap:6px;margin-top:6px;">
            <input id="m-ai-refine-in" class="gb-input" style="padding:5px 9px;font-size:12px;flex:1;min-width:0;" value="${escapeHtml(state.modal.refineText || "")}" placeholder="${isEdit ? "输入你想怎么丰满这个老角色（如：补充2组真实说话示例、更像懂行老友）" : "或补一句自定义微调意见（保留当前草稿定向润色）…"}" />
            <button type="button" id="m-ai-refine-btn" class="gb-btn" style="padding:0 10px;flex-shrink:0;color:var(--accent);border-color:color-mix(in srgb,var(--accent) 45%,var(--bd));" ${state.modal.generatingPersona ? "disabled" : ""}>${state.modal.generatingPersona ? "润色中…" : "🪄 增量润色"}</button>
          </div>
        </div>
      </div>`;
    };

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
                ${isEdit ? `<button type="button" id="btn-b-share-card" class="gb-mini-btn" style="color:var(--accent);font-weight:700;">🪪 生成灵魂分享卡</button>` : ""}
              </div>
            </div>
          </div>

          ${
            isEdit && state.modal.exportedRoleCard
              ? `<div style="padding:11px 13px;border-radius:12px;background:var(--accent-soft);border:1px solid var(--accent);display:flex;flex-direction:column;gap:8px;">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                    <span style="font-weight:700;font-size:12.5px;color:var(--accent);">🪪 角色灵魂分享卡已生成（已自动剥离私人记忆与本机目录）</span>
                    <div style="display:flex;gap:6px;flex-wrap:wrap;">
                      <button type="button" id="btn-copy-role-snippet" class="gb-mini-btn" style="color:var(--accent);font-weight:700;">📋 复制推荐文案+口令</button>
                      <button type="button" id="btn-copy-role-token" class="gb-mini-btn">🔑 仅复制口令</button>
                    </div>
                  </div>
                  <input class="gb-input" readonly value="${escapeHtml(state.modal.exportedRoleCard.token || "")}" aria-label="角色分享口令" style="font-family:monospace;font-size:11.5px;padding:6px 8px;" />
                </div>`
              : ""
          }

          ${
            !isEdit
              ? `<div class="gb-form-2col" style="gap:10px;">
                  <div style="padding:10px 12px;border-radius:12px;background:linear-gradient(135deg,var(--accent-soft),var(--bg-1));border:1px solid var(--accent);display:flex;flex-direction:column;gap:7px;">
                    <span style="font-size:12px;font-weight:700;color:var(--fg-0);">🎲 一句话 AI 丰满捏搭子（自动写行为铁律 + 声纹示例 + 开场白）</span>
                    <div style="display:flex;gap:6px;">
                      <input id="m-ai-wish-in" class="gb-input" style="padding:6px 9px;font-size:12px;flex:1;min-width:0;" value="${escapeHtml(state.modal.wishText || "")}" placeholder="如：每天晚上9点主动抽查我英语口语的严格外教" />
                      <button type="button" id="m-ai-wish-btn" class="gb-btn gb-btn-primary" style="padding:0 10px;flex-shrink:0;" ${state.modal.generatingPersona ? "disabled" : ""}>${state.modal.generatingPersona ? "深度捏人中…" : "✨ 生成"}</button>
                    </div>
                    <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center;">
                      <span style="font-size:10.5px;color:var(--fg-3);">灵感：</span>
                      ${wishSamples
                        .map(
                          ([lbl, txt]) =>
                            `<button type="button" class="gb-mini-btn gb-wish-chip" data-wish-sample="${escapeHtml(txt)}" ${state.modal.generatingPersona ? "disabled" : ""}>${lbl}</button>`
                        )
                        .join("")}
                    </div>
                  </div>
                  <div style="padding:10px 12px;border-radius:12px;background:var(--bg-1);border:1px solid var(--bd);display:flex;flex-direction:column;gap:7px;">
                    <span style="font-size:12px;font-weight:700;color:var(--fg-0);">📥 粘贴同事分享的 GBROLE1 灵魂口令</span>
                    <div style="display:flex;gap:6px;">
                      <input id="m-role-token-in" class="gb-input" style="padding:6px 9px;font-size:12px;flex:1;min-width:0;" value="${escapeHtml(state.modal.importTokenText || "")}" placeholder="粘贴 GBROLE1.xxx 一键增量领养" />
                      <button type="button" id="m-role-token-btn" class="gb-btn" style="padding:0 10px;flex-shrink:0;color:var(--accent);border-color:var(--accent);" ${state.modal.importingCard ? "disabled" : ""}>${state.modal.importingCard ? "领养中…" : "⚡ 领养"}</button>
                    </div>
                  </div>
                </div>
                ${renderAuditionCard()}
                <div>
                  <span class="gb-field-label">或从现成模板快速创建（创建后可自由修改）</span>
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
              : `${renderAuditionCard()}`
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
              <span class="gb-field-label">🧠 使用模型（支持 Gemini / Claude / GPT / 自定义模型）</span>
              <select id="m-bot-model" class="gb-input">
                ${(state.models || []).map((m) => `<option value="${escapeHtml(m.id)}" ${d.modelId === m.id ? "selected" : ""}>${escapeHtml(m.label)} · ${escapeHtml(formatModelPoolBadge(m))}</option>`).join("")}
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
            <input id="m-rt-prompt" class="gb-input" style="margin-top:6px;font-size:12px;" value="${escapeHtml(d.routinePrompt)}" placeholder="${orig.routine?.kind === "morning_brief" ? "留空则按「DIY → 早报关注主题 (briefFocus)」生成，未配置主题时将自动跳过" : "留空按默认动作执行，也可自定义每日例行指令…"}" />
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
            <button type="button" id="btn-b-save" class="gb-btn gb-btn-primary" ${state.modal.saving || state.modal.generatingPersona || state.modal.importingCard ? "disabled" : ""}>${state.modal.saving ? "保存中…" : isEdit ? "保存设定" : "领养并创建"}</button>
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
    const arenaList = Array.isArray(state.arenaPresets) && state.arenaPresets.length ? state.arenaPresets : ARENA_GROUP_PRESETS;
    modalHtml = `<div class="gb-modal-mask" id="gb-modal-mask">
      <div class="gb-modal" role="dialog" aria-modal="true" aria-labelledby="gb-modal-title">
        <div class="gb-modal-head">
          <span id="gb-modal-title">${isEdit ? `👥 群设置：${escapeHtml(grp.name)}` : "👥 拉群协作 / 开启多人修罗场"}</span>
          <button type="button" id="btn-m-close" class="gb-mini-btn" aria-label="关闭弹窗">✕</button>
        </div>
        <div class="gb-modal-body">
          ${
            !isEdit
              ? `<div style="padding:11px 13px;border-radius:12px;background:linear-gradient(135deg,rgba(239,68,68,0.09),var(--accent-soft));border:1px solid var(--bd);display:flex;flex-direction:column;gap:9px;">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                    <span style="font-weight:800;font-size:12.5px;">🎭 开箱即玩 · 多角色修罗场与接力工坊（自动配齐专职搭子并建群）</span>
                  </div>
                  <div style="display:flex;flex-direction:column;gap:7px;">
                    ${arenaList
                      .map(
                        (ap) => `<div style="padding:9px 11px;border-radius:10px;background:var(--bg-1);border:1px solid var(--bd);display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;">
                          <div style="flex:1 1 220px;min-width:0;">
                            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                              <strong style="font-size:13px;">${escapeHtml(ap.name)}</strong>
                              <span class="gb-badge-sm" style="color:${sanitizeHexColor(ap.color, "#E87D3E")};">${escapeHtml(ap.badge || "")}</span>
                            </div>
                            <div style="font-size:11.5px;color:var(--fg-2);margin-top:3px;line-height:1.45;">${escapeHtml(ap.description)}</div>
                          </div>
                          <button type="button" class="gb-btn gb-btn-primary" data-arena-preset="${escapeHtml(ap.id)}" ${state.modal.creatingArena ? "disabled" : ""} style="flex-shrink:0;">⚡ 一键开局</button>
                        </div>`
                      )
                      .join("")}
                  </div>
                </div>`
              : ""
          }
          <div class="gb-form-row">
            <div style="flex:1;min-width:0;">
              <span class="gb-field-label">或手动自定义群名称</span>
              <input id="m-g-name" class="gb-input" value="${escapeHtml(grp.name)}" placeholder="如：核心生产流水线群" />
            </div>
            <div class="gb-col-fixed-sm">
              <span class="gb-field-label">群协作秩序模式</span>
              <select id="m-g-mode" class="gb-input">
                <option value="discuss" ${grp.mode !== "pipeline" && grp.mode !== "arena" ? "selected" : ""}>💬 自由讨论（挑1-2人精炼答）</option>
                <option value="pipeline" ${grp.mode === "pipeline" ? "selected" : ""}>⛓️ 流水线接力（可视化分步成稿）</option>
                <option value="arena" ${grp.mode === "arena" ? "selected" : ""}>🔥 红蓝修罗场（全员轮番攻防终审）</option>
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
            <button type="button" id="btn-g-save" class="gb-btn gb-btn-primary" ${state.modal.saving || state.modal.creatingArena ? "disabled" : ""}>${state.modal.saving ? "保存中…" : isEdit ? "保存" : "创建群聊"}</button>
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
            <button type="button" id="btn-sec-save" class="gb-btn gb-btn-primary" ${state.modal.saving ? "disabled" : ""}>${state.modal.saving ? "创建中…" : "创建板块"}</button>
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
            <button type="button" id="m-hl-refresh" class="gb-btn ${state.modal.loading ? "is-busy" : ""}" ${state.modal.loading ? "disabled" : ""}>${state.modal.loading ? `<span class="gb-spinner" aria-hidden="true"></span><span>体检与配额刷新中…</span>` : "🔄 重新体检（含配额）"}</button>
            <button type="button" id="btn-m-cancel" class="gb-btn gb-btn-primary">完成</button>
          </div>
        </div>
      </div>
    </div>`;
  } else if (state.modal.kind === "tier_card") {
    const card = state.modal.card || null;
    const curDays = state.modal.days === 30 ? 30 : 7;
    const accent = sanitizeHexColor(card?.accentColor, "#E87D3E");
    const st = card?.stats || {};
    modalHtml = `<div class="gb-modal-mask" id="gb-modal-mask">
      <div class="gb-modal" role="dialog" aria-modal="true" aria-labelledby="gb-modal-title" style="width:min(680px, 100%);">
        <div class="gb-modal-head">
          <span id="gb-modal-title" class="gb-row-inline">${icon("sparkles", 15)}<span>AI 协作流派与五维段位鉴定卡（100% 本地脱敏）</span></span>
          <div style="display:flex;gap:6px;align-items:center;">
            ${state.modal.loading && card ? `<span class="gb-inline-loading-bar" role="status"><span class="gb-spinner" aria-hidden="true"></span><span>刷新中…</span></span>` : ""}
            <button type="button" class="gb-mini-btn ${curDays === 7 ? "active" : ""}" data-tier-days="7" ${state.modal.loading ? "disabled" : ""} style="${curDays === 7 ? "border-color:var(--accent);color:var(--accent);" : ""}">近 7 天</button>
            <button type="button" class="gb-mini-btn ${curDays === 30 ? "active" : ""}" data-tier-days="30" ${state.modal.loading ? "disabled" : ""} style="${curDays === 30 ? "border-color:var(--accent);color:var(--accent);" : ""}">近 30 天</button>
            <button type="button" id="btn-m-close" class="gb-mini-btn" aria-label="关闭弹窗">✕</button>
          </div>
        </div>
        <div class="gb-modal-body">
          ${
            state.modal.loading && !card
              ? `<div class="gb-state-card" role="status" style="padding:26px;"><div class="gb-shimmer" style="margin:0 auto 10px;"></div><div style="font-size:12.5px;color:var(--fg-2);">正在扫描近 ${curDays} 天多工具实战轨迹并测算五维能力…</div></div>`
              : state.modal.error && !card
              ? `<div role="alert" style="padding:12px;border-radius:10px;background:rgba(239,68,68,0.1);border:1px solid rgba(239,68,68,0.4);color:#FCA5A5;font-size:12.5px;">⚠️ ${escapeHtml(state.modal.error)}</div>`
              : card
              ? `<div id="gb-tier-card-poster" class="${state.modal.loading ? "gb-is-dimmed" : ""}" style="padding:18px 20px;border-radius:16px;background:linear-gradient(135deg,#0B1120 0%,#151E36 60%,#1B1433 100%);border:1.5px solid ${accent};color:#F8FAFC;display:flex;flex-direction:column;gap:14px;box-shadow:0 12px 32px rgba(0,0,0,0.32);">
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                    <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                      <span style="padding:3px 10px;border-radius:99px;background:rgba(255,255,255,0.1);color:${accent};font-weight:800;font-size:12.5px;">🏆 ${escapeHtml(card.tierTitle)}</span>
                      <span style="font-size:12.5px;color:#CBD5E1;">玩家：<strong>${escapeHtml(card.ownerNick || "你")}</strong> · 综合战力 <strong>${card.overallScore}</strong> 分</span>
                    </div>
                    <span style="font-size:11px;color:#94A3B8;">${escapeHtml(card.generatedDate || "")} · 近 ${card.days} 天实测</span>
                  </div>

                  <div style="display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;">
                    <div style="flex:1 1 280px;min-width:0;display:flex;flex-direction:column;gap:12px;">
                      <div style="font-size:24px;font-weight:900;letter-spacing:-0.01em;color:#FFFFFF;">${escapeHtml(card.archetype)}</div>
                      <div class="gb-form-2col" style="gap:8px;">
                        <div style="padding:9px 11px;border-radius:10px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.08);">
                          <div style="font-size:11px;color:#94A3B8;">活跃战局 / 设备</div>
                          <div style="font-size:17px;font-weight:800;margin-top:2px;">${st.sessionCount || 0} 场 <span style="font-size:11.5px;font-weight:600;color:${accent};">· ${st.deviceCount || 1} 台</span></div>
                        </div>
                        <div style="padding:9px 11px;border-radius:10px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.08);">
                          <div style="font-size:11px;color:#94A3B8;">驱动工具 / 杠杆</div>
                          <div style="font-size:17px;font-weight:800;margin-top:2px;">${st.toolCalls || 0} 次 <span style="font-size:11.5px;font-weight:600;color:${accent};">· ${st.toolsPerTurn || 0}x/轮</span></div>
                        </div>
                        <div style="padding:9px 11px;border-radius:10px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.08);">
                          <div style="font-size:11px;color:#94A3B8;">报错控制率</div>
                          <div style="font-size:17px;font-weight:800;margin-top:2px;">${st.errorRatePct ?? 0}% <span style="font-size:11.5px;font-weight:600;color:#10B981;">· ${st.errors || 0} 错</span></div>
                        </div>
                        <div style="padding:9px 11px;border-radius:10px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.08);">
                          <div style="font-size:11px;color:#94A3B8;">主力 AI 阵营</div>
                          <div style="font-size:12.5px;font-weight:700;margin-top:5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:${accent};">${escapeHtml((st.distinctTools || []).join(" / ") || "待破冰实战")}</div>
                        </div>
                      </div>
                    </div>
                    <div style="flex:0 1 302px;max-width:100%;min-width:0;margin:0 auto;display:flex;align-items:center;justify-content:center;">
                      ${buildRadarSvgMarkup(card.radar, { size: 226, accent, darkBg: true })}
                    </div>
                  </div>

                  <div style="padding:10px 13px;border-radius:11px;background:rgba(255,255,255,0.06);border-left:3px solid ${accent};font-size:12.5px;line-height:1.6;color:#F1F5F9;">
                    <strong style="color:${accent};">💬 旁观老友锐评：</strong>「${escapeHtml(card.roastLine)}」
                  </div>
                </div>
                <div style="font-size:11.5px;color:var(--fg-3);line-height:1.5;">
                  🔒 隐私说明：鉴定卡仅统计本地会话频次与工具调用比例，<strong>绝不包含任何项目路径、代码片段或对话原文</strong>，可放心晒到团队飞书群。
                </div>`
              : ""
          }
        </div>
        <div class="gb-modal-foot" style="flex-wrap:wrap;gap:8px;">
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            ${
              card
                ? `<button type="button" id="btn-tier-copy-img" class="gb-btn gb-btn-primary">🖼️ 复制高清海报图（直粘飞书）</button>
                   <button type="button" id="btn-tier-dl-png" class="gb-btn">💾 下载 PNG</button>
                   <button type="button" id="btn-tier-copy-txt" class="gb-btn">📋 复制战报文案</button>`
                : ""
            }
          </div>
          <button type="button" id="btn-m-cancel" class="gb-btn">关闭</button>
        </div>
      </div>
    </div>`;
  } else if (state.modal.kind === "update") {
    const mode = state.modal.mode === "whats_new" ? "whats_new" : "update";
    const info = state.updateInfo || {};
    const curVer = info.currentVersion || APP_VERSION;
    const latest = info.latest || null;
    const hasUpdate = Boolean(info.hasUpdate && latest?.version);
    const pendingVer = info.pendingReloadVersion || "";
    const curNotes = info.currentReleaseNotes || getReleaseNotesForVersion(curVer) || getRecentReleaseNotes(1)[0] || null;
    const manualGuide = info.manualGuide || buildManualUpgradeGuide({ version: hasUpdate ? latest.version : curVer });
    const renderNotesHtml = (key, mdText) => {
      const s = String(mdText || "").trim();
      if (!s) return "";
      if (typeof globalThis.window?.document?.nodeType === "number") {
        return renderMdCached(key, s, globalThis.window, { loadedRemoteUrls: state?.loadedRemoteImages });
      }
      return `<div style="white-space:pre-wrap;line-height:1.65;">${escapeHtml(s)}</div>`;
    };

    if (mode === "whats_new") {
      const hlList = Array.isArray(curNotes?.highlights) ? curNotes.highlights : [];
      modalHtml = `<div class="gb-modal-mask" id="gb-modal-mask">
        <div class="gb-modal" role="dialog" aria-modal="true" aria-labelledby="gb-modal-title" style="width:min(580px, 100%);">
          <div class="gb-modal-head">
            <h2 id="gb-modal-title" class="gb-row-inline" style="margin:0;font-size:16px;font-weight:700;">
              ${icon("sparkles", 17)}<span>欢迎来到 GeminiBot v${escapeHtml(curVer)}</span>
            </h2>
            <button type="button" id="btn-m-close" class="gb-icon-btn" aria-label="关闭">${icon("x", 16)}</button>
          </div>
          <div class="gb-modal-body" style="gap:14px;">
            <div class="gb-upd-hero accent">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                <strong style="font-size:14.5px;">🎉 ${escapeHtml(curNotes?.title || `已升级到 v${curVer}`)}</strong>
                ${curNotes?.date ? `<span class="gb-badge-sm">${escapeHtml(curNotes.date)}</span>` : ""}
              </div>
              ${curNotes?.summary ? `<div style="font-size:12.5px;color:var(--fg-1);line-height:1.6;">${escapeHtml(curNotes.summary)}</div>` : ""}
            </div>
            ${
              hlList.length
                ? `<div class="gb-upd-highlights">
                    <div style="font-size:12px;font-weight:700;color:var(--fg-2);">这一版给你带来了什么新玩法</div>
                    ${hlList.map((h) => `<div class="gb-upd-hl-item">${escapeHtml(h)}</div>`).join("")}
                  </div>`
                : ""
            }
            ${
              curNotes?.details
                ? `<details class="gb-upd-details">
                    <summary>展开查看完整功能说明</summary>
                    <div class="gb-aiw-md" style="margin-top:8px;">${renderNotesHtml(`whatsnew:${curVer}`, curNotes.details)}</div>
                  </details>`
                : ""
            }
          </div>
          <div class="gb-modal-foot" style="justify-content:space-between;">
            <button type="button" id="btn-upd-switch-check" class="gb-btn">${icon("download", 13)}<span>检查更新与设置</span></button>
            <button type="button" id="btn-upd-ack-whats-new" class="gb-btn gb-btn-primary">${icon("check", 14)}<span>我知道了，开始体验</span></button>
          </div>
        </div>
      </div>`;
    } else {
      const showFallbackOpen = Boolean((hasUpdate && !info.canAutoUpdate) || state.updateInstallError || info.lastError);
      const bundleSizeMb = latest?.bundleSize ? `${(latest.bundleSize / 1024 / 1024).toFixed(1)} MB` : "";
      const hlList = hasUpdate
        ? Array.isArray(latest?.highlights) && latest.highlights.length
          ? latest.highlights
          : []
        : Array.isArray(curNotes?.highlights)
        ? curNotes.highlights
        : [];
      const errMsg = state.updateInstallError || info.lastError || "";

      modalHtml = `<div class="gb-modal-mask" id="gb-modal-mask">
        <div class="gb-modal" role="dialog" aria-modal="true" aria-labelledby="gb-modal-title" style="width:min(620px, 100%);">
          <div class="gb-modal-head">
            <h2 id="gb-modal-title" class="gb-row-inline" style="margin:0;font-size:16px;font-weight:700;">
              ${icon("download", 17)}<span>版本更新与功能汇报</span>
            </h2>
            <button type="button" id="btn-m-close" class="gb-icon-btn" aria-label="关闭">${icon("x", 16)}</button>
          </div>
          <div class="gb-modal-body" style="gap:14px;">
            ${
              pendingVer
                ? `<div class="gb-upd-hero success">
                    <div style="font-weight:700;font-size:14px;">✅ 已完成 v${escapeHtml(pendingVer)} 安全校验与热更新</div>
                    <div style="font-size:12.5px;color:var(--fg-1);line-height:1.6;">
                      你的 <code>mcp_config.json</code> 和本地工作区数据已完整保留。请前往 <strong>Antigravity 插件管理页</strong>，将 <strong>GeminiBot</strong> 开关关闭再开启一次，即可切换至新版本并自动弹出功能播报。
                    </div>
                  </div>`
                : hasUpdate
                ? `<div class="gb-upd-hero accent">
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                      <strong style="font-size:14.5px;">🚀 发现新版本 v${escapeHtml(latest.version)}</strong>
                      <span class="gb-badge-sm">当前 v${escapeHtml(curVer)}${bundleSizeMb ? ` · 安装包 ${bundleSizeMb}` : ""}</span>
                    </div>
                    <div style="font-size:13px;font-weight:600;color:var(--fg-0);">${escapeHtml(latest.title || `GeminiBot v${latest.version}`)}</div>
                    ${latest.summary ? `<div style="font-size:12.5px;color:var(--fg-1);line-height:1.55;">${escapeHtml(latest.summary)}</div>` : ""}
                  </div>`
                : `<div class="gb-upd-hero neutral">
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
                      <strong style="font-size:14px;">✓ 当前已是最新版本 v${escapeHtml(curVer)}</strong>
                      ${info.lastCheckedAt ? `<span style="font-size:11px;color:var(--fg-3);">上次检查：${escapeHtml(new Date(info.lastCheckedAt).toLocaleString())}</span>` : ""}
                    </div>
                    ${curNotes?.summary ? `<div style="font-size:12.5px;color:var(--fg-2);line-height:1.55;">${escapeHtml(curNotes.summary)}</div>` : ""}
                  </div>`
            }

            ${
              errMsg
                ? `<div role="alert" style="padding:10px 12px;border-radius:10px;background:rgba(239,68,68,0.08);border:1px solid rgba(239,68,68,0.4);color:#F87171;font-size:12px;line-height:1.55;">
                    ⚠️ ${escapeHtml(errMsg)}
                  </div>`
                : ""
            }

            ${
              hlList.length
                ? `<div class="gb-upd-highlights">
                    <div style="font-size:12px;font-weight:700;color:var(--fg-2);">${hasUpdate ? `v${escapeHtml(latest.version)} 更新功能汇报` : `当前 v${escapeHtml(curVer)} 核心亮点`}</div>
                    ${hlList.map((h) => `<div class="gb-upd-hl-item">${escapeHtml(h)}</div>`).join("")}
                  </div>`
                : ""
            }

            ${
              hasUpdate && latest?.notes
                ? `<details class="gb-upd-details" ${hlList.length ? "" : "open"}>
                    <summary>查看完整更新日志</summary>
                    <div class="gb-aiw-md" style="margin-top:8px;">${renderNotesHtml(`upd:${latest.version}`, latest.notes)}</div>
                  </details>`
                : ""
            }

            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center;">
              ${
                hasUpdate && !pendingVer && info.canAutoUpdate
                  ? `<button type="button" id="btn-upd-apply" class="gb-btn gb-btn-primary ${state.updateInstalling ? "is-busy" : ""}" ${state.updateInstalling ? "disabled" : ""}>
                      ${state.updateInstalling ? `<span class="gb-spinner" aria-hidden="true"></span>` : icon("download", 14)}<span>${state.updateInstalling ? "正在下载并校验 SHA-256…" : `⚡ 一键下载更新到 v${escapeHtml(latest.version)}`}</span>
                    </button>`
                  : ""
              }
              <button type="button" id="btn-upd-check" class="gb-btn ${state.updateChecking ? "is-busy" : ""}" ${state.updateChecking || state.updateInstalling ? "disabled" : ""}>
                ${state.updateChecking ? `<span class="gb-spinner" aria-hidden="true"></span>` : icon("refresh", 13)}<span>${state.updateChecking ? "正在检查…" : "立即检查更新"}</span>
              </button>
              ${
                hasUpdate && !pendingVer
                  ? `<button type="button" id="btn-upd-dismiss" class="gb-mini-btn">暂不提醒 v${escapeHtml(latest.version)}</button>`
                  : ""
              }
              <button type="button" id="btn-upd-goto-diy" class="gb-mini-btn">${icon("settings", 12)}<span>更新设置与镜像源</span></button>
            </div>

            <details class="gb-upd-fallback" ${showFallbackOpen ? "open" : ""}>
              <summary>${showFallbackOpen ? "网络或权限受限？一键复制兜底升级方式" : "备用升级方式（免终端 AI 代升 / Mac / Windows 命令）"}</summary>
              <div style="display:flex;flex-direction:column;gap:8px;margin-top:10px;">
                <div style="font-size:11.5px;color:var(--fg-2);line-height:1.5;">
                  不会用命令行也没关系：复制下方第一项直接发给 Antigravity，就能自动帮你保留配置完成升级。
                </div>
                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                  <button type="button" id="btn-upd-copy-agy" class="gb-mini-btn" style="color:var(--accent);border-color:color-mix(in srgb,var(--accent) 45%,var(--bd));">✨ 复制给 Antigravity 的升级指令</button>
                  <button type="button" id="btn-upd-copy-mac" class="gb-mini-btn">📋 复制 Mac 终端命令</button>
                  <button type="button" id="btn-upd-copy-win" class="gb-mini-btn">📋 复制 Windows 命令</button>
                  <a href="${escapeHtml(manualGuide.releaseUrl)}" target="_blank" rel="noopener noreferrer" class="gb-mini-btn" style="text-decoration:none;">🔗 打开 GitHub 发布页</a>
                </div>
              </div>
            </details>
          </div>
          <div class="gb-modal-foot">
            <button type="button" id="btn-m-cancel" class="gb-btn">关闭</button>
          </div>
        </div>
      </div>`;
    }
  }

  return modalHtml + confirmHtml;
}

export function bindModalDOM({ app, state, renderModalHost, renderAll, refreshBootstrap, selectThread, setView, showToast }) {
  const host = document.getElementById("gb-modal-host");
  if (!host) return;

  const hasAnyDialog = Boolean(state?.modal || state?.confirmDialog);
  if (!hasAnyDialog) {
    manageDialogFocus(host, false, "");
    return;
  }

  const closeModal = () => {
    if (state.modal?.kind === "update" && state.modal?.mode === "whats_new" && state.updateInfo?.shouldShowWhatsNew) {
      state.updateInfo.shouldShowWhatsNew = false;
      void callTool(
        app,
        "app_studio_config",
        { action: "ack_whats_new", version: state.updateInfo.currentVersion || APP_VERSION },
        { silent: true }
      );
    }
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
    manageDialogFocus(
      host,
      true,
      `confirm:${dlg.title}`,
      () => confirmMask.querySelector("#gb-confirm-cancel") || getFocusableElements(confirmDialogEl)[0]
    );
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
  if (!confirmMask) {
    manageDialogFocus(host, true, curModalSig, () => {
      if (state.modal.kind === "cmd") return host.querySelector("#m-cmd-in");
      const focusables = getFocusableElements(modalDialogEl);
      const firstInput = modalDialogEl?.querySelector("input:not([type=hidden]), select, textarea");
      return firstInput || focusables[0];
    });
  }

  if (state.modal.kind === "cmd") {
    const inp = host.querySelector("#m-cmd-in");
    const resultsEl = host.querySelector("#cmd-results");

    const execCmdAct = async (act) => {
      if (act === "modal:tier_card") {
        await openTierCardModal({ app, state, renderModalHost, showToast, days: 7 });
        return;
      }
      if (act === "modal:update") {
        state.updateInstallError = "";
        state.modal = { kind: "update", mode: "update" };
        renderModalHost();
        return;
      }
      if (act === "modal:bot") {
        state.modal = { kind: "bot", botId: null };
        renderModalHost();
        return;
      }
      if (act === "modal:group") {
        state.modal = { kind: "group", groupId: null };
        renderModalHost();
        return;
      }
      if (act === "act:toggle_theme") {
        closeModal();
        const prevTheme = state.studio?.theme === "paper" ? "paper" : "graphite";
        const nextTheme = prevTheme === "paper" ? "graphite" : "paper";
        state.studio = { ...(state.studio || {}), theme: nextTheme };
        applyStudioTheme(state);
        renderAll?.();
        const res = await callTool(
          app,
          "app_studio_config",
          { action: "update_studio", data: { theme: nextTheme } },
          { actionLabel: "切换主题皮肤", showToast }
        );
        if (!res.ok) {
          state.studio = { ...(state.studio || {}), theme: prevTheme };
          applyStudioTheme(state);
          renderAll?.();
          return;
        }
        showToast?.(nextTheme === "paper" ? "☀️ 已切换为暖纸白主题" : "🌙 已切换为深石墨主题");
        return;
      }
      if (act === "act:toggle_privacy") {
        closeModal();
        state.privacyMode = !state.privacyMode;
        applyStudioTheme(state);
        renderAll?.();
        showToast?.(state.privacyMode ? "🔒 已开启防偷窥隐私遮罩" : "👁️ 已关闭隐私遮罩");
        return;
      }
      closeModal();
      if (act === "view:ai_work") {
        state.calSubView = "ai_work";
        setView("calendar");
      } else if (act.startsWith("view:")) setView(act.slice(5));
      else if (act.startsWith("grp:")) await selectThread(act.slice(4), true, true);
      else if (act.startsWith("bot:")) await selectThread(act.slice(4), false, true);
    };

    const bindResultItems = () => {
      resultsEl?.querySelectorAll("[data-cmd-act]").forEach((b) => {
        b.addEventListener("click", async () => {
          await execCmdAct(b.dataset.cmdAct);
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
        await execCmdAct(chosen.act);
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
      if (host.querySelector("#m-bot-welcome")) {
        d.welcomeMessage = host.querySelector("#m-bot-welcome").value;
      }
      d.routineEnabled = Boolean(host.querySelector("#m-rt-on")?.checked);
      d.routineTime = host.querySelector("#m-rt-time")?.value || "22:00";
      d.routinePrompt = host.querySelector("#m-rt-prompt")?.value || "";
      if (host.querySelector("#m-ai-wish-in")) {
        state.modal.wishText = host.querySelector("#m-ai-wish-in").value;
      }
      if (host.querySelector("#m-ai-refine-in")) {
        state.modal.refineText = host.querySelector("#m-ai-refine-in").value;
      }
      if (host.querySelector("#m-role-token-in")) {
        state.modal.importTokenText = host.querySelector("#m-role-token-in").value;
      }
    };

    const applyGeneratedDraft = (res, isRefineMode) => {
      const gen = res.data.draft;
      const curD = state.modal.draft;
      const nextPatch = {
        name: gen.name || curD.name,
        avatarId: gen.avatarId || curD.avatarId,
        speciesLabel: gen.speciesLabel || curD.speciesLabel || "定制 AI 伙伴",
        statusQuote: gen.statusQuote || curD.statusQuote,
        color: gen.color || curD.color,
        tagline: gen.tagline || curD.tagline,
        drawerKind: gen.drawerKind || curD.drawerKind || "none",
        permissionTier: gen.permissionTier || curD.permissionTier || "note",
        concise: Number.isFinite(Number(gen.concise)) ? Number(gen.concise) : curD.concise,
        blunt: Number.isFinite(Number(gen.blunt)) ? Number(gen.blunt) : curD.blunt,
        capsulesText: Array.isArray(gen.quickCapsules) ? gen.quickCapsules.join("\n") : curD.capsulesText,
        systemPrompt: gen.systemPrompt || curD.systemPrompt || "",
        welcomeMessage: gen.welcomeMessage || curD.welcomeMessage || "",
        personaHighlights: Array.isArray(gen.personaHighlights) ? gen.personaHighlights : [],
        suggestedRoutine: gen.suggestedRoutine || null,
      };
      if (!isRefineMode) {
        nextPatch.avatarDataUrl = null;
      }
      // 若用户愿望/微调指令显式提到定时主动跟进，自动预填并勾选定时任务；未提定时仅保留建议卡不强制开启
      if (gen.suggestedRoutine) {
        if (gen.suggestedRoutine.enabled) {
          nextPatch.routineEnabled = true;
          nextPatch.routineTime = gen.suggestedRoutine.time || curD.routineTime || "21:00";
          nextPatch.routinePrompt = gen.suggestedRoutine.prompt || curD.routinePrompt || "";
        } else if (!curD.routineEnabled) {
          nextPatch.routineTime = gen.suggestedRoutine.time || curD.routineTime || "21:00";
          nextPatch.routinePrompt = gen.suggestedRoutine.prompt || curD.routinePrompt || "";
        }
      }
      Object.assign(curD, nextPatch);
      state.modal.personaGenerated = true;
      state.modal.personaFallback = Boolean(res.data?.fallback);
      state.modal.personaFallbackReason = res.data?.fallbackReason || "";
      state.modal.personaModelUsed = res.data?.modelUsed || "";
      state.modal.personaDurationMs = Number(res.data?.durationMs || 0);
      if (state.modal.personaFallback) {
        showToast("⚠️ 模型暂未返回，已先生成规则保底草稿，可点试镜卡里的「重试」");
      } else {
        showToast(
          isRefineMode
            ? "🪄 已按你的意见增量润色人设！满意后点右下角保存"
            : "🎭 已生成全套灵魂人设与试镜开场白！可定向微调或直接领养"
        );
      }
    };

    const runAiWishGen = async () => {
      if (state.modal?.generatingPersona) return;
      syncDraft();
      const wish = String(host.querySelector("#m-ai-wish-in")?.value || state.modal.wishText || "").trim();
      if (!wish) return showToast("请先输入一句话描述你想捏个什么样的搭子");
      state.modal.wishText = wish;
      state.modal.lastPersonaReq = { mode: "create", wish };
      state.modal.generatingPersona = true;
      renderModalHost();
      try {
        const res = await callTool(
          app,
          "app_manage_bot",
          { action: "generate_persona", mode: "create", wish },
          { actionLabel: "AI 丰满捏人", showToast, timeoutMs: 85_000 }
        );
        if (!res.ok || !res.data?.draft) return;
        if (!state.modal || state.modal.kind !== "bot") return;
        applyGeneratedDraft(res, false);
      } finally {
        if (state.modal && state.modal.kind === "bot") {
          state.modal.generatingPersona = false;
          renderModalHost();
        }
      }
    };

    const runAiRefine = async (overrideInstruction = "") => {
      if (state.modal?.generatingPersona) return;
      syncDraft();
      const inst = String(overrideInstruction || host.querySelector("#m-ai-refine-in")?.value || state.modal.refineText || "").trim();
      if (!inst) return showToast("请先点选微调标签或输入一句润色要求");
      state.modal.refineText = overrideInstruction ? "" : inst;
      state.modal.lastPersonaReq = { mode: "refine", instruction: inst };
      const curD = state.modal.draft;
      const currentDraftPayload = {
        name: curD.name,
        avatarId: curD.avatarId,
        speciesLabel: curD.speciesLabel,
        statusQuote: curD.statusQuote,
        color: curD.color,
        tagline: curD.tagline,
        drawerKind: curD.drawerKind,
        modelId: curD.modelId,
        permissionTier: curD.permissionTier,
        concise: curD.concise,
        blunt: curD.blunt,
        quickCapsules: String(curD.capsulesText || "").split(/\n+/).map((s) => s.trim()).filter(Boolean).slice(0, 4),
        welcomeMessage: curD.welcomeMessage || "",
        systemPrompt: curD.systemPrompt || "",
      };
      state.modal.generatingPersona = true;
      renderModalHost();
      try {
        const res = await callTool(
          app,
          "app_manage_bot",
          {
            action: "generate_persona",
            mode: "refine",
            instruction: inst,
            wish: state.modal.wishText || curD.tagline || curD.name || inst,
            currentDraft: currentDraftPayload,
          },
          { actionLabel: "AI 增量润色人设", showToast, timeoutMs: 85_000 }
        );
        if (!res.ok || !res.data?.draft) return;
        if (!state.modal || state.modal.kind !== "bot") return;
        applyGeneratedDraft(res, true);
      } finally {
        if (state.modal && state.modal.kind === "bot") {
          state.modal.generatingPersona = false;
          renderModalHost();
        }
      }
    };

    host.querySelector("#m-ai-wish-btn")?.addEventListener("click", runAiWishGen);
    host.querySelector("#m-ai-wish-in")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        void runAiWishGen();
      }
    });
    host.querySelectorAll("[data-wish-sample]").forEach((b) =>
      b.addEventListener("click", () => {
        syncDraft();
        state.modal.wishText = b.dataset.wishSample || "";
        const inp = host.querySelector("#m-ai-wish-in");
        if (inp) {
          inp.value = state.modal.wishText;
          inp.focus();
        }
      })
    );
    host.querySelectorAll("[data-refine-preset]").forEach((b) =>
      b.addEventListener("click", () => {
        const inst = b.dataset.refinePreset || "";
        if (inst) void runAiRefine(inst);
      })
    );
    host.querySelector("#m-ai-refine-btn")?.addEventListener("click", () => void runAiRefine());
    host.querySelector("#m-ai-refine-in")?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        void runAiRefine();
      }
    });
    host.querySelector("#m-ai-retry-btn")?.addEventListener("click", () => {
      const last = state.modal?.lastPersonaReq;
      if (last?.mode === "refine") void runAiRefine(last.instruction);
      else void runAiWishGen();
    });
    host.querySelector("#m-ai-enable-routine")?.addEventListener("click", () => {
      syncDraft();
      const sr = state.modal.draft?.suggestedRoutine;
      if (!sr) return;
      state.modal.draft.routineEnabled = true;
      state.modal.draft.routineTime = sr.time || state.modal.draft.routineTime || "21:00";
      state.modal.draft.routinePrompt = sr.prompt || state.modal.draft.routinePrompt || "";
      renderModalHost();
      showToast(`⏰ 已开启每日 ${state.modal.draft.routineTime} 主动追问（可在底部随时修改时间）`);
    });

    const runImportRoleCard = async () => {
      syncDraft();
      const cardToken = String(host.querySelector("#m-role-token-in")?.value || state.modal.importTokenText || "").trim();
      if (!cardToken) return showToast("请先粘贴同事分享的 GBROLE1. 角色口令");
      state.modal.importTokenText = cardToken;
      state.modal.importingCard = true;
      renderModalHost();
      try {
        const res = await callTool(
          app,
          "app_manage_bot",
          { action: "import_card", cardToken, sectionId: state.modal.draft?.sectionId || "" },
          { actionLabel: "领养角色口令", showToast }
        );
        if (!res.ok || !res.data?.bot) return;
        const adopted = res.data.bot;
        closeModal();
        await refreshBootstrap();
        renderAll();
        await selectThread(adopted.id, false, true);
        showToast(`🎉 已增量领养「${adopted.name}」（原有伙伴毫发无损）！`);
      } finally {
        if (state.modal && state.modal.kind === "bot") {
          state.modal.importingCard = false;
          renderModalHost();
        }
      }
    };
    host.querySelector("#m-role-token-btn")?.addEventListener("click", runImportRoleCard);

    host.querySelector("#btn-b-share-card")?.addEventListener("click", (ev) => {
      syncDraft();
      const bid = state.modal.botId;
      void withButtonBusy(ev.currentTarget, "生成中…", async () => {
        const res = await callTool(
          app,
          "app_manage_bot",
          { action: "export_card", botId: bid },
          { actionLabel: "生成角色分享卡", showToast }
        );
        if (!res.ok) return;
        state.modal.exportedRoleCard = {
          token: res.data?.token || "",
          shareSnippet: res.data?.shareSnippet || res.data?.token || "",
        };
        try {
          await navigator.clipboard?.writeText(state.modal.exportedRoleCard.shareSnippet);
          showToast("🪪 已生成灵魂分享卡并复制推荐文案+口令到剪贴板！");
        } catch {
          showToast("🪪 已生成灵魂分享卡，可复制下方口令发给同事！");
        }
        renderModalHost();
      });
    });
    host.querySelector("#btn-copy-role-snippet")?.addEventListener("click", async () => {
      const txt = state.modal.exportedRoleCard?.shareSnippet || "";
      if (!txt) return;
      try {
        await navigator.clipboard?.writeText(txt);
        showToast("📋 已复制推荐文案+灵魂口令，直接粘贴到飞书群即可！");
      } catch {
        showToast("⚠️ 剪贴板写入受限，请手动全选框内口令复制");
      }
    });
    host.querySelector("#btn-copy-role-token")?.addEventListener("click", async () => {
      const txt = state.modal.exportedRoleCard?.token || "";
      if (!txt) return;
      try {
        await navigator.clipboard?.writeText(txt);
        showToast("🔑 已复制纯角色口令！");
      } catch {
        showToast("⚠️ 剪贴板写入受限，请手动全选框内口令复制");
      }
    });

    host.querySelectorAll("[data-preset]").forEach((b) => {
      b.addEventListener("click", () => {
        syncDraft();
        const p = (state.presets || []).find((x) => x.id === b.dataset.preset);
        if (!p) return;
        Object.assign(state.modal.draft, {
          name: p.name,
          avatarId: p.avatarId || "gal_coder",
          avatarDataUrl: null,
          speciesLabel: p.speciesLabel || "AI 伙伴",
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

    host.querySelector("#btn-rt-now")?.addEventListener("click", (ev) => {
      const bid = state.modal.botId;
      void withButtonBusy(ev.currentTarget, "试跑中…", async () => {
        const res = await callTool(app, "app_manage_bot", { action: "run_routine_now", botId: bid }, { actionLabel: "立即试跑", showToast });
        if (!res.ok) return;
        closeModal();
        await selectThread(bid, false, true);
        showToast("⏰ 已触发立即执行例行任务！");
      });
    });

    host.querySelector("#btn-b-save")?.addEventListener("click", async (ev) => {
      if (state.modal?.saving || state.modal?.generatingPersona || state.modal?.importingCard) return;
      syncDraft();
      const d = state.modal.draft;
      if (!d.name.trim()) return showToast("请输入职能名称");
      state.modal.saving = true;
      if (ev.currentTarget) ev.currentTarget.disabled = true;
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
        kind: orig?.routine?.kind || (d.routinePrompt.trim() ? "custom" : d.drawerKind === "topic" ? "morning_brief" : "diary_checkin"),
        prompt: d.routinePrompt.trim(),
        label: `每日 ${d.routineTime} 例行`,
        lastRunDate: orig?.routine?.lastRunDate || null,
      };
      const payload = {
        ...d,
        welcomeMessage: String(d.welcomeMessage || "").trim(),
        styleSliders: { concise: d.concise, blunt: d.blunt },
        quickCapsules,
        routine,
      };
      try {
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
      } finally {
        if (state.modal && state.modal.kind === "bot") {
          state.modal.saving = false;
          renderModalHost();
        }
      }
    });

    for (const [id, act, msg] of [
      ["#btn-b-pin", "toggle_pin", "已更新置顶"],
      ["#btn-b-arch", "toggle_archive", "已更新归档状态"],
    ]) {
      host.querySelector(id)?.addEventListener("click", (ev) => {
        const bid = state.modal.botId;
        void withButtonBusy(ev.currentTarget, "处理中…", async () => {
          const res = await callTool(app, "app_manage_bot", { action: act, botId: bid }, { actionLabel: "更新角色状态", showToast });
          if (!res.ok) return;
          closeModal();
          await refreshBootstrap();
          renderAll();
          showToast(msg);
        });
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
    host.querySelectorAll("[data-arena-preset]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const presetId = btn.dataset.arenaPreset;
        if (!presetId || state.modal.creatingArena) return;
        state.modal.creatingArena = true;
        renderModalHost();
        try {
          const res = await callTool(
            app,
            "app_manage_group",
            { action: "create_preset", presetId },
            { actionLabel: "一键组建修罗场/工坊", showToast }
          );
          if (!res.ok || !res.data?.group) return;
          const newGrp = res.data.group;
          if (res.data.starterPrompt) {
            setThreadDraft(state, newGrp.id, res.data.starterPrompt);
          }
          closeModal();
          await refreshBootstrap();
          renderAll();
          await selectThread(newGrp.id, true, true);
          showToast(`🎭 已集结「${newGrp.name}」，开场引导词已填入输入框！`);
        } finally {
          if (state.modal && state.modal.kind === "group") {
            state.modal.creatingArena = false;
            renderModalHost();
          }
        }
      });
    });

    host.querySelector("#btn-g-save")?.addEventListener("click", async (ev) => {
      if (state.modal?.saving || state.modal?.creatingArena) return;
      const memberIds = [...host.querySelectorAll(".m-g-mem:checked")].map((x) => x.value);
      const name = host.querySelector("#m-g-name")?.value.trim() || "";
      if (!name || !memberIds.length) return showToast("请填写群名并至少勾选1名成员");
      state.modal.saving = true;
      if (ev.currentTarget) ev.currentTarget.disabled = true;
      const data = {
        name,
        mode: host.querySelector("#m-g-mode")?.value || "discuss",
        description: host.querySelector("#m-g-desc")?.value.trim() || "",
        memberIds,
      };
      const isEdit = Boolean(state.modal.groupId);
      try {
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
      } finally {
        if (state.modal && state.modal.kind === "group") {
          state.modal.saving = false;
          renderModalHost();
        }
      }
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
        if (state.modal?.forwarding) return;
        state.modal.forwarding = true;
        b.disabled = true;
        const note = host.querySelector("#m-fwd-note")?.value.trim();
        const tid = b.dataset.fwdTarget;
        const isG = b.dataset.isg === "1";
        const full = note ? `${note}\n\n---\n转发内容：\n${state.modal.text}` : state.modal.text;
        try {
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
        } finally {
          if (state.modal && state.modal.kind === "forward") {
            state.modal.forwarding = false;
            if (b.isConnected) b.disabled = false;
          }
        }
      });
    });
  }

  if (state.modal.kind === "section") {
    host.querySelector("#btn-sec-save")?.addEventListener("click", async (ev) => {
      if (state.modal?.saving) return;
      const name = host.querySelector("#m-sec-name")?.value.trim();
      const secIcon = host.querySelector("#m-sec-icon")?.value.trim() || "📂";
      if (!name) return showToast("请输入板块名称");
      state.modal.saving = true;
      if (ev.currentTarget) ev.currentTarget.disabled = true;
      try {
        const res = await callTool(app, "app_manage_section", { action: "create", data: { name, icon: secIcon } }, { actionLabel: "创建板块", showToast });
        if (!res.ok) return;
        closeModal();
        await refreshBootstrap();
        renderAll();
        showToast(`已创建板块「${name}」`);
      } finally {
        if (state.modal && state.modal.kind === "section") {
          state.modal.saving = false;
          renderModalHost();
        }
      }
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
      if (state.modal.loading) return;
      state.modal.loading = true;
      state.modal.error = "";
      renderModalHost();
      const res = await callTool(
        app,
        "app_health",
        { action: "check", forceRefresh: true },
        { silent: true, trackActivity: true, actionLabel: "重新体检与刷新配额" }
      );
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
    host.querySelector("#m-hl-missed")?.addEventListener("click", (ev) => {
      void withButtonBusy(ev.currentTarget, "补跑中…", async () => {
        const res = await callTool(app, "app_health", { action: "run_missed_routines" }, { actionLabel: "补跑例行任务", showToast });
        if (!res.ok) return;
        closeModal();
        await refreshBootstrap();
        renderAll();
        showToast(`⏰ 已后台补跑：${(res.data?.started || []).join("、")}`);
      });
    });
  }

  if (state.modal.kind === "tier_card") {
    host.querySelectorAll("[data-tier-days]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextDays = Number(btn.dataset.tierDays || 7);
        void openTierCardModal({ app, state, renderModalHost, showToast, days: nextDays });
      });
    });

    const triggerDownloadPng = (canvas, card) => {
      const dataUrl = canvas.toDataURL("image/png");
      const a = document.createElement("a");
      a.href = dataUrl;
      a.download = `AI协作流派卡-${card?.ownerNick || "玩家"}-${card?.generatedDate || "today"}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
    };

    host.querySelector("#btn-tier-dl-png")?.addEventListener("click", () => {
      const card = state.modal?.card;
      if (!card) return;
      try {
        const canvas = renderTierCardPosterCanvas(card);
        triggerDownloadPng(canvas, card);
        showToast("💾 已导出高清 PNG 海报卡！");
      } catch (err) {
        showToast(`⚠️ 导出 PNG 失败：${err?.message || "画布不可用"}`);
      }
    });

    host.querySelector("#btn-tier-copy-img")?.addEventListener("click", async () => {
      const card = state.modal?.card;
      if (!card) return;
      try {
        const canvas = renderTierCardPosterCanvas(card);
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
        if (blob && typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
          await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
          showToast("🖼️ 高清海报图已写入剪贴板，去飞书群直接 Cmd+V / Ctrl+V 粘贴晒卡！");
          return;
        }
        triggerDownloadPng(canvas, card);
        showToast("💾 当前环境限制直接写图片剪贴板，已为你自动下载高清 PNG 海报！");
      } catch {
        try {
          const canvas = renderTierCardPosterCanvas(card);
          triggerDownloadPng(canvas, card);
          showToast("💾 已自动下载高清 PNG 海报，可直接拖进飞书群分享！");
        } catch {
          showToast("⚠️ 图片导出受限，可点击「复制战报文案」分享");
        }
      }
    });

    host.querySelector("#btn-tier-copy-txt")?.addEventListener("click", async () => {
      const txt = state.modal?.card?.shareText || "";
      if (!txt) return;
      try {
        await navigator.clipboard?.writeText(txt);
        showToast("📋 已复制脱敏战报文案，可直接粘贴发群！");
      } catch {
        showToast("⚠️ 剪贴板写入失败");
      }
    });
  }

  if (state.modal.kind === "update") {
    const info = state.updateInfo || {};
    const curVer = info.currentVersion || APP_VERSION;
    const latestVer = info.latest?.version || curVer;
    const manualGuide = info.manualGuide || buildManualUpgradeGuide({ version: latestVer });

    host.querySelector("#btn-upd-ack-whats-new")?.addEventListener("click", (ev) => {
      void withButtonBusy(ev.currentTarget, "进入中…", async () => {
        const res = await callTool(app, "app_studio_config", { action: "ack_whats_new", version: curVer }, { silent: true });
        if (res.ok && res.data?.updateInfo) state.updateInfo = res.data.updateInfo;
        else if (state.updateInfo) state.updateInfo.shouldShowWhatsNew = false;
        state.modal = null;
        renderAll?.();
      });
    });

    host.querySelector("#btn-upd-switch-check")?.addEventListener("click", async () => {
      if (state.updateInfo?.shouldShowWhatsNew) {
        state.updateInfo.shouldShowWhatsNew = false;
        void callTool(app, "app_studio_config", { action: "ack_whats_new", version: curVer }, { silent: true });
      }
      state.modal = { kind: "update", mode: "update" };
      renderModalHost();
    });

    host.querySelector("#btn-upd-check")?.addEventListener("click", async () => {
      if (state.updateChecking) return;
      state.updateChecking = true;
      state.updateInstallError = "";
      renderModalHost();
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
          showToast(`✓ 当前已是最新版本 v${curVer}`);
        }
      } finally {
        state.updateChecking = false;
        renderAll?.();
      }
    });

    host.querySelector("#btn-upd-apply")?.addEventListener("click", async () => {
      if (state.updateInstalling) return;
      state.updateInstalling = true;
      state.updateInstallError = "";
      renderModalHost();
      try {
        const res = await callTool(
          app,
          "app_studio_config",
          { action: "apply_update" },
          { silent: true, trackActivity: true, actionLabel: "下载并校验新版安装包" }
        );
        if (res.data?.updateInfo) state.updateInfo = res.data.updateInfo;
        if (!res.ok || res.data?.ok === false) {
          state.updateInstallError = res.data?.error || res.error || "自动更新失败，请使用下方兜底升级方式";
          showToast(`⚠️ ${state.updateInstallError}`);
        } else if (res.data?.alreadyUpToDate) {
          showToast(`✓ 当前已是最新版本 v${curVer}`);
        } else {
          showToast(`✅ v${res.data?.installedVersion || latestVer} 已安全安装！请到插件页开关重载一次生效`);
        }
      } finally {
        state.updateInstalling = false;
        renderAll?.();
      }
    });

    host.querySelector("#btn-upd-dismiss")?.addEventListener("click", (ev) => {
      if (!info.latest?.version) return;
      void withButtonBusy(ev.currentTarget, "处理中…", async () => {
        const res = await callTool(
          app,
          "app_studio_config",
          { action: "update_prefs", dismissVersion: info.latest.version },
          { actionLabel: "忽略此版本提醒", showToast }
        );
        if (res.ok && res.data?.updateInfo) state.updateInfo = res.data.updateInfo;
        state.modal = null;
        renderAll?.();
        showToast(`已暂不提醒 v${info.latest.version}，随时可在 DIY → 版本与更新 中查看`);
      });
    });

    host.querySelector("#btn-upd-goto-diy")?.addEventListener("click", () => {
      state.modal = null;
      state.diyTab = "updates";
      setView?.("diy");
      renderModalHost();
    });

    const copyHelper = async (text, label) => {
      try {
        await navigator.clipboard?.writeText(text);
        showToast(`📋 已复制「${label}」！`);
      } catch {
        showToast("⚠️ 剪贴板写入失败，请手动复制");
      }
    };
    host.querySelector("#btn-upd-copy-agy")?.addEventListener("click", () =>
      void copyHelper(manualGuide.agyPrompt, "给 Antigravity 的升级指令")
    );
    host.querySelector("#btn-upd-copy-mac")?.addEventListener("click", () =>
      void copyHelper(manualGuide.macCommand, "Mac 终端升级命令")
    );
    host.querySelector("#btn-upd-copy-win")?.addEventListener("click", () =>
      void copyHelper(manualGuide.winCommand, "Windows 升级命令")
    );
  }
}
