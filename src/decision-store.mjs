import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  getWorkspaceDir,
  listMdFiles,
  loadTopicCards,
  normalizeValidDateStr,
  parseDiaryFrontmatter,
  safeResolve,
  safeResolveReal,
} from "./drawer-store.mjs";
import { syncWorkspaceIndex } from "./lib/index-db.mjs";
import { createLogger } from "./lib/log.mjs";
import { atomicWriteText, readJsonStrict, withFileLock } from "./lib/storage.mjs";
import { addCalendarDays, getLocalDate, isStrictCalendarDate } from "./lib/time.mjs";

const log = createLogger("decision-store");

export const DECISIONS_DIR_REL = "reviews/decisions";
export const DECISION_KINDS = ["decision", "prediction", "commitment"];
export const DECISION_STATUSES = ["open", "reviewed", "fulfilled", "missed", "cancelled"];

const KIND_LABELS = {
  decision: "重要决策",
  prediction: "概率预测",
  commitment: "个人承诺",
};

const STATUS_LABELS = {
  open: "待复盘",
  reviewed: "已复盘",
  fulfilled: "已兑现",
  missed: "未兑现",
  cancelled: "已取消",
};

const CALIBRATION_BUCKETS = [
  { label: "0–20%", min: 0, max: 20 },
  { label: "21–40%", min: 21, max: 40 },
  { label: "41–60%", min: 41, max: 60 },
  { label: "61–80%", min: 61, max: 80 },
  { label: "81–100%", min: 81, max: 100 },
];

const zhWordSegmenter = new Intl.Segmenter("zh", { granularity: "word" });

const FOCUS_STOP_WORDS = new Set([
  "坚持", "保持", "习惯", "重视", "优先", "喜欢", "关注", "思考", "问题", "事情", "工作", "生活", "日常",
  "每天", "每周", "每月", "自己", "我们", "进行", "提升", "建立", "比较", "需要", "尽量", "避免", "通过",
]);

function isSubPath(target, root) {
  if (process.platform === "win32") {
    const t = target.toLowerCase();
    const r = root.toLowerCase();
    return t === r || t.startsWith(r + path.sep);
  }
  return target === root || target.startsWith(root + path.sep);
}

function unquoteYamlScalar(val) {
  const s = String(val ?? "").trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      return JSON.parse(s);
    } catch {}
    return s.slice(1, -1);
  }
  if (s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

function parseYamlStringArray(rawVal) {
  const s = String(rawVal ?? "").trim();
  if (!s || s === "[]") return [];
  if (s.startsWith("[") && s.endsWith("]")) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr)) {
        return [...new Set(arr.map((x) => String(x ?? "").trim()).filter(Boolean))];
      }
    } catch {}
    const inner = s.slice(1, -1);
    return [...new Set(inner.split(",").map((x) => String(unquoteYamlScalar(x) || "").trim()).filter(Boolean))];
  }
  return [...new Set(s.split(/[,，·]+/).map((x) => String(unquoteYamlScalar(x) || "").trim()).filter(Boolean))];
}

function normalizeKind(raw, { strict = false } = {}) {
  const k = String(raw ?? "decision").trim().toLowerCase();
  if (DECISION_KINDS.includes(k)) return k;
  if (strict) {
    throw new Error(`无效的条目类型：${raw}（仅支持 decision / prediction / commitment）`);
  }
  return "decision";
}

function normalizeStatus(raw, { strict = false } = {}) {
  const s = String(raw ?? "open").trim().toLowerCase();
  if (DECISION_STATUSES.includes(s)) return s;
  if (strict) {
    throw new Error(`无效的状态：${raw}（仅支持 open / reviewed / fulfilled / missed / cancelled）`);
  }
  return "open";
}

function normalizeConfidence(raw, fallback = 70) {
  if (raw === undefined || raw === null || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`置信度必须是 0–100 的数字：${raw}`);
  }
  return Math.max(0, Math.min(100, Math.round(n)));
}

function normalizeOutcome(raw) {
  if (raw === true || raw === "true") return true;
  if (raw === false || raw === "false") return false;
  return null;
}

function requireStrictDate(raw, fieldLabel) {
  const s = String(raw ?? "").trim().replace(/\//g, "-");
  if (!isStrictCalendarDate(s)) {
    throw new Error(`${fieldLabel} 必须是有效的 YYYY-MM-DD 公历日期：${raw}`);
  }
  return s;
}

function buildDecisionSlug(title, id) {
  const cleanTitle = String(title || "")
    .trim()
    .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 32)
    .replace(/^[._-]+|[._-]+$/g, "");
  const baseSlug = cleanTitle || "item";
  const suffix = String(id || crypto.randomUUID()).replace(/[^a-zA-Z0-9]/g, "").slice(-6) || "000001";
  return `${baseSlug}-${suffix}`;
}

async function assertDecisionsDirSafe(workspaceDir) {
  const wsReal = await fs.realpath(path.resolve(workspaceDir)).catch(() => path.resolve(workspaceDir));
  const reviewsAbs = path.join(wsReal, "reviews");
  const decAbs = path.join(reviewsAbs, "decisions");
  let decReal = decAbs;
  for (const dirAbs of [reviewsAbs, decAbs]) {
    const lst = await fs.lstat(dirAbs).catch((err) => {
      if (err?.code === "ENOENT") return null;
      throw err;
    });
    if (lst) {
      if (lst.isSymbolicLink()) {
        throw new Error("Symlink directory under reviews is not allowed");
      }
      if (!lst.isDirectory()) {
        throw new Error("Invalid non-directory under reviews");
      }
      const realDir = await fs.realpath(dirAbs);
      if (!isSubPath(realDir, wsReal)) {
        throw new Error("Directory outside geminibot workspace is not allowed");
      }
      if (dirAbs === decAbs) {
        decReal = realDir;
      }
    }
  }
  return { wsReal, decAbs, decReal };
}

