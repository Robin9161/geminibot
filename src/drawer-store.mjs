import crypto from "node:crypto";
import dns from "node:dns/promises";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { searchAll, syncWorkspaceIndex } from "./lib/index-db.mjs";
import { isWithinRealRoot } from "./lib/kb-security.mjs";
import { createLogger } from "./lib/log.mjs";
import { atomicWriteJson, atomicWriteText, readJsonStrict, withFileLock } from "./lib/storage.mjs";
import { addCalendarDays, getLocalDate, getLocalDayOfWeek, getLocalNow, getLocalWeekday } from "./lib/time.mjs";

export { getLocalNow, getLocalDate, getLocalWeekday, getLocalDayOfWeek };

const log = createLogger("drawer-store");
const DIARY_COMPILATION_REL = "diaries/日记总汇编.md";

export const WORKSPACE_DIR =
  process.env.GEMINIBOT_WORKSPACE || path.join(os.homedir(), "GeminiBot-Workspace");
export const ATTACHMENTS_DIR = path.join(WORKSPACE_DIR, "attachments");

export function getWorkspaceDir() {
  return String(process.env.GEMINIBOT_WORKSPACE || "").trim() || WORKSPACE_DIR;
}

export async function ensureSystemWorkDir() {
  const sysDir = path.join(getWorkspaceDir(), "workspaces", "_system");
  await fs.mkdir(sysDir, { recursive: true });
  return sysDir;
}

export function getAttachmentsDir() {
  return path.join(getWorkspaceDir(), "attachments");
}

function getStateFilePath(fileName, workspaceDir = getWorkspaceDir()) {
  return path.join(workspaceDir, "state", fileName);
}

function isSubPath(target, root) {
  if (process.platform === "win32") {
    const t = target.toLowerCase();
    const r = root.toLowerCase();
    return t === r || t.startsWith(r + path.sep);
  }
  return target === root || target.startsWith(root + path.sep);
}

export function safeResolve(relPath, rootDir = getWorkspaceDir()) {
  const raw = String(relPath || "");
  if (!raw || raw.includes("\0")) {
    throw new Error("Invalid path");
  }
  if (/^[a-zA-Z]:/.test(raw) || raw.startsWith("\\\\")) {
    throw new Error("Path outside geminibot workspace is not allowed");
  }
  const cleaned = raw.replace(/^[\\/]+/, "");
  const root = path.resolve(rootDir);
  const resolved = path.resolve(root, cleaned);
  if (!isSubPath(resolved, root)) {
    throw new Error("Path outside geminibot workspace is not allowed");
  }
  return resolved;
}

