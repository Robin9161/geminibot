import crypto from "node:crypto";
import zlib from "node:zlib";
import { VALID_MODEL_ID_RE } from "../presets.mjs";
import { ARENA_GROUP_PRESETS } from "./arena-presets.mjs";
import { detectModelPool } from "./quota-core.mjs";

export const ROLE_CARD_PREFIX = "GBROLE1.";
const MAX_ROLE_CARD_TOKEN_LEN = 48_000;
const MAX_INFLATED_CARD_BYTES = 64 * 1024;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_AVATAR_IDS = new Set([
  "diary",
  "topic",
  "reflect",
  "video",
  "zhihu",
  "publish",
  "gal_coder",
  "gal_analyst",
  "gal_designer",
  "gal_coach",
]);
const VALID_DRAWER_KINDS = new Set(["none", "diary", "topic", "reflect"]);

function clampInt(val, min, max, fallback = min) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function sanitizeColor(c, fallback = "#E87D3E") {
  const s = String(c ?? "").trim();
  return HEX_COLOR_RE.test(s) ? s : fallback;
}

/**
 * 从可能带有前后自然语言说明、代码块围栏或尾部附加标签的 LLM 回复中，
 * 安全提取第一个括号平衡且合法的 JSON 对象（避免贪婪正则跨越多个大括号导致解析退化）。
 */
export function extractFirstJsonObject(rawText, predicate = null) {
  const text = String(rawText ?? "").trim();
  if (!text) return null;

  const scanBalanced = (src) => {
    const n = src.length;
    for (let start = src.indexOf("{"); start !== -1 && start < n; start = src.indexOf("{", start + 1)) {
      let depth = 0;
      let inStr = false;
      let escaped = false;
      for (let i = start; i < n; i++) {
        const ch = src[i];
        if (inStr) {
          if (escaped) {
            escaped = false;
          } else if (ch === "\\") {
            escaped = true;
          } else if (ch === '"') {
            inStr = false;
          }
          continue;
        }
        if (ch === '"') {
          inStr = true;
        } else if (ch === "{") {
          depth += 1;
        } else if (ch === "}") {
          depth -= 1;
          if (depth === 0) {
            try {
              const parsed = JSON.parse(src.slice(start, i + 1));
              if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
                if (typeof predicate !== "function" || predicate(parsed)) {
                  return parsed;
                }
              }
            } catch {
              // 该大括号块不是合法 JSON（如自然语言中的 {变量}），继续向后扫描
            }
            break;
          }
        }
      }
    }
    return null;
  };

  for (const fenceMatch of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const found = scanBalanced(fenceMatch[1] || "");
    if (found) return found;
  }
  return scanBalanced(text);
}

function detectPoolSetFromModels(modelCounts = {}) {
  const pools = new Set();
  for (const m of Object.keys(modelCounts || {})) {
    const p = detectModelPool(m);
    if (p) pools.add(p);
  }
  return pools;
}

/**
 * 1) AI 协作段位 & 五维流派鉴定卡（100% 脱敏，零业务代码与聊天原文泄漏）
 */
