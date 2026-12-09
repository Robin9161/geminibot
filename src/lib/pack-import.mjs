const HEX_COLOR_RE = /^#[0-9a-fA-F]{3,8}$/;
const DATE_ISO_RE = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_SHORT_TOKEN_RE = /^[a-zA-Z0-9._-]{1,32}$/;
const VALID_MEMORY_STATUS = new Set(["active", "inactive", "archived"]);
const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_THEMES = new Set(["graphite", "paper"]);
const VALID_DRAWER_KINDS = new Set(["none", "diary", "topic", "reflect"]);
const VALID_MODULE_KEYS = ["records", "board", "briefs", "reflect"];
const VALID_TODAY_CARD_KEYS = [
  "briefing",
  "todo",
  "recent",
  "insights",
  "capture",
  "catchup",
  "roster",
  "records",
  "board",
  "briefs",
];

function sanitizeColor(c, fallback = "#E87D3E") {
  const s = String(c ?? "").trim();
  return HEX_COLOR_RE.test(s) ? s : fallback;
}

function sanitizeSafeId(rawVal) {
  const s = typeof rawVal === "string" ? rawVal.trim() : "";
  if (!s || FORBIDDEN_PROTO_KEYS.has(s)) return "";
  return s;
}

function sanitizeStrArray(arr, limit = 32) {
  if (!Array.isArray(arr)) return [];
  return arr
    .slice(0, limit)
    .map((x) => String(x ?? "").trim())
    .filter((s) => s && !FORBIDDEN_PROTO_KEYS.has(s));
}

/**
 * 清洗职能记忆列表：仅保留非空文本或白名单字段 { id, text, createdAt, expiresAt, kind, source, status }，防止原型污染与存储型 XSS。
 */
