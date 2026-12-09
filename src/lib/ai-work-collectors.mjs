import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { foldJsonlText } from "../thread-store.mjs";
import { VALID_MODEL_ID_RE } from "../presets.mjs";
import { createLogger, getWorkspaceDir } from "./log.mjs";
import { getConfiguredTimezone, getLocalDate, getLocalNow, isStrictCalendarDate } from "./time.mjs";

const log = createLogger("ai-work-collectors");

export const DEFAULT_AI_WORK_SOURCES = {
  antigravity: true,
  geminibot: true,
  codex: true,
  claudeCode: true,
  cursor: true,
};

export const DEFAULT_AI_WORK_REVIEW_CONFIG = {
  enabled: true,
  autoNightly: true,
  scheduleTime: "22:30",
  autoPushFeishu: true,
  modelId: "claude-opus-5-5-high",
  snapshotRetentionDays: 90,
  sources: { ...DEFAULT_AI_WORK_SOURCES },
  lastAutoRunDate: "",
  lastAutoStatus: "",
  lastAutoError: "",
};

const MAX_PROMPTS_PER_SESSION = 20;
const MAX_PROMPT_CHARS = 360;
const MAX_OUTCOME_CHARS = 360;
const MAX_SESSIONS_PER_SNAPSHOT = 40;

/**
 * 校验并规范化 aiWorkReview 配置字段（保留合法时间、保留天数、数据源开关与模型 ID）。
 */