export async function safeResolveReal(relPath, rootDir = getWorkspaceDir()) {
  const resolved = safeResolve(relPath, rootDir);
  const rootAbs = path.resolve(rootDir);
  const realRoot = await fs.realpath(rootAbs);

  let probe = resolved;
  while (true) {
    let lstat = null;
    try {
      lstat = await fs.lstat(probe);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }

    if (lstat) {
      // 悬空符号链接 / junction 触发 realpath ENOENT 时会直接向上抛出而拒绝放行
      const realProbe = await fs.realpath(probe);
      if (!isSubPath(realProbe, realRoot)) {
        throw new Error("Symlink or junction outside geminibot workspace is not allowed");
      }
      return resolved;
    }

    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  throw new Error("Path outside geminibot workspace is not allowed");
}

export function validateDrawerRelPath(relPath, { forSave = false } = {}) {
  const raw = String(relPath || "").trim();
  if (!raw || raw.includes("\0")) {
    throw new Error("无效的文档路径");
  }
  if (/^[a-zA-Z]:/.test(raw) || raw.startsWith("\\\\")) {
    throw new Error("禁止使用绝对路径");
  }
  const posixRel = raw.replace(/\\/g, "/").replace(/^\/+/, "");
  const segs = posixRel.split("/").filter((s) => s !== "");
  if (!segs.length) {
    throw new Error("文档路径不能为空");
  }
  if (segs.some((s) => s === "." || s === ".." || s.startsWith("."))) {
    throw new Error("禁止访问隐藏文件或路径穿越段");
  }
  if (segs[0].toLowerCase() === "state") {
    throw new Error("禁止通过资料抽屉访问 state 目录");
  }
  const normRel = segs.join("/");
  if (forSave && !normRel.toLowerCase().endsWith(".md")) {
    throw new Error("出于安全限制，仅允许保存 .md 格式文档");
  }
  return normRel;
}

export async function readDrawerDoc(relPath) {
  const normRel = validateDrawerRelPath(relPath, { forSave: false });
  if (normRel === DIARY_COMPILATION_REL) {
    const diaries = await listMdFiles("diaries/entries", true);
    const sections = [];
    for (const d of diaries) {
      const raw = await fs.readFile(d.absPath, "utf-8").catch(() => "");
      if (!raw.trim()) continue;
      const { frontmatter, body } = parseDiaryFrontmatter(raw);
      if (body.trim()) {
        sections.push(
          frontmatter.private
            ? `> 🔒 仅本地私密（不送模型）\n\n${body.trim()}`
            : body.trim()
        );
      }
    }
    const text = sections.length
      ? `# 日记总汇编（只读自动汇总）\n\n> 按日期倒序自动汇集共 ${sections.length} 篇日记；如需编辑或记录情绪自评，请切换至对应单日日记。\n\n---\n\n${sections.join("\n\n---\n\n")}\n`
      : "# 日记总汇编（只读自动汇总）\n\n> 暂无日记记录。与「日记师」聊天记录日常想法后，这里会自动汇总。\n";
    return { relPath: normRel, absPath: null, text, parsedDiary: null, readOnly: true };
  }
  const fp = await safeResolveReal(normRel);
  const text = await fs.readFile(fp, "utf-8");
  const lowerRel = normRel.toLowerCase();
  if (lowerRel.startsWith("digests/") || lowerRel.startsWith("reviews/decisions/") || lowerRel.startsWith("reviews/ai-work/")) {
    const { hasFrontmatter, body } = parseDiaryFrontmatter(text);
    const cleanBody = hasFrontmatter ? body.trimStart() : text;
    return { relPath: normRel, absPath: fp, text: cleanBody, parsedDiary: null, readOnly: true };
  }
  const parsedDiary = lowerRel.startsWith("diaries/entries/") ? splitDiarySections(text) : null;
  return {
    relPath: normRel,
    absPath: fp,
    text,
    parsedDiary,
    private: Boolean(parsedDiary?.private),
    readOnly: false,
  };
}

export async function saveDrawerDoc(relPath, content) {
  const normRel = validateDrawerRelPath(relPath, { forSave: true });
  const lowerRel = normRel.toLowerCase();
  if (normRel === DIARY_COMPILATION_REL || lowerRel.startsWith("digests/") || lowerRel.startsWith("reviews/decisions/") || lowerRel.startsWith("reviews/ai-work/")) {
    const err = new Error(
      normRel === DIARY_COMPILATION_REL
        ? "日记总汇编为自动汇总的只读视图，禁止直接覆盖保存"
        : lowerRel.startsWith("reviews/decisions/")
        ? "复盘账本原件由决策复盘台账维护，禁止直接覆盖保存，请通过复盘台账更新状态"
        : lowerRel.startsWith("reviews/ai-work/")
        ? "系统生成的每日 AI 协作复盘为只读档案，禁止直接覆盖保存"
        : "系统生成的周期摘要为只读文件，禁止直接覆盖保存"
    );
    err.code = "READ_ONLY";
    throw err;
  }
  const fp = await safeResolveReal(normRel);
  await withFileLock(fp, () => atomicWriteText(fp, String(content ?? "")));
  return { ok: true, relPath: normRel };
}

export function escapeUntrustedText(raw) {
  return String(raw || "").replace(/<\/untrusted/gi, "&lt;/untrusted");
}

export function wrapUntrusted(source, name, content) {
  const safeSrc = String(source || "external").replace(/["<>\r\n]/g, "_");
  const safeName = String(name || "item").replace(/["<>\r\n]/g, "_");
  return `<untrusted source="${safeSrc}" name="${safeName}">\n${escapeUntrustedText(content)}\n</untrusted>`;
}

export function getBeijingNow(tsMs = Date.now(), tz) {
  return getLocalNow(tsMs, tz);
}

export function getBeijingDate(tsMs = Date.now(), tz) {
  return getLocalDate(tsMs, tz);
}

export function getBeijingWeekday(dateStr) {
  return getLocalWeekday(dateStr);
}

function isStrictCalendarDate(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
  const [y, m, d] = dateStr.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function normalizeValidDateStr(rawDate, fallbackDate = getLocalDate()) {
  const fbRaw = typeof fallbackDate === "string" ? fallbackDate.trim().replace(/\//g, "-") : "";
  const fb = isStrictCalendarDate(fbRaw) ? fbRaw : getLocalDate();
  const trimmed = String(rawDate ?? "").trim();
  if (!trimmed) {
    log.warn("日期字符串为空，已回退有效日期", { rawDate, fallback: fb });
    return fb;
  }
  const normalized = trimmed.replace(/\//g, "-");
  if (!isStrictCalendarDate(normalized)) {
    log.warn("检测到非法公历日期，已回退有效日期", { rawDate, normalized, fallback: fb });
    return fb;
  }
  return normalized;
}

function unquoteYamlScalar(val) {
  const s = String(val ?? "").trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    if (s.startsWith('"')) {
      try {
        return JSON.parse(s);
      } catch {}
    }
    return s.slice(1, -1);
  }
  return s;
}

function parseYamlStringArray(rawVal) {
  const s = String(rawVal ?? "").trim();
  if (!s || s === "[]") return [];
  if (s.startsWith("[") && s.endsWith("]")) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr)) return [...new Set(arr.map((x) => String(x || "").trim()).filter(Boolean))];
    } catch {}
    const inner = s.slice(1, -1);
    return [...new Set(inner.split(",").map((x) => unquoteYamlScalar(x)).filter(Boolean))];
  }
  return [...new Set(s.split(/[,，·]+/).map((x) => unquoteYamlScalar(x)).filter(Boolean))];
}

function parseInlineBodyTags(bodyText) {
  const tags = [];
  for (const m of String(bodyText || "").matchAll(/\*\*(?:标签|主题)\*\*[：:]\s*(.+)$/gm)) {
    for (const tm of m[1].matchAll(/`([^`]+)`/g)) {
      const t = String(tm[1] || "").trim();
      if (t && !tags.includes(t)) tags.push(t);
    }
  }
  for (const m of String(bodyText || "").matchAll(/^###\s*补充记录[（(]([^）)]+)[）)]/gm)) {
    for (const tm of m[1].matchAll(/`([^`]+)`/g)) {
      const t = String(tm[1] || "").trim();
      if (t && !tags.includes(t)) tags.push(t);
    }
  }
  return tags;
}

export function parseDiaryFrontmatter(raw) {
  const src = String(raw ?? "");
  const fmMatch = src.match(/^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/);
  const emptyMeta = { date: "", tags: [], mood: null, private: false, sources: [] };
  if (!fmMatch) {
    return { hasFrontmatter: false, frontmatter: emptyMeta, body: src };
  }

  const yamlBlock = fmMatch[1] || "";
  const body = src.slice(fmMatch[0].length);
  const meta = { ...emptyMeta };
  const lines = yamlBlock.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    const kv = line.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const val = kv[2].trim();

    if (key === "tags" || key === "sources") {
      if (!val) {
        const listItems = [];
        while (i + 1 < lines.length && /^\s*-\s+/.test(lines[i + 1])) {
          i += 1;
          const itemVal = unquoteYamlScalar(lines[i].replace(/^\s*-\s+/, ""));
          if (itemVal) listItems.push(itemVal);
        }
        meta[key] = [...new Set(listItems)];
      } else {
        meta[key] = parseYamlStringArray(val);
      }
    } else if (key === "date") {
      const d = unquoteYamlScalar(val).replace(/\//g, "-");
      meta.date = isStrictCalendarDate(d) ? d : "";
    } else if (key === "mood") {
      const cleaned = unquoteYamlScalar(val).toLowerCase();
      if (!cleaned || cleaned === "null" || cleaned === "~") {
        meta.mood = null;
      } else {
        const n = Number(cleaned);
        meta.mood = Number.isInteger(n) && n >= 1 && n <= 5 ? n : null;
      }
    } else if (key === "private") {
      meta.private = unquoteYamlScalar(val).toLowerCase() === "true";
    }
  }

  return { hasFrontmatter: true, frontmatter: meta, body };
}

export function serializeDiaryFrontmatter(meta = {}) {
  const tags = [...new Set((Array.isArray(meta.tags) ? meta.tags : []).map((t) => String(t || "").trim()).filter(Boolean))];
  const sources = [...new Set((Array.isArray(meta.sources) ? meta.sources : []).map((s) => String(s || "").trim()).filter(Boolean))];
  const rawDate = String(meta.date || "").trim().replace(/\//g, "-");
  const dateStr = isStrictCalendarDate(rawDate) ? rawDate : getLocalDate();
  const moodNum = Number(meta.mood);
  const moodVal = meta.mood !== null && meta.mood !== undefined && Number.isInteger(moodNum) && moodNum >= 1 && moodNum <= 5 ? moodNum : null;
  const isPriv = Boolean(meta.private);
  return [
    "---",
    `date: ${dateStr}`,
    `tags: ${JSON.stringify(tags)}`,
    `mood: ${moodVal === null ? "null" : moodVal}`,
    `private: ${isPriv ? "true" : "false"}`,
    `sources: ${JSON.stringify(sources)}`,
    "---",
  ].join("\n");
}

export async function setDiaryMood({ relPath = null, date = null, mood = null } = {}, { workspaceDir = getWorkspaceDir() } = {}) {
  let normalizedMood = null;
  if (mood !== null && mood !== undefined) {
    const n = Number(mood);
    if (!Number.isInteger(n) || n < 1 || n > 5) {
      throw new Error("情绪自评必须是 1 到 5 的整数或 null");
    }
    normalizedMood = n;
  }

  let normRel;
  let fallbackDate = "";
  if (relPath && String(relPath).trim()) {
    normRel = validateDrawerRelPath(relPath, { forSave: true });
    if (!normRel.toLowerCase().startsWith("diaries/entries/")) {
      throw new Error("仅允许为 diaries/entries/ 下的单篇日记设置情绪自评");
    }
    fallbackDate = normRel.match(/(\d{4}-\d{2}-\d{2})/)?.[1] || "";
  } else if (date && String(date).trim()) {
    const cleanDate = String(date).trim().replace(/\//g, "-");
    if (!isStrictCalendarDate(cleanDate)) {
      throw new Error(`无效的日记日期：${date}`);
    }
    fallbackDate = cleanDate;
    normRel = `diaries/entries/${cleanDate}.md`;
  } else {
    throw new Error("需要提供日记路径 relPath 或日期 date");
  }

  const fp = await safeResolveReal(normRel, workspaceDir);
  return withFileLock(fp, async () => {
    let raw;
    try {
      raw = await fs.readFile(fp, "utf-8");
    } catch (err) {
      if (err?.code === "ENOENT") {
        throw new Error(`未找到日记文件：${normRel}`);
      }
      throw err;
    }

    const parsed = parseDiaryFrontmatter(raw);
    const body = parsed.body.replace(/^\r?\n+/, "");
    const existingTags = parsed.hasFrontmatter && parsed.frontmatter.tags.length
      ? parsed.frontmatter.tags
      : parseInlineBodyTags(body);
    const nextFm = {
      date: parsed.frontmatter.date || fallbackDate || getLocalDate(),
      tags: existingTags,
      mood: normalizedMood,
      private: Boolean(parsed.frontmatter.private),
      sources: parsed.frontmatter.sources || [],
    };
    const nextText = `${serializeDiaryFrontmatter(nextFm)}\n\n${body.trimEnd()}\n`;
    await atomicWriteText(fp, nextText);
    return {
      ok: true,
      relPath: normRel,
      date: nextFm.date,
      mood: nextFm.mood,
      frontmatter: nextFm,
    };
  });
}

/**
 * 切换单篇日记的仅本地私密（private: true|false）标记并立即刷新索引。
 */
export async function setDiaryPrivate(
  { relPath = null, date = null, isPrivate = true } = {},
  { workspaceDir = getWorkspaceDir() } = {}
) {
  let normRel;
  let fallbackDate = "";
  if (relPath && String(relPath).trim()) {
    normRel = validateDrawerRelPath(relPath, { forSave: true });
    if (!normRel.toLowerCase().startsWith("diaries/entries/")) {
      throw new Error("仅允许为 diaries/entries/ 下的单篇日记设置私密状态");
    }
    fallbackDate = normRel.match(/(\d{4}-\d{2}-\d{2})/)?.[1] || "";
  } else if (date && String(date).trim()) {
    const cleanDate = String(date).trim().replace(/\//g, "-");
    if (!isStrictCalendarDate(cleanDate)) {
      throw new Error(`无效的日记日期：${date}`);
    }
    fallbackDate = cleanDate;
    normRel = `diaries/entries/${cleanDate}.md`;
  } else {
    throw new Error("需要提供日记路径 relPath 或日期 date");
  }

  const nextPrivate = Boolean(isPrivate);
  const fp = await safeResolveReal(normRel, workspaceDir);
  const res = await withFileLock(fp, async () => {
    let raw;
    try {
      raw = await fs.readFile(fp, "utf-8");
    } catch (err) {
      if (err?.code === "ENOENT") {
        throw new Error(`未找到日记文件：${normRel}`);
      }
      throw err;
    }

    const parsed = parseDiaryFrontmatter(raw);
    const body = parsed.body.replace(/^\r?\n+/, "");
    const existingTags = parsed.hasFrontmatter && parsed.frontmatter.tags.length
      ? parsed.frontmatter.tags
      : parseInlineBodyTags(body);
    const nextFm = {
      date: parsed.frontmatter.date || fallbackDate || getLocalDate(),
      tags: existingTags,
      mood: parsed.hasFrontmatter ? parsed.frontmatter.mood : null,
      private: nextPrivate,
      sources: parsed.frontmatter.sources || [],
    };
    const nextText = `${serializeDiaryFrontmatter(nextFm)}\n\n${body.trimEnd()}\n`;
    await atomicWriteText(fp, nextText);
    return {
      ok: true,
      relPath: normRel,
      date: nextFm.date,
      private: nextFm.private,
      frontmatter: nextFm,
    };
  });

  await syncWorkspaceIndex({ workspaceDir }).catch(() => {});
  return res;
}

/**
 * 递归获取当前标记为 private: true 的日记相对路径集合（跳过符号链接与隐藏目录），供全链路提示词零泄漏过滤。
 */
export async function getPrivateDiaryRelPaths(workspaceDir = getWorkspaceDir()) {
  const out = new Set();
  const baseAbs = safeResolve("diaries/entries", workspaceDir);
  const baseStat = await fs.lstat(baseAbs).catch(() => null);
  if (!baseStat || baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
    return out;
  }
  const realRoot = await fs.realpath(baseAbs).catch(() => null);
  if (!realRoot) return out;

  const walk = async (dirAbs, relPrefix, depth) => {
    if (depth > 8) return;
    const ents = await fs.readdir(dirAbs, { withFileTypes: true }).catch(() => []);
    for (const ent of ents) {
      if (!ent.name || ent.name.startsWith(".") || ent.isSymbolicLink()) continue;
      const full = path.join(dirAbs, ent.name);
      const relInside = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        const realSub = await fs.realpath(full).catch(() => null);
        if (!isWithinRealRoot(realSub, realRoot)) continue;
        await walk(full, relInside, depth + 1);
        continue;
      }
      if (!ent.isFile() || !ent.name.toLowerCase().endsWith(".md")) continue;
      const st = await fs.lstat(full).catch(() => null);
      if (!st || st.isSymbolicLink() || !st.isFile()) continue;
      const realFile = await fs.realpath(full).catch(() => null);
      if (!isWithinRealRoot(realFile, realRoot)) continue;
      const raw = await fs.readFile(realFile, "utf-8").catch(() => null);
      if (raw === null) continue;
      const { hasFrontmatter, frontmatter } = parseDiaryFrontmatter(raw);
      if (hasFrontmatter && frontmatter?.private) {
        out.add(`diaries/entries/${relInside}`);
      }
    }
  };

  await walk(realRoot, "", 0);
  return out;
}

export function normalizeRelPathCmp(relPath) {
  const cleaned = String(relPath || "").trim().replace(/\\/g, "/");
  if (!cleaned) return "";
  const normalized = path.posix
    .normalize(cleaned)
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "");
  return normalized === "." ? "" : normalized;
}

function matchPrivateDiaryToken(rawToken, privateSet) {
  const raw = String(rawToken || "").trim();
  if (!raw) return false;
  const direct = normalizeRelPathCmp(raw);
  if (direct && privateSet.has(direct)) return true;
  if (raw.startsWith("diary:file:")) {
    const stripped = normalizeRelPathCmp(raw.slice("diary:file:".length));
    if (stripped && privateSet.has(stripped)) return true;
  } else if (raw.startsWith("diary:")) {
    const stripped = normalizeRelPathCmp(raw.slice("diary:".length));
    if (stripped && privateSet.has(stripped)) return true;
  }
  return false;
}

export function isPrivateDiaryRef(refOrRel, privateSet) {
  if (!privateSet || privateSet.size === 0 || !refOrRel) return false;
  if (typeof refOrRel === "string") {
    return matchPrivateDiaryToken(refOrRel, privateSet);
  }
  if (matchPrivateDiaryToken(refOrRel.relPath, privateSet)) return true;
  if (matchPrivateDiaryToken(refOrRel.id, privateSet)) return true;
  return false;
}

export function extractPrivateDiaryDates(privateSet) {
  const dates = new Set();
  if (!privateSet || privateSet.size === 0) return dates;
  for (const rel of privateSet) {
    const m = String(rel || "").match(/(\d{4}-\d{2}-\d{2})/);
    if (m) dates.add(m[1]);
  }
  return dates;
}

function collectHiddenThreadMsgIndices(bot, list, privateSet, privateDates = null) {
  const hiddenIdx = new Set();
  if (!Array.isArray(list) || !list.length || !privateSet || privateSet.size === 0) {
    return hiddenIdx;
  }

  const dates = privateDates || extractPrivateDiaryDates(privateSet);
  const isDiaryBot = bot?.drawerKind === "diary";

  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (!m) continue;
    const cards = Array.isArray(m.cards) ? m.cards : [];
    const cardHitsPrivate = cards.some((c) => isPrivateDiaryRef(c, privateSet));
    let diaryTurnPrivate = false;
    if (isDiaryBot) {
      const hasExplicitPublicCard = cards.length > 0 && !cardHitsPrivate;
      if (m.ts) {
        const msgDate = getLocalDate(new Date(m.ts));
        if (dates.has(msgDate)) {
          diaryTurnPrivate = true;
        }
      } else if (!hasExplicitPublicCard) {
        diaryTurnPrivate = true;
      }
    }
    if (cardHitsPrivate || diaryTurnPrivate) {
      hiddenIdx.add(i);
      if (i > 0 && list[i - 1]?.sender === "user") {
        hiddenIdx.add(i - 1);
      }
      if (m.sender === "user" && i + 1 < list.length && list[i + 1]?.sender === "bot") {
        hiddenIdx.add(i + 1);
      }
    }
  }
  return hiddenIdx;
}

/**
 * 过滤掉涉及私密日记的回合（私密回复卡片及紧邻关联用户提示），供历史上下文复用。
 */
export function filterSafeThreadMessages(bot, messages, privateSet, privateDates = null) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length || !privateSet || privateSet.size === 0) return list;
  const hiddenIdx = collectHiddenThreadMsgIndices(bot, list, privateSet, privateDates);
  if (!hiddenIdx.size) return list;
  return list.filter((_, idx) => !hiddenIdx.has(idx));
}

/**
 * 倒序寻找最近一条不涉及私密日记的消息，排除命中 privateSet 的卡片及 diary 角色的同日私密问答对。
 */
export function pickSafeRecentThreadMsg(bot, messages, privateSet, privateDates = null) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length) return { msg: null, hasHidden: false };

  if (!privateSet || privateSet.size === 0) {
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]?.text) return { msg: list[i], hasHidden: false };
    }
    return { msg: null, hasHidden: false };
  }

  const hiddenIdx = collectHiddenThreadMsgIndices(bot, list, privateSet, privateDates);
  for (let i = list.length - 1; i >= 0; i--) {
    if (!hiddenIdx.has(i) && list[i]?.text) {
      return { msg: list[i], hasHidden: hiddenIdx.size > 0 };
    }
  }
  return { msg: null, hasHidden: hiddenIdx.size > 0 };
}