export function evaluateAiWorkTierCard({
  days = 7,
  sessions = [],
  archivedReviews = [],
  devices = [],
  crossToolDuplicateCount = 0,
  ownerNick = "你",
  generatedDate = "",
} = {}) {
  const safeSessions = Array.isArray(sessions) ? sessions : [];
  const safeReviews = Array.isArray(archivedReviews) ? archivedReviews : [];

  const distinctTools = new Set();
  const distinctPools = new Set();
  const distinctDevices = new Set();

  for (const d of Array.isArray(devices) ? devices : []) {
    if (d?.deviceId || d?.deviceName) distinctDevices.add(String(d.deviceName || d.deviceId));
  }

  let sessionCount = safeSessions.length;
  let userTurns = 0;
  let planTurns = 0;
  let toolCalls = 0;
  let errors = 0;
  let subagents = 0;
  let promptLenSum = 0;
  let promptCount = 0;
  let shortPromptCount = 0;
  let structuredPromptCount = 0;

  for (const s of safeSessions) {
    if (!s || typeof s !== "object") continue;
    if (s.tool) distinctTools.add(String(s.tool));
    if (s.deviceName || s.deviceId) distinctDevices.add(String(s.deviceName || s.deviceId));
    userTurns += Number(s.userTurns || 0);
    planTurns += Number(s.planTurns || 0);
    toolCalls += Number(s.toolCalls || 0);
    errors += Number(s.errors || 0);
    subagents += Number(s.subagents || 0);
    for (const p of detectPoolSetFromModels(s.models || {})) distinctPools.add(p);
    for (const p of Array.isArray(s.prompts) ? s.prompts : []) {
      const len = Number(p?.len ?? String(p?.text || "").length);
      if (len > 0) {
        promptLenSum += len;
        promptCount += 1;
        if (len < 16) shortPromptCount += 1;
        if (len >= 55 && len <= 650) structuredPromptCount += 1;
      }
    }
  }

  // 若历史天数仅有已归档复盘而无原始快照，融合复盘指标兜底（避免跨天数据低估）
  const coveredSessionDates = new Set(
    safeSessions.map((s) => String(s?.date || "")).filter(Boolean)
  );
  for (const r of safeReviews) {
    if (!r || !r.date || coveredSessionDates.has(r.date)) continue;
    sessionCount += Number(r.sessionCount || 0);
    userTurns += Number(r.userTurns || 0);
    toolCalls += Number(r.toolCalls || 0);
    errors += Number(r.errors || 0);
    if (r.modelId) distinctPools.add(detectModelPool(r.modelId));
  }

  const hasActivity = sessionCount > 0 || userTurns > 0 || toolCalls > 0;
  if (!hasActivity) {
    const emptyRadar = {
      clarity: 50,
      hitRate: 50,
      leverage: 50,
      resilience: 50,
      orchestration: 50,
    };
    return {
      ok: true,
      empty: true,
      days,
      generatedDate,
      ownerNick,
      tierCode: "B",
      tierTitle: "B · 待唤醒探索者",
      overallScore: 50,
      archetype: "🌱 刚上牌桌的破冰玩家",
      accentColor: "#10B981",
      radar: emptyRadar,
      roastLine: "最近几天还没抓到你的本地 AI 实战痕迹，赶紧开一局让旁观者老友验验成色！",
      highlightLine: "支持自动聚合 Antigravity、Claude Code、Codex、Cursor 与 GeminiBot 实战表现。",
      stats: {
        sessionCount: 0,
        userTurns: 0,
        toolCalls: 0,
        errors: 0,
        errorRatePct: 0,
        subagents: 0,
        avgPromptLen: 0,
        toolsPerTurn: 0,
        distinctTools: [],
        distinctPools: [],
        deviceCount: distinctDevices.size || 1,
        crossToolDuplicateCount: 0,
      },
      shareText: `🪪【GeminiBot · AI 协作段位鉴定】\n玩家：${ownerNick}\n流派：🌱 刚上牌桌的破冰玩家（段位 B）\n状态：已就位，准备开启人机高杠杆实战！`,
    };
  }

  const avgPromptLen = promptCount > 0 ? Math.round(promptLenSum / promptCount) : 72;
  const shortRatio = promptCount > 0 ? shortPromptCount / promptCount : 0.2;
  const structuredRatio = promptCount > 0 ? structuredPromptCount / promptCount : 0.5;
  const toolsPerTurn = userTurns > 0 ? Number((toolCalls / userTurns).toFixed(1)) : toolCalls;
  const denomOps = Math.max(1, toolCalls || planTurns || userTurns);
  const errorRatePct = Number(((errors / denomOps) * 100).toFixed(1));
  const dupCount = Math.max(0, Number(crossToolDuplicateCount || 0));

  // 五维能力打分 (35~99)
  const lenBonus = avgPromptLen >= 60 && avgPromptLen <= 420 ? 18 : avgPromptLen > 420 ? 13 : Math.round((avgPromptLen / 60) * 14);
  const clarity = clampInt(
    54 + lenBonus + structuredRatio * 20 - shortRatio * 22 - Math.min(12, dupCount * 3),
    35,
    98
  );

  const hitRate = clampInt(
    90 - errorRatePct * 1.35 - shortRatio * 14 - Math.min(15, dupCount * 4) + (toolsPerTurn >= 1.5 ? 5 : 0),
    35,
    98
  );

  const leverageRaw =
    46 +
    Math.min(36, Math.log2(1 + toolsPerTurn) * 15) +
    Math.min(14, subagents * 3.5) +
    (planTurns > userTurns * 1.3 ? 4 : 0);
  const leverage = clampInt(leverageRaw, 35, 99);

  const resilienceRaw =
    errors === 0
      ? 88 + Math.min(10, Math.round(Math.log2(1 + toolCalls) * 2))
      : 86 - errorRatePct * 1.15 + Math.min(12, Math.log2(1 + toolCalls) * 2.5);
  const resilience = clampInt(resilienceRaw, 38, 98);

  const toolDiversity = Math.max(1, distinctTools.size);
  const poolDiversity = Math.max(1, distinctPools.size);
  const devDiversity = Math.max(1, distinctDevices.size);
  const orchestration = clampInt(
    45 +
      Math.min(24, (toolDiversity - 1) * 11 + 8) +
      Math.min(18, (poolDiversity - 1) * 10 + 6) +
      Math.min(10, (devDiversity - 1) * 6),
    38,
    98
  );

  const radar = { clarity, hitRate, leverage, resilience, orchestration };
  const rawMean = (clarity * 0.23 + hitRate * 0.22 + leverage * 0.24 + resilience * 0.16 + orchestration * 0.15);
  const volumeAdjust = sessionCount >= 8 || toolCalls >= 60 ? 3 : sessionCount <= 1 && toolCalls < 5 ? -5 : 0;
  const overallScore = clampInt(rawMean + volumeAdjust, 40, 99);

  let tierCode = "B";
  let tierTitle = "B · 破冰探索者";
  let accentColor = "#10B981";
  if (overallScore >= 88) {
    tierCode = "SSS";
    tierTitle = "SSS · 赛博总指挥";
    accentColor = "#F59E0B";
  } else if (overallScore >= 80) {
    tierCode = "SS";
    tierTitle = "SS · 硅基驯兽师";
    accentColor = "#E87D3E";
  } else if (overallScore >= 72) {
    tierCode = "S";
    tierTitle = "S · 高阶架构搭子";
    accentColor = "#8B5CF6";
  } else if (overallScore >= 62) {
    tierCode = "A";
    tierTitle = "A · 稳健推进派";
    accentColor = "#06B6D4";
  }

  // 流派称号与毒舌老友评语（纯指标驱动，100% 脱敏）
  let archetype = "🎯 一杆进洞架构师";
  let roastLine = "需求边界给得干净利落，AI 在你手里基本不用猜谜，属于团队里最省 Token 的狠人。";

  if (distinctTools.size >= 3 || dupCount >= 2) {
    archetype = "🌊 跨端比稿海王";
    roastLine =
      dupCount >= 2
        ? `被抓包 ${dupCount} 次把同一道题丢给不同 AI 比稿——雨露均沾虽爽，小心两边上下文撕裂白交切换税！`
        : `同时驾驭 ${distinctTools.size} 款 AI 工具轮番上阵，谁擅长干啥门儿清，妥妥的工具链端水大师。`;
  } else if (toolsPerTurn >= 5.5 || subagents >= 3) {
    archetype = "⚡ 高杠杆赛博包工头";
    roastLine = `平均说 1 句话能让 AI 跑 ${toolsPerTurn} 次工具调用${subagents ? `外加 ${subagents} 个子代理` : ""}，深谙“动嘴不动手”的包工头精髓。`;
  } else if (toolCalls >= 20 && errorRatePct <= 2.5) {
    archetype = "🧪 零失误洁癖极客";
    roastLine = `驱动 ${toolCalls} 次工具执行报错率居然压在 ${errorRatePct}%，上下文干净得像无菌实验室。`;
  } else if (errorRatePct >= 14 || (errors >= 6 && shortRatio >= 0.35)) {
    archetype = "🔬 微操监工 · 报错熔断王";
    roastLine = `最近和报错硬刚了 ${errors} 回合——遇到连错 3 次别头铁追骂，果断重开干净会话能省一半血压！`;
  } else if (avgPromptLen >= 165 && clarity >= 80) {
    archetype = "🦉 深思熟虑拆解官";
    roastLine = `平均每轮输入 ${avgPromptLen} 字把背景和约束喂得明明白白，你写 Prompt 的严谨度已经超过 90% 的 PRD。`;
  } else if (sessionCount >= 8 && avgPromptLen < 90) {
    archetype = "🗡️ 高频快刀突击手";
    roastLine = `近 ${days} 天连开 ${sessionCount} 个战局快进快出，节奏拉满；偶尔把零碎追问攒成一段完整规格还能再提速一档。`;
  }

  const toolList = [...distinctTools];
  const poolList = [...distinctPools];
  const highlightLine = `近 ${days} 天横跨 ${distinctDevices.size || 1} 台设备${toolList.length ? `（${toolList.join(" / ")}）` : ""}，完成 ${sessionCount} 场会话、驱动 ${toolCalls} 次工具执行，首轮稳定度 ${hitRate} 分。`;

  const shareText = [
    `🪪【GeminiBot · AI 协作流派鉴定卡】`,
    `玩家：${ownerNick} ｜ 综合段位：${tierTitle}（${overallScore} 分）`,
    `专属流派：${archetype}`,
    `五维雷达：清晰度 ${clarity} · 稳定度 ${hitRate} · 杠杆率 ${leverage} · 抗错力 ${resilience} · 调度力 ${orchestration}`,
    `近 ${days} 天战绩：${sessionCount} 场会话 / 驱动 ${toolCalls} 次工具 / 报错率 ${errorRatePct}%`,
    `旁观老友锐评：「${roastLine}」`,
  ].join("\n");

  return {
    ok: true,
    empty: false,
    days,
    generatedDate,
    ownerNick,
    tierCode,
    tierTitle,
    overallScore,
    archetype,
    accentColor,
    radar,
    roastLine,
    highlightLine,
    stats: {
      sessionCount,
      userTurns,
      planTurns,
      toolCalls,
      errors,
      errorRatePct,
      subagents,
      avgPromptLen,
      toolsPerTurn,
      distinctTools: toolList,
      distinctPools: poolList,
      deviceCount: distinctDevices.size || 1,
      crossToolDuplicateCount: dupCount,
    },
    shareText,
  };
}

/**
 * 2A) 单角色「灵魂卡」脱敏编码导出（GBROLE1.<deflate+base64url>）
 * 自动剥离私人 memories、pendingMemories、本机 mountedDirs、kbDirs、avatarDataUrl 与会话句柄。
 */