export async function resolveDecisionFilePath(relPath, workspaceDir = getWorkspaceDir()) {
  const raw = String(relPath || "").trim();
  if (!raw || raw.includes("\0")) {
    throw new Error("无效的复盘记录路径");
  }
  if (/^[a-zA-Z]:/.test(raw) || raw.startsWith("\\\\")) {
    throw new Error("禁止使用绝对路径");
  }
  const posixRel = raw.replace(/\\/g, "/").replace(/^\/+/, "");
  const segs = posixRel.split("/").filter((s) => s !== "");
  if (!segs.length || segs.some((s) => s === "." || s === ".." || s.startsWith("."))) {
    throw new Error("禁止路径穿越或访问隐藏文件");
  }
  const normRel = segs.join("/");
  if (!normRel.toLowerCase().startsWith(`${DECISIONS_DIR_REL}/`) || !normRel.toLowerCase().endsWith(".md")) {
    throw new Error("仅允许访问 reviews/decisions/ 下的 .md 复盘记录");
  }

  const { decAbs, decReal } = await assertDecisionsDirSafe(workspaceDir);

  // 逐级检查 reviews/decisions/ 下的祖先目录：禁止符号链接/junction 及指向工作区内其他目录（如 state/）
  const subDirs = segs.slice(2, -1);
  let curDir = decAbs;
  for (const seg of subDirs) {
    curDir = path.join(curDir, seg);
    const dirLst = await fs.lstat(curDir).catch((err) => {
      if (err?.code === "ENOENT") return null;
      throw err;
    });
    if (dirLst) {
      if (dirLst.isSymbolicLink()) {
        throw new Error("禁止通过符号链接子目录访问复盘记录");
      }
      if (!dirLst.isDirectory()) {
        throw new Error("复盘记录父路径不是合法目录");
      }
      const realSub = await fs.realpath(curDir);
      if (!isSubPath(realSub, decReal)) {
        throw new Error("禁止越权访问 reviews/decisions 目录之外的路径");
      }
    }
  }

  const fp = await safeResolveReal(normRel, workspaceDir);
  const parentAbs = path.dirname(fp);
  if (fsSync.existsSync(parentAbs)) {
    const parentReal = await fs.realpath(parentAbs);
    if (!isSubPath(parentReal, decReal)) {
      throw new Error("禁止越权访问 reviews/decisions 目录之外的路径");
    }
  }
  const lst = await fs.lstat(fp).catch((err) => {
    if (err?.code === "ENOENT") return null;
    throw err;
  });
  if (lst) {
    if (lst.isSymbolicLink()) {
      throw new Error("禁止读取或写入符号链接文件");
    }
    if (!lst.isFile()) {
      throw new Error("目标路径不是普通文件");
    }
  }
  return { normRel, absPath: fp };
}