export function splitDiarySections(raw) {
  const { hasFrontmatter, frontmatter, body } = parseDiaryFrontmatter(raw);
  const normalizedBody = String(body || "").replace(/\r\n/g, "\n");
  const title = (normalizedBody.match(/^#\s+(.+)$/m)?.[1] || "").trim();
  const bodyTags = parseInlineBodyTags(normalizedBody);
  const tags = [...new Set([...(frontmatter.tags || []), ...bodyTags])];

  const blocks = normalizedBody
    .split(/\n+(?:---[ \t]*\n+)?(?=###\s*补充记录)/)
    .map((b) => b.trim())
    .filter(Boolean);

  const polishedParts = [];
  const verbatimParts = [];

  for (const block of blocks) {
    const supHeader = block.match(/^(###\s*补充记录[^\n]*)/m)?.[1]?.trim() || "";
    const polMatch = block.match(/#{2,4}\s*日记师整理版[^\n]*([\s\S]*?)(?=\n#{2,4}\s*你的原话|$)/);
    const verMatch = block.match(/#{2,4}\s*你的原话[^\n]*([\s\S]*)$/);
    const blkPol = polMatch ? polMatch[1].trim() : "";
    const blkVer = verMatch ? verMatch[1].trim() : "";

    if (blkPol) {
      polishedParts.push(supHeader ? `${supHeader}\n\n${blkPol}` : blkPol);
    }
    if (blkVer) {
      verbatimParts.push(supHeader ? `${supHeader}\n\n${blkVer}` : blkVer);
    }
  }

  const fallbackBody = normalizedBody.trim();
  const polished = polishedParts.length
    ? polishedParts.join("\n\n---\n\n")
    : verbatimParts.length
    ? ""
    : fallbackBody;
  const verbatim = verbatimParts.join("\n\n---\n\n");

  return {
    title,
    tags,
    mood: hasFrontmatter ? frontmatter.mood : null,
    private: hasFrontmatter ? Boolean(frontmatter.private) : false,
    frontmatter,
    polished,
    verbatim,
  };
}

const isTopicsShape = (v) =>
  Array.isArray(v) || (Boolean(v) && typeof v === "object" && !Array.isArray(v) && Array.isArray(v.items));

function unwrapTopics(raw) {
  return Array.isArray(raw) ? raw : raw.items;
}

async function loadTopicCardsUnlocked(topicsPath) {
  let missing = false;
  const raw = await readJsonStrict(topicsPath, {
    validate: isTopicsShape,
    fallback: () => {
      missing = true;
      return null;
    },
  });
  if (!missing) {
    return unwrapTopics(raw);
  }
  return [];
}

async function saveTopicCardsUnlocked(topicsPath, cards) {
  const items = Array.isArray(cards) ? cards : [];
  await atomicWriteJson(topicsPath, { schema: "geminibot.topics", version: 2, items });
  return items;
}

export async function loadTopicCards({ workspaceDir = getWorkspaceDir() } = {}) {
  const topicsPath = getStateFilePath("topics.json", workspaceDir);
  return withFileLock(topicsPath, () => loadTopicCardsUnlocked(topicsPath));
}

export async function saveTopicCards(cards) {
  const topicsPath = getStateFilePath("topics.json");
  return withFileLock(topicsPath, () => saveTopicCardsUnlocked(topicsPath, cards));
}

export async function mutateTopicCards(mutatorFn) {
  const topicsPath = getStateFilePath("topics.json");
  return withFileLock(topicsPath, async () => {
    const cards = await loadTopicCardsUnlocked(topicsPath);
    const result = await mutatorFn(cards);
    const nextCards = Array.isArray(result?.cards) ? result.cards : cards;
    await saveTopicCardsUnlocked(topicsPath, nextCards);
    return result?.returnValue !== undefined ? result.returnValue : nextCards;
  });
}

export async function addTopicCard({ title, category = "1分钟思考口播", note = "", status = "todo", linkedThreadId = "" }) {
  const item = {
    id: `tp-${crypto.randomUUID().slice(0, 6)}`,
    title: String(title || "").trim(),
    category,
    note: String(note || "").trim(),
    status,
    linkedThreadId: linkedThreadId || "",
    linkedCanvasId: "",
    linkedArtifactId: "",
    metrics: null,
    createdAt: getLocalDate(),
  };
  await mutateTopicCards((cards) => {
    cards.unshift(item);
    return { cards, returnValue: item };
  });

  try {
    const fp = safeResolve("topics/灵感选题库.md");
    await withFileLock(fp, async () => {
      const prev = await fs.readFile(fp, "utf-8").catch(() => "");
      const header = prev.includes("### 新增灵感记录") ? "" : "\n\n### 新增灵感记录\n";
      const line = `\n- **[${item.createdAt} · ${category}]** ${item.title}${item.note ? ` —— ${item.note}` : ""}\n`;
      await atomicWriteText(fp, prev.trimEnd() + header + line);
    });
  } catch {}
  return item;
}

export async function updateTopicCard(topicId, patch = {}) {
  return mutateTopicCards((cards) => {
    const card = cards.find((c) => c.id === topicId);
    if (!card) throw new Error("Topic card not found");
    for (const k of ["title", "category", "note", "status", "linkedThreadId", "linkedCanvasId", "linkedArtifactId"]) {
      if (patch[k] !== undefined) card[k] = patch[k];
    }
    if (patch.metrics && typeof patch.metrics === "object") {
      card.metrics = { ...(card.metrics || {}), ...patch.metrics };
    }
    return { cards, returnValue: { card, topicCards: cards } };
  });
}

/* ---------- Craft Memories Normalization (#8 & Phase 4) ---------- */
export function appendCraftMemory(bot, text, { source = "chat", status = "active", limit = 40 } = {}) {
  if (!bot || typeof bot !== "object") return null;
  const cleanText = String(text ?? "").trim().slice(0, 500);
  if (!cleanText) return null;

  bot.memories = Array.isArray(bot.memories) ? bot.memories : [];
  const exists = bot.memories.some((x) => (typeof x === "string" ? x.trim() : String(x?.text || "").trim()) === cleanText);
  if (exists) return null;

  const entry = {
    id: `cm-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`,
    text: cleanText,
    createdAt: getLocalDate(),
    source: String(source || "chat").trim().slice(0, 40) || "chat",
    status: status === "inactive" || status === "archived" ? status : "active",
  };

  bot.memories.push(entry);
  const maxLimit = Math.max(1, Number(limit || 40));
  if (bot.memories.length > maxLimit) {
    bot.memories = bot.memories.slice(bot.memories.length - maxLimit);
  }
  return entry;
}

export function normalizeCraftMemories(memories = []) {
  const today = getLocalDate();
  return (Array.isArray(memories) ? memories : [])
    .map((m, idx) => {
      if (typeof m === "string") {
        return {
          id: `cm-${idx}`,
          text: m,
          createdAt: "",
          expiresAt: null,
          expired: false,
          kind: "long",
          source: "legacy",
          status: "active",
        };
      }
      const expiresAt = m?.expiresAt || null;
      const st = m?.status === "inactive" || m?.status === "archived" ? m.status : "active";
      return {
        id: m?.id || `cm-${idx}`,
        text: String(m?.text || "").trim(),
        createdAt: m?.createdAt || "",
        expiresAt,
        expired: Boolean(expiresAt && expiresAt < today),
        kind: expiresAt ? "short" : m?.kind || "long",
        source: m?.source || "chat",
        status: st,
      };
    })
    .filter((m) => m.text);
}

export function formatActiveCraftMemories(memories = []) {
  return normalizeCraftMemories(memories)
    .filter((m) => !m.expired && m.status === "active")
    .map((m) => m.text);
}

/* ---------- Multimodal Attachments & URL Fetch (#1) ---------- */
export async function saveAttachment({ name = "file.bin", mime = "application/octet-stream", base64 = "" } = {}) {
  const cleanB64 = String(base64 || "").replace(/^data:[^;]+;base64,/, "");
  const buf = Buffer.from(cleanB64, "base64");
  if (!buf.length) throw new Error("附件内容为空");
  if (buf.length > 8 * 1024 * 1024) throw new Error("单个附件请控制在 8MB 以内");

  const sha8 = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 8);
  const safeName = path.basename(String(name || "attachment")).replace(/[^a-zA-Z0-9._\-\u4e00-\u9fa5]/g, "_").slice(0, 64) || "file";
  const ym = getLocalNow().yearMonth;
  const relPath = `attachments/${ym}/${sha8}-${safeName}`;
  const absPath = await safeResolveReal(relPath);
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  await fs.writeFile(absPath, buf);

  const isImage = String(mime || "").startsWith("image/") || /\.(png|jpe?g|gif|webp)$/i.test(safeName);
  const isText = String(mime || "").startsWith("text/") || /\.(md|txt|csv|json)$/i.test(safeName);
  const allowedImageMime = /^image\/(?:png|jpeg|jpg|gif|webp)$/i.test(String(mime || ""))
    ? String(mime).toLowerCase()
    : "image/jpeg";
  return {
    id: `att-${sha8}`,
    kind: isImage ? "image" : "file",
    name: safeName,
    mime,
    size: buf.length,
    relPath,
    absPath,
    isImage,
    previewDataUrl: isImage && buf.length <= 280_000 ? `data:${allowedImageMime};base64,${buf.toString("base64")}` : null,
    textExcerpt: isText ? buf.toString("utf-8").slice(0, 2600) : "",
  };
}

function isPrivateOrReservedIpv4Bytes(a, b, c, _d) {
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local & metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  return false;
}

function parseIpv6Groups(ipStr) {
  const clean = ipStr.split("%")[0].toLowerCase();
  const dblIdx = clean.indexOf("::");
  if (dblIdx !== -1 && clean.indexOf("::", dblIdx + 2) !== -1) return null;

  const parseSide = (side) => {
    if (!side) return [];
    const tokens = side.split(":");
    const words = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const parts = tok.split(".").map(Number);
        if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        words.push((parts[0] << 8) | parts[1], (parts[2] << 8) | parts[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        words.push(parseInt(tok, 16));
      }
    }
    return words;
  };

  let groups;
  if (dblIdx !== -1) {
    const left = parseSide(clean.slice(0, dblIdx));
    const right = parseSide(clean.slice(dblIdx + 2));
    if (!left || !right) return null;
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    groups = [...left, ...Array(missing).fill(0), ...right];
  } else {
    groups = parseSide(clean);
    if (!groups || groups.length !== 8) return null;
  }
  return groups;
}

export function isPrivateOrReservedIp(ipRaw) {
  let ip = String(ipRaw || "").trim();
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  ip = ip.split("%")[0];

  const ver = net.isIP(ip);
  if (ver === 4) {
    const [a, b, c, d] = ip.split(".").map(Number);
    return isPrivateOrReservedIpv4Bytes(a, b, c, d);
  }
  if (ver === 6) {
    const g = parseIpv6Groups(ip);
    if (!g) return true;
    const allZero = g.every((w) => w === 0);
    if (allZero) return true; // ::
    const isLoopback = g.slice(0, 7).every((w) => w === 0) && g[7] === 1;
    if (isLoopback) return true; // ::1

    // IPv4-mapped IPv6 (::ffff:0:0/96) or IPv4-compatible IPv6 (::/96)
    const prefixZero = g.slice(0, 5).every((w) => w === 0);
    if (prefixZero && (g[5] === 0xffff || g[5] === 0)) {
      const a = (g[6] >> 8) & 0xff;
      const b = g[6] & 0xff;
      const c = (g[7] >> 8) & 0xff;
      const d = g[7] & 0xff;
      return isPrivateOrReservedIpv4Bytes(a, b, c, d);
    }
    // NAT64 well-known prefix 64:ff9b::/96
    if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      const a = (g[6] >> 8) & 0xff;
      const b = g[6] & 0xff;
      const c = (g[7] >> 8) & 0xff;
      const d = g[7] & 0xff;
      return isPrivateOrReservedIpv4Bytes(a, b, c, d);
    }

    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local
    if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    return false;
  }
  return true;
}

async function resolveAndValidateUrlTarget(rawUrl, lookupFn) {
  let u;
  try {
    u = new URL(String(rawUrl || "").trim());
  } catch {
    throw new Error("请输入有效的 http:// 或 https:// 网页链接");
  }
  if (!["http:", "https:"].includes(u.protocol)) {
    throw new Error("仅支持 http / https 网页链接");
  }
  if (u.username || u.password) {
    throw new Error("URL 不允许包含用户名或密码凭据");
  }
  const rawHost = u.hostname;
  const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  if (!host) {
    throw new Error("网页链接缺少有效主机名");
  }
  if (/^(?:localhost|.*\.localhost|localhost\.localdomain)$/i.test(host)) {
    throw new Error("禁止访问本地主机地址");
  }

  const ipVer = net.isIP(host);
  if (ipVer !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error(`禁止访问内网或保留地址 (${host})`);
    }
    return { url: u, host, pinned: { address: host, family: ipVer } };
  }

  const lookupRes = await lookupFn(host, { all: true });
  const records = Array.isArray(lookupRes)
    ? lookupRes
    : lookupRes && typeof lookupRes === "object"
    ? [lookupRes]
    : typeof lookupRes === "string"
    ? [{ address: lookupRes, family: net.isIP(lookupRes) }]
    : [];

  if (!records.length) {
    throw new Error(`无法解析域名: ${host}`);
  }
  for (const rec of records) {
    const addr = String(rec?.address || "").trim();
    if (!addr || net.isIP(addr) === 0 || isPrivateOrReservedIp(addr)) {
      throw new Error(`禁止访问解析到内网或保留地址的域名 (${host} -> ${addr || "unknown"})`);
    }
  }
  const first = records[0];
  return {
    url: u,
    host,
    pinned: { address: first.address, family: first.family || net.isIP(first.address) },
  };
}

function executePinnedHttpRequest(u, pinned, { httpImpl, httpsImpl, maxBytes, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const mod = u.protocol === "https:" ? httpsImpl : httpImpl;
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };

    const req = mod.request(
      {
        protocol: u.protocol,
        hostname: u.hostname.replace(/^\[|\]$/g, ""),
        port: u.port || (u.protocol === "https:" ? 443 : 80),
        path: u.pathname + u.search,
        method: "GET",
        headers: {
          "User-Agent": "Mozilla/5.0 (compatible; GeminiBot/6.0)",
          Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8",
        },
        lookup: (_hostname, opts, cb) => {
          if (opts?.all) {
            cb(null, [{ address: pinned.address, family: pinned.family }]);
          } else {
            cb(null, pinned.address, pinned.family);
          }
        },
      },
      (res) => {
        const statusCode = res.statusCode || 0;
        if ([301, 302, 303, 307, 308].includes(statusCode)) {
          const location = res.headers?.location;
          res.resume();
          finish(null, { redirect: true, statusCode, location });
          return;
        }
        if (statusCode < 200 || statusCode >= 300) {
          res.resume();
          finish(new Error(`网页抓取返回 HTTP ${statusCode}`));
          return;
        }
        const contentLen = Number(res.headers?.["content-length"]);
        if (Number.isFinite(contentLen) && contentLen > maxBytes) {
          res.destroy();
          req.destroy();
          finish(new Error("网页内容大小超过 2MB 上限"));
          return;
        }

        const chunks = [];
        let totalBytes = 0;
        res.on("data", (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > maxBytes) {
            res.destroy();
            req.destroy();
            finish(new Error("网页内容大小超过 2MB 上限"));
            return;
          }
          chunks.push(buf);
        });
        res.on("end", () => {
          finish(null, {
            redirect: false,
            statusCode,
            body: Buffer.concat(chunks).toString("utf-8"),
          });
        });
        res.on("error", (err) => finish(err));
      }
    );

    const timer = setTimeout(() => {
      req.destroy(new Error("网页抓取超时（超过 12 秒）"));
      finish(new Error("网页抓取超时（超过 12 秒）"));
    }, Math.max(50, timeoutMs));

    req.on("error", (err) => finish(err));
    req.end();
  });
}

export async function fetchUrlSummary(
  rawUrl,
  {
    lookupFn = dns.lookup,
    requestImpl = null,
    maxRedirects = 3,
    maxBytes = 2 * 1024 * 1024,
    timeoutMs = 12_000,
  } = {}
) {
  const httpImpl = requestImpl?.http || http;
  const httpsImpl = requestImpl?.https || https;
  const deadline = Date.now() + timeoutMs;
  let currentUrl = String(rawUrl || "").trim();
  let redirects = 0;
  let finalResult = null;
  let finalUrlObj = null;

  while (true) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error("网页抓取超时（超过 12 秒）");
    }
    const { url, pinned } = await resolveAndValidateUrlTarget(currentUrl, lookupFn);
    const res = await executePinnedHttpRequest(url, pinned, {
      httpImpl,
      httpsImpl,
      maxBytes,
      timeoutMs: remainingMs,
    });
    if (res.redirect) {
      if (!res.location) {
        throw new Error(`网页重定向 (HTTP ${res.statusCode}) 缺少 Location 头`);
      }
      if (redirects >= maxRedirects) {
        throw new Error(`网页重定向次数超过限制（最多 ${maxRedirects} 次）`);
      }
      redirects += 1;
      currentUrl = new URL(String(res.location), url).toString();
      continue;
    }
    finalResult = res;
    finalUrlObj = url;
    break;
  }

  const html = finalResult.body || "";
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = (titleMatch?.[1] || finalUrlObj.hostname).replace(/\s+/g, " ").trim().slice(0, 120);
  const cleanBody = html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/\s+/g, " ")
    .trim();

  return {
    id: `url-${crypto.createHash("sha1").update(finalUrlObj.toString()).digest("hex").slice(0, 8)}`,
    kind: "url",
    name: title,
    url: finalUrlObj.toString(),
    snippet: cleanBody.slice(0, 220),
    textExcerpt: cleanBody.slice(0, 3500),
  };
}