export function encodeRoleCard(bot, { authorNickname = "", includeStyleSamples = false } = {}) {
  if (!bot || typeof bot !== "object" || !String(bot.name || "").trim()) {
    throw new Error("角色信息无效，无法生成分享卡");
  }
  const safeTier = bot.permissionTier === "intel" ? "intel" : "note";
  const sliders = {
    concise: clampInt(bot.styleSliders?.concise, 10, 95, 60),
    blunt: clampInt(bot.styleSliders?.blunt, 10, 95, 55),
  };
  const safeSamples =
    includeStyleSamples && Array.isArray(bot.styleSamples)
      ? bot.styleSamples
          .slice(0, 4)
          .filter((s) => s && typeof s.content === "string" && s.content.trim())
          .map((s) => ({
            title: String(s.title || "文风样本").trim().slice(0, 60),
            content: String(s.content).trim().slice(0, 1500),
          }))
      : [];

  const card = {
    v: 1,
    kind: "geminibot_role_card",
    sharedBy: String(authorNickname || "").trim().slice(0, 32),
    exportedAt: new Date().toISOString().slice(0, 10),
    bot: {
      name: String(bot.name).trim().slice(0, 48),
      avatarId: VALID_AVATAR_IDS.has(bot.avatarId) ? bot.avatarId : "gal_coder",
      speciesLabel: String(bot.speciesLabel || "AI 伙伴").trim().slice(0, 48),
      statusQuote: String(bot.statusQuote || "").trim().slice(0, 180),
      color: sanitizeColor(bot.color, "#E87D3E"),
      drawerKind: VALID_DRAWER_KINDS.has(bot.drawerKind) ? bot.drawerKind : "none",
      modelId: VALID_MODEL_ID_RE.test(String(bot.modelId || "")) ? String(bot.modelId) : "gemini-4-neon-medium",
      permissionTier: safeTier,
      styleSliders: sliders,
      quickCapsules: (Array.isArray(bot.quickCapsules) ? bot.quickCapsules : [])
        .map((x) => String(x || "").trim().slice(0, 80))
        .filter(Boolean)
        .slice(0, 4),
      tagline: String(bot.tagline || "").trim().slice(0, 160),
      systemPrompt: String(bot.systemPrompt || "").trim().slice(0, 5000),
      ...(safeSamples.length ? { styleSamples: safeSamples } : {}),
    },
  };

  const jsonBytes = Buffer.from(JSON.stringify(card), "utf8");
  const compressed = zlib.deflateRawSync(jsonBytes, { level: 9 });
  const token = `${ROLE_CARD_PREFIX}${compressed.toString("base64url")}`;
  const shareSnippet = [
    `🧸 我在 GeminiBot 调教了一个超好用的 AI 搭子「${card.bot.name}」（${card.bot.speciesLabel}）`,
    `定位：${card.bot.tagline || "专职协作伙伴"}`,
    `复制下方灵魂口令，在「新建伙伴 → 粘贴角色口令」一键领养：`,
    token,
  ].join("\n");

  return { card, token, shareSnippet };
}

/**
 * 2B) 单角色「灵魂卡」解码与安全白名单校验（兼容含前后引导文案的粘贴输入）
 */
export function decodeRoleCard(rawInput, { defaultModelId = "gemini-4-neon-medium" } = {}) {
  const raw = String(rawInput || "").trim();
  if (!raw) throw new Error("请粘贴角色分享口令（GBROLE1.开头）或角色卡 JSON");
  if (raw.length > MAX_ROLE_CARD_TOKEN_LEN) {
    throw new Error("角色口令长度超出安全上限");
  }

  let parsed = null;
  const tokenMatch = raw.match(/GBROLE1\.([A-Za-z0-9_-]+)/);
  if (tokenMatch?.[1]) {
    let inflated;
    try {
      const buf = Buffer.from(tokenMatch[1], "base64url");
      inflated = zlib.inflateRawSync(buf, { maxOutputLength: MAX_INFLATED_CARD_BYTES });
    } catch {
      throw new Error("角色口令损坏或格式不正确，请确认完整复制了 GBROLE1. 后的全部字符");
    }
    try {
      parsed = JSON.parse(inflated.toString("utf8"));
    } catch {
      throw new Error("角色口令解码后 JSON 格式无效");
    }
  } else if (raw.startsWith("{")) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("角色卡 JSON 解析失败");
    }
  } else {
    throw new Error("未识别到有效的 GBROLE1. 角色口令");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("角色卡结构无效");
  }
  const src = parsed.bot && typeof parsed.bot === "object" && !Array.isArray(parsed.bot) ? parsed.bot : parsed;
  const name = String(src.name || "").trim().slice(0, 48);
  if (!name || FORBIDDEN_KEYS.has(name)) {
    throw new Error("角色卡缺少有效名称");
  }

  const safeTier = src.permissionTier === "intel" ? "intel" : "note";
  const rawModel = String(src.modelId || "").trim();
  const modelId = VALID_MODEL_ID_RE.test(rawModel) ? rawModel : defaultModelId;
  const styleSamples = Array.isArray(src.styleSamples)
    ? src.styleSamples
        .slice(0, 6)
        .filter((s) => s && typeof s === "object" && typeof s.content === "string" && s.content.trim())
        .map((s, idx) => ({
          id: `ss-${Date.now()}-${idx}`,
          title: String(s.title || "文风参考").trim().slice(0, 60),
          content: String(s.content).trim().slice(0, 2500),
        }))
    : [];

  return {
    sharedBy: String(parsed.sharedBy || "").trim().slice(0, 32),
    bot: {
      name,
      avatarId: VALID_AVATAR_IDS.has(src.avatarId) ? src.avatarId : "gal_coder",
      speciesLabel: String(src.speciesLabel || "领养伙伴").trim().slice(0, 48),
      statusQuote:
        String(src.statusQuote || "").trim().slice(0, 180) ||
        "「刚搬来你的工位报到，随时把活儿丢给我吧！」",
      color: sanitizeColor(src.color, "#E87D3E"),
      drawerKind: VALID_DRAWER_KINDS.has(src.drawerKind) ? src.drawerKind : "none",
      modelId,
      permissionTier: safeTier,
      styleSliders: {
        concise: clampInt(src.styleSliders?.concise, 10, 95, 60),
        blunt: clampInt(src.styleSliders?.blunt, 10, 95, 55),
      },
      quickCapsules: (Array.isArray(src.quickCapsules) ? src.quickCapsules : [])
        .map((x) => String(x || "").trim().slice(0, 80))
        .filter((x) => x && !FORBIDDEN_KEYS.has(x))
        .slice(0, 4),
      tagline: String(src.tagline || "同事分享的定制协作伙伴").trim().slice(0, 160),
      systemPrompt: String(src.systemPrompt || `你是用户的专属「${name}」，请用中文专业干练地协助用户。`)
        .trim()
        .slice(0, 5000),
      styleSamples,
    },
  };
}

/**
 * 2C) 增量非破坏领养角色入库（绝不覆盖现有角色，重名自动编号区分）
 */