export function normalizeAiWorkReviewConfig(raw = {}, prev = DEFAULT_AI_WORK_REVIEW_CONFIG) {
  const base = {
    ...DEFAULT_AI_WORK_REVIEW_CONFIG,
    ...(prev && typeof prev === "object" ? prev : {}),
    sources: {
      ...DEFAULT_AI_WORK_SOURCES,
      ...(prev?.sources && typeof prev.sources === "object" ? prev.sources : {}),
    },
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;

  const out = {
    ...base,
    sources: { ...base.sources },
  };
  if (Object.hasOwn(raw, "enabled")) out.enabled = Boolean(raw.enabled);
  if (Object.hasOwn(raw, "autoNightly")) out.autoNightly = Boolean(raw.autoNightly);
  if (Object.hasOwn(raw, "autoPushFeishu")) out.autoPushFeishu = Boolean(raw.autoPushFeishu);

  if (Object.hasOwn(raw, "scheduleTime")) {
    const t = String(raw.scheduleTime ?? "").trim();
    if (/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) {
      out.scheduleTime = t;
    }
  }

  if (Object.hasOwn(raw, "modelId")) {
    const m = String(raw.modelId ?? "").trim();
    if (m && VALID_MODEL_ID_RE.test(m)) {
      out.modelId = m;
    }
  }

  if (Object.hasOwn(raw, "snapshotRetentionDays")) {
    const n = Number(raw.snapshotRetentionDays);
    if (Number.isFinite(n)) {
      out.snapshotRetentionDays = Math.min(365, Math.max(7, Math.round(n)));
    }
  }

  if (raw.sources && typeof raw.sources === "object" && !Array.isArray(raw.sources)) {
    for (const k of Object.keys(DEFAULT_AI_WORK_SOURCES)) {
      if (Object.hasOwn(raw.sources, k)) {
        out.sources[k] = Boolean(raw.sources[k]);
      }
    }
  }

  for (const k of ["lastAutoRunDate", "lastAutoStatus", "lastAutoError"]) {
    if (Object.hasOwn(raw, k)) {
      out[k] = String(raw[k] ?? "").slice(0, 240);
    }
  }

  return out;
}

/**
 * 对采集到的日志文本执行常见 API Key、Token、私钥与连接密码脱敏。
 */
export function redactSensitiveText(input) {
  let text = String(input ?? "");
  if (!text) return "";

  const patterns = [
    [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]"],
    [/\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]"],
    [/\bAIza[0-9A-Za-z_-]{20,}\b/g, "[REDACTED]"],
    [/\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}\b/g, "[REDACTED]"],
    [/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, "[REDACTED]"],
    [/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]"],
    [/\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, "Bearer [REDACTED]"],
    [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/g, "[REDACTED_JWT]"],
    [/(https?:\/\/)([^:\s/@]+):([^@\s/]+)@/gi, "$1$2:[REDACTED]@"],
    [
      /\b(password|passwd|secret|app_?secret|api_?key|access_?token|refresh_?token|private_?key)\s*[:=]\s*(?:"[^"\n]{4,}"|'[^'\n]{4,}'|[^\s,;'"`]{6,})/gi,
      "$1=[REDACTED]",
    ],
  ];

  for (const [re, replacement] of patterns) {
    text = text.replace(re, replacement);
  }
  return text;
}

/**
 * 剥离 Antigravity / Codex / Claude Code 的系统包裹标签，只保留真实人类表达文本。
 */
export function stripToolWrappers(rawText) {
  let s = String(rawText ?? "");
  if (!s.trim()) return "";

  const userReqMatches = [...s.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi)];
  if (userReqMatches.length) {
    s = userReqMatches.map((m) => m[1] || "").join("\n");
  }

  s = s
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?(?:<\/ADDITIONAL_METADATA>|$)/gi, " ")
    .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?(?:<\/USER_SETTINGS_CHANGE>|$)/gi, " ")
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?(?:<\/CONTEXT_SUMMARY>|$)/gi, " ")
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?(?:<\/SYSTEM_MESSAGE>|$)/gi, " ")
    .replace(/^#\s*AGENTS\.md instructions[\s\S]*?(?:<\/INSTRUCTIONS>|$)/gim, " ")
    .replace(/<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gi, " ")
    .replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, " ")
    .replace(/<permissions(?:\s+instructions)?[^>]*>[\s\S]*?<\/permissions(?:\s+instructions)?>/gi, " ")
    .replace(/<collaboration_mode>[\s\S]*?<\/collaboration_mode>/gi, " ")
    .replace(/<turn_aborted>[\s\S]*?<\/turn_aborted>/gi, " ")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, " ")
    .replace(/<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi, " ")
    .replace(/\uFEFF/g, "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (/^#\s*AGENTS\.md\b/i.test(s)) return "";
  return s;
}

function cleanAndTruncateText(raw, maxChars = MAX_PROMPT_CHARS) {
  const stripped = stripToolWrappers(raw);
  if (!stripped) return "";
  const redacted = redactSensitiveText(stripped).replace(/\s+/g, " ").trim();
  if (!redacted) return "";
  return redacted.length > maxChars ? `${redacted.slice(0, maxChars - 1)}…` : redacted;
}

function resolveTargetDate(date, timezone) {
  const tz = timezone || getConfiguredTimezone();
  const cand = String(date || "").trim();
  return isStrictCalendarDate(cand) ? cand : getLocalDate(Date.now(), tz);
}

const MAX_MINUTE_CACHE_ENTRIES = 4096;
const MAX_PARSED_FILE_CACHE_ENTRIES = 512;
const HOST_WALK_CACHE_TTL_MS = 3000;
const minuteLocalCache = new Map();
const parsedFileBucketsCache = new Map();
const hostWalkCache = new Map();

/**
 * 清空采集器内存级时间分桶与文件解析缓存（供测试或强制全量重扫调用）。
 */
export function clearAiWorkCollectorCache() {
  minuteLocalCache.clear();
  parsedFileBucketsCache.clear();
  hostWalkCache.clear();
}

function cloneCachedSession(s, overrides = null) {
  return overrides ? { ...s, ...overrides } : { ...s };
}

function putParsedFileCache(key, entry) {
  if (parsedFileBucketsCache.has(key)) {
    parsedFileBucketsCache.delete(key);
  } else if (parsedFileBucketsCache.size >= MAX_PARSED_FILE_CACHE_ENTRIES) {
    const oldestKey = parsedFileBucketsCache.keys().next().value;
    if (oldestKey !== undefined) parsedFileBucketsCache.delete(oldestKey);
  }
  parsedFileBucketsCache.set(key, entry);
}

function forEachBufferLine(buf, cb) {
  const len = buf.length;
  let start = len >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
  while (start < len) {
    let end = buf.indexOf(0x0a, start);
    if (end === -1) end = len;
    let lineEnd = end;
    if (lineEnd > start && buf[lineEnd - 1] === 0x0d) lineEnd -= 1;
    if (lineEnd > start) {
      cb(buf.subarray(start, lineEnd));
    }
    start = end + 1;
  }
}

async function mapWithConcurrency(items, concurrency, worker) {
  const n = items.length;
  if (!n) return [];
  const results = new Array(n);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, n) }, async () => {
    while (cursor < n) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  });
  await Promise.all(runners);
  return results;
}

const AGY_MARKER_USER = Buffer.from('"USER_INPUT"');
const AGY_MARKER_PLANNER = Buffer.from('"PLANNER_RESPONSE"');
const AGY_MARKER_ERR1 = Buffer.from('"status":"ERROR"');
const AGY_MARKER_ERR2 = Buffer.from('"status": "ERROR"');

function forEachLine(raw, cb) {
  const len = raw.length;
  let start = 0;
  while (start < len) {
    let end = raw.indexOf("\n", start);
    if (end === -1) end = len;
    let lineEnd = end;
    if (lineEnd > start && raw.charCodeAt(lineEnd - 1) === 13) lineEnd -= 1;
    if (lineEnd > start) {
      cb(raw.slice(start, lineEnd));
    }
    start = end + 1;
  }
}

function parseTimestampMs(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    // 兼容秒级时间戳
    return raw < 1e11 ? raw * 1000 : raw;
  }
  const s = typeof raw === "string" ? raw.trim() : String(raw).trim();
  if (!s) return null;
  const firstCode = s.charCodeAt(0);
  if (firstCode >= 48 && firstCode <= 57 && s.length >= 10 && s.length <= 13 && /^\d{10,13}$/.test(s)) {
    const n = Number(s);
    return n < 1e11 ? n * 1000 : n;
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : null;
}

function extractDateAndHhmm(tsInput, timezone) {
  const ms = parseTimestampMs(tsInput);
  if (!ms) return null;
  const tz = timezone || getConfiguredTimezone();
  const minuteBucket = Math.floor(ms / 60_000);
  const cacheKey = `${tz}:${minuteBucket}`;
  let cached = minuteLocalCache.get(cacheKey);
  if (!cached) {
    const local = getLocalNow(ms, tz);
    cached = { date: local.date, hhmm: local.hhmm };
    if (minuteLocalCache.size >= MAX_MINUTE_CACHE_ENTRIES) {
      minuteLocalCache.clear();
    }
    minuteLocalCache.set(cacheKey, cached);
  }
  return {
    ms,
    date: cached.date,
    hhmm: cached.hhmm,
  };
}

function computeMtimeCutoffMs(dateStr) {
  const baseMs = Date.parse(`${dateStr}T00:00:00Z`);
  if (!Number.isFinite(baseMs)) return 0;
  // 预留 +/-48 小时覆盖全球时区与跨午夜写盘偏差
  return baseMs - 2 * 86_400_000;
}

async function walkJsonlFiles(
  rootDir,
  { minMtimeMs = 0, namePredicate = (n) => n.endsWith(".jsonl"), useHostCache = false } = {}
) {
  if (!rootDir) return [];
  const now = Date.now();
  if (useHostCache) {
    const cached = hostWalkCache.get(rootDir);
    if (cached && now - cached.at < HOST_WALK_CACHE_TTL_MS) {
      return minMtimeMs > 0 ? cached.allFiles.filter((x) => x.st.mtimeMs >= minMtimeMs) : [...cached.allFiles];
    }
  }
  if (!fsSync.existsSync(rootDir)) return [];

  const allFiles = [];
  const visit = async (dir) => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (!ent.name || ent.name.startsWith(".")) continue;
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await visit(full);
      } else if (ent.isFile() && namePredicate(ent.name)) {
        const st = await fs.stat(full).catch(() => null);
        if (!st) continue;
        if (!useHostCache && minMtimeMs > 0 && st.mtimeMs < minMtimeMs) continue;
        allFiles.push({ filePath: full, st });
      }
    }
  };

  await visit(rootDir);
  if (useHostCache) {
    hostWalkCache.set(rootDir, { at: now, allFiles });
    return minMtimeMs > 0 ? allFiles.filter((x) => x.st.mtimeMs >= minMtimeMs) : allFiles;
  }
  return allFiles;
}

function extractContentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "text" || item.type === "input_text" || item.type === "output_text") {
      if (typeof item.text === "string" && item.text.trim()) parts.push(item.text);
    }
  }
  return parts.join("\n");
}

function updateSpan(span, hhmm) {
  if (!hhmm) return;
  if (!span.start || hhmm < span.start) span.start = hhmm;
  if (!span.end || hhmm > span.end) span.end = hhmm;
}

function compactPromptsList(prompts, maxCount = MAX_PROMPTS_PER_SESSION) {
  if (prompts.length <= maxCount) return prompts;
  const head = Math.ceil(maxCount * 0.6);
  const tail = maxCount - head;
  return [...prompts.slice(0, head), ...prompts.slice(-tail)];
}

async function parseAntigravityFileBuckets(logPath, sessionName, st, timezone) {
  const cacheKey = `agy:${logPath}`;
  const hit = parsedFileBucketsCache.get(cacheKey);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.timezone === timezone) {
    return hit.byDate;
  }

  const buf = await fs.readFile(logPath).catch(() => null);
  const byDate = new Map();
  if (!buf || buf.length === 0) {
    putParsedFileCache(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, timezone, byDate });
    return byDate;
  }

  const buckets = new Map();
  const getBucket = (d) => {
    let b = buckets.get(d);
    if (!b) {
      b = {
        userTurns: 0,
        planTurns: 0,
        toolCalls: 0,
        subagents: 0,
        errors: 0,
        models: {},
        tokens: { in: 0, cache: 0, out: 0 },
        prompts: [],
        span: { start: "", end: "" },
        lastOutcome: "",
      };
      buckets.set(d, b);
    }
    return b;
  };

  forEachBufferLine(buf, (lineBuf) => {
    if (
      !lineBuf.includes(AGY_MARKER_USER) &&
      !lineBuf.includes(AGY_MARKER_PLANNER) &&
      !lineBuf.includes(AGY_MARKER_ERR1) &&
      !lineBuf.includes(AGY_MARKER_ERR2)
    ) {
      return;
    }
    let entry;
    try {
      entry = JSON.parse(lineBuf.toString("utf8"));
    } catch {
      return;
    }
    const tsInfo = extractDateAndHhmm(entry?.created_at || entry?.timestamp, timezone);
    if (!tsInfo) return;
    const b = getBucket(tsInfo.date);
    updateSpan(b.span, tsInfo.hhmm);

    if (entry.status === "ERROR") {
      b.errors += 1;
    }

    if (entry.source === "USER_EXPLICIT" && entry.type === "USER_INPUT") {
      const rawClean = stripToolWrappers(entry.content);
      if (!rawClean) return;
      b.userTurns += 1;
      b.prompts.push({
        time: tsInfo.hhmm,
        text: cleanAndTruncateText(rawClean, MAX_PROMPT_CHARS),
        len: rawClean.length,
      });
      return;
    }

    if (entry.type === "PLANNER_RESPONSE") {
      b.planTurns += 1;
      const m = String(entry.model || "").trim();
      if (m) b.models[m] = Number(b.models[m] || 0) + 1;
      const tcs = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      b.toolCalls += tcs.length;
      for (const tc of tcs) {
        if (tc?.name === "invoke_subagent") b.subagents += 1;
      }
      b.tokens.in += Number(entry.input_tokens || 0);
      b.tokens.cache += Number(entry.cache_read_tokens || 0);
      b.tokens.out += Number(entry.output_tokens || 0);

      if (typeof entry.content === "string" && entry.content.trim()) {
        const outText = cleanAndTruncateText(entry.content, MAX_OUTCOME_CHARS);
        if (outText) b.lastOutcome = outText;
      }
    }
  });

  for (const [d, b] of buckets.entries()) {
    if (b.userTurns === 0 || b.prompts.length === 0) continue;
    byDate.set(d, {
      tool: "Antigravity",
      sessionId: sessionName,
      shortId: sessionName.slice(0, 8),
      userTurns: b.userTurns,
      planTurns: b.planTurns,
      toolCalls: b.toolCalls,
      subagents: b.subagents,
      errors: b.errors,
      models: b.models,
      tokens: b.tokens,
      spanStart: b.span.start,
      spanEnd: b.span.end,
      prompts: compactPromptsList(b.prompts),
      lastOutcome: b.lastOutcome,
    });
  }

  putParsedFileCache(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, timezone, byDate });
  return byDate;
}

async function collectAntigravityByDates({
  dates,
  timezone = getConfiguredTimezone(),
  rootDir = null,
  env = process.env,
} = {}) {
  const out = new Map(dates.map((d) => [d, []]));
  if (!dates.length) return out;
  const envRoot = String(env?.GEMINIBOT_AGY_BRAIN_DIR || "").trim();
  if (env?.GEMINIBOT_DISABLE_HOST_LOG_SCAN === "1" && !rootDir && !envRoot) {
    return out;
  }
  const useHostCache = !rootDir && !envRoot;
  const brainDir = rootDir || envRoot || path.join(os.homedir(), ".gemini", "antigravity", "brain");
  const earliestDate = [...dates].sort()[0];
  const minMtimeMs = computeMtimeCutoffMs(earliestDate);

  let agyLogs = null;
  const walkKey = `agy-root:${brainDir}`;
  const now = Date.now();
  if (useHostCache) {
    const cached = hostWalkCache.get(walkKey);
    if (cached && now - cached.at < HOST_WALK_CACHE_TTL_MS) {
      agyLogs = cached.allFiles;
    }
  }
  if (!agyLogs) {
    if (!fsSync.existsSync(brainDir)) return out;
    const dirs = await fs.readdir(brainDir, { withFileTypes: true }).catch(() => []);
    const stats = await Promise.all(
      dirs.map(async (ent) => {
        if (!ent.isDirectory() || ent.name.startsWith(".")) return null;
        const logPath = path.join(brainDir, ent.name, ".system_generated", "logs", "transcript.jsonl");
        const st = await fs.stat(logPath).catch(() => null);
        return st ? { sessionName: ent.name, logPath, st } : null;
      })
    );
    agyLogs = stats.filter(Boolean);
    if (useHostCache) {
      hostWalkCache.set(walkKey, { at: now, allFiles: agyLogs });
    }
  }

  const eligibleLogs = agyLogs.filter(({ st }) => !(minMtimeMs > 0 && st.mtimeMs < minMtimeMs));
  const parsedMaps = await mapWithConcurrency(eligibleLogs, 8, ({ sessionName, logPath, st }) =>
    parseAntigravityFileBuckets(logPath, sessionName, st, timezone)
  );
  for (const byDate of parsedMaps) {
    for (const d of dates) {
      const s = byDate.get(d);
      if (s) out.get(d).push(cloneCachedSession(s));
    }
  }

  for (const list of out.values()) {
    list.sort((a, b) => (a.spanStart || "").localeCompare(b.spanStart || "") || a.sessionId.localeCompare(b.sessionId));
  }
  return out;
}

/**
 * 采集本机 Antigravity 对话日志（~/.gemini/antigravity/brain/<id>/.system_generated/logs/transcript.jsonl）。
 */
export async function collectAntigravitySessions({
  date,
  timezone = getConfiguredTimezone(),
  rootDir = null,
  env = process.env,
} = {}) {
  const targetDate = resolveTargetDate(date, timezone);
  const byDate = await collectAntigravityByDates({ dates: [targetDate], timezone, rootDir, env });
  return byDate.get(targetDate) || [];
}

async function parseCodexFileBuckets(filePath, st, timezone) {
  const cacheKey = `codex:${filePath}`;
  const hit = parsedFileBucketsCache.get(cacheKey);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.timezone === timezone) {
    return hit.byDate;
  }

  const raw = await fs.readFile(filePath, "utf-8").catch(() => "");
  const byDate = new Map();
  if (!raw.trim()) {
    putParsedFileCache(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, timezone, byDate });
    return byDate;
  }

  let metaId = "";
  let lastModel = "";
  const buckets = new Map();
  const getBucket = (d) => {
    let b = buckets.get(d);
    if (!b) {
      b = {
        userTurns: 0,
        planTurns: 0,
        toolCalls: 0,
        errors: 0,
        models: {},
        prompts: [],
        span: { start: "", end: "" },
        lastOutcome: "",
        lastPromptNorm: "",
        lastPromptMs: 0,
      };
      buckets.set(d, b);
    }
    return b;
  };

  forEachLine(raw, (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (
      !trimmed.includes('"session_meta"') &&
      !trimmed.includes('"turn_context"') &&
      !trimmed.includes('"user"') &&
      !trimmed.includes('"assistant"') &&
      !trimmed.includes('"user_message"') &&
      !trimmed.includes('"agent_message"') &&
      !trimmed.includes('"function_call"') &&
      !trimmed.includes('"custom_tool_call"') &&
      !trimmed.includes('"local_shell_call"') &&
      !trimmed.includes('"error"') &&
      !trimmed.includes('"turn_aborted"')
    ) {
      return;
    }
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (entry.type === "session_meta" && entry.payload?.id) {
      metaId = String(entry.payload.id);
    }
    if (entry.type === "turn_context" && entry.payload?.model) {
      lastModel = String(entry.payload.model).trim();
    }

    const tsInfo = extractDateAndHhmm(entry.timestamp || entry.created_at, timezone);
    if (!tsInfo) return;
    const b = getBucket(tsInfo.date);
    updateSpan(b.span, tsInfo.hhmm);

    const p = entry.payload || {};
    const isRespUser =
      entry.type === "response_item" &&
      p.role === "user" &&
      (!p.type || p.type === "message");
    const isEvtUser = entry.type === "event_msg" && p.type === "user_message";

    if (isRespUser || isEvtUser) {
      const rawText = isRespUser ? extractContentText(p.content) : String(p.message || p.text || "");
      const stripped = stripToolWrappers(rawText);
      if (!stripped) return;
      const clean = cleanAndTruncateText(stripped, MAX_PROMPT_CHARS);
      if (!clean) return;
      const normKey = clean.toLowerCase();
      // Codex 同轮经常同时记录 response_item 和 event_msg，5 秒内同文去重
      if (normKey === b.lastPromptNorm && Math.abs(tsInfo.ms - b.lastPromptMs) <= 5000) {
        return;
      }
      b.lastPromptNorm = normKey;
      b.lastPromptMs = tsInfo.ms;
      b.userTurns += 1;
      b.prompts.push({ time: tsInfo.hhmm, text: clean, len: stripped.length });
      return;
    }

    if (
      (entry.type === "response_item" && p.role === "assistant") ||
      (entry.type === "event_msg" && p.type === "agent_message")
    ) {
      b.planTurns += 1;
      if (lastModel) b.models[lastModel] = Number(b.models[lastModel] || 0) + 1;
      const text =
        entry.type === "response_item"
          ? extractContentText(p.content)
          : String(p.message || p.text || "");
      const cleanOut = cleanAndTruncateText(text, MAX_OUTCOME_CHARS);
      if (cleanOut) b.lastOutcome = cleanOut;
      return;
    }

    if (
      entry.type === "response_item" &&
      ["function_call", "custom_tool_call", "local_shell_call"].includes(p.type)
    ) {
      b.toolCalls += 1;
      return;
    }

    if (
      (entry.type === "event_msg" && ["error", "turn_aborted"].includes(p.type)) ||
      p.status === "error"
    ) {
      b.errors += 1;
    }
  });

  const baseId = metaId || path.basename(filePath, ".jsonl");
  for (const [d, b] of buckets.entries()) {
    if (b.userTurns === 0 || b.prompts.length === 0) continue;
    byDate.set(d, {
      tool: "Codex",
      sessionId: baseId,
      shortId: baseId.slice(0, 12),
      userTurns: b.userTurns,
      planTurns: b.planTurns,
      toolCalls: b.toolCalls,
      subagents: 0,
      errors: b.errors,
      models: b.models,
      tokens: { in: 0, cache: 0, out: 0 },
      spanStart: b.span.start,
      spanEnd: b.span.end,
      prompts: compactPromptsList(b.prompts),
      lastOutcome: b.lastOutcome,
    });
  }

  putParsedFileCache(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, timezone, byDate });
  return byDate;
}

async function collectCodexByDates({
  dates,
  timezone = getConfiguredTimezone(),
  rootDir = null,
  env = process.env,
} = {}) {
  const out = new Map(dates.map((d) => [d, []]));
  if (!dates.length) return out;
  const envRoot = String(env?.GEMINIBOT_CODEX_SESSIONS_DIR || "").trim();
  if (env?.GEMINIBOT_DISABLE_HOST_LOG_SCAN === "1" && !rootDir && !envRoot) {
    return out;
  }
  const sessionsDir = rootDir || envRoot || path.join(os.homedir(), ".codex", "sessions");
  const earliestDate = [...dates].sort()[0];
  const files = await walkJsonlFiles(sessionsDir, {
    minMtimeMs: computeMtimeCutoffMs(earliestDate),
    namePredicate: (n) => n.endsWith(".jsonl"),
    useHostCache: !rootDir && !envRoot,
  });

  const parsedMaps = await mapWithConcurrency(files, 8, ({ filePath, st }) =>
    parseCodexFileBuckets(filePath, st, timezone)
  );
  for (const byDate of parsedMaps) {
    for (const d of dates) {
      const s = byDate.get(d);
      if (s) out.get(d).push(cloneCachedSession(s));
    }
  }

  for (const list of out.values()) {
    list.sort((a, b) => (a.spanStart || "").localeCompare(b.spanStart || "") || a.sessionId.localeCompare(b.sessionId));
  }
  return out;
}

/**
 * 采集本机 Codex CLI 会话日志（~/.codex/sessions/<date>/rollout-*.jsonl），兼容 response_item 与 event_msg 格式。
 */
export async function collectCodexSessions({
  date,
  timezone = getConfiguredTimezone(),
  rootDir = null,
  env = process.env,
} = {}) {
  const targetDate = resolveTargetDate(date, timezone);
  const byDate = await collectCodexByDates({ dates: [targetDate], timezone, rootDir, env });
  return byDate.get(targetDate) || [];
}

async function parseClaudeCodeFileBuckets(filePath, st, timezone) {
  const cacheKey = `claude:${filePath}`;
  const hit = parsedFileBucketsCache.get(cacheKey);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.timezone === timezone) {
    return hit.byDate;
  }

  const raw = await fs.readFile(filePath, "utf-8").catch(() => "");
  const byDate = new Map();
  if (!raw.trim()) {
    putParsedFileCache(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, timezone, byDate });
    return byDate;
  }

  let sessionId = path.basename(filePath, ".jsonl");
  let sawSessionId = false;
  const buckets = new Map();
  const getBucket = (d) => {
    let b = buckets.get(d);
    if (!b) {
      b = {
        userTurns: 0,
        planTurns: 0,
        toolCalls: 0,
        errors: 0,
        models: {},
        tokens: { in: 0, cache: 0, out: 0 },
        prompts: [],
        span: { start: "", end: "" },
        lastOutcome: "",
      };
      buckets.set(d, b);
    }
    return b;
  };

  forEachLine(raw, (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (
      sawSessionId &&
      (trimmed.includes('"type":"progress"') ||
        trimmed.includes('"type": "progress"') ||
        trimmed.includes('"type":"file-history-snapshot"') ||
        trimmed.includes('"type": "file-history-snapshot"'))
    ) {
      return;
    }
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (entry.sessionId) {
      sessionId = String(entry.sessionId);
      sawSessionId = true;
    }
    const tsInfo = extractDateAndHhmm(entry.timestamp || entry.createdAt, timezone);
    if (!tsInfo) return;
    const b = getBucket(tsInfo.date);
    updateSpan(b.span, tsInfo.hhmm);

    if (entry.isApiErrorMessage === true) {
      b.errors += 1;
    }

    if (entry.type === "user") {
      const content = entry.message?.content;
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block?.type === "tool_result" && block?.is_error === true) {
            b.errors += 1;
          }
        }
      }
      if (entry.isMeta === true || entry.isSidechain === true) return;

      let rawText = "";
      if (typeof content === "string") {
        rawText = content;
      } else if (Array.isArray(content)) {
        const textBlocks = content
          .filter((blk) => blk && blk.type === "text" && typeof blk.text === "string")
          .map((blk) => blk.text);
        rawText = textBlocks.join("\n");
      }
      const stripped = stripToolWrappers(rawText);
      if (!stripped) return;
      const clean = cleanAndTruncateText(stripped, MAX_PROMPT_CHARS);
      if (!clean) return;
      b.userTurns += 1;
      b.prompts.push({ time: tsInfo.hhmm, text: clean, len: stripped.length });
      return;
    }

    if (entry.type === "assistant" && entry.message) {
      b.planTurns += 1;
      const msg = entry.message;
      const m = String(msg.model || entry.requestedModel || "").trim();
      if (m) b.models[m] = Number(b.models[m] || 0) + 1;
      if (msg.usage) {
        b.tokens.in += Number(msg.usage.input_tokens || 0);
        b.tokens.cache += Number(msg.usage.cache_read_input_tokens || 0);
        b.tokens.out += Number(msg.usage.output_tokens || 0);
      }
      if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block?.type === "tool_use") b.toolCalls += 1;
        }
        const textPart = msg.content
          .filter((blk) => blk?.type === "text" && typeof blk.text === "string")
          .map((blk) => blk.text)
          .join("\n");
        const cleanOut = cleanAndTruncateText(textPart, MAX_OUTCOME_CHARS);
        if (cleanOut) b.lastOutcome = cleanOut;
      } else if (typeof msg.content === "string") {
        const cleanOut = cleanAndTruncateText(msg.content, MAX_OUTCOME_CHARS);
        if (cleanOut) b.lastOutcome = cleanOut;
      }
    }
  });

  for (const [d, b] of buckets.entries()) {
    if (b.userTurns === 0 || b.prompts.length === 0) continue;
    byDate.set(d, {
      tool: "Claude Code",
      sessionId,
      shortId: sessionId.slice(0, 8),
      userTurns: b.userTurns,
      planTurns: b.planTurns,
      toolCalls: b.toolCalls,
      subagents: 0,
      errors: b.errors,
      models: b.models,
      tokens: b.tokens,
      spanStart: b.span.start,
      spanEnd: b.span.end,
      prompts: compactPromptsList(b.prompts),
      lastOutcome: b.lastOutcome,
    });
  }

  putParsedFileCache(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, timezone, byDate });
  return byDate;
}

async function collectClaudeCodeByDates({
  dates,
  timezone = getConfiguredTimezone(),
  rootDir = null,
  env = process.env,
} = {}) {
  const out = new Map(dates.map((d) => [d, []]));
  if (!dates.length) return out;
  const envRoot = String(env?.GEMINIBOT_CLAUDE_PROJECTS_DIR || "").trim();
  if (env?.GEMINIBOT_DISABLE_HOST_LOG_SCAN === "1" && !rootDir && !envRoot) {
    return out;
  }
  const projectsDir = rootDir || envRoot || path.join(os.homedir(), ".claude", "projects");
  const earliestDate = [...dates].sort()[0];
  const files = await walkJsonlFiles(projectsDir, {
    minMtimeMs: computeMtimeCutoffMs(earliestDate),
    namePredicate: (n) => n.endsWith(".jsonl"),
    useHostCache: !rootDir && !envRoot,
  });

  const parsedMaps = await mapWithConcurrency(files, 8, ({ filePath, st }) =>
    parseClaudeCodeFileBuckets(filePath, st, timezone)
  );
  for (const byDate of parsedMaps) {
    for (const d of dates) {
      const s = byDate.get(d);
      if (s) out.get(d).push(cloneCachedSession(s));
    }
  }

  for (const list of out.values()) {
    list.sort((a, b) => (a.spanStart || "").localeCompare(b.spanStart || "") || a.sessionId.localeCompare(b.sessionId));
  }
  return out;
}

/**
 * 采集本机 Claude Code 会话日志（~/.claude/projects/<project>/*.jsonl）。
 */
export async function collectClaudeCodeSessions({
  date,
  timezone = getConfiguredTimezone(),
  rootDir = null,
  env = process.env,
} = {}) {
  const targetDate = resolveTargetDate(date, timezone);
  const byDate = await collectClaudeCodeByDates({ dates: [targetDate], timezone, rootDir, env });
  return byDate.get(targetDate) || [];
}

/**
 * 基于 os.homedir() 跨平台解析 Cursor globalStorage 默认路径。
 */
export function resolveCursorGlobalStorageDir({ platform = process.platform, env = process.env } = {}) {
  const envDir = String(env?.GEMINIBOT_CURSOR_STORAGE_DIR || "").trim();
  if (envDir) return path.resolve(envDir);
  if (platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "Cursor", "User", "globalStorage");
  }
  if (platform === "win32") {
    const appData = String(env?.APPDATA || "").trim() || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "Cursor", "User", "globalStorage");
  }
  return path.join(os.homedir(), ".config", "Cursor", "User", "globalStorage");
}

async function collectCursorByDates({
  dates,
  timezone = getConfiguredTimezone(),
  storageDir = null,
  platform = process.platform,
  env = process.env,
} = {}) {
  const out = new Map(dates.map((d) => [d, []]));
  if (!dates.length) return { byDate: out, note: "" };
  const envDir = String(env?.GEMINIBOT_CURSOR_STORAGE_DIR || "").trim();
  if (env?.GEMINIBOT_DISABLE_HOST_LOG_SCAN === "1" && !storageDir && !envDir) {
    return { byDate: out, note: "disabled_by_env" };
  }

  const dir = storageDir || resolveCursorGlobalStorageDir({ platform, env });
  const dbPath = path.join(dir, "state.vscdb");
  const dbSt = await fs.stat(dbPath).catch(() => null);
  if (!dbSt) {
    return { byDate: out, note: "cursor_db_not_found" };
  }
  const walSt = await fs.stat(`${dbPath}-wal`).catch(() => null);
  const walMtimeMs = walSt?.mtimeMs || 0;
  const walSize = walSt?.size || 0;

  const earliestDate = [...dates].sort()[0];
  const minMs = computeMtimeCutoffMs(earliestDate);
  const cacheKey = `cursor:${dbPath}`;
  const hit = parsedFileBucketsCache.get(cacheKey);
  if (
    hit &&
    hit.mtimeMs === dbSt.mtimeMs &&
    hit.size === dbSt.size &&
    hit.walMtimeMs === walMtimeMs &&
    hit.walSize === walSize &&
    hit.timezone === timezone &&
    minMs >= hit.minCutoffMs
  ) {
    for (const d of dates) {
      const list = hit.byDate.get(d);
      if (list) out.set(d, list.map((s) => cloneCachedSession(s)));
    }
    return { byDate: out, note: hit.note || "" };
  }

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name || ""))
    );
    if (!tables.has("cursorDiskKV")) {
      putParsedFileCache(cacheKey, {
        mtimeMs: dbSt.mtimeMs,
        size: dbSt.size,
        walMtimeMs,
        walSize,
        timezone,
        minCutoffMs: 0,
        byDate: new Map(),
        note: "cursor_schema_unsupported",
      });
      return { byDate: out, note: "cursor_schema_unsupported" };
    }

    let composerIds = [];
    if (tables.has("composerHeaders")) {
      const hdrRows = db
        .prepare(
          "SELECT composerId, isSubagent, createdAt, lastUpdatedAt, recency FROM composerHeaders WHERE COALESCE(isSubagent, 0) = 0 ORDER BY COALESCE(lastUpdatedAt, recency, createdAt, 0) DESC LIMIT 80"
        )
        .all();
      for (const r of hdrRows) {
        const latestMs = Math.max(Number(r.lastUpdatedAt || 0), Number(r.recency || 0), Number(r.createdAt || 0));
        if (latestMs > 0 && latestMs < minMs) continue;
        if (r.composerId) composerIds.push(String(r.composerId));
      }
    } else {
      const kvRows = db
        .prepare("SELECT key FROM cursorDiskKV WHERE key LIKE 'composerData:%' LIMIT 80")
        .all();
      composerIds = kvRows.map((r) => String(r.key || "").replace(/^composerData:/, "")).filter(Boolean);
    }

    const allByDate = new Map();
    const bubbleStmt = db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE ?");

    for (const cid of composerIds) {
      const rows = bubbleStmt.all(`bubbleId:${cid}:%`);
      if (!rows.length) continue;

      const parsedBubbles = [];
      for (const row of rows) {
        try {
          const obj = JSON.parse(String(row.value || "{}"));
          parsedBubbles.push(obj);
        } catch {}
      }
      parsedBubbles.sort((a, b) => (parseTimestampMs(a.createdAt) || 0) - (parseTimestampMs(b.createdAt) || 0));

      const buckets = new Map();
      const getBucket = (d) => {
        let bk = buckets.get(d);
        if (!bk) {
          bk = {
            userTurns: 0,
            planTurns: 0,
            toolCalls: 0,
            models: {},
            prompts: [],
            span: { start: "", end: "" },
            lastOutcome: "",
          };
          buckets.set(d, bk);
        }
        return bk;
      };

      for (const b of parsedBubbles) {
        const tsInfo = extractDateAndHhmm(b.createdAt || b.startedAtMs || b.completedAtMs, timezone);
        if (!tsInfo) continue;
        const bk = getBucket(tsInfo.date);
        updateSpan(bk.span, tsInfo.hhmm);

        if (b.type === 1) {
          const clean = cleanAndTruncateText(b.text || "", MAX_PROMPT_CHARS);
          if (!clean) continue;
          bk.userTurns += 1;
          bk.prompts.push({ time: tsInfo.hhmm, text: clean, len: String(b.text || "").length });
        } else if (b.type === 2) {
          bk.planTurns += 1;
          if (Array.isArray(b.toolResults)) bk.toolCalls += b.toolResults.length;
          const m = String(b.modelInfo?.modelName || b.modelInfo?.model || "").trim();
          if (m) bk.models[m] = Number(bk.models[m] || 0) + 1;
          const cleanOut = cleanAndTruncateText(b.text || "", MAX_OUTCOME_CHARS);
          if (cleanOut) bk.lastOutcome = cleanOut;
        }
      }

      for (const [d, bk] of buckets.entries()) {
        if (bk.userTurns === 0 || bk.prompts.length === 0) continue;
        let list = allByDate.get(d);
        if (!list) {
          list = [];
          allByDate.set(d, list);
        }
        list.push({
          tool: "Cursor",
          sessionId: cid,
          shortId: cid.slice(0, 8),
          userTurns: bk.userTurns,
          planTurns: bk.planTurns,
          toolCalls: bk.toolCalls,
          subagents: 0,
          errors: 0,
          models: bk.models,
          tokens: { in: 0, cache: 0, out: 0 },
          spanStart: bk.span.start,
          spanEnd: bk.span.end,
          prompts: compactPromptsList(bk.prompts),
          lastOutcome: bk.lastOutcome,
        });
      }
    }

    for (const list of allByDate.values()) {
      list.sort((a, b) => (a.spanStart || "").localeCompare(b.spanStart || "") || a.sessionId.localeCompare(b.sessionId));
    }

    putParsedFileCache(cacheKey, {
      mtimeMs: dbSt.mtimeMs,
      size: dbSt.size,
      walMtimeMs,
      walSize,
      timezone,
      minCutoffMs: minMs,
      byDate: allByDate,
      note: "",
    });

    for (const d of dates) {
      const list = allByDate.get(d);
      if (list) out.set(d, list.map((s) => cloneCachedSession(s)));
    }
    return { byDate: out, note: "" };
  } catch (err) {
    log.warn("读取 Cursor 本地会话失败，已安全降级跳过", { error: err?.message });
    return { byDate: out, note: err?.message || "cursor_read_failed" };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
}

/**
 * 通过只读 node:sqlite 尽量采集 Cursor state.vscdb 当日会话（库缺失或锁冲突时安全降级为空）。
 */
export async function collectCursorSessions({
  date,
  timezone = getConfiguredTimezone(),
  storageDir = null,
  platform = process.platform,
  env = process.env,
} = {}) {
  const targetDate = resolveTargetDate(date, timezone);
  const res = await collectCursorByDates({ dates: [targetDate], timezone, storageDir, platform, env });
  return { sessions: res.byDate.get(targetDate) || [], note: res.note };
}

async function parseGeminiBotThreadBuckets(threadPath, threadId, st, timezone) {
  const cacheKey = `gbthread:${threadPath}`;
  const hit = parsedFileBucketsCache.get(cacheKey);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.timezone === timezone) {
    return hit.byDate;
  }

  const raw = await fs.readFile(threadPath, "utf-8").catch(() => "");
  const byDate = new Map();
  if (!raw.trim()) {
    putParsedFileCache(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, timezone, byDate });
    return byDate;
  }

  let msgs = [];
  try {
    const folded = foldJsonlText(raw, threadPath);
    msgs = Array.isArray(folded?.messages) ? folded.messages : [];
  } catch {
    return byDate;
  }

  const buckets = new Map();
  const getBucket = (d) => {
    let b = buckets.get(d);
    if (!b) {
      b = {
        userTurns: 0,
        planTurns: 0,
        errors: 0,
        models: {},
        prompts: [],
        span: { start: "", end: "" },
        sourceDevices: new Set(),
        lastOutcome: "",
      };
      buckets.set(d, b);
    }
    return b;
  };

  for (const m of msgs) {
    if (!m || typeof m !== "object" || m.private === true) continue;
    if (m.sender === "system") continue;
    const tsInfo = extractDateAndHhmm(m.ts || m.createdAt, timezone);
    if (!tsInfo) continue;
    const b = getBucket(tsInfo.date);
    updateSpan(b.span, tsInfo.hhmm);

    if (m.deviceName) b.sourceDevices.add(String(m.deviceName));
    if (m.isError || m.error) b.errors += 1;

    if (m.sender === "user") {
      const clean = cleanAndTruncateText(m.text || "", MAX_PROMPT_CHARS);
      if (!clean) continue;
      b.userTurns += 1;
      b.prompts.push({
        time: tsInfo.hhmm,
        text: clean,
        len: String(m.text || "").length,
        ...(m.fromFeishu ? { channel: "feishu" } : {}),
      });
    } else if (m.sender === "bot") {
      b.planTurns += 1;
      const mod = String(m.modelId || "").trim();
      if (mod) b.models[mod] = Number(b.models[mod] || 0) + 1;
      const cleanOut = cleanAndTruncateText(m.text || "", MAX_OUTCOME_CHARS);
      if (cleanOut) b.lastOutcome = cleanOut;
    }
  }

  for (const [d, b] of buckets.entries()) {
    if (b.userTurns === 0 || b.prompts.length === 0) continue;
    byDate.set(d, {
      tool: "GeminiBot",
      sessionId: threadId,
      shortId: threadId,
      userTurns: b.userTurns,
      planTurns: b.planTurns,
      toolCalls: 0,
      subagents: 0,
      errors: b.errors,
      models: b.models,
      tokens: { in: 0, cache: 0, out: 0 },
      spanStart: b.span.start,
      spanEnd: b.span.end,
      prompts: compactPromptsList(b.prompts),
      lastOutcome: b.lastOutcome,
      ...(b.sourceDevices.size ? { sourceDevices: [...b.sourceDevices] } : {}),
    });
  }

  putParsedFileCache(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, timezone, byDate });
  return byDate;
}

export async function collectGeminiBotByDates({
  dates,
  timezone = getConfiguredTimezone(),
  workspaceDir = getWorkspaceDir(),
  store = null,
} = {}) {
  const out = new Map(dates.map((d) => [d, []]));
  if (!dates.length) return out;
  const threadsDir = path.join(workspaceDir, "state", "threads");
  if (!fsSync.existsSync(threadsDir)) return out;

  const earliestDate = [...dates].sort()[0];
  const minMtimeMs = computeMtimeCutoffMs(earliestDate);
  const botMap = new Map((store?.bots || []).map((b) => [b.id, b]));
  const groupMap = new Map((store?.groups || []).map((g) => [g.id, g]));
  const entries = await fs.readdir(threadsDir, { withFileTypes: true }).catch(() => []);

  for (const ent of entries) {
    if (!ent.isFile() || ent.isSymbolicLink() || !ent.name.endsWith(".jsonl")) continue;
    const threadPath = path.join(threadsDir, ent.name);
    const st = await fs.stat(threadPath).catch(() => null);
    if (!st || (minMtimeMs > 0 && st.mtimeMs < minMtimeMs)) continue;

    const threadId = ent.name.replace(/\.jsonl$/, "");
    const bot = botMap.get(threadId);
    const group = groupMap.get(threadId);
    const label = bot ? `对话·${bot.name}` : group ? `群聊·${group.name}` : threadId;

    const byDate = await parseGeminiBotThreadBuckets(threadPath, threadId, st, timezone);
    for (const d of dates) {
      const s = byDate.get(d);
      if (s) out.get(d).push(cloneCachedSession(s, { shortId: label }));
    }
  }

  for (const list of out.values()) {
    list.sort((a, b) => (a.spanStart || "").localeCompare(b.spanStart || "") || a.sessionId.localeCompare(b.sessionId));
  }
  return out;
}

/**
 * 采集 GeminiBot 本地/飞书对话记录（state/threads/*.jsonl），严格跳过私密内容（private: true）。
 */
export async function collectGeminiBotThreads({
  date,
  timezone = getConfiguredTimezone(),
  workspaceDir = getWorkspaceDir(),
  store = null,
} = {}) {
  const targetDate = resolveTargetDate(date, timezone);
  const byDate = await collectGeminiBotByDates({ dates: [targetDate], timezone, workspaceDir, store });
  return byDate.get(targetDate) || [];
}

function normalizePromptFingerprint(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\s`'".,!?，。！？：:；;、（）()【】[\]{}<>《》\-_/\\|]+/g, "")
    .trim();
}

/**
 * 检测跨不同 AI 工具发送的完全相同或高度重合的问题，避免重复计工同时产出诊断证据。
 */
export function detectCrossToolDuplicates(sessions = []) {
  const entries = [];
  for (const s of sessions || []) {
    if (!s || !Array.isArray(s.prompts)) continue;
    for (const p of s.prompts) {
      const fp = normalizePromptFingerprint(p?.text || "");
      if (fp.length < 14) continue;
      entries.push({
        fp,
        text: String(p.text || ""),
        time: String(p.time || ""),
        tool: String(s.tool || "Unknown"),
        sessionId: String(s.shortId || s.sessionId || ""),
      });
    }
  }

  const groups = [];
  const used = new Set();

  for (let i = 0; i < entries.length; i++) {
    if (used.has(i)) continue;
    const base = entries[i];
    const cluster = [base];
    const toolsSet = new Set([base.tool]);

    for (let j = i + 1; j < entries.length; j++) {
      if (used.has(j)) continue;
      const cand = entries[j];
      const exact = base.fp === cand.fp;
      const contains =
        !exact &&
        Math.min(base.fp.length, cand.fp.length) >= 20 &&
        (base.fp.includes(cand.fp) || cand.fp.includes(base.fp));
      if (exact || contains) {
        used.add(j);
        cluster.push(cand);
        toolsSet.add(cand.tool);
      }
    }

    if (toolsSet.size >= 2) {
      used.add(i);
      groups.push({
        promptExcerpt: base.text.slice(0, 140),
        tools: [...toolsSet],
        sessionIds: [...new Set(cluster.map((c) => `${c.tool}:${c.sessionId}`))],
        times: [...new Set(cluster.map((c) => c.time).filter(Boolean))].sort(),
        count: cluster.length,
      });
    }
  }

  return groups;
}

/**
 * 汇总统计会话数组的总体定量指标。
 */
export function summarizeAiWorkMetrics(sessions = [], crossToolDuplicates = null) {
  let userTurns = 0;
  let planTurns = 0;
  let toolCalls = 0;
  let subagents = 0;
  let errors = 0;
  let inputTokens = 0;
  let cacheTokens = 0;
  let outputTokens = 0;
  const byTool = {};

  for (const s of sessions || []) {
    if (!s) continue;
    const tool = String(s.tool || "Other");
    userTurns += Number(s.userTurns || 0);
    planTurns += Number(s.planTurns || 0);
    toolCalls += Number(s.toolCalls || 0);
    subagents += Number(s.subagents || 0);
    errors += Number(s.errors || 0);
    inputTokens += Number(s.tokens?.in || 0);
    cacheTokens += Number(s.tokens?.cache || 0);
    outputTokens += Number(s.tokens?.out || 0);

    byTool[tool] ||= { sessions: 0, userTurns: 0, toolCalls: 0, errors: 0 };
    byTool[tool].sessions += 1;
    byTool[tool].userTurns += Number(s.userTurns || 0);
    byTool[tool].toolCalls += Number(s.toolCalls || 0);
    byTool[tool].errors += Number(s.errors || 0);
  }

  const dups = Array.isArray(crossToolDuplicates) ? crossToolDuplicates : detectCrossToolDuplicates(sessions);
  return {
    sessionCount: (sessions || []).length,
    userTurns,
    planTurns,
    toolCalls,
    subagents,
    errors,
    errorRatePct:
      toolCalls + planTurns > 0 ? Number(((errors / Math.max(1, toolCalls + planTurns)) * 100).toFixed(1)) : 0,
    tokens: { in: inputTokens, cache: cacheTokens, out: outputTokens },
    crossToolDuplicateCount: dups.length,
    byTool,
  };
}

function finalizeDayCollection(targetDate, timezone, rawCollected, notes = []) {
  const collected = [...rawCollected];
  // 单机快照按活跃度保留最多 40 个会话，防止异常海量日志撑爆快照与同步
  collected.sort(
    (a, b) =>
      Number(b.toolCalls || 0) + Number(b.userTurns || 0) - (Number(a.toolCalls || 0) + Number(a.userTurns || 0)) ||
      (a.spanStart || "").localeCompare(b.spanStart || "")
  );
  const sessions = collected.slice(0, MAX_SESSIONS_PER_SNAPSHOT);
  const crossToolDuplicates = detectCrossToolDuplicates(sessions);
  const metrics = summarizeAiWorkMetrics(sessions, crossToolDuplicates);

  const hashPayload = JSON.stringify({
    date: targetDate,
    sessions,
  });
  const contentHash = crypto.createHash("sha256").update(hashPayload).digest("hex").slice(0, 16);

  return {
    date: targetDate,
    timezone,
    sessions,
    crossToolDuplicates,
    metrics,
    contentHash,
    notes: [...notes],
  };
}

/**
 * 单遍批量采集当前设备在多个日期的本机 AI 工具协作记录（每个目录与日志文件最多只扫描一次）。
 */
export async function collectLocalDeviceAiWorkRange({
  dates = [],
  timezone = getConfiguredTimezone(),
  config = null,
  workspaceDir = getWorkspaceDir(),
  store = null,
  roots = {},
  includeGeminiBot = false,
} = {}) {
  const validDates = [...new Set((Array.isArray(dates) ? dates : []).map((d) => resolveTargetDate(d, timezone)))].sort();
  const out = new Map();
  if (!validDates.length) return out;

  const cfg = normalizeAiWorkReviewConfig(config || store?.studio?.aiWorkReview || {});
  const src = cfg.sources || DEFAULT_AI_WORK_SOURCES;
  const perDateCollected = new Map(validDates.map((d) => [d, []]));
  const notes = [];

  const [agMap, cxMap, ccMap, curRes, gbMap] = await Promise.all([
    src.antigravity
      ? collectAntigravityByDates({ dates: validDates, timezone, rootDir: roots.antigravity || null })
      : Promise.resolve(null),
    src.codex
      ? collectCodexByDates({ dates: validDates, timezone, rootDir: roots.codex || null })
      : Promise.resolve(null),
    src.claudeCode
      ? collectClaudeCodeByDates({ dates: validDates, timezone, rootDir: roots.claudeCode || null })
      : Promise.resolve(null),
    src.cursor
      ? collectCursorByDates({ dates: validDates, timezone, storageDir: roots.cursor || null })
      : Promise.resolve(null),
    includeGeminiBot && src.geminibot
      ? collectGeminiBotByDates({ dates: validDates, timezone, workspaceDir, store })
      : Promise.resolve(null),
  ]);

  if (curRes?.note && curRes.note !== "cursor_db_not_found" && curRes.note !== "disabled_by_env") {
    notes.push(`Cursor: ${curRes.note}`);
  }

  for (const d of validDates) {
    const bucket = perDateCollected.get(d);
    if (agMap?.get(d)?.length) bucket.push(...agMap.get(d));
    if (cxMap?.get(d)?.length) bucket.push(...cxMap.get(d));
    if (ccMap?.get(d)?.length) bucket.push(...ccMap.get(d));
    if (curRes?.byDate?.get(d)?.length) bucket.push(...curRes.byDate.get(d));
    if (gbMap?.get(d)?.length) bucket.push(...gbMap.get(d));
    out.set(d, finalizeDayCollection(d, timezone, bucket, notes));
  }

  return out;
}

/**
 * 采集当前设备在指定日期的本机 AI 工具协作记录并生成稳定内容哈希。
 */
export async function collectLocalDeviceAiWork({
  date,
  timezone = getConfiguredTimezone(),
  config = null,
  workspaceDir = getWorkspaceDir(),
  store = null,
  roots = {},
  includeGeminiBot = false,
} = {}) {
  const targetDate = resolveTargetDate(date, timezone);
  const map = await collectLocalDeviceAiWorkRange({
    dates: [targetDate],
    timezone,
    config,
    workspaceDir,
    store,
    roots,
    includeGeminiBot,
  });
  return map.get(targetDate) || finalizeDayCollection(targetDate, timezone, [], []);
}