/* ---------- Timeline Universal Calendar Index (按月分片 state/timeline/YYYY-MM.json) ---------- */
const MONTH_FILE_RE = /^(\d{4}-\d{2})\.json$/;

export function getTimelineDir(workspaceDir = getWorkspaceDir()) {
  return path.join(workspaceDir, "state", "timeline");
}

export function getTimelineMonthPath(yearMonth, workspaceDir = getWorkspaceDir()) {
  const ym = /^\d{4}-\d{2}$/.test(String(yearMonth || "")) ? String(yearMonth) : getLocalNow().yearMonth;
  return path.join(getTimelineDir(workspaceDir), `${ym}.json`);
}

function getLegacyTimelinePath(workspaceDir = getWorkspaceDir()) {
  return path.join(workspaceDir, "state", "timeline.json");
}

function getTimelineMigratedMarkerPath(workspaceDir = getWorkspaceDir()) {
  return path.join(getTimelineDir(workspaceDir), ".migrated.json");
}

const isTimelineShape = (v) =>
  Array.isArray(v) || (Boolean(v) && typeof v === "object" && !Array.isArray(v) && Array.isArray(v.items));

function unwrapTimeline(raw) {
  return Array.isArray(raw) ? raw : raw.items;
}

function extractYearMonth(dateStr) {
  const s = String(dateStr || "").trim();
  return /^\d{4}-\d{2}/.test(s) ? s.slice(0, 7) : getLocalNow().yearMonth;
}