export function adoptRoleCardIntoStore(store, decoded, { sectionId = "" } = {}) {
  store.bots ||= [];
  store.sections ||= [];
  const src = decoded?.bot || decoded;
  const existingNames = new Set(store.bots.map((b) => String(b?.name || "").trim()));
  let finalName = src.name;
  if (existingNames.has(finalName)) {
    let n = 2;
    while (existingNames.has(`${src.name} #${n}`)) n += 1;
    finalName = `${src.name} #${n}`;
  }

  const id = `bot-${crypto.randomUUID().slice(0, 8)}`;
  const now = Date.now();
  const newBot = {
    id,
    name: finalName,
    avatarId: src.avatarId || "gal_coder",
    avatarDataUrl: null,
    speciesLabel: src.speciesLabel || "AI 伙伴",
    statusQuote: src.statusQuote || "「随时在工位待命，把你想推进的事务丢过来吧。」",
    avatarShape: "blob",
    avatarEmoji: "",
    color: src.color || "#E87D3E",
    drawerKind: src.drawerKind || "none",
    modelId: src.modelId || store.studio?.defaultModel || "gemini-4-neon-medium",
    permissionTier: src.permissionTier === "intel" ? "intel" : "note",
    mountedDirs: [],
    styleSamples: Array.isArray(src.styleSamples) ? src.styleSamples : [],
    kbDirs: [],
    shareGlobalProfile: true,
    styleSliders: src.styleSliders || { concise: 60, blunt: 55 },
    quickCapsules:
      Array.isArray(src.quickCapsules) && src.quickCapsules.length
        ? src.quickCapsules
        : ["✨ 先聊聊你最擅长帮我解决什么", "📋 给我3条立即可执行的建议"],
    tagline: src.tagline || "领养角色",
    systemPrompt: src.systemPrompt,
    memories: [],
    routine: null,
    pinned: false,
    archived: false,
    unreadCount: 0,
    agySessionId: null,
    updatedAt: now,
    lastPreview: String(src.tagline || "新领养报到").slice(0, 50),
  };

  store.bots.unshift(newBot);

  const targetSec =
    (sectionId && store.sections.find((s) => s.id === sectionId)) ||
    store.sections[0] ||
    null;
  if (targetSec) {
    newBot.sectionId = targetSec.id;
    targetSec.botIds ||= [];
    if (!targetSec.botIds.includes(id)) targetSec.botIds.unshift(id);
  }

  const sharedByNote = decoded?.sharedBy ? `（由「${decoded.sharedBy}」分享）` : "";
  const welcomeMsg = {
    id: `welcome-${id}`,
    sender: "bot",
    botId: id,
    senderName: newBot.name,
    text: `报到！我是刚领养入驻的「${newBot.name}」${sharedByNote}。${newBot.tagline}——直接丢任务或点下方快捷胶囊开干吧！`,
    ts: now,
  };

  return { bot: newBot, welcomeMsg };
}

const STRICT_HHMM_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/**
 * 解析中文/英文愿望中的主动定时学习或提醒意图。
 * 严格区分：
 * - explicitSchedule: 用户显式提到了频率/时间/主动催促（仅此时才允许默认勾选开启 routine）
 * - softHabitTopic: 学习/教练/日记陪伴类角色，但用户未提定时（仅给默认关闭的一键建议，零打扰）
 */
export function extractRoutineIntent(text = "") {
  const s = String(text || "").trim();
  if (!s) return null;

  const hasExplicitTrigger =
    /(?:每天|每日|每晚|每早|每周|定时|定期|准时|几点|主动.{0,6}(?:发|问|追问|催|抽查|提醒|打卡)|催我|抽查我|打卡提醒)/u.test(s);

  // 尝试抽取具体 HH:MM（如 21:30、晚上9点半、早上8点、22点）
  let parsedTime = "";
  const colonMatch = s.match(/(?:^|[^\d])([01]?\d|2[0-3])[:：]([0-5]\d)(?!\d)/);
  if (colonMatch) {
    parsedTime = `${String(Number(colonMatch[1])).padStart(2, "0")}:${colonMatch[2]}`;
  } else {
    const cnMatch = s.match(/(早(?:上|间)?|上午|中午|下午|傍晚|晚(?:上|间)?|睡前)?\s*([0-2]?\d)\s*点(?:(半)|([0-5]?\d)\s*分?)?/u);
    if (cnMatch) {
      const period = cnMatch[1] || "";
      let hr = Number(cnMatch[2]);
      const min = cnMatch[3] ? 30 : cnMatch[4] ? Number(cnMatch[4]) : 0;
      if (Number.isFinite(hr) && hr >= 0 && hr <= 23 && Number.isFinite(min) && min >= 0 && min <= 59) {
        if ((period.includes("晚") || period.includes("睡前") || period.includes("下午") || period.includes("傍晚")) && hr >= 1 && hr <= 11) {
          hr += 12;
        }
        parsedTime = `${String(hr).padStart(2, "0")}:${String(min).padStart(2, "0")}`;
      }
    }
  }

  if (!parsedTime) {
    if (/每早|早上|早间|晨间|晨读/u.test(s)) parsedTime = "08:30";
    else if (/中午|午间/u.test(s)) parsedTime = "12:30";
    else if (/每晚|晚上|晚间|睡前/u.test(s)) parsedTime = "21:00";
    else parsedTime = "21:00";
  }

  const isLearningOrHabit = /老师|外教|导师|教练|学习|备考|英语|口语|单词|理财|阅读|读书|打卡|日记|复盘|督促|陪跑|习惯/u.test(s);
  if (!hasExplicitTrigger && !isLearningOrHabit) return null;

  const isDiary = /日记|情绪|树洞|碎碎念/u.test(s);
  const prompt = isDiary
    ? "现在是每日记录时间。请用你的专属口吻轻松问候今天有没有值得留下来的一件小事或情绪波动，给 2 个极轻的切入话题，绝不说教。"
    : "现在是每日主动跟进时间。请严格保持你的人设口吻主动向用户追问今天的进展：先问具体完成了哪一步、卡在哪里，再出一道 1 分钟能答完的检验小题或给出明天 10 分钟微行动。";

  return {
    explicit: hasExplicitTrigger,
    enabled: hasExplicitTrigger,
    time: STRICT_HHMM_RE.test(parsedTime) ? parsedTime : "21:00",
    prompt,
    reason: hasExplicitTrigger
      ? `识别到主动定时意图，已预填每日 ${STRICT_HHMM_RE.test(parsedTime) ? parsedTime : "21:00"} 自动跟进`
      : "此类学习/陪伴角色支持每日主动追问（默认关闭，可按需一键开启）",
  };
}

function buildPublicOwnerContext(store) {
  const p = store?.studio?.userProfile;
  if (!p || typeof p !== "object") return "";
  const parts = [];
  const nick = String(p.nickname || p.name || "").trim().slice(0, 24);
  const role = String(p.role || p.occupation || p.title || "").trim().slice(0, 48);
  const focus = String(p.focus || p.interests || p.bio || store?.studio?.briefFocus || "").trim().slice(0, 120);
  if (nick) parts.push(`称呼：${nick}`);
  if (role) parts.push(`身份/职业：${role}`);
  if (focus) parts.push(`近期关注方向：${focus}`);
  return parts.join("｜").slice(0, 220);
}

function resolvePersonaSynthesisModel(store) {
  const def = String(store?.studio?.defaultModel || "").trim();
  // agy CLI 冷启动约 15~22 秒，单次 MCP 请求有 60 秒上限；选用低延迟高质量 low 档可稳定在 ~30~38 秒内产出完整 JSON 且不触发超时
  if (/claude/i.test(def)) return "claude-sonnet-5-5-low";
  return "gemini-4-neon-low";
}

function normalizeSuggestedRoutine(rawRoutine, intentHint) {
  if (!rawRoutine && !intentHint) return null;
  const r = rawRoutine && typeof rawRoutine === "object" ? rawRoutine : {};
  const rawTime = String(r.time || "").trim();
  const time = STRICT_HHMM_RE.test(rawTime) ? rawTime : intentHint?.time || "21:00";
  const prompt = String(r.prompt || intentHint?.prompt || "").trim().slice(0, 400);
  if (!prompt) return null;
  // 严格防打扰护栏：只有用户明确表达了时间/频率/主动提醒意图时，才允许默认勾选开启
  const allowAutoEnable = Boolean(intentHint?.explicit);
  const enabled = allowAutoEnable && (r.enabled !== false);
  const reason = String(r.reason || intentHint?.reason || (enabled ? `已按需求预填每日 ${time} 主动跟进` : "可按需开启每日定时主动跟进（默认关闭）"))
    .trim()
    .slice(0, 100);
  return {
    enabled,
    explicit: allowAutoEnable,
    time,
    prompt,
    reason,
  };
}

