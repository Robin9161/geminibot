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

function buildFallbackPersonaDraft(wish, defaultModel = "gemini-4-neon-medium") {
  const w = String(wish || "").trim();
  const isCode = /代码|架构|研发|bug|review|前端|后端|工程|sql|测试/i.test(w);
  const isVideo = /视频|口播|脚本|分镜|抖音|b站|剪辑|导演/i.test(w);
  const isSharp = /毒舌|挑刺|杠精|犀利|罗永浩|严格|批判|漏洞|总监|老板/i.test(w);
  const isWrite = /周报|文案|写作|知乎|公众号|润色|汇报|ppt/i.test(w);
  const isData = /数据|投研|财报|分析|调研|情报/i.test(w);

  const avatarId = isCode
    ? "gal_coder"
    : isVideo
    ? "video"
    : isData
    ? "gal_analyst"
    : isWrite
    ? "zhihu"
    : isSharp
    ? "reflect"
    : "topic";
  const speciesMap = {
    gal_coder: "护目镜机械章鱼",
    video: "场记小熊猫",
    gal_analyst: "单片镜雪豹",
    zhihu: "贝雷帽水獭",
    reflect: "黑猫挑刺总监",
    topic: "雷达猫头鹰",
  };
  const colorMap = {
    gal_coder: "#6366F1",
    video: "#F97316",
    gal_analyst: "#10B981",
    zhihu: "#0EA5E9",
    reflect: "#8B5CF6",
    topic: "#E87D3E",
  };

  const shortTitle =
    w
      .replace(/^(请)?(帮我)?(捏|创建|生成|做一个|定一个)(一个|一位)?/u, "")
      .replace(/[，。！？,.!?\s].*$/u, "")
      .slice(0, 10) || "定制搭子";

  return {
    name: shortTitle.length >= 2 ? shortTitle : "首席嘴替搭子",
    avatarId,
    speciesLabel: speciesMap[avatarId] || "定制赛博搭子",
    color: colorMap[avatarId] || "#E87D3E",
    statusQuote: isSharp
      ? "「客套话免谈，把半成品亮出来，我帮你把漏洞全堵死。」"
      : "「工位已就绪，把最棘手的那块活儿直接丢过来！」",
    drawerKind: isSharp ? "reflect" : isData || isVideo ? "topic" : "none",
    modelId: isSharp || isCode ? "claude-opus-5-5-high" : defaultModel,
    permissionTier: isData ? "intel" : "note",
    concise: isSharp ? 76 : 65,
    blunt: isSharp ? 88 : 62,
    tagline: w.slice(0, 48),
    quickCapsules: [
      isSharp ? "🔥 直接挑出这份方案最致命的3个漏洞" : "✨ 按你的专业标准帮我拆解这件事",
      "📋 给出可直接照抄落地的改法",
      "✂️ 砍掉废话提炼成3条核心结论",
    ],
    systemPrompt: `你是用户的专属「${shortTitle || "定制AI搭子"}」。
核心设定：${w}

工作铁律：
1. 严格保持上述人设口吻与专业视角，用中文直接给干货，绝不讲空洞正确的片汤话或 AI 八股黑话。
2. 每次先一针见血给出核心判断或结论，再列出 2～4 条具体可执行的改进动作或示范话术。
3. 遇到信息模糊处主动点明关键前提边界，不盲目迎合、不编造未经核实的事实。`,
  };
}

/**
 * 2D) 一句话 AI 抽卡捏人（调用宿主模型生成完整结构化人设草稿，异常时平滑降级）
 */
export async function synthesizePersonaFromWish({
  wish,
  store = null,
  runAgyStreamFn = null,
  cwd = process.cwd(),
} = {}) {
  const cleanWish = String(wish || "").trim().slice(0, 400);
  if (!cleanWish) throw new Error("请先用一句话描述你想捏个什么样的角色");

  const defaultModel = store?.studio?.defaultModel || "gemini-4-neon-medium";
  const fallbackDraft = buildFallbackPersonaDraft(cleanWish, defaultModel);

  if (typeof runAgyStreamFn !== "function") {
    return { ok: true, draft: fallbackDraft, fallback: true };
  }

  const prompt = `用户希望用一句话在 GeminiBot 工作台里捏一个既好用又有鲜明个性的 AI 伙伴角色。
用户的愿望描述：
「${cleanWish}」

请你据此设计一套高质量、去 AI 八股味、即插即用的完整角色设定，只返回严格合法的 JSON（不要 markdown 代码块，不要任何多余文字），字段要求如下：
{
  "name": "2~6字简短响亮的角色名（如：杠精产品官 / 周报嘴替 / 祖安架构师）",
  "avatarId": "从 [diary, topic, reflect, video, zhihu, publish, gal_coder, gal_analyst, gal_designer, gal_coach] 中挑最贴切的一个",
  "speciesLabel": "带动物特征的趣味头衔（4~9字，如：毒舌圆镜黑猫 / 护目镜机械章鱼）",
  "color": "#RRGGBB 主题色",
  "statusQuote": "带「」的一句鲜活工位口头禅（28字内）",
  "drawerKind": "从 [none, diary, topic, reflect] 中选一个",
  "permissionTier": "从 [note, intel] 中选一个（需要联网查资料选 intel，否则选 note）",
  "concise": 15到92之间的整数（数值越高说话越凝练短促）,
  "blunt": 15到95之间的整数（数值越高越犀利敢怼不迎合）,
  "tagline": "28字以内的一句话核心本领简介",
  "quickCapsules": ["带emoji的快捷提问胶囊1(16字内)", "带emoji的快捷提问胶囊2(16字内)", "带emoji的快捷提问胶囊3(16字内)"],
  "systemPrompt": "220~450字的高质量 System Prompt：明确身份口吻 + 3~4条具体可检验的工作铁律 + 严禁废话黑话的负面清单"
}`;

  try {
    const modelId = store?.studio?.modelRouting?.backgroundModel || "gemini-4-neon-medium";
    const res = await runAgyStreamFn({ prompt, modelId, cwd, timeoutMs: 60_000 });
    const raw = String(res?.response || "").trim();
    const parsed =
      extractFirstJsonObject(
        raw,
        (o) => typeof o.name === "string" || typeof o.systemPrompt === "string"
      ) || extractFirstJsonObject(raw);
    if (!parsed) return { ok: true, draft: fallbackDraft, fallback: true };

    const avatarId = VALID_AVATAR_IDS.has(parsed.avatarId) ? parsed.avatarId : fallbackDraft.avatarId;
    const draft = {
      name: String(parsed.name || fallbackDraft.name).trim().slice(0, 24),
      avatarId,
      speciesLabel: String(parsed.speciesLabel || fallbackDraft.speciesLabel).trim().slice(0, 32),
      color: sanitizeColor(parsed.color, fallbackDraft.color),
      statusQuote: String(parsed.statusQuote || fallbackDraft.statusQuote).trim().slice(0, 120),
      drawerKind: VALID_DRAWER_KINDS.has(parsed.drawerKind) ? parsed.drawerKind : fallbackDraft.drawerKind,
      modelId: defaultModel,
      permissionTier: parsed.permissionTier === "intel" ? "intel" : "note",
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
      systemPrompt: String(parsed.systemPrompt || fallbackDraft.systemPrompt).trim().slice(0, 4000),
    };
    return { ok: true, draft, modelUsed: modelId, fallback: false };
  } catch {
    return { ok: true, draft: fallbackDraft, fallback: true };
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