function sortTimelineDesc(list) {
  list.sort((a, b) => (String(b.date || "") + String(b.time || "")).localeCompare(String(a.date || "") + String(a.time || "")));
  return list;
}

async function listTimelineMonths(workspaceDir = getWorkspaceDir()) {
  const dir = getTimelineDir(workspaceDir);
  const ents = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  const months = [];
  for (const ent of ents) {
    if (!ent.isFile()) continue;
    const m = ent.name.match(MONTH_FILE_RE);
    if (m) months.push(m[1]);
  }
  return months.sort((a, b) => b.localeCompare(a));
}

async function readUnmigratedLegacyTimeline(workspaceDir = getWorkspaceDir()) {
  const legacyPath = getLegacyTimelinePath(workspaceDir);
  if (!fsSync.existsSync(legacyPath)) return [];
  const markerPath = getTimelineMigratedMarkerPath(workspaceDir);
  if (fsSync.existsSync(markerPath)) {
    try {
      const [st, marker] = await Promise.all([
        fs.stat(legacyPath),
        fs.readFile(markerPath, "utf-8").then((s) => JSON.parse(s)),
      ]);
      if (marker && marker.sourceMtimeMs === st.mtimeMs && marker.sourceSize === st.size) {
        return [];
      }
    } catch {}
  }
  const raw = await readJsonStrict(legacyPath, { fallback: () => [], validate: isTimelineShape });
  return unwrapTimeline(raw);
}

async function readMonthUnlocked(ym, workspaceDir = getWorkspaceDir(), legacyItemsForMonth = null) {
  const monthPath = getTimelineMonthPath(ym, workspaceDir);
  let missing = false;
  const raw = await readJsonStrict(monthPath, {
    validate: isTimelineShape,
    fallback: () => {
      missing = true;
      return null;
    },
  });
  if (!missing) {
    return { items: unwrapTimeline(raw), existsOnDisk: true };
  }
  if (Array.isArray(legacyItemsForMonth)) {
    return { items: [...legacyItemsForMonth], existsOnDisk: false };
  }
  const allLegacy = await readUnmigratedLegacyTimeline(workspaceDir);
  return {
    items: allLegacy.filter((x) => extractYearMonth(x?.date) === ym),
    existsOnDisk: false,
  };
}

async function writeMonthUnlocked(ym, items, workspaceDir = getWorkspaceDir()) {
  const monthPath = getTimelineMonthPath(ym, workspaceDir);
  const sorted = sortTimelineDesc([...items]);
  await atomicWriteJson(monthPath, {
    schema: "geminibot.timeline",
    version: 2,
    yearMonth: ym,
    items: sorted,
  });
  return sorted;
}

export async function loadTimeline({ workspaceDir = getWorkspaceDir() } = {}) {
  const months = await listTimelineMonths(workspaceDir);
  const migratedSet = new Set(months);
  const byId = new Map();
  const out = [];

  for (const ym of months) {
    const monthPath = getTimelineMonthPath(ym, workspaceDir);
    const items = await withFileLock(monthPath, async () => {
      const res = await readMonthUnlocked(ym, workspaceDir, []);
      return res.items;
    });
    for (const item of items) {
      if (item?.id) byId.set(item.id, item);
      out.push(item);
    }
  }

  const legacyItems = await readUnmigratedLegacyTimeline(workspaceDir);
  for (const item of legacyItems) {
    const ym = extractYearMonth(item?.date);
    if (migratedSet.has(ym)) continue;
    if (item?.id && byId.has(item.id)) continue;
    if (item?.id) byId.set(item.id, item);
    out.push(item);
  }

  return sortTimelineDesc(out);
}

export async function saveTimeline(items, { workspaceDir = getWorkspaceDir() } = {}) {
  const list = Array.isArray(items) ? items : [];
  const byMonth = new Map();
  for (const item of list) {
    const ym = extractYearMonth(item?.date);
    if (!byMonth.has(ym)) byMonth.set(ym, []);
    byMonth.get(ym).push(item);
  }
  for (const [ym, ymItems] of byMonth.entries()) {
    const monthPath = getTimelineMonthPath(ym, workspaceDir);
    await withFileLock(monthPath, () => writeMonthUnlocked(ym, ymItems, workspaceDir));
  }
}

export async function appendTimelineEntry(entry, { workspaceDir = getWorkspaceDir() } = {}) {
  const { date, hhmm } = getLocalNow();
  const norm = {
    id: entry.id || `tl-${Date.now()}-${crypto.randomUUID().slice(0, 5)}`,
    date: entry.date || date,
    time: entry.time || hhmm,
    domain: entry.domain || "records",
    roleId: entry.roleId || "",
    roleName: entry.roleName || "工作室",
    headline: String(entry.headline || "新记录").trim().slice(0, 48),
    bullets: Array.isArray(entry.bullets) ? entry.bullets.slice(0, 4) : [],
    relPath: entry.relPath || null,
    threadId: entry.threadId || entry.roleId || null,
    unread: Boolean(entry.unread),
  };
  const ym = extractYearMonth(norm.date);
  const monthPath = getTimelineMonthPath(ym, workspaceDir);

  await withFileLock(monthPath, async () => {
    const { items: list } = await readMonthUnlocked(ym, workspaceDir);
    const dupIdx = list.findIndex(
      (x) => x.date === norm.date && x.domain === norm.domain && ((norm.relPath && x.relPath === norm.relPath) || x.headline === norm.headline)
    );
    if (dupIdx !== -1) {
      list[dupIdx] = { ...list[dupIdx], ...norm, id: list[dupIdx].id };
    } else {
      list.unshift(norm);
    }
    await writeMonthUnlocked(ym, list, workspaceDir);
  });

  return norm;
}

export async function getCalendarMonthData({ yearMonth, domain = "all" } = {}) {
  const rawYm = yearMonth !== undefined && yearMonth !== null ? String(yearMonth).trim() : "";
  if (rawYm && !/^\d{4}-(0[1-9]|1[0-2])$/.test(rawYm)) {
    throw new Error(`非法年月格式（需为 YYYY-MM）：${rawYm}`);
  }
  const [all, diaries] = await Promise.all([loadTimeline(), listMdFiles("diaries/entries", true)]);
  const ym = rawYm || getLocalNow().yearMonth;
  const monthsSet = new Set(
    all
      .map((x) => String(x.date || "").slice(0, 7))
      .filter((m) => /^\d{4}-(0[1-9]|1[0-2])$/.test(m))
  );
  for (const d of diaries) {
    if (d.date && /^\d{4}-(0[1-9]|1[0-2])/.test(d.date)) monthsSet.add(d.date.slice(0, 7));
  }
  monthsSet.add(ym);
  const availableMonths = [...monthsSet].sort((a, b) => b.localeCompare(a));

  const filtered = all.filter((x) => {
    const matchMonth = String(x.date || "").startsWith(ym);
    const matchDomain = domain === "all" || x.domain === domain;
    return matchMonth && matchDomain;
  });

  const unreadAll = all.filter((x) => x.unread);
  const unreadDates = [...new Set(unreadAll.map((x) => x.date))].sort();

  const days = {};
  for (const item of filtered) {
    days[item.date] ||= [];
    days[item.date].push(item);
  }

  const diaryMetaByDate = {};
  for (const d of diaries) {
    if (!d.date || !d.date.startsWith(ym)) continue;
    if (!diaryMetaByDate[d.date]) {
      diaryMetaByDate[d.date] = {
        relPath: d.relPath,
        date: d.date,
        title: d.title,
        mood: d.mood ?? null,
        private: Boolean(d.private),
      };
    }
  }

  return {
    yearMonth: ym,
    availableMonths,
    days,
    diaryMetaByDate,
    totalCount: filtered.length,
    unreadStats: {
      count: unreadAll.length,
      daysCount: unreadDates.length,
      startDate: unreadDates[0] || null,
      endDate: unreadDates[unreadDates.length - 1] || null,
    },
  };
}