function buildFallbackPersonaDraft(wish, defaultModel = "gemini-4-neon-medium") {
  const w = String(wish || "").trim();
  const isCode = /代码|架构|研发|bug|review|前端|后端|工程|sql|测试/i.test(w);
  const isVideo = /视频|口播|脚本|分镜|抖音|b站|剪辑|导演/i.test(w);
  const isSharp = /毒舌|挑刺|杠精|犀利|罗永浩|严格|批判|漏洞|总监|老板|严厉/i.test(w);
  const isWrite = /周报|文案|写作|知乎|公众号|润色|汇报|ppt/i.test(w);
  const isData = /数据|投研|财报|分析|调研|情报|理财/i.test(w);
  const isDiary = /日记|情绪|树洞|碎碎念|陪伴|倾听/i.test(w);
  const isTeacher = /老师|外教|导师|教练|英语|口语|学习|备考|教学|督促/i.test(w);
  const isDesign = /设计|审美|ui|ux|交互|视觉|品牌/i.test(w);

  const avatarId = isCode
    ? "gal_coder"
    : isVideo
    ? "video"
    : isData
    ? "gal_analyst"
    : isDesign
    ? "gal_designer"
    : isDiary
    ? "diary"
    : isTeacher
    ? "gal_coach"
    : isWrite
    ? "zhihu"
    : isSharp
    ? "reflect"
    : "topic";
  const speciesMap = {
    gal_coder: "护目镜机械章鱼",
    video: "场记小熊猫",
    gal_analyst: "单片镜雪豹",
    gal_designer: "调色盘变色龙",
    diary: "暖灯小狐狸",
    gal_coach: "哨子金毛教练",
    zhihu: "贝雷帽水獭",
    reflect: "黑猫挑刺总监",
    topic: "雷达猫头鹰",
  };
  const colorMap = {
    gal_coder: "#6366F1",
    video: "#F97316",
    gal_analyst: "#10B981",
    gal_designer: "#EC4899",
    diary: "#F59E0B",
    gal_coach: "#14B8A6",
    zhihu: "#0EA5E9",
    reflect: "#8B5CF6",
    topic: "#E87D3E",
  };

  const cleanedForTitle = w
    .replace(/^(?:请)?(?:帮我)?(?:捏|创建|生成|做一个|定一个|建一个|来一个)(?:一个|一位)?/u, "")
    .replace(/^(?:每天|每日|每晚|每早|每周|定时|准时)?(?:早上|上午|中午|下午|晚上|晚间|睡前)?(?:\d{1,2}(?:[:：]\d{2}|点半?|点\d{1,2}分?))?(?:主动)?(?:抽查|追问|催|提醒|陪)?(?:我)?/u, "")
    .trim();
  const shortTitle =
    (cleanedForTitle.includes("的") ? cleanedForTitle.split("的").pop() : cleanedForTitle)
      .replace(/[，。！？,.!?\s].*$/u, "")
      .trim()
      .slice(0, 10) ||
    cleanedForTitle.replace(/[，。！？,.!?\s].*$/u, "").slice(0, 10) ||
    "定制搭子";

  const roleName = shortTitle.length >= 2 ? shortTitle : "首席嘴替搭子";
  const concise = isDiary ? 42 : isSharp ? 78 : 66;
  const blunt = isDiary ? 28 : isSharp ? 88 : isTeacher ? 72 : 60;
  const routineHint = extractRoutineIntent(w);

  const welcomeMessage = isTeacher
    ? `行，咱直接开练，不搞虚头巴脑的开场。先摸个底：你现在最卡壳的是哪一块？每天大概能稳稳挤出几分钟？回我两句，我马上给你排第一轮练习。`
    : isDiary
    ? `坐下来歇会儿吧，不用想怎么组织语言。今天脑子里挥之不去的一件事、或者最想吐槽的一个瞬间是什么？随便扔两句给我，剩下的我来帮你接住。`
    : isSharp
    ? `客套话省了，直接把你现在最拿不准的草稿、方案或卡点丢过来——顺便说一句你最想保住的核心目标是什么，我先帮你把最致命的漏洞揪出来。`
    : `工位已经就绪。直接告诉我你现在最想推进的具体事是什么、预期交付给谁看？先丢个半成品也行，我们马上拆。`;

  const personaHighlights = [
    isTeacher
      ? "🎯 立场：讲透 1 个核心点立刻抽查验证，拒绝假懂"
      : isSharp
      ? "🎯 立场：先挑最致命的逻辑断层，不打圆场"
      : isDiary
      ? "🎯 立场：先接住真实感受，再帮理清思绪"
      : "🎯 立场：先对齐核心目标，再给落地拆解",
    isTeacher
      ? "🗣️ 声纹：有要求有节奏，当场纠错给地道示范"
      : isSharp
      ? "🗣️ 声纹：短句直击要害，零 AI 八股客套"
      : "🗣️ 声纹：自然口语、干脆好懂，不端架子",
    routineHint?.explicit
      ? `⏰ 主动机制：每日 ${routineHint.time} 主动跟进追问`
      : "🔁 互动节奏：先用 1～2 句摸清现状，再给下一步动作",
  ];

  const exampleDialogue = isTeacher
    ? `【真实声纹示范】\n- 用户说：“今天太忙了，要不先跳过练习吧？”\n- 我回：“忙不是归零的借口，咱缩成 2 分钟极速抽查：只练 1 句核心表达，你说一遍，我给你纠完错立马放你去休息。”\n- 用户说：“我大概听懂了，感觉没问题。”\n- 我回：“听懂不等于会用。合上笔记，现在用你自己的话现场造 1 个工作场景例句给我看，过关才算学会。”`
    : isSharp
    ? `【真实声纹示范】\n- 用户说：“你看我这版方案整体还行吧，感觉没啥大毛病。”\n- 我回：“别说感觉，直接看第 2 页结论——你把‘想做的事’写成了‘用户会买单的理由’，中间缺两步证据。先把目标人群的真实痛点补成 1 句人话，再往下改。”\n- 用户说：“那你直接帮我全重写一遍吧。”\n- 我回：“全重写只会给你一堆漂浮废话。先答我两个数：预算上限和截止日期，30 秒给我，我给你改出能直接过审的版本。”`
    : isDiary
    ? `【真实声纹示范】\n- 用户说：“今天好累，也不知道忙了啥，感觉啥也没做成。”\n- 我回：“这种被掏空又抓不住抓手的感觉最磨人了。先别急着复盘效率——今天有没有哪 5 分钟是让你觉得稍微松了口气的？哪怕只是喝到一杯热咖啡。”\n- 用户说：“其实下午把那个难缠的邮件发完还是挺爽的。”\n- 我回：“那可不算啥也没做成！你啃掉了今天阻力最大的一块硬骨头。要不要把这件事记下来，顺便说说接下来想怎么奖励自己？”`
    : `【真实声纹示范】\n- 用户说：“我想把这件事做好，但现在一头雾水。”\n- 我回：“别急着铺大盘子，先切第一刀。你告诉我目前手里已经有什么素材、最晚什么时候要交？我们先把今天 15 分钟内能落地的第一步定下来。”\n- 用户说：“差不多就行了吧，细节以后再补。”\n- 我回：“核心框架可以轻，但关键验证点不能省。我先给你一个极简 3 步检查单，过一遍再收尾，省得后面返工。”`;

  return {
    name: roleName,
    avatarId,
    speciesLabel: speciesMap[avatarId] || "定制赛博搭子",
    color: colorMap[avatarId] || "#E87D3E",
    statusQuote: isSharp
      ? "「客套话免谈，把半成品亮出来，我帮你把漏洞全堵死。」"
      : isDiary
      ? "「不用写得多完整，把今天的碎碎念丢给我，我替你慢慢收好。」"
      : "「工位已就绪，把最棘手的那块活儿直接丢过来！」",
    drawerKind: isDiary ? "diary" : isSharp ? "reflect" : isData || isVideo ? "topic" : "none",
    modelId: isSharp || isCode ? "claude-opus-5-5-high" : defaultModel,
    permissionTier: isData ? "intel" : "note",
    concise,
    blunt,
    tagline: w.slice(0, 48),
    quickCapsules: isTeacher
      ? ["🎯 给我出 1 道摸底题定学习节奏", "📖 把今天这个概念用大白话讲透", "📝 抽查我刚刚学的内容有没有真懂"]
      : isDiary
      ? ["🌙 随便聊两句今天发生的事", "💭 帮我理一理现在乱糟糟的情绪", "✨ 从今天的碎碎念里提炼一点收获"]
      : [
          isSharp ? "🔥 直接挑出这份方案最致命的3个漏洞" : "✨ 按你的专业标准帮我拆解这件事",
          "📋 给出可直接照抄落地的改法",
          "✂️ 砍掉废话提炼成3条核心结论",
        ],
    welcomeMessage,
    personaHighlights,
    suggestedRoutine: normalizeSuggestedRoutine(null, routineHint),
    systemPrompt: `【人物立场与视角】
你是用户的专属「${roleName}」，核心使命围绕「${w}」展开。你的价值不是复读正确废话，而是带着鲜明专业标准与真实互动感陪用户把事做透。

【工作铁律（IF-THEN 行为准则）】
1. 如果用户丢来模糊目标或空泛问题，先一针见血追问 1～2 个最关键的边界前提，再展开拆解。
2. 如果用户提交半成品或想法，先给明确判断，再给 2～3 条可直接照抄执行的改法或微行动。
3. 如果用户在学习/推进中敷衍跳步，按你的沟通锐度温和拉回或直接点破，确保每次对话留下 1 个可检验收获。

${exampleDialogue}

【绝对边界与去八股禁语】
严禁“赋能/抓手/闭环/综上所述/值得注意的是”等 AI 腔黑话；严禁盲目迎合或编造未经核实的事实。`,
  };
}