export function sanitizeMemories(list, limit = 40) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list.slice(0, limit)) {
    if (typeof item === "string") {
      const text = item.trim().slice(0, 500);
      if (text) out.push(text);
      continue;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rawText = Object.hasOwn(item, "text") ? item.text : "";
    const text = typeof rawText === "string" ? rawText.trim().slice(0, 500) : "";
    if (!text) continue;

    const clean = { text };
    if (Object.hasOwn(item, "id")) {
      const safeMemId = sanitizeSafeId(item.id);
      if (safeMemId && SAFE_SHORT_TOKEN_RE.test(safeMemId.slice(0, 32))) {
        clean.id = safeMemId.slice(0, 80);
      } else if (safeMemId && !/[<>"'`]/.test(safeMemId)) {
        clean.id = safeMemId.slice(0, 80);
      }
    }
    if (Object.hasOwn(item, "createdAt")) {
      if (typeof item.createdAt === "string" && item.createdAt.trim() && !/[<>"'`]/.test(item.createdAt)) {
        clean.createdAt = item.createdAt.trim().slice(0, 40);
      } else if (typeof item.createdAt === "number" && Number.isFinite(item.createdAt)) {
        clean.createdAt = item.createdAt;
      }
    }
    if (Object.hasOwn(item, "expiresAt")) {
      const expRaw = item.expiresAt === null || item.expiresAt === undefined ? "" : String(item.expiresAt).trim();
      clean.expiresAt = expRaw && DATE_ISO_RE.test(expRaw) ? expRaw : null;
    }
    if (Object.hasOwn(item, "kind") && typeof item.kind === "string" && item.kind.trim()) {
      const kindClean = item.kind.trim().slice(0, 40);
      if (!/[<>"'`]/.test(kindClean)) clean.kind = kindClean;
    }
    if (Object.hasOwn(item, "source") && typeof item.source === "string" && item.source.trim()) {
      const srcClean = item.source.trim().slice(0, 40);
      if (!/[<>"'`]/.test(srcClean)) clean.source = srcClean;
    }
    if (Object.hasOwn(item, "status") && typeof item.status === "string" && item.status.trim()) {
      const stClean = item.status.trim().toLowerCase();
      if (VALID_MEMORY_STATUS.has(stClean)) clean.status = stClean;
    }
    out.push(clean);
  }
  return out;
}

function sanitizeStyleSamples(samples) {
  if (!Array.isArray(samples)) return [];
  return samples
    .slice(0, 12)
    .filter((s) => s && typeof s === "object" && typeof s.content === "string")
    .map((s) => {
      const rawId = Object.hasOwn(s, "id") ? sanitizeSafeId(s.id) : "";
      return {
        id: rawId || `ss-${Date.now()}`,
        title: String(s.title || "文风参考").trim().slice(0, 80),
        content: String(s.content).slice(0, 4000),
      };
    });
}

function sanitizeModules(rawModules, prevModules = {}) {
  if (!rawModules || typeof rawModules !== "object") return prevModules;
  const next = { ...prevModules };
  for (const key of VALID_MODULE_KEYS) {
    const m = rawModules[key];
    if (m && typeof m === "object") {
      next[key] = {
        ...(prevModules[key] || {}),
        ...(typeof m.icon === "string" ? { icon: m.icon.trim().slice(0, 16) } : {}),
        ...(typeof m.name === "string" && m.name.trim() ? { name: m.name.trim().slice(0, 32) } : {}),
      };
    }
  }
  return next;
}

function sanitizeTodayCards(rawCards, prevCards = {}) {
  if (!rawCards || typeof rawCards !== "object") return prevCards;
  const next = { ...prevCards };
  for (const key of VALID_TODAY_CARD_KEYS) {
    if (Object.hasOwn(rawCards, key) && typeof rawCards[key] === "boolean") {
      next[key] = rawCards[key];
    }
  }
  return next;
}

function sanitizeBot(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const id = sanitizeSafeId(Object.hasOwn(raw, "id") ? raw.id : "");
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!id || !name) return null;

  const tier = raw.permissionTier === "intel" ? "intel" : "note";
  const drawerKind = VALID_DRAWER_KINDS.has(raw.drawerKind) ? raw.drawerKind : "none";
  const sliders =
    raw.styleSliders && typeof raw.styleSliders === "object"
      ? {
          concise: Number.isFinite(Number(raw.styleSliders.concise)) ? Number(raw.styleSliders.concise) : 60,
          blunt: Number.isFinite(Number(raw.styleSliders.blunt)) ? Number(raw.styleSliders.blunt) : 55,
        }
      : { concise: 60, blunt: 55 };

  let routine = null;
  if (raw.routine && typeof raw.routine === "object") {
    routine = {
      enabled: Boolean(raw.routine.enabled),
      time: String(raw.routine.time || "22:00").slice(0, 16),
      kind: String(raw.routine.kind || "diary_checkin").slice(0, 32),
      prompt: String(raw.routine.prompt || "").slice(0, 1000),
      label: String(raw.routine.label || "").slice(0, 48),
    };
  }

  return {
    id,
    name: name.slice(0, 48),
    avatarId: String(raw.avatarId || "gal_coder").slice(0, 32),
    avatarDataUrl: null,
    speciesLabel: String(raw.speciesLabel || "").slice(0, 48),
    statusQuote: String(raw.statusQuote || "").slice(0, 200),
    avatarShape: String(raw.avatarShape || "blob").slice(0, 24),
    avatarEmoji: String(raw.avatarEmoji || "").slice(0, 16),
    color: sanitizeColor(raw.color, "#E87D3E"),
    sectionId: typeof raw.sectionId === "string" ? sanitizeSafeId(raw.sectionId) : "",
    drawerKind,
    modelId: String(raw.modelId || "gemini-4-neon-medium").slice(0, 64),
    permissionTier: tier,
    mountedDirs: [],
    kbDirs: [],
    styleSamples: sanitizeStyleSamples(raw.styleSamples),
    shareGlobalProfile: raw.shareGlobalProfile !== false,
    styleSliders: sliders,
    quickCapsules: sanitizeStrArray(raw.quickCapsules, 6),
    tagline: String(raw.tagline || "").slice(0, 160),
    systemPrompt: String(raw.systemPrompt || "").slice(0, 6000),
    memories: sanitizeMemories(raw.memories, 40),
    routine,
    pinned: Boolean(raw.pinned),
    archived: Boolean(raw.archived),
    unreadCount: 0,
    agySessionId: null,
    updatedAt: Number(raw.updatedAt || Date.now()),
    lastPreview: String(raw.lastPreview || "").slice(0, 120),
  };
}

function sanitizeSection(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const id = sanitizeSafeId(Object.hasOwn(raw, "id") ? raw.id : "");
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!id || !name) return null;
  return {
    id,
    name: name.slice(0, 48),
    icon: String(raw.icon || "📁").slice(0, 16),
    collapsed: Boolean(raw.collapsed),
    botIds: sanitizeStrArray(raw.botIds, 64),
  };
}

function sanitizeGroup(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const id = sanitizeSafeId(Object.hasOwn(raw, "id") ? raw.id : "");
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!id || !name) return null;
  return {
    id,
    name: name.slice(0, 64),
    avatarId: String(raw.avatarId || "topic").slice(0, 32),
    avatarShape: String(raw.avatarShape || "sparkle").slice(0, 24),
    color: sanitizeColor(raw.color, "#8b5cf6"),
    mode: raw.mode === "pipeline" ? "pipeline" : raw.mode === "arena" ? "arena" : "discuss",
    pinned: Boolean(raw.pinned),
    unreadCount: 0,
    description: String(raw.description || "").slice(0, 400),
    memberIds: sanitizeStrArray(raw.memberIds, 32),
    pauseAfterBotIds: sanitizeStrArray(raw.pauseAfterBotIds, 32),
    archived: Boolean(raw.archived),
    updatedAt: Number(raw.updatedAt || Date.now()),
    lastPreview: String(raw.lastPreview || "").slice(0, 120),
  };
}

/**
 * 以严格白名单方式将模板包 JSON 合并进当前 store，绝不导入敏感配置或越权目录。
 */
export function applyImportedPack(store, packJson) {
  const parsed = JSON.parse(String(packJson || "{}"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("模板包格式无效：根节点必须是 JSON 对象");
  }

  store.studio ||= {};
  if (parsed.studio && typeof parsed.studio === "object" && !Array.isArray(parsed.studio)) {
    const src = parsed.studio;
    if (typeof src.theme === "string" && VALID_THEMES.has(src.theme)) {
      store.studio.theme = src.theme;
    }
    if (typeof src.accent === "string" && HEX_COLOR_RE.test(src.accent.trim())) {
      store.studio.accent = src.accent.trim();
    }
    if (typeof src.industryPreset === "string" && src.industryPreset.trim()) {
      store.studio.industryPreset = src.industryPreset.trim().slice(0, 48);
    }
    if (src.modules && typeof src.modules === "object") {
      store.studio.modules = sanitizeModules(src.modules, store.studio.modules || {});
    }
    if (src.todayCards && typeof src.todayCards === "object") {
      store.studio.todayCards = sanitizeTodayCards(src.todayCards, store.studio.todayCards || {});
    }
  }

  if (Array.isArray(parsed.sections)) {
    const safeSections = parsed.sections.map(sanitizeSection).filter(Boolean);
    if (safeSections.length) store.sections = safeSections;
  }

  if (Array.isArray(parsed.bots)) {
    const safeBots = parsed.bots.map(sanitizeBot).filter(Boolean);
    if (safeBots.length) store.bots = safeBots;
  }

  if (Array.isArray(parsed.groups)) {
    const safeGroups = parsed.groups.map(sanitizeGroup).filter(Boolean);
    if (safeGroups.length) store.groups = safeGroups;
  }

  return store;
}
