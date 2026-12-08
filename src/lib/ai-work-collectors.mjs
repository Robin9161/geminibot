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

function parseTimestampMs(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return null;
    // 兼容秒级时间戳
    return raw < 1e11 ? raw * 1000 : raw;
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s);
    return n < 1e11 ? n * 1000 : n;
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : null;
}

function extractDateAndHhmm(tsInput, timezone) {
  const ms = parseTimestampMs(tsInput);
  if (!ms) return null;
  const local = getLocalNow(ms, timezone);
  return {
    ms,
    date: local.date,
    hhmm: local.hhmm,
  };
}

function computeMtimeCutoffMs(dateStr) {
  const baseMs = Date.parse(`${dateStr}T00:00:00Z`);
  if (!Number.isFinite(baseMs)) return 0;
  // 预留 +/-48 小时覆盖全球时区与跨午夜写盘偏差
  return baseMs - 2 * 86_400_000;
}

async function walkJsonlFiles(rootDir, { minMtimeMs = 0, namePredicate = (n) => n.endsWith(".jsonl") } = {}) {
  const out = [];
  if (!rootDir || !fsSync.existsSync(rootDir)) return out;

  const visit = async (dir) => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const ent of entries) {
      if (!ent.name || ent.name.startsWith(".")) continue;
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await visit(full);
      } else if (ent.isFile() && namePredicate(ent.name)) {
        if (minMtimeMs > 0) {
          const st = await fs.stat(full).catch(() => null);
          if (!st || st.mtimeMs < minMtimeMs) continue;
        }
        out.push(full);
      }
    }
  };

  await visit(rootDir);
  return out;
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
  const envRoot = String(env?.GEMINIBOT_AGY_BRAIN_DIR || "").trim();
  if (env?.GEMINIBOT_DISABLE_HOST_LOG_SCAN === "1" && !rootDir && !envRoot) {
    return [];
  }
  const brainDir = rootDir || envRoot || path.join(os.homedir(), ".gemini", "antigravity", "brain");
  if (!fsSync.existsSync(brainDir)) return [];

  const minMtimeMs = computeMtimeCutoffMs(targetDate);
  const dirs = await fs.readdir(brainDir, { withFileTypes: true }).catch(() => []);
  const sessions = [];

  for (const ent of dirs) {
    if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
    const logPath = path.join(brainDir, ent.name, ".system_generated", "logs", "transcript.jsonl");
    if (!fsSync.existsSync(logPath)) continue;
    const st = await fs.stat(logPath).catch(() => null);
    if (!st || (minMtimeMs > 0 && st.mtimeMs < minMtimeMs)) continue;

    const raw = await fs.readFile(logPath, "utf-8").catch(() => "");
    if (!raw.trim()) continue;

    let userTurns = 0;
    let planTurns = 0;
    let toolCalls = 0;
    let subagents = 0;
    let errors = 0;
    const models = {};
    const tokens = { in: 0, cache: 0, out: 0 };
    const prompts = [];
    const span = { start: "", end: "" };
    let lastOutcome = "";

    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let entry;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const tsInfo = extractDateAndHhmm(entry?.created_at || entry?.timestamp, timezone);
      if (!tsInfo || tsInfo.date !== targetDate) continue;
      updateSpan(span, tsInfo.hhmm);

      if (entry.status === "ERROR") {
        errors += 1;
      }

      if (entry.source === "USER_EXPLICIT" && entry.type === "USER_INPUT") {
        const rawClean = stripToolWrappers(entry.content);
        if (!rawClean) continue;
        userTurns += 1;
        prompts.push({
          time: tsInfo.hhmm,
          text: cleanAndTruncateText(rawClean, MAX_PROMPT_CHARS),
          len: rawClean.length,
        });
        continue;
      }

      if (entry.type === "PLANNER_RESPONSE") {
        planTurns += 1;
        const m = String(entry.model || "").trim();
        if (m) models[m] = Number(models[m] || 0) + 1;
        const tcs = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
        toolCalls += tcs.length;
        for (const tc of tcs) {
          if (tc?.name === "invoke_subagent") subagents += 1;
        }
        tokens.in += Number(entry.input_tokens || 0);
        tokens.cache += Number(entry.cache_read_tokens || 0);
        tokens.out += Number(entry.output_tokens || 0);

        if (typeof entry.content === "string" && entry.content.trim()) {
          const outText = cleanAndTruncateText(entry.content, MAX_OUTCOME_CHARS);
          if (outText) lastOutcome = outText;
        }
      }
    }

    if (userTurns === 0 || prompts.length === 0) continue;

    sessions.push({
      tool: "Antigravity",
      sessionId: ent.name,
      shortId: ent.name.slice(0, 8),
      userTurns,
      planTurns,
      toolCalls,
      subagents,
      errors,
      models,
      tokens,
      spanStart: span.start,
      spanEnd: span.end,
      prompts: compactPromptsList(prompts),
      lastOutcome,
    });
  }

  sessions.sort((a, b) => (a.spanStart || "").localeCompare(b.spanStart || "") || a.sessionId.localeCompare(b.sessionId));
  return sessions;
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
  const envRoot = String(env?.GEMINIBOT_CODEX_SESSIONS_DIR || "").trim();
  if (env?.GEMINIBOT_DISABLE_HOST_LOG_SCAN === "1" && !rootDir && !envRoot) {
    return [];
  }
  const sessionsDir = rootDir || envRoot || path.join(os.homedir(), ".codex", "sessions");
  const files = await walkJsonlFiles(sessionsDir, {
    minMtimeMs: computeMtimeCutoffMs(targetDate),
    namePredicate: (n) => n.endsWith(".jsonl"),
  });

  const sessions = [];
  for (const filePath of files) {
    const raw = await fs.readFile(filePath, "utf-8").catch(() => "");
    if (!raw.trim()) continue;

    let metaId = "";
    let lastModel = "";
    let userTurns = 0;
    let planTurns = 0;
    let toolCalls = 0;
    let errors = 0;
    const models = {};
    const prompts = [];
    const span = { start: "", end: "" };
    let lastOutcome = "";
    let lastPromptNorm = "";
    let lastPromptMs = 0;

    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let entry;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        continue;
      }

      if (entry.type === "session_meta" && entry.payload?.id) {
        metaId = String(entry.payload.id);
      }
      if (entry.type === "turn_context" && entry.payload?.model) {
        lastModel = String(entry.payload.model).trim();
      }

      const tsInfo = extractDateAndHhmm(entry.timestamp || entry.created_at, timezone);
      if (!tsInfo || tsInfo.date !== targetDate) continue;
      updateSpan(span, tsInfo.hhmm);

      const p = entry.payload || {};
      const isRespUser =
        entry.type === "response_item" &&
        p.role === "user" &&
        (!p.type || p.type === "message");
      const isEvtUser = entry.type === "event_msg" && p.type === "user_message";

      if (isRespUser || isEvtUser) {
        const rawText = isRespUser ? extractContentText(p.content) : String(p.message || p.text || "");
        const stripped = stripToolWrappers(rawText);
        if (!stripped) continue;
        const clean = cleanAndTruncateText(stripped, MAX_PROMPT_CHARS);
        if (!clean) continue;
        const normKey = clean.toLowerCase();
        // Codex 同轮经常同时记录 response_item 和 event_msg，5 秒内同文去重
        if (normKey === lastPromptNorm && Math.abs(tsInfo.ms - lastPromptMs) <= 5000) {
          continue;
        }
        lastPromptNorm = normKey;
        lastPromptMs = tsInfo.ms;
        userTurns += 1;
        prompts.push({ time: tsInfo.hhmm, text: clean, len: stripped.length });
        continue;
      }

      if (
        (entry.type === "response_item" && p.role === "assistant") ||
        (entry.type === "event_msg" && p.type === "agent_message")
      ) {
        planTurns += 1;
        if (lastModel) models[lastModel] = Number(models[lastModel] || 0) + 1;
        const text =
          entry.type === "response_item"
            ? extractContentText(p.content)
            : String(p.message || p.text || "");
        const cleanOut = cleanAndTruncateText(text, MAX_OUTCOME_CHARS);
        if (cleanOut) lastOutcome = cleanOut;
        continue;
      }

      if (
        entry.type === "response_item" &&
        ["function_call", "custom_tool_call", "local_shell_call"].includes(p.type)
      ) {
        toolCalls += 1;
        continue;
      }

      if (
        (entry.type === "event_msg" && ["error", "turn_aborted"].includes(p.type)) ||
        p.status === "error"
      ) {
        errors += 1;
      }
    }

    if (userTurns === 0 || prompts.length === 0) continue;

    const baseId = metaId || path.basename(filePath, ".jsonl");
    sessions.push({
      tool: "Codex",
      sessionId: baseId,
      shortId: baseId.slice(0, 12),
      userTurns,
      planTurns,
      toolCalls,
      subagents: 0,
      errors,
      models,
      tokens: { in: 0, cache: 0, out: 0 },
      spanStart: span.start,
      spanEnd: span.end,
      prompts: compactPromptsList(prompts),
      lastOutcome,
    });
  }

  sessions.sort((a, b) => (a.spanStart || "").localeCompare(b.spanStart || "") || a.sessionId.localeCompare(b.sessionId));
  return sessions;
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
  const envRoot = String(env?.GEMINIBOT_CLAUDE_PROJECTS_DIR || "").trim();
  if (env?.GEMINIBOT_DISABLE_HOST_LOG_SCAN === "1" && !rootDir && !envRoot) {
    return [];
  }
  const projectsDir = rootDir || envRoot || path.join(os.homedir(), ".claude", "projects");
  const files = await walkJsonlFiles(projectsDir, {
    minMtimeMs: computeMtimeCutoffMs(targetDate),
    namePredicate: (n) => n.endsWith(".jsonl"),
  });

  const sessions = [];
  for (const filePath of files) {
    const raw = await fs.readFile(filePath, "utf-8").catch(() => "");
    if (!raw.trim()) continue;

    let sessionId = path.basename(filePath, ".jsonl");
    let userTurns = 0;
    let planTurns = 0;
    let toolCalls = 0;
    let errors = 0;
    const models = {};
    const tokens = { in: 0, cache: 0, out: 0 };
    const prompts = [];
    const span = { start: "", end: "" };
    let lastOutcome = "";

    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let entry;
      try {
        entry = JSON.parse(trimmed);
      } catch {
        continue;
      }

      if (entry.sessionId) sessionId = String(entry.sessionId);
      const tsInfo = extractDateAndHhmm(entry.timestamp || entry.createdAt, timezone);
      if (!tsInfo || tsInfo.date !== targetDate) continue;
      updateSpan(span, tsInfo.hhmm);

      if (entry.isApiErrorMessage === true) {
        errors += 1;
      }

      if (entry.type === "user") {
        const content = entry.message?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block?.type === "tool_result" && block?.is_error === true) {
              errors += 1;
            }
          }
        }
        if (entry.isMeta === true || entry.isSidechain === true) continue;

        let rawText = "";
        if (typeof content === "string") {
          rawText = content;
        } else if (Array.isArray(content)) {
          const textBlocks = content
            .filter((b) => b && b.type === "text" && typeof b.text === "string")
            .map((b) => b.text);
          rawText = textBlocks.join("\n");
        }
        const stripped = stripToolWrappers(rawText);
        if (!stripped) continue;
        const clean = cleanAndTruncateText(stripped, MAX_PROMPT_CHARS);
        if (!clean) continue;
        userTurns += 1;
        prompts.push({ time: tsInfo.hhmm, text: clean, len: stripped.length });
        continue;
      }

      if (entry.type === "assistant" && entry.message) {
        planTurns += 1;
        const msg = entry.message;
        const m = String(msg.model || entry.requestedModel || "").trim();
        if (m) models[m] = Number(models[m] || 0) + 1;
        if (msg.usage) {
          tokens.in += Number(msg.usage.input_tokens || 0);
          tokens.cache += Number(msg.usage.cache_read_input_tokens || 0);
          tokens.out += Number(msg.usage.output_tokens || 0);
        }
        if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (block?.type === "tool_use") toolCalls += 1;
          }
          const textPart = msg.content
            .filter((b) => b?.type === "text" && typeof b.text === "string")
            .map((b) => b.text)
            .join("\n");
          const cleanOut = cleanAndTruncateText(textPart, MAX_OUTCOME_CHARS);
          if (cleanOut) lastOutcome = cleanOut;
        } else if (typeof msg.content === "string") {
          const cleanOut = cleanAndTruncateText(msg.content, MAX_OUTCOME_CHARS);
          if (cleanOut) lastOutcome = cleanOut;
        }
      }
    }

    if (userTurns === 0 || prompts.length === 0) continue;

    sessions.push({
      tool: "Claude Code",
      sessionId,
      shortId: sessionId.slice(0, 8),
      userTurns,
      planTurns,
      toolCalls,
      subagents: 0,
      errors,
      models,
      tokens,
      spanStart: span.start,
      spanEnd: span.end,
      prompts: compactPromptsList(prompts),
      lastOutcome,
    });
  }

  sessions.sort((a, b) => (a.spanStart || "").localeCompare(b.spanStart || "") || a.sessionId.localeCompare(b.sessionId));
  return sessions;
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
  const envDir = String(env?.GEMINIBOT_CURSOR_STORAGE_DIR || "").trim();
  if (env?.GEMINIBOT_DISABLE_HOST_LOG_SCAN === "1" && !storageDir && !envDir) {
    return { sessions: [], note: "disabled_by_env" };
  }

  const dir = storageDir || resolveCursorGlobalStorageDir({ platform, env });
  const dbPath = path.join(dir, "state.vscdb");
  if (!fsSync.existsSync(dbPath)) {
    return { sessions: [], note: "cursor_db_not_found" };
  }

  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => String(r.name || ""))
    );
    if (!tables.has("cursorDiskKV")) {
      return { sessions: [], note: "cursor_schema_unsupported" };
    }

    const minMs = computeMtimeCutoffMs(targetDate);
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

    const sessions = [];
    const bubbleStmt = db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE ?");

    for (const cid of composerIds) {
      const rows = bubbleStmt.all(`bubbleId:${cid}:%`);
      if (!rows.length) continue;

      let userTurns = 0;
      let planTurns = 0;
      let toolCalls = 0;
      const models = {};
      const prompts = [];
      const span = { start: "", end: "" };
      let lastOutcome = "";

      const parsedBubbles = [];
      for (const row of rows) {
        try {
          const obj = JSON.parse(String(row.value || "{}"));
          parsedBubbles.push(obj);
        } catch {}
      }
      parsedBubbles.sort((a, b) => (parseTimestampMs(a.createdAt) || 0) - (parseTimestampMs(b.createdAt) || 0));

      for (const b of parsedBubbles) {
        const tsInfo = extractDateAndHhmm(b.createdAt || b.startedAtMs || b.completedAtMs, timezone);
        if (!tsInfo || tsInfo.date !== targetDate) continue;
        updateSpan(span, tsInfo.hhmm);

        if (b.type === 1) {
          const clean = cleanAndTruncateText(b.text || "", MAX_PROMPT_CHARS);
          if (!clean) continue;
          userTurns += 1;
          prompts.push({ time: tsInfo.hhmm, text: clean, len: String(b.text || "").length });
        } else if (b.type === 2) {
          planTurns += 1;
          if (Array.isArray(b.toolResults)) toolCalls += b.toolResults.length;
          const m = String(b.modelInfo?.modelName || b.modelInfo?.model || "").trim();
          if (m) models[m] = Number(models[m] || 0) + 1;
          const cleanOut = cleanAndTruncateText(b.text || "", MAX_OUTCOME_CHARS);
          if (cleanOut) lastOutcome = cleanOut;
        }
      }

      if (userTurns === 0 || prompts.length === 0) continue;

      sessions.push({
        tool: "Cursor",
        sessionId: cid,
        shortId: cid.slice(0, 8),
        userTurns,
        planTurns,
        toolCalls,
        subagents: 0,
        errors: 0,
        models,
        tokens: { in: 0, cache: 0, out: 0 },
        spanStart: span.start,
        spanEnd: span.end,
        prompts: compactPromptsList(prompts),
        lastOutcome,
      });
    }

    sessions.sort((a, b) => (a.spanStart || "").localeCompare(b.spanStart || "") || a.sessionId.localeCompare(b.sessionId));
    return { sessions, note: "" };
  } catch (err) {
    log.warn("读取 Cursor 本地会话失败，已安全降级跳过", { error: err?.message });
    return { sessions: [], note: err?.message || "cursor_read_failed" };
  } finally {
    if (db) {
      try {
        db.close();
      } catch {}
    }
  }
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
  const threadsDir = path.join(workspaceDir, "state", "threads");
  if (!fsSync.existsSync(threadsDir)) return [];

  const minMtimeMs = computeMtimeCutoffMs(targetDate);
  const botMap = new Map((store?.bots || []).map((b) => [b.id, b]));
  const groupMap = new Map((store?.groups || []).map((g) => [g.id, g]));

  const entries = await fs.readdir(threadsDir, { withFileTypes: true }).catch(() => []);
  const sessions = [];

  for (const ent of entries) {
    if (!ent.isFile() || ent.isSymbolicLink() || !ent.name.endsWith(".jsonl")) continue;
    const threadPath = path.join(threadsDir, ent.name);
    const st = await fs.stat(threadPath).catch(() => null);
    if (!st || (minMtimeMs > 0 && st.mtimeMs < minMtimeMs)) continue;

    const raw = await fs.readFile(threadPath, "utf-8").catch(() => "");
    if (!raw.trim()) continue;

    let msgs = [];
    try {
      const folded = foldJsonlText(raw, threadPath);
      msgs = Array.isArray(folded?.messages) ? folded.messages : [];
    } catch {
      continue;
    }

    const threadId = ent.name.replace(/\.jsonl$/, "");
    const bot = botMap.get(threadId);
    const group = groupMap.get(threadId);
    const label = bot ? `对话·${bot.name}` : group ? `群聊·${group.name}` : threadId;

    let userTurns = 0;
    let planTurns = 0;
    let errors = 0;
    const models = {};
    const prompts = [];
    const span = { start: "", end: "" };
    const sourceDevices = new Set();
    let lastOutcome = "";

    for (const m of msgs) {
      if (!m || typeof m !== "object" || m.private === true) continue;
      if (m.sender === "system") continue;
      const tsInfo = extractDateAndHhmm(m.ts || m.createdAt, timezone);
      if (!tsInfo || tsInfo.date !== targetDate) continue;
      updateSpan(span, tsInfo.hhmm);

      if (m.deviceName) sourceDevices.add(String(m.deviceName));
      if (m.isError || m.error) errors += 1;

      if (m.sender === "user") {
        const clean = cleanAndTruncateText(m.text || "", MAX_PROMPT_CHARS);
        if (!clean) continue;
        userTurns += 1;
        prompts.push({
          time: tsInfo.hhmm,
          text: clean,
          len: String(m.text || "").length,
          ...(m.fromFeishu ? { channel: "feishu" } : {}),
        });
      } else if (m.sender === "bot") {
        planTurns += 1;
        const mod = String(m.modelId || "").trim();
        if (mod) models[mod] = Number(models[mod] || 0) + 1;
        const cleanOut = cleanAndTruncateText(m.text || "", MAX_OUTCOME_CHARS);
        if (cleanOut) lastOutcome = cleanOut;
      }
    }

    if (userTurns === 0 || prompts.length === 0) continue;

    sessions.push({
      tool: "GeminiBot",
      sessionId: threadId,
      shortId: label,
      userTurns,
      planTurns,
      toolCalls: 0,
      subagents: 0,
      errors,
      models,
      tokens: { in: 0, cache: 0, out: 0 },
      spanStart: span.start,
      spanEnd: span.end,
      prompts: compactPromptsList(prompts),
      lastOutcome,
      ...(sourceDevices.size ? { sourceDevices: [...sourceDevices] } : {}),
    });
  }

  sessions.sort((a, b) => (a.spanStart || "").localeCompare(b.spanStart || "") || a.sessionId.localeCompare(b.sessionId));
  return sessions;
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
  const cfg = normalizeAiWorkReviewConfig(config || store?.studio?.aiWorkReview || {});
  const src = cfg.sources || DEFAULT_AI_WORK_SOURCES;
  const collected = [];
  const notes = [];

  if (src.antigravity) {
    const ag = await collectAntigravitySessions({ date: targetDate, timezone, rootDir: roots.antigravity || null });
    collected.push(...ag);
  }
  if (src.codex) {
    const cx = await collectCodexSessions({ date: targetDate, timezone, rootDir: roots.codex || null });
    collected.push(...cx);
  }
  if (src.claudeCode) {
    const cc = await collectClaudeCodeSessions({ date: targetDate, timezone, rootDir: roots.claudeCode || null });
    collected.push(...cc);
  }
  if (src.cursor) {
    const cur = await collectCursorSessions({ date: targetDate, timezone, storageDir: roots.cursor || null });
    if (Array.isArray(cur.sessions) && cur.sessions.length) {
      collected.push(...cur.sessions);
    }
    if (cur.note && cur.note !== "cursor_db_not_found" && cur.note !== "disabled_by_env") {
      notes.push(`Cursor: ${cur.note}`);
    }
  }
  if (includeGeminiBot && src.geminibot) {
    const gb = await collectGeminiBotThreads({ date: targetDate, timezone, workspaceDir, store });
    collected.push(...gb);
  }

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
    notes,
  };
}