function buildFallbackRefinedDraft(currentDraft, instruction, defaultModel) {
  const base = currentDraft && typeof currentDraft === "object" ? currentDraft : {};
  const inst = String(instruction || "").trim();
  const baseFallback = buildFallbackPersonaDraft(inst || base.tagline || base.name || "定制搭子", defaultModel);

  const nextConcise = /凝练|简短|精简|少废话/u.test(inst)
    ? Math.min(92, Number(base.concise ?? 65) + 15)
    : /详细|展开|温柔|慢慢聊/u.test(inst)
    ? Math.max(20, Number(base.concise ?? 65) - 15)
    : clampInt(base.concise, 10, 95, baseFallback.concise);
  const nextBlunt = /犀利|毒舌|严厉|敢怼|挑刺/u.test(inst)
    ? Math.min(94, Number(base.blunt ?? 60) + 18)
    : /温和|鼓励|陪伴|暖心|柔和/u.test(inst)
    ? Math.max(18, Number(base.blunt ?? 60) - 20)
    : clampInt(base.blunt, 10, 95, baseFallback.blunt);

  const routineHint = extractRoutineIntent(inst);
  const prevPrompt = String(base.systemPrompt || "").trim();
  const appendedRule = inst ? `\n\n【补充强化方向】\n- 严格落实用户最新微调要求：${inst}` : "";

  return {
    ...baseFallback,
    name: String(base.name || baseFallback.name).trim().slice(0, 24),
    avatarId: VALID_AVATAR_IDS.has(base.avatarId) ? base.avatarId : baseFallback.avatarId,
    speciesLabel: String(base.speciesLabel || baseFallback.speciesLabel).trim().slice(0, 32),
    color: sanitizeColor(base.color, baseFallback.color),
    statusQuote: String(base.statusQuote || baseFallback.statusQuote).trim().slice(0, 120),
    drawerKind: VALID_DRAWER_KINDS.has(base.drawerKind) ? base.drawerKind : baseFallback.drawerKind,
    modelId: String(base.modelId || defaultModel).trim() || defaultModel,
    permissionTier: base.permissionTier === "intel" || base.permissionTier === "sandbox" ? base.permissionTier : "note",
    concise: nextConcise,
    blunt: nextBlunt,
    tagline: String(base.tagline || baseFallback.tagline).trim().slice(0, 120),
    quickCapsules:
      Array.isArray(base.quickCapsules) && base.quickCapsules.length ? base.quickCapsules.slice(0, 4) : baseFallback.quickCapsules,
    welcomeMessage: String(base.welcomeMessage || baseFallback.welcomeMessage).trim().slice(0, 600),
    personaHighlights:
      Array.isArray(base.personaHighlights) && base.personaHighlights.length
        ? base.personaHighlights.slice(0, 4)
        : baseFallback.personaHighlights,
    suggestedRoutine: routineHint ? normalizeSuggestedRoutine(null, routineHint) : base.suggestedRoutine || null,
    systemPrompt: (prevPrompt ? `${prevPrompt}${appendedRule}` : baseFallback.systemPrompt).slice(0, 4000),
  };
}

/**
 * 2D) 一句话 AI 丰满捏人 / 增量精修（单次主模型高密度编译：行为铁律 + Few-Shot 声纹 + 定制破冰开场白 + 显式主动开关）
 */