export function parseDecisionFrontmatter(raw) {
  const src = String(raw ?? "");
  const fmMatch = src.match(/^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/);
  const emptyMeta = {
    id: "",
    kind: "decision",
    title: "",
    createdAt: "",
    reviewAt: "",
    confidencePct: 70,
    status: "open",
    outcome: null,
    outcomeNote: "",
    deviationNote: "",
    reviewedAt: "",
    sourceThreadId: "",
    sourceMsgId: "",
    dayBeforeRemindedDate: "",
    dueRemindedDate: "",
    tags: [],
  };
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
    const key = kv[1].trim();
    const keyLow = key.toLowerCase();
    const rawVal = kv[2].trim();

    if (keyLow === "tags") {
      if (!rawVal) {
        const listItems = [];
        while (i + 1 < lines.length && /^\s*-\s+/.test(lines[i + 1])) {
          i += 1;
          const item = String(unquoteYamlScalar(lines[i].replace(/^\s*-\s+/, "")) || "").trim();
          if (item) listItems.push(item);
        }
        meta.tags = [...new Set(listItems)];
      } else {
        meta.tags = parseYamlStringArray(rawVal);
      }
      continue;
    }

    const val = unquoteYamlScalar(rawVal);
    if (keyLow === "id") meta.id = String(val || "").trim();
    else if (keyLow === "kind") meta.kind = normalizeKind(val, { strict: false });
    else if (keyLow === "title") meta.title = String(val ?? "");
    else if (keyLow === "createdat" || keyLow === "date") {
      const d = String(val || "").trim().replace(/\//g, "-");
      if (isStrictCalendarDate(d)) meta.createdAt = d;
    } else if (keyLow === "reviewat") {
      const d = String(val || "").trim().replace(/\//g, "-");
      if (isStrictCalendarDate(d)) meta.reviewAt = d;
    } else if (keyLow === "confidencepct" || keyLow === "confidence") {
      const n = Number(val);
      if (Number.isFinite(n)) meta.confidencePct = Math.max(0, Math.min(100, Math.round(n)));
    } else if (keyLow === "status") {
      meta.status = normalizeStatus(val, { strict: false });
    } else if (keyLow === "outcome") {
      if (val === true || String(val).toLowerCase() === "true") meta.outcome = true;
      else if (val === false || String(val).toLowerCase() === "false") meta.outcome = false;
      else meta.outcome = null;
    } else if (keyLow === "outcomenote") meta.outcomeNote = String(val ?? "");
    else if (keyLow === "deviationnote") meta.deviationNote = String(val ?? "");
    else if (keyLow === "reviewedat") {
      const d = String(val || "").trim().replace(/\//g, "-");
      meta.reviewedAt = isStrictCalendarDate(d) ? d : "";
    } else if (keyLow === "sourcethreadid") meta.sourceThreadId = String(val ?? "");
    else if (keyLow === "sourcemsgid") meta.sourceMsgId = String(val ?? "");
    else if (keyLow === "daybeforeremindeddate") {
      const d = String(val || "").trim().replace(/\//g, "-");
      meta.dayBeforeRemindedDate = isStrictCalendarDate(d) ? d : "";
    } else if (keyLow === "dueremindeddate") {
      const d = String(val || "").trim().replace(/\//g, "-");
      meta.dueRemindedDate = isStrictCalendarDate(d) ? d : "";
    }
  }

  return { hasFrontmatter: true, frontmatter: meta, body };
}

export function serializeDecisionFrontmatter(meta = {}) {
  const tags = [
    ...new Set((Array.isArray(meta.tags) ? meta.tags : []).map((t) => String(t ?? "").trim()).filter(Boolean)),
  ];
  const conf = normalizeConfidence(meta.confidencePct, 70);
  const outcomeStr = meta.outcome === true ? "true" : meta.outcome === false ? "false" : "null";
  const createdAt = isStrictCalendarDate(meta.createdAt) ? meta.createdAt : getLocalDate();
  const reviewAt = isStrictCalendarDate(meta.reviewAt) ? meta.reviewAt : addCalendarDays(createdAt, 7);
  const reviewedAt = isStrictCalendarDate(meta.reviewedAt) ? meta.reviewedAt : "";
  const dayBeforeRemindedDate = isStrictCalendarDate(meta.dayBeforeRemindedDate) ? meta.dayBeforeRemindedDate : "";
  const dueRemindedDate = isStrictCalendarDate(meta.dueRemindedDate) ? meta.dueRemindedDate : "";

  return [
    "---",
    `id: ${JSON.stringify(String(meta.id || ""))}`,
    `kind: ${JSON.stringify(normalizeKind(meta.kind))}`,
    `title: ${JSON.stringify(String(meta.title || ""))}`,
    `createdAt: ${JSON.stringify(createdAt)}`,
    `date: ${JSON.stringify(createdAt)}`,
    `reviewAt: ${JSON.stringify(reviewAt)}`,
    `confidencePct: ${conf}`,
    `status: ${JSON.stringify(normalizeStatus(meta.status))}`,
    `outcome: ${outcomeStr}`,
    `outcomeNote: ${JSON.stringify(String(meta.outcomeNote || ""))}`,
    `deviationNote: ${JSON.stringify(String(meta.deviationNote || ""))}`,
    `reviewedAt: ${JSON.stringify(reviewedAt)}`,
    `sourceThreadId: ${JSON.stringify(String(meta.sourceThreadId || ""))}`,
    `sourceMsgId: ${JSON.stringify(String(meta.sourceMsgId || ""))}`,
    `dayBeforeRemindedDate: ${JSON.stringify(dayBeforeRemindedDate)}`,
    `dueRemindedDate: ${JSON.stringify(dueRemindedDate)}`,
    `tags: ${JSON.stringify(tags)}`,
    "---",
  ].join("\n");
}

function stripGeneratedHeaderAndReviewBlock(rawBody) {
  let b = String(rawBody || "").replace(/\r\n/g, "\n").trim();
  // 剥离尾部自动维护的复盘结论区块，防止多次复盘重复堆积
  b = b.replace(/\n*---\s*\n+## 复盘结论[\s\S]*$/m, "").trim();
  b = b.replace(/\n*## 复盘结论[\s\S]*$/m, "").trim();
  return b;
}

function extractCoreBodyFromMarkdown(rawBody, title) {
  let b = stripGeneratedHeaderAndReviewBlock(rawBody);
  const safeTitle = String(title || "").replace(/[\r\n]+/g, " ").trim();
  const headingMatch = b.match(/^#\s+[^\n]*(?:\n+>\s*类型：[^\n]*)?\n*/);
  if (headingMatch) {
    const firstLine = b.split("\n")[0].replace(/^#\s+/, "").trim();
    if (!safeTitle || firstLine === safeTitle) {
      b = b.slice(headingMatch[0].length).trim();
    }
  }
  return b;
}

export function serializeDecisionMarkdown(record) {
  const fm = serializeDecisionFrontmatter(record);
  const kindLbl = KIND_LABELS[record.kind] || "重要决策";
  const statusLbl = STATUS_LABELS[record.status] || record.status;
  const safeHeadingTitle = String(record.title || "未命名记录").replace(/[\r\n]+/g, " ").trim();
  const cleanCoreBody = extractCoreBodyFromMarkdown(record.body || "", safeHeadingTitle);

  const lines = [
    fm,
    "",
    `# ${safeHeadingTitle}`,
    "",
    `> 类型：${kindLbl} ｜ 置信度：${record.confidencePct}% ｜ 计划复盘日：${record.reviewAt} ｜ 状态：${statusLbl}`,
  ];

  if (cleanCoreBody) {
    lines.push("", cleanCoreBody);
  }

  if (record.status !== "open" || record.outcome !== null || record.outcomeNote || record.deviationNote) {
    const outcomeLabel =
      record.outcome === true
        ? record.kind === "commitment"
          ? "已兑现"
          : "命中 / 符合预期"
        : record.outcome === false
        ? record.kind === "commitment"
          ? "未兑现"
          : "未命中 / 出现偏差"
        : "未定 / 取消";
    lines.push("", "---", "", "## 复盘结论", `- **复盘日期**：${record.reviewedAt || getLocalDate()}`, `- **结果判定**：${outcomeLabel}`);
    if (record.outcomeNote) {
      lines.push(`- **结果记录**：${record.outcomeNote}`);
    }
    if (record.deviationNote) {
      lines.push(`- **偏差分析**：${record.deviationNote}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

function buildRecordFromParsed(parsed, { relPath = "", fileName = "", mtimeMs = 0 } = {}) {
  const fm = parsed.frontmatter;
  const titleFromBody = (parsed.body.match(/^#\s+(.+)$/m)?.[1] || fileName.replace(/\.md$/i, "")).trim();
  const title = (fm.title || titleFromBody || "未命名决策").trim();
  const fileDateMatch = fileName.match(/(\d{4}-\d{2}-\d{2})/)?.[1] || "";
  const safeFileDate = isStrictCalendarDate(fileDateMatch) ? fileDateMatch : "";
  const createdAt = isStrictCalendarDate(fm.createdAt)
    ? fm.createdAt
    : safeFileDate || getLocalDate();
  const reviewAt = isStrictCalendarDate(fm.reviewAt)
    ? fm.reviewAt
    : addCalendarDays(createdAt, 7);
  const reviewedAt = isStrictCalendarDate(fm.reviewedAt) ? fm.reviewedAt : "";
  const cleanBody = extractCoreBodyFromMarkdown(parsed.body, title);

  return {
    id: fm.id || relPath,
    kind: normalizeKind(fm.kind),
    title,
    createdAt,
    reviewAt,
    confidencePct: normalizeConfidence(fm.confidencePct, 70),
    status: normalizeStatus(fm.status),
    outcome: fm.outcome === true ? true : fm.outcome === false ? false : null,
    outcomeNote: String(fm.outcomeNote || ""),
    deviationNote: String(fm.deviationNote || ""),
    reviewedAt,
    sourceThreadId: String(fm.sourceThreadId || ""),
    sourceMsgId: String(fm.sourceMsgId || ""),
    dayBeforeRemindedDate: fm.dayBeforeRemindedDate || "",
    dueRemindedDate: fm.dueRemindedDate || "",
    tags: Array.isArray(fm.tags) ? fm.tags : [],
    body: cleanBody,
    relPath,
    mtimeMs,
  };
}

export async function createDecisionRecord(
  input = {},
  { workspaceDir = getWorkspaceDir(), syncIndex = true } = {}
) {
  const title = String(input.title || "").trim();
  if (!title) {
    throw new Error("标题不能为空");
  }
  const kind = normalizeKind(input.kind || "decision", { strict: true });
  const createdAt = input.createdAt
    ? requireStrictDate(input.createdAt, "创建日期 (createdAt)")
    : getLocalDate();
  const reviewAt = input.reviewAt !== undefined && String(input.reviewAt).trim() !== ""
    ? requireStrictDate(input.reviewAt, "复盘日期 (reviewAt)")
    : addCalendarDays(createdAt, 7);
  const confidencePct = normalizeConfidence(
    input.confidencePct !== undefined ? input.confidencePct : input.confidence,
    70
  );
  const status = input.status ? normalizeStatus(input.status, { strict: true }) : "open";
  const outcome = normalizeOutcome(input.outcome);
  const id = String(input.id || `dec-${createdAt.replace(/-/g, "")}-${crypto.randomUUID().slice(0, 6)}`).trim();
  const slug = buildDecisionSlug(title, id);
  const relPath = `${DECISIONS_DIR_REL}/${createdAt}-${slug}.md`;
  const { absPath } = await resolveDecisionFilePath(relPath, workspaceDir);

  const tags = [
    ...new Set((Array.isArray(input.tags) ? input.tags : []).map((t) => String(t ?? "").trim()).filter(Boolean)),
  ];

  const record = {
    id,
    kind,
    title,
    createdAt,
    reviewAt,
    confidencePct,
    status,
    outcome,
    outcomeNote: String(input.outcomeNote || "").trim(),
    deviationNote: String(input.deviationNote || "").trim(),
    reviewedAt: input.reviewedAt ? requireStrictDate(input.reviewedAt, "复盘日期 (reviewedAt)") : "",
    sourceThreadId: String(input.sourceThreadId || "").trim(),
    sourceMsgId: String(input.sourceMsgId || "").trim(),
    dayBeforeRemindedDate: "",
    dueRemindedDate: "",
    tags,
    body: String(input.body ?? input.rationale ?? "").trim(),
    relPath,
  };

  const md = serializeDecisionMarkdown(record);
  await withFileLock(absPath, () => atomicWriteText(absPath, md));

  if (syncIndex) {
    await syncWorkspaceIndex({ workspaceDir }).catch((err) => {
      log.warn("新建复盘记录后增量更新索引失败", { relPath, error: err?.message });
    });
  }

  return record;
}

const MAX_DECISION_FILE_CACHE = 512;
const decisionFileRecordCache = new Map();

export async function listDecisionRecords({
  workspaceDir = getWorkspaceDir(),
  kind = null,
  status = null,
} = {}) {
  const { wsReal, decAbs } = await assertDecisionsDirSafe(workspaceDir).catch((err) => {
    log.warn("决策目录安全检查失败", { error: err?.message });
    return { wsReal: null, decAbs: null };
  });
  if (!wsReal || !decAbs || !fsSync.existsSync(decAbs)) return [];

  const records = [];
  const walk = async (dirAbs, relPrefix) => {
    const ents = await fs.readdir(dirAbs, { withFileTypes: true }).catch(() => []);
    for (const ent of ents) {
      if (!ent.name || ent.name.startsWith(".")) continue;
      if (ent.isSymbolicLink()) continue;
      const rel = `${relPrefix}/${ent.name}`;
      const full = path.join(dirAbs, ent.name);
      if (ent.isDirectory()) {
        const realSub = await fs.realpath(full).catch(() => null);
        if (!realSub || !isSubPath(realSub, wsReal)) continue;
        await walk(realSub, rel);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith(".md")) {
        try {
          const { absPath } = await resolveDecisionFilePath(rel, workspaceDir);
          const st = await fs.stat(absPath).catch(() => null);
          if (!st) continue;
          const cacheKey = `${absPath}::${rel}`;
          const hit = decisionFileRecordCache.get(cacheKey);
          let rec;
          if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
            rec = { ...hit.rec };
          } else {
            const raw = await fs.readFile(absPath, "utf-8");
            const parsed = parseDecisionFrontmatter(raw);
            rec = buildRecordFromParsed(parsed, {
              relPath: rel,
              fileName: ent.name,
              mtimeMs: st.mtimeMs || 0,
            });
            if (decisionFileRecordCache.size >= MAX_DECISION_FILE_CACHE && !decisionFileRecordCache.has(cacheKey)) {
              const oldest = decisionFileRecordCache.keys().next().value;
              if (oldest !== undefined) decisionFileRecordCache.delete(oldest);
            }
            decisionFileRecordCache.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, rec });
            rec = { ...rec };
          }
          if (kind && rec.kind !== kind) continue;
          if (status && rec.status !== status) continue;
          records.push(rec);
        } catch (err) {
          log.warn("跳过非法或不可读的复盘记录文件", { relPath: rel, error: err?.message });
        }
      }
    }
  };

  await walk(decAbs, DECISIONS_DIR_REL);
  records.sort(
    (a, b) =>
      String(b.createdAt).localeCompare(String(a.createdAt)) ||
      String(a.reviewAt).localeCompare(String(b.reviewAt)) ||
      String(a.id).localeCompare(String(b.id))
  );
  return records;
}

function looksLikePathInput(raw) {
  const s = String(raw || "");
  return /[\\/]/.test(s) || s.startsWith(".") || s.includes("..") || s.toLowerCase().endsWith(".md");
}

export async function getDecisionRecord(idOrRelPath, { workspaceDir = getWorkspaceDir() } = {}) {
  const key = String(idOrRelPath || "").trim();
  if (!key || key.includes("\0")) {
    throw new Error("无效的复盘记录标识");
  }
  if (looksLikePathInput(key)) {
    const { normRel, absPath } = await resolveDecisionFilePath(key, workspaceDir);
    let raw;
    try {
      raw = await fs.readFile(absPath, "utf-8");
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      throw err;
    }
    const st = await fs.stat(absPath).catch(() => null);
    const parsed = parseDecisionFrontmatter(raw);
    return buildRecordFromParsed(parsed, {
      relPath: normRel,
      fileName: path.basename(normRel),
      mtimeMs: st?.mtimeMs || 0,
    });
  }

  const all = await listDecisionRecords({ workspaceDir });
  return all.find((r) => r.id === key) || null;
}

export async function reviewDecisionRecord(
  idOrRelPath,
  patch = {},
  { workspaceDir = getWorkspaceDir(), syncIndex = true } = {}
) {
  const target = await getDecisionRecord(idOrRelPath, { workspaceDir });
  if (!target) {
    throw new Error(`未找到复盘记录：${idOrRelPath}`);
  }
  const { normRel, absPath } = await resolveDecisionFilePath(target.relPath, workspaceDir);

  const updated = await withFileLock(absPath, async () => {
    const raw = await fs.readFile(absPath, "utf-8");
    const st = await fs.stat(absPath).catch(() => null);
    const current = buildRecordFromParsed(parseDecisionFrontmatter(raw), {
      relPath: normRel,
      fileName: path.basename(normRel),
      mtimeMs: st?.mtimeMs || 0,
    });

    let nextOutcome = current.outcome;
    if (patch.outcome !== undefined) {
      nextOutcome = patch.outcome === null ? null : normalizeOutcome(patch.outcome);
    }

    let nextStatus = patch.status !== undefined ? normalizeStatus(patch.status, { strict: true }) : current.status;
    if (patch.status === undefined) {
      if (nextOutcome === true) {
        nextStatus = current.kind === "commitment" ? "fulfilled" : "reviewed";
      } else if (nextOutcome === false) {
        nextStatus = current.kind === "commitment" ? "missed" : "reviewed";
      } else if (current.status === "open") {
        nextStatus = "reviewed";
      }
    } else {
      if (nextStatus === "fulfilled" && patch.outcome === undefined) nextOutcome = true;
      else if (nextStatus === "missed" && patch.outcome === undefined) nextOutcome = false;
      else if (nextStatus === "cancelled" && patch.outcome === undefined) nextOutcome = null;
    }

    const nextReviewedAt =
      patch.reviewedAt !== undefined && String(patch.reviewedAt).trim() !== ""
        ? requireStrictDate(patch.reviewedAt, "复盘日期 (reviewedAt)")
        : nextStatus === "open"
        ? ""
        : getLocalDate();

    const nextRecord = {
      ...current,
      status: nextStatus,
      outcome: nextOutcome,
      outcomeNote: patch.outcomeNote !== undefined ? String(patch.outcomeNote || "").trim() : current.outcomeNote,
      deviationNote: patch.deviationNote !== undefined ? String(patch.deviationNote || "").trim() : current.deviationNote,
      reviewedAt: nextReviewedAt,
      ...(patch.body !== undefined ? { body: String(patch.body || "").trim() } : {}),
      ...(Array.isArray(patch.tags)
        ? { tags: [...new Set(patch.tags.map((t) => String(t ?? "").trim()).filter(Boolean))] }
        : {}),
    };

    const md = serializeDecisionMarkdown(nextRecord);
    await atomicWriteText(absPath, md);
    return nextRecord;
  });

  if (syncIndex) {
    await syncWorkspaceIndex({ workspaceDir }).catch((err) => {
      log.warn("复盘写盘后增量更新索引失败", { relPath: normRel, error: err?.message });
    });
  }

  return updated;
}

export async function updateDecisionReminders(idOrUpdates, patchOrOpts = {}, maybeOpts = {}) {
  const applySingle = async (idOrRelPath, patch = {}, workspaceDir) => {
    const target = await getDecisionRecord(idOrRelPath, { workspaceDir });
    if (!target) {
      throw new Error(`未找到复盘记录：${idOrRelPath}`);
    }
    const { normRel, absPath } = await resolveDecisionFilePath(target.relPath, workspaceDir);
    return withFileLock(absPath, async () => {
      const raw = await fs.readFile(absPath, "utf-8");
      const current = buildRecordFromParsed(parseDecisionFrontmatter(raw), {
        relPath: normRel,
        fileName: path.basename(normRel),
      });
      const next = { ...current };
      if (patch.dayBeforeRemindedDate !== undefined) {
        next.dayBeforeRemindedDate = patch.dayBeforeRemindedDate
          ? requireStrictDate(patch.dayBeforeRemindedDate, "dayBeforeRemindedDate")
          : "";
      }
      if (patch.dueRemindedDate !== undefined) {
        next.dueRemindedDate = patch.dueRemindedDate
          ? requireStrictDate(patch.dueRemindedDate, "dueRemindedDate")
          : "";
      }
      await atomicWriteText(absPath, serializeDecisionMarkdown(next));
      return next;
    });
  };

  if (Array.isArray(idOrUpdates)) {
    const workspaceDir = patchOrOpts?.workspaceDir || getWorkspaceDir();
    const out = [];
    for (const item of idOrUpdates) {
      if (!item) continue;
      const key = item.relPath || item.id;
      if (!key) continue;
      out.push(await applySingle(key, item, workspaceDir));
    }
    return out;
  }

  const workspaceDir = maybeOpts?.workspaceDir || getWorkspaceDir();
  return applySingle(idOrUpdates, patchOrOpts, workspaceDir);
}

function computeCalibrationGroup(items) {
  const buckets = CALIBRATION_BUCKETS.map((b) => ({
    label: b.label,
    min: b.min,
    max: b.max,
    count: 0,
    hitCount: 0,
    sumConf: 0,
    avgPredictedPct: null,
    actualHitPct: null,
  }));

  if (!items.length) {
    return {
      count: 0,
      hitCount: 0,
      brierScore: null,
      calibrationBias: null,
      calibrationBiasPct: null,
      avgPredictedPct: null,
      actualHitPct: null,
      buckets: buckets.map(({ sumConf: _sc, ...rest }) => rest),
      interpretation: "暂无足够已复盘预测，无法计算校准度（完成复盘后将自动呈现）。",
    };
  }

  let brierSum = 0;
  let sumP = 0;
  let sumY = 0;

  for (const r of items) {
    const conf = normalizeConfidence(r.confidencePct, 70);
    const p = conf / 100;
    const y = r.outcome === true ? 1 : 0;
    brierSum += (p - y) ** 2;
    sumP += p;
    sumY += y;

    const bucket = buckets.find((b) => conf >= b.min && conf <= b.max) || buckets[buckets.length - 1];
    bucket.count += 1;
    bucket.hitCount += y;
    bucket.sumConf += conf;
  }

  const n = items.length;
  const meanP = sumP / n;
  const meanY = sumY / n;
  const brierScore = Number((brierSum / n).toFixed(6));
  const calibrationBias = Number((meanP - meanY).toFixed(6));
  const calibrationBiasPct = Number(((meanP - meanY) * 100).toFixed(2));
  const avgPredictedPct = Number((meanP * 100).toFixed(2));
  const actualHitPct = Number((meanY * 100).toFixed(2));

  const finalBuckets = buckets.map(({ sumConf, ...b }) => ({
    ...b,
    avgPredictedPct: b.count > 0 ? Number((sumConf / b.count).toFixed(2)) : null,
    actualHitPct: b.count > 0 ? Number(((b.hitCount / b.count) * 100).toFixed(2)) : null,
  }));

  let tendency;
  if (calibrationBias > 0.08) {
    tendency = "存在高估/过度自信倾向：预期置信度明显高于实际命中率，建议为高把握判断补设反方证伪条件。";
  } else if (calibrationBias < -0.08) {
    tendency = "存在偏保守/低估倾向：实际命中率高于预期置信度，可以更信任自己的成熟判断。";
  } else {
    tendency = "判断校准较为稳健：预期置信度与实际命中率基本吻合。";
  }
  const sampleNote = n < 3 ? `样本较少（当前 ${n} 条），仅供参考；` : "";
  const interpretation = `${sampleNote}${tendency}（Brier ${Number(brierScore.toFixed(4))}，越接近 0 越精准）`;

  return {
    count: n,
    hitCount: sumY,
    brierScore,
    calibrationBias,
    calibrationBiasPct,
    avgPredictedPct,
    actualHitPct,
    buckets: finalBuckets,
    interpretation,
  };
}

export function computeCalibrationMetrics(records = []) {
  const validReviewed = (Array.isArray(records) ? records : []).filter(
    (r) =>
      r &&
      typeof r === "object" &&
      r.status !== "open" &&
      r.status !== "cancelled" &&
      (r.outcome === true || r.outcome === false) &&
      Number.isFinite(Number(r.confidencePct))
  );

  const overall = computeCalibrationGroup(validReviewed);
  const predictions = computeCalibrationGroup(validReviewed.filter((r) => r.kind === "prediction"));

  return {
    totalCount: overall.count,
    brierScore: overall.brierScore,
    calibrationBias: overall.calibrationBias,
    calibrationBiasPct: overall.calibrationBiasPct,
    avgPredictedPct: overall.avgPredictedPct,
    actualHitPct: overall.actualHitPct,
    buckets: overall.buckets,
    interpretation: overall.interpretation,
    overall,
    predictions,
  };
}

export function computeCommitmentStats(records = [], { today = getLocalDate() } = {}) {
  const safeToday = normalizeValidDateStr(today);
  const commitments = (Array.isArray(records) ? records : []).filter((r) => r && r.kind === "commitment");
  const openItems = commitments.filter((r) => r.status === "open");
  const openCount = openItems.length;
  const overdueCount = openItems.filter((r) => r.reviewAt && r.reviewAt < safeToday).length;
  const dueTodayCount = openItems.filter((r) => r.reviewAt === safeToday).length;
  const fulfilledCount = commitments.filter(
    (r) => r.status === "fulfilled" || (r.status === "reviewed" && r.outcome === true)
  ).length;
  const missedCount = commitments.filter(
    (r) => r.status === "missed" || (r.status === "reviewed" && r.outcome === false)
  ).length;
  const cancelledCount = commitments.filter((r) => r.status === "cancelled").length;
  const finished = fulfilledCount + missedCount;
  const completionRatePct = finished > 0 ? Number(((fulfilledCount / finished) * 100).toFixed(1)) : null;

  return {
    totalCount: commitments.length,
    openCount,
    overdueCount,
    dueTodayCount,
    fulfilledCount,
    missedCount,
    cancelledCount,
    completionRatePct,
  };
}

export function getDueReviewItems(records = [], { today = getLocalDate() } = {}) {
  const safeToday = normalizeValidDateStr(today);
  const tomorrow = addCalendarDays(safeToday, 1);
  const plus7Days = addCalendarDays(safeToday, 7);

  const openRecords = (Array.isArray(records) ? records : []).filter(
    (r) => r && r.status === "open" && isStrictCalendarDate(r.reviewAt)
  );

  const dueItems = openRecords
    .filter((r) => r.reviewAt <= safeToday)
    .sort((a, b) => String(a.reviewAt || "").localeCompare(String(b.reviewAt || "")) || String(a.createdAt || "").localeCompare(String(b.createdAt || "")));

  const commitmentEveItems = openRecords
    .filter((r) => r.kind === "commitment" && r.reviewAt === tomorrow)
    .sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));

  const upcomingItems = openRecords
    .filter((r) => r.reviewAt > safeToday && r.reviewAt <= plus7Days)
    .sort((a, b) => String(a.reviewAt || "").localeCompare(String(b.reviewAt || "")) || String(a.createdAt || "").localeCompare(String(b.createdAt || "")));

  return {
    today: safeToday,
    tomorrow,
    dueItems,
    commitmentEveItems,
    upcomingItems,
  };
}

function extractFocusKeywords(text) {
  const words = [];
  for (const seg of zhWordSegmenter.segment(String(text || ""))) {
    if (!seg.isWordLike) continue;
    const w = seg.segment.trim();
    if ([...w].length < 2 || /^\d+$/.test(w) || FOCUS_STOP_WORDS.has(w)) continue;
    if (!words.includes(w)) words.push(w);
  }
  return words;
}

function shiftMonthsStr(dateStr, deltaMonths) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const total = y * 12 + (m - 1) + deltaMonths;
  const ty = Math.floor(total / 12);
  const tm = ((total % 12) + 12) % 12 + 1;
  const maxDay = new Date(Date.UTC(ty, tm, 0)).getUTCDate();
  const td = Math.min(d, maxDay);
  return `${String(ty).padStart(4, "0")}-${String(tm).padStart(2, "0")}-${String(td).padStart(2, "0")}`;
}

export async function computeWordsVsActions({
  atlas = null,
  records = null,
  topics = null,
  userProfile = null,
  workspaceDir = getWorkspaceDir(),
  months = 2,
  today = getLocalDate(),
} = {}) {
  const safeToday = normalizeValidDateStr(today);
  const safeMonths = Math.max(1, Math.min(12, Number(months || 2)));
  const cutoffDate = shiftMonthsStr(safeToday, -safeMonths);

  const [loadedRecords, loadedTopics, diaryList, loadedAtlas] = await Promise.all([
    Array.isArray(records) ? Promise.resolve(records) : listDecisionRecords({ workspaceDir }),
    Array.isArray(topics) ? Promise.resolve(topics) : loadTopicCards({ workspaceDir }),
    listMdFiles("diaries/entries", true, { workspaceDir }),
    atlas && typeof atlas === "object"
      ? Promise.resolve(atlas)
      : readJsonStrict(path.join(workspaceDir, "state", "persona-atlas.json"), {
          fallback: () => null,
        }).catch(() => null),
  ]);

  const recentDiaries = [];
  for (const d of diaryList) {
    if (d.private) continue;
    if (d.date && d.date < cutoffDate) continue;
    const raw = await fs.readFile(d.absPath, "utf-8").catch(() => "");
    if (!raw.trim()) continue;
    const { frontmatter, body } = parseDiaryFrontmatter(raw);
    if (frontmatter.private) continue;
    recentDiaries.push({
      relPath: d.relPath,
      date: d.date || frontmatter.date || "",
      title: d.title,
      tags: [...new Set([...(d.tags || []), ...(frontmatter.tags || [])])],
      mood: frontmatter.mood ?? d.mood ?? null,
      body,
    });
  }

  const recentRecords = loadedRecords.filter(
    (r) => (r.reviewedAt || r.createdAt || "") >= cutoffDate
  );
  const reviewedRecords = recentRecords.filter(
    (r) => r.status !== "open" && r.status !== "cancelled" && r.outcome !== null
  );
  const realTopics = loadedTopics.filter((t) => t && !t.isSeed);
  const commitmentStats = computeCommitmentStats(recentRecords, { today: safeToday });
  const calibration = computeCalibrationMetrics(reviewedRecords);

  const comparisons = [];

  // 1. 承诺兑现 vs 爽约对照
  const commitments = recentRecords.filter((r) => r.kind === "commitment");
  if (commitments.length > 0) {
    const fulfilled = commitments.filter((c) => c.status === "fulfilled" || c.outcome === true);
    const missed = commitments.filter((c) => c.status === "missed" || c.outcome === false);
    const overdue = commitments.filter((c) => c.status === "open" && c.reviewAt && c.reviewAt < safeToday);
    const status =
      missed.length === 0 && overdue.length === 0 && fulfilled.length > 0
        ? "aligned"
        : fulfilled.length === 0 && (missed.length > 0 || overdue.length > 0)
        ? "gap"
        : "mixed";
    const citations = [...missed, ...overdue, ...fulfilled].slice(0, 4).map((c) => ({
      relPath: c.relPath,
      date: c.reviewedAt || c.createdAt,
      title: c.title,
      quote: c.outcomeNote || c.deviationNote || `${STATUS_LABELS[c.status] || c.status}（目标 ${c.reviewAt}）`,
    }));
    comparisons.push({
      id: "wva-commitments",
      category: "commitment",
      title: "个人承诺兑现情况",
      declared: `近 ${safeMonths} 个月共立下 ${commitments.length} 项个人承诺`,
      observed: `已兑现 ${fulfilled.length} 项、未兑现 ${missed.length} 项、逾期未复盘 ${overdue.length} 项${
        commitmentStats.completionRatePct !== null ? `（兑现率 ${commitmentStats.completionRatePct}%）` : ""
      }`,
      status,
      citations,
    });
  }

  // 2. 高置信预测命中 vs 偏差实例
  const highConfReviewed = reviewedRecords.filter((r) => Number(r.confidencePct) >= 70);
  if (highConfReviewed.length > 0) {
    const hits = highConfReviewed.filter((r) => r.outcome === true);
    const misses = highConfReviewed.filter((r) => r.outcome === false);
    const status = misses.length === 0 ? "aligned" : hits.length === 0 ? "gap" : "mixed";
    comparisons.push({
      id: "wva-high-conf",
      category: "prediction",
      title: "高置信度判断（≥70%）命中与偏差",
      declared: `${highConfReviewed.length} 条高把握决策/预测（平均置信 ${Math.round(
        highConfReviewed.reduce((s, r) => s + Number(r.confidencePct), 0) / highConfReviewed.length
      )}%）`,
      observed: `命中 ${hits.length} 条，出现偏差 ${misses.length} 条`,
      status,
      citations: [...misses, ...hits].slice(0, 4).map((r) => ({
        relPath: r.relPath,
        date: r.reviewedAt || r.createdAt,
        title: r.title,
        quote: r.deviationNote || r.outcomeNote || `置信 ${r.confidencePct}% · ${r.outcome ? "命中" : "未中"}`,
      })),
    });
  }

  // 3. 画像已确认价值观/特质 & 自陈当前聚焦 vs 真实日记与看板行动
  const focusEntries = [];
  if (userProfile?.currentFocus && String(userProfile.currentFocus).trim()) {
    focusEntries.push({
      sourceLabel: "主理人自陈聚焦",
      title: String(userProfile.currentFocus).trim(),
      detail: "",
    });
  }
  for (const sec of ["values", "traits"]) {
    const arr = Array.isArray(loadedAtlas?.sections?.[sec]) ? loadedAtlas.sections[sec] : [];
    for (const item of arr) {
      if (!item || item.deletedAt) continue;
      if (item.status !== "confirmed" && item.status !== "corrected") continue;
      focusEntries.push({
        sourceLabel: sec === "values" ? "画像原则" : "画像特质",
        title: String(item.title || "").trim(),
        detail: String(item.detail || "").trim(),
      });
    }
  }

  const focusAlignments = [];
  for (const entry of focusEntries.slice(0, 6)) {
    const kws = extractFocusKeywords(`${entry.title} ${entry.detail}`).slice(0, 4);
    if (!kws.length) continue;

    const matchedDiaries = [];
    for (const d of recentDiaries) {
      const hay = `${d.title} ${d.tags.join(" ")} ${d.body}`.toLowerCase();
      if (kws.some((kw) => hay.includes(kw.toLowerCase()))) {
        matchedDiaries.push(d);
      }
    }
    const matchedTopics = realTopics.filter((t) => {
      const hay = `${t.title || ""} ${t.note || ""} ${t.category || ""}`.toLowerCase();
      return kws.some((kw) => hay.includes(kw.toLowerCase()));
    });
    const matchedDecisions = recentRecords.filter((r) => {
      const hay = `${r.title} ${r.tags.join(" ")} ${r.body}`.toLowerCase();
      return kws.some((kw) => hay.includes(kw.toLowerCase()));
    });

    const ratedMoods = matchedDiaries.map((d) => d.mood).filter((m) => Number.isInteger(Number(m)));
    const avgMood = ratedMoods.length
      ? Number((ratedMoods.reduce((a, b) => a + Number(b), 0) / ratedMoods.length).toFixed(2))
      : null;

    const totalMentions = matchedDiaries.length + matchedTopics.length + matchedDecisions.length;
    const citations = matchedDiaries.slice(0, 2).map((d) => {
      const firstLine = d.body
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find((l) => l && !l.startsWith("#") && kws.some((kw) => l.toLowerCase().includes(kw.toLowerCase())));
      return {
        relPath: d.relPath,
        date: d.date,
        title: d.title,
        quote: (firstLine || d.title).replace(/^>\s*/, "").slice(0, 80),
      };
    });
    for (const dec of matchedDecisions.slice(0, 2)) {
      citations.push({
        relPath: dec.relPath,
        date: dec.createdAt,
        title: dec.title,
        quote: `${KIND_LABELS[dec.kind] || dec.kind}（${STATUS_LABELS[dec.status] || dec.status}）`,
      });
    }

    const observedText =
      totalMentions > 0
        ? `在近期 ${matchedDiaries.length} 篇日记、${matchedDecisions.length} 条决策记录、${matchedTopics.length} 张看板卡中出现${
            avgMood !== null ? `（相关日记平均情绪 ${avgMood}/5）` : ""
          }`
        : `在近期 ${recentDiaries.length} 篇日记与 ${recentRecords.length} 条复盘记录中暂未出现实质推进痕迹`;

    const alignStatus = totalMentions >= 2 ? "aligned" : totalMentions === 1 ? "mixed" : "gap";
    const itemObj = {
      id: `wva-focus-${focusAlignments.length + 1}`,
      category: "focus_alignment",
      sourceLabel: entry.sourceLabel,
      title: entry.title,
      keywords: kws,
      diaryHits: matchedDiaries.length,
      topicHits: matchedTopics.length,
      decisionHits: matchedDecisions.length,
      avgMood,
      declared: `[${entry.sourceLabel}] ${entry.title}`,
      observed: observedText,
      status: alignStatus,
      citations,
    };
    focusAlignments.push(itemObj);
    comparisons.push(itemObj);
  }

  const hasEnoughEvidence =
    recentDiaries.length >= 2 ||
    reviewedRecords.length >= 1 ||
    (recentDiaries.length >= 1 && recentRecords.length >= 1);

  if (!hasEnoughEvidence || comparisons.length === 0) {
    return {
      insufficient: true,
      summary: `记录不足，暂不生成言行偏差评判（近 ${safeMonths} 个月仅有 ${recentDiaries.length} 篇日记、${recentRecords.length} 条决策/承诺记录；请继续积累真实记录后再对照）。`,
      windowMonths: safeMonths,
      diaryCount: recentDiaries.length,
      decisionCount: recentRecords.length,
      reviewedCount: reviewedRecords.length,
      commitmentStats,
      calibrationSummary: {
        count: calibration.totalCount,
        brierScore: calibration.brierScore,
        calibrationBias: calibration.calibrationBias,
      },
      comparisons: comparisons.filter((c) => c.citations?.length > 0 || c.category !== "focus_alignment"),
      focusAlignments,
    };
  }

  return {
    insufficient: false,
    summary: `基于近 ${safeMonths} 个月 ${recentDiaries.length} 篇真实日记与 ${recentRecords.length} 条决策/承诺记录生成的客观言行对照：`,
    windowMonths: safeMonths,
    diaryCount: recentDiaries.length,
    decisionCount: recentRecords.length,
    reviewedCount: reviewedRecords.length,
    commitmentStats,
    calibrationSummary: {
      count: calibration.totalCount,
      brierScore: calibration.brierScore,
      calibrationBias: calibration.calibrationBias,
    },
    comparisons,
    focusAlignments,
  };
}

export async function checkAndPushDecisionReminders({
  store,
  secrets = {},
  pushToFeishuFn = null,
  claimClusterRunFn = null,
  completeClusterRunFn = null,
  workspaceDir = getWorkspaceDir(),
  today = getLocalDate(),
} = {}) {
  const safeToday = normalizeValidDateStr(today);
  if (!store?.studio?.feishu?.enabled) {
    return { ok: true, skipped: true, reason: "FEISHU_DISABLED", sentEve: 0, sentDue: 0 };
  }
  if (store?.studio?.vacationMode) {
    return { ok: true, skipped: true, reason: "VACATION_MODE", sentEve: 0, sentDue: 0 };
  }
  if (typeof pushToFeishuFn !== "function") {
    return { ok: false, skipped: true, reason: "NO_PUSH_FN", sentEve: 0, sentDue: 0 };
  }

  const wsReal = await fs.realpath(path.resolve(workspaceDir)).catch(() => path.resolve(workspaceDir));
  const lockPath = path.join(wsReal, "state", ".decision-reminder.lock");
  await fs.mkdir(path.dirname(lockPath), { recursive: true });

  return withFileLock(lockPath, async () => {
    const records = await listDecisionRecords({ workspaceDir });
    const { dueItems, commitmentEveItems } = getDueReviewItems(records, { today: safeToday });

    const eveToSend = commitmentEveItems.filter((r) => r.dayBeforeRemindedDate !== safeToday);
    const dueToSend = dueItems.filter((r) => r.dueRemindedDate !== safeToday);

    let sentEve = 0;
    let sentDue = 0;
    const errors = [];

    if (eveToSend.length > 0) {
      const claimEve =
        typeof claimClusterRunFn === "function"
          ? await claimClusterRunFn({ kind: "decision_reminder", key: "eve", date: safeToday })
          : { claimed: true };
      if (!claimEve?.claimed) {
        if (claimEve?.reason === "ALREADY_DONE") {
          await updateDecisionReminders(
            eveToSend.map((r) => ({ id: r.id, relPath: r.relPath, dayBeforeRemindedDate: safeToday })),
            { workspaceDir }
          ).catch(() => {});
        }
      } else {
        const mdLines = [
          `以下 **${eveToSend.length} 项个人承诺** 将于明日（${addCalendarDays(safeToday, 1)}）到期，提前确认进度或准备收尾：`,
          "",
          ...eveToSend.map(
            (r) => `- **${r.title}**（置信 ${r.confidencePct}% · 到期日 ${r.reviewAt}）`
          ),
        ];
        try {
          const res = await pushToFeishuFn({
            store,
            appSecret: secrets.feishuAppSecret || "",
            title: "⏰ 明日承诺即将到期",
            markdown: mdLines.join("\n"),
            roleName: "反思师 · 承诺提醒",
          });
          if (res?.ok === true) {
            await updateDecisionReminders(
              eveToSend.map((r) => ({ id: r.id, relPath: r.relPath, dayBeforeRemindedDate: safeToday })),
              { workspaceDir }
            );
            await completeClusterRunFn?.({ kind: "decision_reminder", key: "eve", date: safeToday, status: "done" });
            sentEve = eveToSend.length;
          } else {
            await completeClusterRunFn?.({ kind: "decision_reminder", key: "eve", date: safeToday, status: "failed", error: res?.error || "PUSH_NOT_OK" });
            errors.push({ type: "eve", error: res?.error || "PUSH_NOT_OK" });
          }
        } catch (err) {
          await completeClusterRunFn?.({ kind: "decision_reminder", key: "eve", date: safeToday, status: "failed", error: err?.message || "PUSH_FAILED" });
          errors.push({ type: "eve", error: err?.message || "PUSH_FAILED" });
        }
      }
    }

    if (dueToSend.length > 0) {
      const claimDue =
        typeof claimClusterRunFn === "function"
          ? await claimClusterRunFn({ kind: "decision_reminder", key: "due", date: safeToday })
          : { claimed: true };
      if (!claimDue?.claimed) {
        if (claimDue?.reason === "ALREADY_DONE") {
          await updateDecisionReminders(
            dueToSend.map((r) => ({ id: r.id, relPath: r.relPath, dueRemindedDate: safeToday })),
            { workspaceDir }
          ).catch(() => {});
        }
      } else {
        const mdLines = [
          `今日（${safeToday}）有 **${dueToSend.length} 条待复盘记录** 已到计划检验日，建议抽出 3 分钟对照事实结果：`,
          "",
          ...dueToSend.map((r) => {
            const kLbl = KIND_LABELS[r.kind] || r.kind;
            const overdueTag = r.reviewAt < safeToday ? `（已逾期，原定 ${r.reviewAt}）` : `（今日到期）`;
            return `- [${kLbl}] **${r.title}**（置信 ${r.confidencePct}%）${overdueTag}`;
          }),
        ];
        try {
          const res = await pushToFeishuFn({
            store,
            appSecret: secrets.feishuAppSecret || "",
            title: "🪞 今日待复盘决策/预测/承诺",
            markdown: mdLines.join("\n"),
            roleName: "反思师 · 复盘提醒",
          });
          if (res?.ok === true) {
            await updateDecisionReminders(
              dueToSend.map((r) => ({ id: r.id, relPath: r.relPath, dueRemindedDate: safeToday })),
              { workspaceDir }
            );
            await completeClusterRunFn?.({ kind: "decision_reminder", key: "due", date: safeToday, status: "done" });
            sentDue = dueToSend.length;
          } else {
            await completeClusterRunFn?.({ kind: "decision_reminder", key: "due", date: safeToday, status: "failed", error: res?.error || "PUSH_NOT_OK" });
            errors.push({ type: "due", error: res?.error || "PUSH_NOT_OK" });
          }
        } catch (err) {
          await completeClusterRunFn?.({ kind: "decision_reminder", key: "due", date: safeToday, status: "failed", error: err?.message || "PUSH_FAILED" });
          errors.push({ type: "due", error: err?.message || "PUSH_FAILED" });
        }
      }
    }

    return {
      ok: errors.length === 0,
      skipped: false,
      today: safeToday,
      sentEve,
      sentDue,
      ...(errors.length ? { errors } : {}),
    };
  });
}