export async function getCalendarYearData({ year, domain = "all", workspaceDir = getWorkspaceDir() } = {}) {
  const rawYear = year !== undefined && year !== null ? String(year).trim() : "";
  if (rawYear && !/^\d{4}$/.test(rawYear)) {
    throw new Error(`非法年份格式（需为 YYYY）：${rawYear}`);
  }
  const [all, diaries] = await Promise.all([
    loadTimeline({ workspaceDir }),
    listMdFiles("diaries/entries", true, { workspaceDir }),
  ]);
  const targetYear = rawYear || getLocalNow().year;

  const yearsSet = new Set([targetYear]);
  for (const it of all) {
    const y = String(it?.date || "").slice(0, 4);
    if (/^\d{4}$/.test(y)) yearsSet.add(y);
  }
  for (const d of diaries) {
    const y = String(d?.date || "").slice(0, 4);
    if (/^\d{4}$/.test(y)) yearsSet.add(y);
  }
  const availableYears = [...yearsSet].sort((a, b) => b.localeCompare(a));

  const yearTl = all.filter((x) => {
    const matchY = String(x?.date || "").startsWith(`${targetYear}-`);
    const matchD = domain === "all" || x?.domain === domain;
    return matchY && matchD;
  });
  const yearDiaries = diaries.filter((d) => String(d?.date || "").startsWith(`${targetYear}-`));

  // 若存在月度摘要文件，读取标题作为主题参考（严格经 safeResolveReal 校验路径边界）
  const monthlyDigestMap = new Map();
  const monthlyDigestDir = await safeResolveReal("digests/monthly", workspaceDir).catch(() => null);
  const digestEnts = monthlyDigestDir
    ? await fs.readdir(monthlyDigestDir, { withFileTypes: true }).catch(() => [])
    : [];
  for (const ent of digestEnts) {
    if (!ent.isFile() || ent.isSymbolicLink() || ent.name.startsWith(".")) continue;
    const fn = ent.name;
    if (!fn.startsWith(`${targetYear}-`) || !fn.endsWith(".md")) continue;
    const ym = fn.slice(0, 7);
    const fp = await safeResolveReal(`digests/monthly/${fn}`, workspaceDir).catch(() => null);
    if (!fp) continue;
    const raw = await fs.readFile(fp, "utf-8").catch(() => "");
    if (!raw) continue;
    const { body } = parseDiaryFrontmatter(raw);
    const title = (body.match(/^#\s+(.+)$/m)?.[1] || "").trim();
    if (title) monthlyDigestMap.set(ym, title);
  }

  const dailyHeatmap = {};
  const activeDaysAll = new Set();
  for (const it of yearTl) {
    if (!it?.date) continue;
    dailyHeatmap[it.date] = (dailyHeatmap[it.date] || 0) + 1;
    activeDaysAll.add(it.date);
  }
  for (const d of yearDiaries) {
    if (!d?.date) continue;
    if (!dailyHeatmap[d.date]) dailyHeatmap[d.date] = 1;
    activeDaysAll.add(d.date);
  }

  const months = [];
  let yearMoodSum = 0;
  let yearMoodCount = 0;

  for (let m = 1; m <= 12; m++) {
    const mm = String(m).padStart(2, "0");
    const ym = `${targetYear}-${mm}`;
    const mTl = yearTl.filter((x) => String(x.date || "").startsWith(ym));
    const mDiaries = yearDiaries.filter((d) => String(d.date || "").startsWith(ym));
    const activeSet = new Set([
      ...mTl.map((x) => x.date).filter(Boolean),
      ...mDiaries.map((d) => d.date).filter(Boolean),
    ]);
    const moods = mDiaries
      .map((d) => d.mood)
      .filter((v) => v !== null && v !== undefined && Number.isInteger(Number(v)) && Number(v) >= 1 && Number(v) <= 5)
      .map(Number);
    const moodCount = moods.length;
    const avgMood = moodCount ? Number((moods.reduce((a, b) => a + b, 0) / moodCount).toFixed(2)) : null;
    yearMoodSum += moods.reduce((a, b) => a + b, 0);
    yearMoodCount += moodCount;

    const themeSummary =
      monthlyDigestMap.get(ym) ||
      mDiaries[0]?.title ||
      mTl[0]?.headline ||
      "";

    months.push({
      yearMonth: ym,
      month: mm,
      recordCount: mTl.length,
      diaryCount: mDiaries.length,
      activeDaysCount: activeSet.size,
      avgMood,
      moodCount,
      themeSummary,
    });
  }

  return {
    year: targetYear,
    availableYears,
    domain,
    totalRecords: yearTl.length,
    totalDiaries: yearDiaries.length,
    activeDaysTotal: activeDaysAll.size,
    avgMoodYear: yearMoodCount ? Number((yearMoodSum / yearMoodCount).toFixed(2)) : null,
    months,
    dailyHeatmap,
  };
}

export async function markTimelineRead({ yearMonth, date, ids } = {}, { workspaceDir = getWorkspaceDir() } = {}) {
  let targetMonths;
  if (date && /^\d{4}-\d{2}/.test(String(date))) {
    targetMonths = [String(date).slice(0, 7)];
  } else if (yearMonth && /^\d{4}-\d{2}$/.test(String(yearMonth))) {
    targetMonths = [String(yearMonth)];
  } else {
    const diskMonths = await listTimelineMonths(workspaceDir);
    const legacyItems = await readUnmigratedLegacyTimeline(workspaceDir);
    const monthSet = new Set(diskMonths);
    for (const it of legacyItems) monthSet.add(extractYearMonth(it?.date));
    targetMonths = [...monthSet];
  }

  let changed = 0;
  for (const ym of targetMonths) {
    const monthPath = getTimelineMonthPath(ym, workspaceDir);
    await withFileLock(monthPath, async () => {
      const { items } = await readMonthUnlocked(ym, workspaceDir);
      let monthChanged = 0;
      for (const item of items) {
        if (!item.unread) continue;
        if (Array.isArray(ids) && !ids.includes(item.id)) continue;
        if (date && item.date !== date) continue;
        if (yearMonth && !String(item.date || "").startsWith(yearMonth)) continue;
        item.unread = false;
        monthChanged++;
      }
      if (monthChanged > 0) {
        changed += monthChanged;
        await writeMonthUnlocked(ym, items, workspaceDir);
      }
    });
  }

  const all = await loadTimeline({ workspaceDir });
  return { changed, unreadRemaining: all.filter((x) => x.unread).length };
}

/* ---------- Pinned Artifacts Library (📌 成品库) ---------- */
const isArtifactsShape = (v) =>
  Array.isArray(v) || (Boolean(v) && typeof v === "object" && !Array.isArray(v) && Array.isArray(v.items));

function unwrapArtifacts(raw) {
  return Array.isArray(raw) ? raw : raw.items;
}

async function loadArtifactsUnlocked(artPath) {
  const raw = await readJsonStrict(artPath, {
    fallback: () => [],
    validate: isArtifactsShape,
  });
  return unwrapArtifacts(raw);
}

async function saveArtifactsUnlocked(artPath, list) {
  const items = Array.isArray(list) ? list : [];
  await atomicWriteJson(artPath, { schema: "geminibot.artifacts", version: 2, items });
  return items;
}

export async function loadArtifacts({ workspaceDir = getWorkspaceDir() } = {}) {
  const artPath = getStateFilePath("artifacts.json", workspaceDir);
  return withFileLock(artPath, () => loadArtifactsUnlocked(artPath));
}

export async function saveArtifacts(list) {
  const artPath = getStateFilePath("artifacts.json");
  return withFileLock(artPath, () => saveArtifactsUnlocked(artPath, list));
}

export async function addArtifact({ title, category = "成稿沉淀", content = "", sourceRoleId = "", sourceRoleName = "", sourceThreadId = "" }) {
  const artPath = getStateFilePath("artifacts.json");
  const item = {
    id: `art-${Date.now()}-${crypto.randomUUID().slice(0, 5)}`,
    title: String(title || "未命名成品").trim().slice(0, 80),
    category: String(category || "成稿沉淀").trim(),
    content: String(content || "").trim(),
    sourceRoleId,
    sourceRoleName,
    sourceThreadId,
    createdAt: getLocalDate(),
    ts: Date.now(),
  };
  return withFileLock(artPath, async () => {
    const list = await loadArtifactsUnlocked(artPath);
    list.unshift(item);
    await saveArtifactsUnlocked(artPath, list);
    return item;
  });
}

export async function deleteArtifact(id) {
  const artPath = getStateFilePath("artifacts.json");
  return withFileLock(artPath, async () => {
    const list = (await loadArtifactsUnlocked(artPath)).filter((x) => x.id !== id);
    await saveArtifactsUnlocked(artPath, list);
    return list;
  });
}

const MAX_MD_FILE_SUMMARY_CACHE = 1024;
const mdFileSummaryCache = new Map();

export async function listMdFiles(subDir, sortDesc = true, { workspaceDir = getWorkspaceDir() } = {}) {
  const dir = safeResolve(subDir, workspaceDir);
  const names = await fs.readdir(dir).catch(() => []);
  const mdNames = names.filter((fn) => fn.endsWith(".md"));
  if (!mdNames.length) return [];

  const parsedItems = await Promise.all(
    mdNames.map(async (fn) => {
      const fp = path.join(dir, fn);
      const st = await fs.stat(fp).catch(() => null);
      if (!st) return null;
      const cacheKey = `${fp}::${subDir}`;
      const hit = mdFileSummaryCache.get(cacheKey);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
        return { ...hit.item, tags: [...hit.item.tags] };
      }
      const raw = await fs.readFile(fp, "utf-8").catch(() => null);
      if (raw === null) return null;
      const { hasFrontmatter, frontmatter, body } = parseDiaryFrontmatter(raw);
      const firstHeading = (body.match(/^#\s+(.+)$/m)?.[1] || fn.replace(/\.md$/, "")).trim();
      const inlineTags = parseInlineBodyTags(body);
      const tags = [...new Set([...(frontmatter.tags || []), ...inlineTags])];
      const preview = body
        .replace(/^<!--.*?-->\s*/s, "")
        .replace(/^#.*$/gm, "")
        .replace(/[*>`#-]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 120);
      const item = {
        relPath: `${subDir}/${fn}`,
        absPath: fp,
        fileName: fn,
        date: fn.match(/(\d{4}-\d{2}-\d{2})/)?.[1] || frontmatter.date || "",
        title: firstHeading,
        tags,
        mood: hasFrontmatter ? frontmatter.mood : null,
        private: hasFrontmatter ? Boolean(frontmatter.private) : false,
        preview,
        mtimeMs: st.mtimeMs,
      };
      if (mdFileSummaryCache.size >= MAX_MD_FILE_SUMMARY_CACHE && !mdFileSummaryCache.has(cacheKey)) {
        const oldestKey = mdFileSummaryCache.keys().next().value;
        if (oldestKey !== undefined) mdFileSummaryCache.delete(oldestKey);
      }
      mdFileSummaryCache.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, item });
      return { ...item, tags: [...item.tags] };
    })
  );

  const out = parsedItems.filter(Boolean);
  out.sort((a, b) =>
    sortDesc
      ? b.fileName.localeCompare(a.fileName, "zh-CN")
      : a.fileName.localeCompare(b.fileName, "zh-CN")
  );
  return out;
}

export async function getDrawerIndex({ workspaceDir = getWorkspaceDir() } = {}) {
  const [diaries, dailyReports, topicCards, artifacts, timeline] = await Promise.all([
    listMdFiles("diaries/entries", true, { workspaceDir }),
    listMdFiles("topics/daily", true, { workspaceDir }),
    loadTopicCards({ workspaceDir }),
    loadArtifacts({ workspaceDir }),
    loadTimeline({ workspaceDir }),
  ]);
  const unreadTimeline = timeline.filter((t) => t.unread).length;
  return {
    workspaceDir,
    counts: {
      diaries: diaries.length,
      dailyReports: dailyReports.length,
      topicsTodo: topicCards.filter((c) => !["done", "published"].includes(c.status)).length,
      artifacts: artifacts.length,
      unreadTimeline,
    },
    diaries,
    dailyReports,
    topicCards,
    artifacts,
  };
}

async function searchWorkspaceDocsFallback(query, workspaceDir = getWorkspaceDir()) {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return [];
  const [diaries, dailyReports, archives] = await Promise.all([
    listMdFiles("diaries/entries", true, { workspaceDir }),
    listMdFiles("topics/daily", true, { workspaceDir }),
    listMdFiles("archive/transcripts-md", false, { workspaceDir }),
  ]);
  const docs = [
    ...diaries.map((d) => ({ ...d, group: "记录" })),
    { relPath: "topics/灵感选题库.md", title: "灵感选题库与创作者画像", group: "看板" },
    ...dailyReports.map((d) => ({ ...d, group: "简报" })),
    ...archives.map((d) => ({ ...d, group: "归档" })),
  ];
  const results = [];
  for (const doc of docs) {
    try {
      const text = await fs.readFile(safeResolve(doc.relPath, workspaceDir), "utf-8");
      const pos = text.toLowerCase().indexOf(q);
      if (pos !== -1 || doc.title.toLowerCase().includes(q)) {
        const start = Math.max(0, (pos === -1 ? 0 : pos) - 40);
        results.push({
          relPath: doc.relPath,
          title: doc.title,
          group: doc.group,
          private: Boolean(doc.private),
          snippet: text.slice(start, start + 140).replace(/\s+/g, " "),
        });
        if (results.length >= 36) break;
      }
    } catch {}
  }
  return results;
}

export async function searchWorkspaceDocs(
  query,
  { workspaceDir = getWorkspaceDir(), kinds = null, dateFrom = null, dateTo = null, limit = 36 } = {}
) {
  const raw = String(query || "").trim();
  if (!raw) return [];
  try {
    await syncWorkspaceIndex({ workspaceDir });
    const defaultKinds = ["diary", "brief", "digest", "archive", "decision", "ai_work_review", "topic"];
    const allowedKinds = Array.isArray(kinds) && kinds.length
      ? kinds.filter((k) => k && k !== "kb")
      : defaultKinds;
    const out = await searchAll({
      query: raw,
      kinds: allowedKinds.length ? allowedKinds : defaultKinds,
      dateFrom,
      dateTo,
      limit: limit || 36,
      workspaceDir,
    });
    return out.results
      .filter((r) => r.relPath && !r.relPath.startsWith("state/"))
      .map((r) => ({
        relPath: r.relPath,
        title: r.title,
        group: r.group,
        snippet: r.snippet,
        kind: r.kind,
        date: r.date,
        private: Boolean(r.private || r.meta?.private),
        score: r.score,
      }));
  } catch (err) {
    log.warn("索引全文检索失败，已回退目录扫描", { error: err?.message });
    return searchWorkspaceDocsFallback(raw, workspaceDir);
  }
}

async function searchReferenceSnippetsFallback(query = "", workspaceDir = getWorkspaceDir()) {
  const q = String(query || "").trim().toLowerCase();
  const [diaries, dailyReports, topicCards, artifacts] = await Promise.all([
    listMdFiles("diaries/entries", true, { workspaceDir }),
    listMdFiles("topics/daily", true, { workspaceDir }),
    loadTopicCards({ workspaceDir }),
    loadArtifacts({ workspaceDir }),
  ]);
  const pool = [
    ...artifacts.map((a) => ({
      id: a.id,
      kind: "成品",
      label: a.title,
      date: a.createdAt || "",
      snippet: a.content.slice(0, 120),
      fullText: a.content.slice(0, 1500),
    })),
    ...diaries
      .filter((d) => !d.private)
      .slice(0, 18)
      .map((d) => ({
        id: d.relPath,
        kind: "记录",
        label: d.title,
        date: d.date,
        snippet: d.preview,
        fullText: d.preview,
        relPath: d.relPath,
      })),
    ...dailyReports.slice(0, 15).map((d) => ({
      id: d.relPath,
      kind: "简报",
      label: d.title,
      date: d.date,
      snippet: d.preview,
      fullText: d.preview,
      relPath: d.relPath,
    })),
    ...topicCards.slice(0, 20).map((t) => ({
      id: t.id,
      kind: "看板",
      label: t.title,
      date: t.createdAt || "",
      snippet: t.note || t.category,
      fullText: `${t.title}${t.note ? `（${t.note}）` : ""}`,
    })),
  ];

  const hits = pool
    .filter((x) => !q || `${x.kind} ${x.label} ${x.date} ${x.snippet}`.toLowerCase().includes(q))
    .slice(0, 12);

  for (const h of hits) {
    if (h.relPath) {
      try {
        h.fullText = (await fs.readFile(safeResolve(h.relPath, workspaceDir), "utf-8")).slice(0, 1800);
      } catch {}
    }
  }
  return hits;
}

export async function searchReferenceSnippets(query = "", { workspaceDir = getWorkspaceDir() } = {}) {
  const raw = String(query || "").trim();
  if (!raw) {
    return searchReferenceSnippetsFallback("", workspaceDir);
  }
  try {
    await syncWorkspaceIndex({ workspaceDir });
    const out = await searchAll({
      query: raw,
      kinds: ["artifact", "diary", "brief", "digest", "decision", "ai_work_review", "topic", "archive"],
      limit: 12,
      excludePrivate: true,
      workspaceDir,
    });
    return out.results
      .filter((r) => !r.private && !r.meta?.private)
      .map((r) => {
      const refId = r.meta?.artifactId || r.meta?.topicId || (r.relPath && !r.relPath.startsWith("state/") ? r.relPath : r.docId);
      const isDrawerDoc = Boolean(r.relPath && !r.relPath.startsWith("state/"));
      return {
        id: refId,
        kind: r.group || r.kind,
        label: r.title,
        date: r.date || "",
        snippet: r.snippet,
        fullText: String(r.body || r.snippet || "").slice(0, 1800),
        ...(isDrawerDoc ? { relPath: r.relPath } : {}),
      };
    });
  } catch (err) {
    log.warn("索引引用检索失败，已回退内存筛选", { error: err?.message });
    return searchReferenceSnippetsFallback(raw, workspaceDir);
  }
}

function isCleanHeadline(str) {
  const s = String(str || "").replace(/^[#>*\s"'「【]+|[：:。\s"'」】]+$/g, "").trim();
  if (s.length < 6) return false;
  if (/^[，。、；：！？,.;:]/.test(s)) return false;
  if (/^(以及|但是|不过|同时|另外|此外|而且|或者|总结|核心|看点)$/.test(s)) return false;
  if (["一、今日热点资讯", "二、选题建议", "三、今天最推荐", "三、今日最推荐", "测评长视频", "口播短视频"].includes(s)) return false;
  return true;
}

export async function cleanTimelineHeadlines({ workspaceDir = getWorkspaceDir() } = {}) {
  const months = await listTimelineMonths(workspaceDir);
  let dirtyAny = false;
  let totalCount = 0;
  for (const ym of months) {
    const monthPath = getTimelineMonthPath(ym, workspaceDir);
    await withFileLock(monthPath, async () => {
      const { items } = await readMonthUnlocked(ym, workspaceDir, []);
      totalCount += items.length;
      let dirty = false;
      for (const item of items) {
        if (!isCleanHeadline(item.headline)) {
          const alt = (item.bullets || []).find((b) => isCleanHeadline(b)) || `${item.date || ""} ${item.roleName || "工作室"} 动态`;
          item.headline = String(alt).replace(/[《》#*`]/g, "").trim().slice(0, 48);
          dirty = true;
        }
        if (Array.isArray(item.bullets)) {
          const cleanBullets = item.bullets.filter((b) => isCleanHeadline(b));
          if (cleanBullets.length !== item.bullets.length) {
            item.bullets = cleanBullets;
            dirty = true;
          }
        }
      }
      if (dirty) {
        dirtyAny = true;
        await writeMonthUnlocked(ym, items, workspaceDir);
      }
    });
  }
  return { cleaned: dirtyAny, count: totalCount };
}

export function extractMagazineMeta(txt) {
  const s = String(txt || "");
  if (s.length < 1800) return null;
  const mDate = s.match(/(\d{1,2}\s*月\s*\d{1,2}\s*日|\d{4}-\d{2}-\d{2})/);
  const bullets = [];
  const pushClean = (raw) => {
    const b = String(raw || "").replace(/^[#>*\s]+|[：:。\s]+$/g, "").trim();
    if (isCleanHeadline(b) && !bullets.includes(b) && bullets.length < 3) bullets.push(b);
  };
  for (const m of s.matchAll(/《([^》\n]{5,46})》/g)) pushClean(m[1]);
  for (const m of s.matchAll(/^#{2,3}\s+([^\n]{5,48})$/gm)) pushClean(m[1]);
  for (const m of s.matchAll(/\*\*([^*]{6,44})\*\*/g)) pushClean(m[1]);

  return {
    title: `${mDate ? mDate[1] + " · " : ""}长文简报 / 深度调研`,
    bullets,
    charCount: s.length,
  };
}

function maskInlineCodeSpans(text, maskCode) {
  const s = String(text || "");
  let out = "";
  let i = 0;
  const n = s.length;
  while (i < n) {
    if (s[i] !== "`") {
      out += s[i++];
      continue;
    }
    let j = i;
    while (j < n && s[j] === "`") j += 1;
    const k = j - i;

    let pos = j;
    let matchedEnd = -1;
    while (pos < n && s[pos] !== "\r" && s[pos] !== "\n") {
      if (s[pos] === "`") {
        let end = pos;
        while (end < n && s[end] === "`") end += 1;
        if (end - pos === k) {
          matchedEnd = end;
          break;
        }
        pos = end;
      } else {
        pos += 1;
      }
    }

    if (matchedEnd !== -1) {
      out += maskCode(s.slice(i, matchedEnd));
      i = matchedEnd;
    } else {
      out += s.slice(i, j);
      i = j;
    }
  }
  return out;
}

function maskCodeBlocks(text, maskCode) {
  const parts = String(text || "").split(/(\r?\n)/);
  const out = [];
  let i = 0;

  while (i < parts.length) {
    const line = parts[i];
    const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (openMatch) {
      const fence = openMatch[1];
      const fenceChar = fence[0];
      const fenceLen = fence.length;
      const info = openMatch[2] || "";
      // CommonMark §4.5：反引号围栏的 info string 中包含反引号时不视为围栏，留给行内代码扫描处理
      if (!(fenceChar === "`" && info.includes("`"))) {
        const startIdx = i;
        i += 2;
        let closedEndIdx = -1;
        while (i < parts.length) {
          const curLine = parts[i];
          const closeMatch = curLine.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
          if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
            closedEndIdx = i;
            break;
          }
          i += 2;
        }
        if (closedEndIdx !== -1) {
          out.push(maskCode(parts.slice(startIdx, closedEndIdx + 1).join("")));
          if (parts[closedEndIdx + 1]) out.push(parts[closedEndIdx + 1]);
          i = closedEndIdx + 2;
        } else {
          // 直到 EOF 仍未闭合时按 CommonMark §4.5 整块屏蔽至文本末尾
          out.push(maskCode(parts.slice(startIdx).join("")));
          break;
        }
        continue;
      }
    }

    if (/^(?: {4}| {0,3}\t)/.test(line)) {
      const startIdx = i;
      let lastIdx = i;
      i += 2;
      while (i < parts.length && /^(?: {4}| {0,3}\t)/.test(parts[i])) {
        lastIdx = i;
        i += 2;
      }
      out.push(maskCode(parts.slice(startIdx, lastIdx + 1).join("")));
      if (parts[lastIdx + 1]) out.push(parts[lastIdx + 1]);
      continue;
    }

    out.push(line);
    if (parts[i + 1] !== undefined && parts[i + 1] !== "") out.push(parts[i + 1]);
    i += 2;
  }

  return out.join("");
}

export async function applyStructuredTags(rawReply, rawUserInput, ctx = {}) {
  const nonce = crypto.randomUUID().slice(0, 8);
  const preservedCode = [];
  const maskCode = (str) => {
    const token = `<<GB_CODE_${nonce}_${preservedCode.length}>>`;
    preservedCode.push(str);
    return token;
  };
  const unmaskCode = (str) => {
    let out = String(str || "");
    const placeholderRe = new RegExp(`<<GB_CODE_${nonce}_(\\d+)>>`, "g");
    for (let round = 0; round < 5 && placeholderRe.test(out); round += 1) {
      placeholderRe.lastIndex = 0;
      out = out.replace(placeholderRe, (_, idx) => preservedCode[Number(idx)] ?? "");
      placeholderRe.lastIndex = 0;
    }
    return out;
  };

  // 先由逐行 CommonMark 状态机屏蔽围栏/缩进代码块，再扫描单行反引号片段（均在 trim 前保留首行缩进与原始换行符）
  const maskedBlocks = maskCodeBlocks(String(rawReply || ""), maskCode);
  let cleanText = maskInlineCodeSpans(maskedBlocks, maskCode).trim();

  let tagsStripped = false;
  const stripTag = (text, re) => {
    re.lastIndex = 0;
    if (re.test(text)) tagsStripped = true;
    re.lastIndex = 0;
    return text.replace(re, "").trim();
  };

  const cards = [];
  const learnedMemories = [];
  const pendingMemories = [];
  let widget = null;

  const memRe = /<geminibot-memory>([\s\S]*?)<\/geminibot-memory>/gi;
  for (const m of [...cleanText.matchAll(memRe)]) {
    const fact = unmaskCode(m[1] || "").trim();
    if (fact) {
      if (ctx.hasUntrustedSources) pendingMemories.push(fact);
      else learnedMemories.push(fact);
    }
  }
  cleanText = stripTag(cleanText, memRe);

  const widRe = /<geminibot-widget\b([^>]*)(?:\/>|>([\s\S]*?)<\/geminibot-widget>)/gi;
  for (const m of [...cleanText.matchAll(widRe)]) {
    const attrs = unmaskCode(m[1] || "");
    const prompt = attrs.match(/prompt\s*=\s*"([^"]+)"/i)?.[1] || "请选择下一步：";
    const optsRaw = attrs.match(/options\s*=\s*"([^"]+)"/i)?.[1] || unmaskCode(m[2] || "");
    const options = optsRaw
      .split(/[|\n]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => ({ label: s, value: s }));
    if (options.length) {
      widget = { prompt, options, allowCustom: true };
    }
  }
  cleanText = stripTag(cleanText, widRe);

  const diaryRe = /<geminibot-diary\b([^>]*)>([\s\S]*?)<\/geminibot-diary>/gi;
  if (ctx.drawerKind === "diary") {
    for (const m of [...cleanText.matchAll(diaryRe)]) {
      const attrs = unmaskCode(m[1] || "");
      const body = unmaskCode(m[2] || "").trim();
      const dateMatch = attrs.match(/date\s*=\s*"([^"]*)"/i);
      const dt = dateMatch ? normalizeValidDateStr(dateMatch[1], getLocalDate()) : getLocalDate();
      const rawTagList = (attrs.match(/tags\s*=\s*"([^"]+)"/i)?.[1] || "日常记录")
        .split(/[,，·\s]+/)
        .map((t) => t.trim())
        .filter(Boolean);
      const tagList = rawTagList.length ? [...new Set(rawTagList)] : ["日常记录"];
      const tags = tagList.map((t) => `\`${t}\``).join(" · ");
      const relPath = `diaries/entries/${dt}.md`;
      const fp = safeResolve(relPath);
      const wd = getLocalWeekday(dt);
      const verbatim = String(rawUserInput || "").trim().replace(/\n/g, "\n> ");
      const incomingSources = Array.isArray(ctx.sources) ? ctx.sources : [];
      await withFileLock(fp, async () => {
        const prev = await fs.readFile(fp, "utf-8").catch(() => null);
        if (prev !== null) {
          const parsedPrev = parseDiaryFrontmatter(prev);
          const prevTags = parsedPrev.hasFrontmatter && parsedPrev.frontmatter.tags.length
            ? parsedPrev.frontmatter.tags
            : parseInlineBodyTags(parsedPrev.body);
          const mergedFm = {
            date: parsedPrev.frontmatter.date || dt,
            tags: [...new Set([...prevTags, ...tagList])],
            mood: parsedPrev.hasFrontmatter ? parsedPrev.frontmatter.mood : null,
            private: parsedPrev.hasFrontmatter ? Boolean(parsedPrev.frontmatter.private) : false,
            sources: [...new Set([...(parsedPrev.frontmatter.sources || []), ...incomingSources])],
          };
          const prevBody = parsedPrev.body.replace(/^\r?\n+/, "").trimEnd();
          await atomicWriteText(
            fp,
            `${serializeDiaryFrontmatter(mergedFm)}\n\n${prevBody}\n\n---\n\n### 补充记录（${tags}）\n\n## 日记师整理版\n${body}\n\n## 你的原话记录\n> ${verbatim}\n`
          );
        } else {
          const fmBlock = serializeDiaryFrontmatter({
            date: dt,
            tags: tagList,
            mood: null,
            private: false,
            sources: incomingSources,
          });
          await atomicWriteText(
            fp,
            `${fmBlock}\n\n# ${dt}（${wd}）\n**标签**：${tags}\n\n## 日记师整理版\n${body}\n\n## 你的原话记录\n> ${verbatim}\n`
          );
        }
      });
      await appendTimelineEntry({
        date: dt,
        domain: "records",
        roleId: ctx.botId || "",
        roleName: ctx.botName || "日记师",
        headline: body.replace(/\s+/g, " ").slice(0, 40),
        bullets: [body.slice(0, 100)],
        relPath,
        threadId: ctx.threadId || ctx.botId,
        unread: Boolean(ctx.unread),
      });
      cards.push({ kind: "diary", relPath, label: `📖 已收入 ${dt} 记录 · 对照原话` });
    }
  }
  cleanText = stripTag(cleanText, diaryRe);

  const topicRe = /<geminibot-topic\b([^>]*)>([\s\S]*?)<\/geminibot-topic>/gi;
  if (ctx.drawerKind === "topic") {
    for (const m of [...cleanText.matchAll(topicRe)]) {
      const cat = unmaskCode(m[1] || "").match(/category\s*=\s*"([^"]+)"/i)?.[1] || "1分钟思考口播";
      const body = unmaskCode(m[2] || "").trim();
      const [firstLine, ...rest] = body.split(/\n+/);
      const card = await addTopicCard({ title: firstLine, category: cat, note: rest.join(" ") });
      await appendTimelineEntry({
        date: card.createdAt,
        domain: "board",
        roleId: ctx.botId || "",
        roleName: ctx.botName || "选题师",
        headline: card.title,
        bullets: card.note ? [card.note] : [],
        threadId: ctx.threadId || ctx.botId,
        unread: Boolean(ctx.unread),
      });
      cards.push({ kind: "topic", relPath: "topics/灵感选题库.md", label: `💡 已加入看板 · 点击查看` });
    }
  }
  cleanText = stripTag(cleanText, topicRe);

  const dailyRe = /<geminibot-daily\b([^>]*)>([\s\S]*?)<\/geminibot-daily>/gi;
  if (ctx.drawerKind === "topic") {
    for (const m of [...cleanText.matchAll(dailyRe)]) {
      const attrs = unmaskCode(m[1] || "");
      const dateMatch = attrs.match(/date\s*=\s*"([^"]*)"/i);
      const dt = dateMatch ? normalizeValidDateStr(dateMatch[1], getLocalDate()) : getLocalDate();
      const body = unmaskCode(m[2] || "").trim();
      const relPath = `topics/daily/热点日报-${dt}.md`;
      const fp = safeResolve(relPath);
      await withFileLock(fp, () => atomicWriteText(fp, body + "\n"));
      const mag = extractMagazineMeta(body);
      await appendTimelineEntry({
        date: dt,
        domain: "briefs",
        roleId: ctx.botId || "",
        roleName: ctx.botName || "选题师",
        headline: mag?.bullets?.[0] || `${dt} 热点早报`,
        bullets: mag?.bullets || [],
        relPath,
        threadId: ctx.threadId || ctx.botId,
        unread: Boolean(ctx.unread),
      });
      cards.push({ kind: "daily", relPath, label: `📰 打开《${dt} 简报》精读视图` });
    }
  }
  cleanText = stripTag(cleanText, dailyRe);

  let canvasUpdate = null;
  const cvsRe = /<geminibot-canvas\b[^>]*>([\s\S]*?)<\/geminibot-canvas>/gi;
  if (ctx.allowCanvas === true) {
    for (const m of [...cleanText.matchAll(cvsRe)]) {
      const body = unmaskCode(m[1] || "").trim();
      if (body) canvasUpdate = body;
    }
  }
  cleanText = stripTag(cleanText, cvsRe);

  const pendingDecisions = [];
  const decRe = /<geminibot-decision\b([^>]*)(?:\/>|>([\s\S]*?)<\/geminibot-decision>)/gi;
  const validDecKinds = new Set(["decision", "prediction", "commitment"]);
  const defaultReviewAt = addCalendarDays(getLocalDate(), 7);
  for (const m of [...cleanText.matchAll(decRe)]) {
    const attrs = unmaskCode(m[1] || "");
    const rationale = unmaskCode(m[2] || "").trim();
    const rawKind = (
      attrs.match(/\bkind\s*=\s*"([^"]*)"/i)?.[1] ||
      attrs.match(/\bkind\s*=\s*'([^']*)'/i)?.[1] ||
      "decision"
    )
      .trim()
      .toLowerCase();
    const kind = validDecKinds.has(rawKind) ? rawKind : "decision";
    const rawTitle = (
      attrs.match(/\btitle\s*=\s*"([^"]*)"/i)?.[1] ||
      attrs.match(/\btitle\s*=\s*'([^']*)'/i)?.[1] ||
      ""
    ).trim();
    const title = rawTitle || rationale.split(/\n+/)[0]?.slice(0, 60).trim() || "";
    if (!title) continue;
    const rawConf =
      attrs.match(/\bconfidence(?:Pct)?\s*=\s*"([^"]*)"/i)?.[1] ??
      attrs.match(/\bconfidence(?:Pct)?\s*=\s*'([^']*)'/i)?.[1] ??
      attrs.match(/\bconfidence(?:Pct)?\s*=\s*(-?\d+(?:\.\d+)?)/i)?.[1];
    const parsedConf = rawConf !== undefined && String(rawConf).trim() !== "" ? Number(rawConf) : 70;
    const confidencePct = Number.isFinite(parsedConf)
      ? Math.max(0, Math.min(100, Math.round(parsedConf)))
      : 70;
    const rawReviewAt = (
      attrs.match(/\breviewAt\s*=\s*"([^"]*)"/i)?.[1] ||
      attrs.match(/\breviewAt\s*=\s*'([^']*)'/i)?.[1] ||
      ""
    ).trim();
    const reviewAt = normalizeValidDateStr(rawReviewAt, defaultReviewAt);
    pendingDecisions.push({
      id: `pd-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`,
      kind,
      title: title.slice(0, 120),
      confidencePct,
      reviewAt,
      rationale: rationale.slice(0, 800),
      status: "pending",
    });
  }
  cleanText = stripTag(cleanText, decRe);

  const restoredText = unmaskCode(cleanText).trim();
  return {
    cleanText: restoredText,
    tagsStripped,
    cards,
    learnedMemories,
    pendingMemories,
    pendingDecisions,
    widget,
    magazine: extractMagazineMeta(restoredText),
    canvasUpdate,
  };
}