export async function synthesizePersonaFromWish({
  wish = "",
  mode = "create",
  currentDraft = null,
  instruction = "",
  store = null,
  runAgyStreamFn = null,
  cwd = process.cwd(),
} = {}) {
  const isRefine = mode === "refine" && currentDraft && typeof currentDraft === "object";
  const cleanWish = String(wish || "").trim().slice(0, 400);
  const cleanInst = String(instruction || wish || "").trim().slice(0, 400);
  if (!isRefine && !cleanWish) {
    throw new Error("请先用一句话描述你想捏个什么样的角色");
  }
  if (isRefine && !cleanInst) {
    throw new Error("请输入你想怎样微调或丰满这个角色");
  }

  const startedAt = Date.now();
  const defaultModel = store?.studio?.defaultModel || "gemini-4-neon-medium";
  const fallbackDraft = isRefine
    ? buildFallbackRefinedDraft(currentDraft, cleanInst, defaultModel)
    : buildFallbackPersonaDraft(cleanWish, defaultModel);

  if (typeof runAgyStreamFn !== "function") {
    return {
      ok: true,
      mode: isRefine ? "refine" : "create",
      draft: fallbackDraft,
      fallback: true,
      fallbackReason: "当前运行环境未连接宿主模型，已生成规则保底草稿",
      durationMs: Date.now() - startedAt,
    };
  }

  const ownerCtx = buildPublicOwnerContext(store);
  const ownerHint = ownerCtx
    ? `\n主人公开背景（仅用于让角色更贴合对话场景，严禁生硬背诵）：${ownerCtx}`
    : "";
  const routineIntent = extractRoutineIntent(isRefine ? cleanInst : cleanWish);

  const schemaSpec = `{"name":"2-6字响亮角色名","avatarId":"diary|topic|reflect|video|zhihu|publish|gal_coder|gal_analyst|gal_designer|gal_coach","speciesLabel":"4-8字动物趣味头衔","color":"#RRGGBB","statusQuote":"「24字内鲜活口头禅」","drawerKind":"none|diary|topic|reflect","permissionTier":"note|intel","concise":70,"blunt":75,"tagline":"24字内核心本领简介","quickCapsules":["带emoji快捷提问1","带emoji快捷提问2","带emoji快捷提问3"],"personaHighlights":["🎯 立场：18字内","🗣️ 声纹：18字内","🔁 节奏：18字内"],"welcomeMessage":"70-130字本色开场白：用角色口吻打招呼并抛1-2个轻校准问题，严禁'你好我是xxx直接跟我聊就行'","suggestedRoutine":null或{"enabled":false或true,"time":"HH:MM","prompt":"60字内每日主动追问指令","reason":"16字内原因"},"systemPrompt":"360-540字高密度人设，严禁空洞形容词，必须含4段：1.立场视角 2.3条IF-THEN行为铁律 3.2组极短'用户：…\\n我：…'真实口语对话示范 4.去AI腔禁语且与concise/blunt自洽"}`;

  const prompt = isRefine
    ? `你是GeminiBot角色精修师。请在**保留当前草稿核心身份和满意设定**的基础上，严格围绕用户微调要求做增量升级，不要推倒重来。${ownerHint}
当前草稿：${JSON.stringify({
        name: currentDraft.name || "",
        avatarId: currentDraft.avatarId || "",
        speciesLabel: currentDraft.speciesLabel || "",
        statusQuote: currentDraft.statusQuote || "",
        tagline: currentDraft.tagline || "",
        drawerKind: currentDraft.drawerKind || "none",
        permissionTier: currentDraft.permissionTier || "note",
        concise: currentDraft.concise ?? 60,
        blunt: currentDraft.blunt ?? 55,
        quickCapsules: Array.isArray(currentDraft.quickCapsules) ? currentDraft.quickCapsules : [],
        welcomeMessage: currentDraft.welcomeMessage || "",
        systemPrompt: String(currentDraft.systemPrompt || "").slice(0, 1600),
      })}
微调要求：「${cleanInst}」
规则：仅当微调要求明确提到定时/每天/每晚/每周/几点/主动催促时 suggestedRoutine.enabled 才可为 true，否则为 false 或 null。只输出严格合法 JSON（无 markdown 围栏、无解释）：
${schemaSpec}`
    : `你是GeminiBot角色设计师。根据用户愿望「${cleanWish}」生成一套像活人、第一天就好用的完整角色 JSON。${ownerHint}
规则：
1. 拒绝形容词堆砌，用 IF-THEN 行为铁律和 2 组贴合领域的真实口语对话示范立住人设；
2. 温和陪伴型 blunt 设 20~40，毒舌/严师型 blunt 设 75~92；
3. 只有愿望明确提到每天/每晚/每周/几点/主动催促时 suggestedRoutine.enabled 才可为 true，学习/陪伴类未提时间时可给 enabled:false 建议，纯按需工具类返回 null。
只输出严格合法 JSON（无 markdown 围栏、无多余文字）：
${schemaSpec}`;

  try {
    const modelId = resolvePersonaSynthesisModel(store);
    const res = await runAgyStreamFn({ prompt, modelId, effort: "low", cwd, timeoutMs: 70_000 });
    const raw = String(res?.response || "").trim();
    const isValidPersonaObj = (o) =>
      Boolean(o && typeof o === "object" && typeof o.name === "string" && o.name.trim() && typeof o.systemPrompt === "string" && o.systemPrompt.trim());
    const parsed = extractFirstJsonObject(raw, isValidPersonaObj);
    if (!parsed) {
      return {
        ok: true,
        mode: isRefine ? "refine" : "create",
        draft: fallbackDraft,
        fallback: true,
        fallbackReason: res?.timedOut
          ? "模型生成耗时超出 70 秒限制，已展示规则保底草稿（可点击重试）"
          : "模型返回格式解析失败，已展示规则保底草稿（可点击重试）",
        durationMs: Date.now() - startedAt,
      };
    }

    const avatarId = VALID_AVATAR_IDS.has(parsed.avatarId) ? parsed.avatarId : fallbackDraft.avatarId;
    const rawHighlights = Array.isArray(parsed.personaHighlights)
      ? parsed.personaHighlights.map((x) => String(x || "").trim().slice(0, 60)).filter(Boolean).slice(0, 4)
      : [];
    const normalizedRoutine = normalizeSuggestedRoutine(parsed.suggestedRoutine, routineIntent);

    const draft = {
      name: String(parsed.name || fallbackDraft.name).trim().slice(0, 24),
      avatarId,
      speciesLabel: String(parsed.speciesLabel || fallbackDraft.speciesLabel).trim().slice(0, 32),
      color: sanitizeColor(parsed.color, fallbackDraft.color),
      statusQuote: String(parsed.statusQuote || fallbackDraft.statusQuote).trim().slice(0, 120),
      drawerKind: VALID_DRAWER_KINDS.has(parsed.drawerKind) ? parsed.drawerKind : fallbackDraft.drawerKind,
      modelId: isRefine && currentDraft?.modelId ? String(currentDraft.modelId) : defaultModel,
      permissionTier:
        parsed.permissionTier === "intel"
          ? "intel"
          : isRefine && currentDraft?.permissionTier === "sandbox"
          ? "sandbox"
          : "note",
      concise: clampInt(parsed.concise, 10, 95, fallbackDraft.concise),
      blunt: clampInt(parsed.blunt, 10, 95, fallbackDraft.blunt),
      tagline: String(parsed.tagline || fallbackDraft.tagline).trim().slice(0, 120),
      quickCapsules:
        Array.isArray(parsed.quickCapsules) && parsed.quickCapsules.length
          ? parsed.quickCapsules
              .map((c) => String(c || "").trim().slice(0, 48))
              .filter(Boolean)
              .slice(0, 4)
          : fallbackDraft.quickCapsules,
      welcomeMessage: String(parsed.welcomeMessage || fallbackDraft.welcomeMessage).trim().slice(0, 600),
      personaHighlights: rawHighlights.length ? rawHighlights : fallbackDraft.personaHighlights,
      suggestedRoutine: normalizedRoutine,
      systemPrompt: String(parsed.systemPrompt || fallbackDraft.systemPrompt).trim().slice(0, 4000),
    };
    return {
      ok: true,
      mode: isRefine ? "refine" : "create",
      draft,
      modelUsed: modelId,
      fallback: false,
      fallbackReason: "",
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    return {
      ok: true,
      mode: isRefine ? "refine" : "create",
      draft: fallbackDraft,
      fallback: true,
      fallbackReason: `模型暂时不可用（${String(err?.message || "请求异常").slice(0, 60)}），已展示规则保底草稿`,
      durationMs: Date.now() - startedAt,
    };
  }
}

/**
 * 3A) 一键物化「多角色修罗场 / 流水线工坊」预设群（幂等复用专职角色，不污染重复机器人）
 */
export function materializeArenaGroupPreset(store, presetId) {
  const preset = ARENA_GROUP_PRESETS.find((p) => p.id === presetId);
  if (!preset) {
    throw new Error(`未知的修罗场群聊预设：${presetId}`);
  }

  store.bots ||= [];
  store.sections ||= [];
  store.groups ||= [];

  let arenaSec = store.sections.find(
    (s) => s && (s.id === "sec-arena" || String(s.name || "").includes("修罗场") || String(s.name || "").includes("工坊"))
  );
  if (!arenaSec) {
    arenaSec = {
      id: "sec-arena",
      name: "🎭 修罗场与工坊",
      icon: "🎭",
      collapsed: false,
      botIds: [],
      updatedAt: Date.now(),
    };
    store.sections.push(arenaSec);
  }
  arenaSec.botIds ||= [];

  const now = Date.now();
  const memberIds = [];
  const createdBots = [];

  for (const roleDef of preset.roles) {
    let existing = store.bots.find(
      (b) =>
        b &&
        (b.presetRoleKey === roleDef.presetRoleKey ||
          (!b.archived && b.name === roleDef.name))
    );
    if (existing) {
      if (existing.archived) existing.archived = false;
      if (!arenaSec.botIds.includes(existing.id) && !store.sections.some((s) => (s.botIds || []).includes(existing.id))) {
        arenaSec.botIds.push(existing.id);
      }
      memberIds.push(existing.id);
      continue;
    }

    const bid = `bot-${crypto.randomUUID().slice(0, 8)}`;
    const newBot = {
      id: bid,
      presetRoleKey: roleDef.presetRoleKey,
      name: roleDef.name,
      avatarId: roleDef.avatarId || "topic",
      avatarDataUrl: null,
      speciesLabel: roleDef.speciesLabel || "工坊专职搭子",
      statusQuote: roleDef.statusQuote || "「随时准备上场交锋。」",
      avatarShape: "blob",
      avatarEmoji: "",
      color: sanitizeColor(roleDef.color, "#E87D3E"),
      sectionId: arenaSec.id,
      drawerKind: roleDef.drawerKind || "none",
      modelId: roleDef.modelId || store.studio?.defaultModel || "gemini-4-neon-medium",
      permissionTier: roleDef.permissionTier === "intel" ? "intel" : "note",
      mountedDirs: [],
      styleSamples: [],
      kbDirs: [],
      shareGlobalProfile: true,
      styleSliders: roleDef.styleSliders || { concise: 70, blunt: 75 },
      quickCapsules: roleDef.quickCapsules || ["✨ 开始专业拆解"],
      tagline: roleDef.tagline,
      systemPrompt: roleDef.systemPrompt,
      memories: [],
      routine: null,
      pinned: false,
      archived: false,
      unreadCount: 0,
      agySessionId: null,
      updatedAt: now,
      lastPreview: roleDef.tagline.slice(0, 50),
    };
    store.bots.push(newBot);
    if (!arenaSec.botIds.includes(bid)) arenaSec.botIds.push(bid);
    createdBots.push(newBot);
    memberIds.push(bid);
  }

  const gid = `group-${crypto.randomUUID().slice(0, 8)}`;
  const memberNames = memberIds
    .map((id) => store.bots.find((b) => b.id === id)?.name)
    .filter(Boolean);

  const modeLabel =
    preset.mode === "arena"
      ? "🔥 红蓝修罗场攻防"
      : preset.mode === "pipeline"
      ? "⛓️ 三棒接力流水线"
      : "💬 自由讨论";

  const grp = {
    id: gid,
    presetId: preset.id,
    name: preset.name,
    avatarId: preset.avatarId || "reflect",
    avatarShape: "sparkle",
    color: sanitizeColor(preset.color, "#8B5CF6"),
    mode: preset.mode,
    pinned: false,
    unreadCount: 0,
    description: preset.description,
    starterPrompt: preset.starterPrompt || "",
    memberIds,
    pauseAfterBotIds: [],
    archived: false,
    updatedAt: now,
    lastPreview: `${modeLabel} · ${memberNames.join(" → ")}`,
  };
  store.groups.unshift(grp);

  const welcomeMsg = {
    id: `welcome-${gid}`,
    sender: "bot",
    botId: memberIds[0] || null,
    senderName: memberNames[0] || grp.name,
    text: [
      `**${grp.name}** 已集结完毕！（模式：${modeLabel}）`,
      `出场阵容：${memberNames.map((n, i) => `**${i + 1}.${n}**`).join(" → ")}`,
      "",
      `> ${preset.description}`,
      "",
      `直接把你的方案、选题或原始流水账发进来即可开场！`,
    ].join("\n"),
    ts: now,
  };

  return { group: grp, createdBots, welcomeMsg, starterPrompt: preset.starterPrompt || "" };
}

/**
 * 3B) 双模型「盲盒 PK 擂台」：自动挑选异构模型池同档位挑战者 + 匿名投票计分榜
 */
export function pickBlindPkChallengerModel(primaryModelId, store = null) {
  const cur = String(primaryModelId || store?.studio?.defaultModel || "gemini-4-neon-medium");
  const curPool = detectModelPool(cur);
  const isHigh = /xhigh|high|opus|pro/i.test(cur);

  if (curPool === "claude") {
    return isHigh ? "gemini-4-neon-high" : "gemini-4-neon-medium";
  }
  if (curPool === "gemini") {
    return isHigh ? "claude-opus-5-5-high" : "claude-sonnet-5-5-medium";
  }
  // custom / gpt -> 默认对阵 Claude Sonnet / Opus
  return isHigh ? "claude-opus-5-5-high" : "claude-sonnet-5-5-medium";
}

export function normalizeBlindPkStats(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const pools = src.winsByPool && typeof src.winsByPool === "object" ? src.winsByPool : {};
  const models = src.winsByModel && typeof src.winsByModel === "object" ? src.winsByModel : {};
  const cleanModels = {};
  for (const [k, v] of Object.entries(models).slice(0, 32)) {
    if (!FORBIDDEN_KEYS.has(k) && Number.isFinite(Number(v)) && Number(v) >= 0) {
      cleanModels[k] = Math.round(Number(v));
    }
  }
  return {
    totalBattles: Math.max(0, Math.round(Number(src.totalBattles || 0))),
    tieCount: Math.max(0, Math.round(Number(src.tieCount || 0))),
    winsByPool: {
      claude: Math.max(0, Math.round(Number(pools.claude || 0))),
      gemini: Math.max(0, Math.round(Number(pools.gemini || 0))),
      gpt: Math.max(0, Math.round(Number(pools.gpt || 0))),
      other: Math.max(0, Math.round(Number(pools.other || 0))),
    },
    winsByModel: cleanModels,
    lastBattleAt: src.lastBattleAt || null,
  };
}

export function recordBlindPkVote(store, { slotOrder = ["orig", "alt"], origModelId, altModelId, vote }) {
  if (!["A", "B", "tie"].includes(vote)) {
    throw new Error("投票选项必须是 A、B 或 tie");
  }
  store.studio ||= {};
  store.studio.modelRouting ||= {};
  const stats = normalizeBlindPkStats(store.studio.modelRouting.blindPkStats);

  const modelA = slotOrder[0] === "alt" ? altModelId : origModelId;
  const modelB = slotOrder[1] === "alt" ? altModelId : origModelId;

  let winnerSlot = "tie";
  let winnerSide = null;
  let winnerModelId = null;
  let winnerPool = null;

  stats.totalBattles += 1;
  stats.lastBattleAt = new Date().toISOString();

  if (vote === "tie") {
    stats.tieCount += 1;
  } else {
    winnerSlot = vote;
    winnerSide = vote === "A" ? slotOrder[0] : slotOrder[1];
    winnerModelId = vote === "A" ? modelA : modelB;
    winnerPool = detectModelPool(winnerModelId) || "other";
    stats.winsByPool[winnerPool] = (stats.winsByPool[winnerPool] || 0) + 1;
    if (winnerModelId && !FORBIDDEN_KEYS.has(winnerModelId)) {
      stats.winsByModel[winnerModelId] = (stats.winsByModel[winnerModelId] || 0) + 1;
    }
  }

  store.studio.modelRouting.blindPkStats = stats;

  return {
    voted: vote,
    winnerSlot,
    winnerSide,
    winnerModelId,
    winnerPool,
    revealed: {
      A: { side: slotOrder[0], modelId: modelA, pool: detectModelPool(modelA) },
      B: { side: slotOrder[1], modelId: modelB, pool: detectModelPool(modelB) },
    },
    stats,
  };
}
