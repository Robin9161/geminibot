import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_IMPORT_FILES,
  computeKbRootHash,
  isWithinRealRoot,
  normalizePathCmp,
  validateSafeKbRoot,
} from "./kb-security.mjs";
import { createLogger } from "./log.mjs";
import { renameWithRetry } from "./storage.mjs";
import { getLocalDate } from "./time.mjs";

const log = createLogger("index-db");

const dbCache = new Map();

const WS_MD_SOURCES = [
  { subDir: "diaries/entries", kind: "diary", group: "记录", recursive: true },
  { subDir: "topics/daily", kind: "brief", group: "简报", recursive: true },
  { subDir: "digests", kind: "digest", group: "摘要", recursive: true },
  { subDir: "archive/transcripts-md", kind: "archive", group: "归档", recursive: true },
  { subDir: "reviews/decisions", kind: "decision", group: "决策", recursive: true },
  { subDir: "reviews/ai-work", kind: "ai_work_review", group: "AI复盘", recursive: true },
];

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS docs (
    doc_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    rel_path TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    date TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    mtime_ms REAL NOT NULL DEFAULT 0,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    source_group TEXT NOT NULL DEFAULT '',
    meta_json TEXT NOT NULL DEFAULT '{}',
    is_private INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS idx_docs_kind_date ON docs(kind, date);
  CREATE INDEX IF NOT EXISTS idx_docs_rel_path ON docs(rel_path);
  CREATE INDEX IF NOT EXISTS idx_docs_kind ON docs(kind);
  CREATE INDEX IF NOT EXISTS idx_docs_private ON docs(is_private);

  CREATE TABLE IF NOT EXISTS sync_meta (
    key TEXT PRIMARY KEY,
    value_text TEXT NOT NULL DEFAULT '',
    mtime_ms REAL NOT NULL DEFAULT 0,
    size_bytes INTEGER NOT NULL DEFAULT 0
  );

  CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
    doc_id UNINDEXED,
    kind UNINDEXED,
    title,
    body,
    content='docs',
    content_rowid='rowid',
    tokenize='trigram'
  );

  CREATE TRIGGER IF NOT EXISTS docs_ai AFTER INSERT ON docs BEGIN
    INSERT INTO docs_fts(rowid, doc_id, kind, title, body)
    VALUES (new.rowid, new.doc_id, new.kind, new.title, new.body);
  END;

  CREATE TRIGGER IF NOT EXISTS docs_ad AFTER DELETE ON docs BEGIN
    INSERT INTO docs_fts(docs_fts, rowid, doc_id, kind, title, body)
    VALUES ('delete', old.rowid, old.doc_id, old.kind, old.title, old.body);
  END;

  CREATE TRIGGER IF NOT EXISTS docs_au AFTER UPDATE ON docs BEGIN
    INSERT INTO docs_fts(docs_fts, rowid, doc_id, kind, title, body)
    VALUES ('delete', old.rowid, old.doc_id, old.kind, old.title, old.body);
    INSERT INTO docs_fts(rowid, doc_id, kind, title, body)
    VALUES (new.rowid, new.doc_id, new.kind, new.title, new.body);
  END;
`;

function resolveWorkspaceDir(workspaceDir) {
  const raw = String(workspaceDir || process.env.GEMINIBOT_WORKSPACE || "").trim();
  return path.resolve(raw || path.join(os.homedir(), "GeminiBot-Workspace"));
}

function normalizeCacheKey(dirPath, platform = process.platform) {
  return normalizePathCmp(dirPath, platform);
}

export function getIndexDbPath(workspaceDir) {
  return path.join(resolveWorkspaceDir(workspaceDir), "state", ".index.sqlite");
}

function isCorruptionError(err) {
  if (!err) return false;
  const code = String(err.code || "");
  const errstr = String(err.errstr || "");
  const msg = String(err.message || "");
  const errcode = Number(err.errcode);
  if (errcode === 11 || errcode === 26) return true;
  if (code.includes("SQLITE_CORRUPT") || code.includes("SQLITE_NOTADB")) return true;
  const hay = `${errstr} ${msg}`.toLowerCase();
  return (
    hay.includes("sqlite_corrupt") ||
    hay.includes("sqlite_notadb") ||
    hay.includes("malformed") ||
    hay.includes("not a database") ||
    hay.includes("quick_check failed") ||
    hay.includes("corrupt")
  );
}

function configureAndEnsureSchema(db) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA busy_timeout = 5000;
  `);
  const qc = db.prepare("PRAGMA quick_check(1)").get();
  if (!qc || String(qc.quick_check || "").toLowerCase() !== "ok") {
    const err = new Error(`SQLite quick_check failed: ${qc?.quick_check || "unknown"}`);
    err.code = "SQLITE_CORRUPT";
    throw err;
  }
  db.exec(SCHEMA_SQL);
  const cols = db.prepare("PRAGMA table_info(docs)").all().map((c) => c.name);
  if (!cols.includes("is_private")) {
    db.exec("ALTER TABLE docs ADD COLUMN is_private INTEGER NOT NULL DEFAULT 0");
    db.exec("CREATE INDEX IF NOT EXISTS idx_docs_private ON docs(is_private)");
    // 强制重扫既有日记以补齐 is_private 标记
    db.exec("UPDATE docs SET mtime_ms = 0 WHERE kind = 'diary'");
  }
  db.prepare("SELECT doc_id, is_private FROM docs LIMIT 1").all();
  db.prepare("SELECT doc_id FROM docs_fts LIMIT 1").all();
}

async function quarantineCorruptDbFiles(dbPath) {
  const ts = Date.now();
  const baseBackup = `${dbPath}.corrupt-${ts}`;
  const pairs = [
    [dbPath, baseBackup],
    [`${dbPath}-wal`, `${baseBackup}-wal`],
    [`${dbPath}-shm`, `${baseBackup}-shm`],
  ];
  for (const [src, dest] of pairs) {
    if (!fsSync.existsSync(src)) continue;
    try {
      await renameWithRetry(src, dest);
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      try {
        await fs.copyFile(src, dest);
        await fs.unlink(src).catch(() => {});
      } catch (copyErr) {
        log.warn("隔离损坏 SQLite 文件失败", { src, dest, error: copyErr });
      }
    }
  }
  return baseBackup;
}

/**
 * 关闭指定工作区的 SQLite 索引句柄（释放 Windows 文件锁）。
 */
export function closeIndexDb(workspaceDir) {
  const wsDir = resolveWorkspaceDir(workspaceDir);
  const key = normalizeCacheKey(wsDir);
  const entry = dbCache.get(key);
  if (!entry) return false;
  dbCache.delete(key);
  try {
    entry.db.close();
  } catch {}
  return true;
}

/**
 * 关闭当前进程内全部缓存的索引句柄（用于服务退出清理）。
 */
export function closeAllIndexDbs() {
  for (const [key, entry] of dbCache.entries()) {
    dbCache.delete(key);
    try {
      entry.db.close();
    } catch {}
  }
}

/**
 * 打开（并按需自检/损坏自愈重建）工作区级 SQLite FTS5 索引库。
 */
export async function openIndexDb(workspaceDir) {
  const wsDir = resolveWorkspaceDir(workspaceDir);
  const key = normalizeCacheKey(wsDir);
  const dbPath = getIndexDbPath(wsDir);

  const cached = dbCache.get(key);
  if (cached) {
    if (fsSync.existsSync(dbPath)) {
      return { db: cached.db, dbPath, workspaceDir: wsDir, recovered: false };
    }
    closeIndexDb(wsDir);
  }

  await fs.mkdir(path.dirname(dbPath), { recursive: true });

  let db = null;
  try {
    db = new DatabaseSync(dbPath);
    configureAndEnsureSchema(db);
    dbCache.set(key, { db, dbPath, workspaceDir: wsDir });
    return { db, dbPath, workspaceDir: wsDir, recovered: false };
  } catch (err) {
    try {
      db?.close();
    } catch {}
    db = null;

    if (!isCorruptionError(err)) {
      throw err;
    }

    const corruptBackupPath = await quarantineCorruptDbFiles(dbPath);
    log.warn("检测到索引库损坏，已备份隔离并重建", { dbPath, corruptBackupPath, error: err?.message });

    const freshDb = new DatabaseSync(dbPath);
    try {
      configureAndEnsureSchema(freshDb);
    } catch (reErr) {
      try {
        freshDb.close();
      } catch {}
      throw reErr;
    }
    dbCache.set(key, { db: freshDb, dbPath, workspaceDir: wsDir });
    return {
      db: freshDb,
      dbPath,
      workspaceDir: wsDir,
      recovered: true,
      corruptBackupPath,
    };
  }
}

/**
 * 将 LIKE 通配符 (\, %, _) 安全转义，配合 ESCAPE '\' 使用。
 */
export function escapeLikePattern(raw) {
  return String(raw || "").replace(/\0/g, "").replace(/[\\%_]/g, "\\$&");
}

/**
 * 规范化用户查询串：
 * - 剔除 NUL 字符 (\0) 防止底层 FTS5 unterminated string 报错；
 * - >=3 Unicode 字符的词项用双引号安全包裹（内部 " 转 ""），彻底防止 FTS5 语法注入；
 * - 1~2 字符短词项走 LIKE ESCAPE '\'，突破 trigram >=3 字符限制。
 */
export function parseSearchTerms(rawQuery) {
  const cleaned = String(rawQuery || "").replace(/\0/g, "").trim();
  if (!cleaned) {
    return { ftsMatch: "", ftsTerms: [], likeTerms: [], allTerms: [] };
  }
  const tokens = cleaned.split(/\s+/).filter(Boolean);
  const ftsTerms = [];
  const likeTerms = [];
  const seen = new Set();

  for (const tok of tokens) {
    const dedupKey = tok.toLowerCase();
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    const cpLen = [...tok].length;
    if (cpLen >= 3) {
      ftsTerms.push(`"${tok.replace(/"/g, '""')}"`);
    } else {
      likeTerms.push(tok);
    }
  }

  return {
    ftsMatch: ftsTerms.join(" "),
    ftsTerms,
    likeTerms,
    allTerms: [...seen],
  };
}

export function sanitizeFtsQuery(rawQuery) {
  return parseSearchTerms(rawQuery).ftsMatch;
}

function stripFrontmatter(raw) {
  const s = String(raw || "");
  const m = s.match(/^\uFEFF?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/);
  if (!m) return { frontmatterText: "", body: s };
  return { frontmatterText: m[1] || "", body: s.slice(m[0].length) };
}

function extractSimpleFrontmatterFields(fmText) {
  const out = { date: "", tags: [], level: "", period: "", mood: null, sources: [], private: false };
  if (!fmText) return out;
  const lines = fmText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = lines[i].match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const val = kv[2].trim().replace(/^["']|["']$/g, "");
    if (key === "date" && /^\d{4}-\d{2}-\d{2}/.test(val)) out.date = val.slice(0, 10);
    else if (key === "level") out.level = val;
    else if (key === "period") out.period = val;
    else if (key === "private") out.private = /^(true|1|yes)$/i.test(val);
    else if (key === "mood") {
      const n = Number(val);
      if (Number.isInteger(n) && n >= 1 && n <= 5) out.mood = n;
    } else if (key === "tags" || key === "sources") {
      const rawVal = kv[2].trim();
      if (!rawVal) {
        const list = [];
        while (i + 1 < lines.length && /^\s*-\s+/.test(lines[i + 1])) {
          i += 1;
          const item = lines[i].replace(/^\s*-\s+/, "").trim().replace(/^["']|["']$/g, "");
          if (item) list.push(item);
        }
        out[key] = list;
      } else if (rawVal.startsWith("[")) {
        try {
          const arr = JSON.parse(rawVal);
          if (Array.isArray(arr)) out[key] = arr.map((x) => String(x || "").trim()).filter(Boolean);
        } catch {}
      }
    }
  }
  return out;
}

function extractTitleFromMarkdown(body, fallbackName) {
  const m = String(body || "").match(/^#\s+(.+)$/m);
  if (m && m[1].trim()) return m[1].trim();
  return String(fallbackName || "").replace(/\.(md|txt)$/i, "");
}

function extractDateFromText(nameOrRel, fmDate = "") {
  const m = String(nameOrRel || "").match(/(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1];
  if (fmDate && /^\d{4}-\d{2}-\d{2}/.test(fmDate)) return fmDate.slice(0, 10);
  const mYm = String(nameOrRel || "").match(/(\d{4}-\d{2})/);
  if (mYm) return `${mYm[1]}-01`;
  return "";
}

async function walkMarkdownFiles(rootDir, baseRelPrefix, wsRealRoot, { recursive = true, exts = [".md"], maxDepth = Infinity } = {}) {
  const absRoot = path.join(wsRealRoot, baseRelPrefix);
  const rootStat = await fs.lstat(absRoot).catch(() => null);
  if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) return [];
  const realStart = await fs.realpath(absRoot).catch(() => null);
  if (!isWithinRealRoot(realStart, wsRealRoot)) return [];

  const found = [];
  const walk = async (dirAbs, relPrefix, depth) => {
    const ents = await fs.readdir(dirAbs, { withFileTypes: true }).catch(() => []);
    for (const ent of ents) {
      if (!ent.name || ent.name.startsWith(".")) continue;
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dirAbs, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (!recursive || depth >= maxDepth) continue;
        const realSub = await fs.realpath(full).catch(() => null);
        if (!isWithinRealRoot(realSub, wsRealRoot)) continue;
        await walk(full, rel, depth + 1);
      } else if (ent.isFile()) {
        const lower = ent.name.toLowerCase();
        if (exts.some((ext) => lower.endsWith(ext))) {
          found.push({ absPath: full, relPath: rel, fileName: ent.name });
        }
      }
    }
  };
  await walk(absRoot, baseRelPrefix, 0);
  return found;
}

async function collectKbEntries(kbDirs = []) {
  const entries = [];
  const syncedRoots = [];
  const seenRoots = new Set();

  for (const rawDir of kbDirs || []) {
    const rootCheck = await validateSafeKbRoot(rawDir);
    if (!rootCheck.ok) {
      log.warn("collectKbEntries skipped unsafe root", {
        rawDir: String(rawDir || "").slice(0, 120),
        error: rootCheck.error,
      });
      continue;
    }
    const { realRoot, rootHash } = rootCheck;
    if (seenRoots.has(rootHash)) continue;
    seenRoots.add(rootHash);
    syncedRoots.push({ realRoot, rootHash });

    let acceptedForRoot = 0;
    const walk = async (dirAbs, relPrefix, depth) => {
      if (depth > 6 || acceptedForRoot >= DEFAULT_MAX_IMPORT_FILES) return;
      const ents = await fs.readdir(dirAbs, { withFileTypes: true }).catch(() => []);
      ents.sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of ents) {
        if (acceptedForRoot >= DEFAULT_MAX_IMPORT_FILES) break;
        if (!ent.name || ent.name.startsWith(".") || ent.name.toLowerCase() === "node_modules") continue;
        if (ent.isSymbolicLink()) continue;
        const full = path.join(dirAbs, ent.name);
        const relInside = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          if (depth >= 6) continue;
          const realSub = await fs.realpath(full).catch(() => null);
          if (!isWithinRealRoot(realSub, realRoot)) continue;
          await walk(full, relInside, depth + 1);
          continue;
        }
        if (!ent.isFile() || !/\.(md|txt)$/i.test(ent.name)) continue;
        const st = await fs.lstat(full).catch(() => null);
        if (!st || st.isSymbolicLink() || !st.isFile()) continue;
        const realFile = await fs.realpath(full).catch(() => null);
        if (!isWithinRealRoot(realFile, realRoot)) continue;
        if (st.size > DEFAULT_MAX_FILE_BYTES) continue;
        acceptedForRoot += 1;
        entries.push({
          docId: `kb:${rootHash}:${relInside}`,
          kind: "kb",
          group: "知识库",
          relPath: relInside,
          absPath: full,
          fileName: ent.name,
          kbDir: realRoot,
          kbHash: rootHash,
        });
      }
    };
    await walk(realRoot, "", 0);
  }

  return { entries, syncedRoots };
}

function foldJsonlLines(raw) {
  const byId = new Map();
  for (const line of String(raw || "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!rec || typeof rec !== "object") continue;
    if (rec.op === "snapshot" && Array.isArray(rec.messages)) {
      byId.clear();
      for (const m of rec.messages) {
        if (m?.id) byId.set(String(m.id), m);
      }
    } else if (rec.op === "msg" && rec.msg?.id) {
      byId.set(String(rec.msg.id), rec.msg);
    } else if (rec.op === "patch" && rec.id) {
      const prev = byId.get(String(rec.id));
      if (prev) byId.set(String(rec.id), { ...prev, ...(rec.patch || {}) });
    } else if ((rec.op === "delete" || rec.op === "del") && rec.id) {
      byId.delete(String(rec.id));
    } else if (!rec.op && rec.id) {
      byId.set(String(rec.id), rec);
    }
  }
  return [...byId.values()];
}

async function readJsonSafe(filePath) {
  try {
    const raw = await fs.readFile(filePath, "utf-8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function statInBatches(items, batchSize = 64) {
  const results = new Array(items.length);
  for (let i = 0; i < items.length; i += batchSize) {
    const slice = items.slice(i, i + batchSize);
    const stats = await Promise.all(slice.map((it) => fs.stat(it.absPath).catch(() => null)));
    for (let j = 0; j < slice.length; j++) {
      results[i + j] = stats[j];
    }
  }
  return results;
}

async function readChangedFilesInBatches(items, batchSize = 64) {
  const texts = new Array(items.length);
  for (let i = 0; i < items.length; i += batchSize) {
    const slice = items.slice(i, i + batchSize);
    const res = await Promise.all(slice.map((it) => fs.readFile(it.absPath, "utf-8").catch(() => null)));
    for (let j = 0; j < slice.length; j++) {
      texts[i + j] = res[j];
    }
  }
  return texts;
}

/**
 * 增量同步工作区与可选私有知识库 / 对话消息至 SQLite FTS5 索引库。
 */
export async function syncWorkspaceIndex({
  workspaceDir,
  kbDirs = null,
  includeThreads = false,
  onlyKb = false,
} = {}) {
  const t0 = performance.now();
  const { db, workspaceDir: wsDir } = await openIndexDb(workspaceDir);
  const wsRealRoot = await fs.realpath(wsDir).catch(() => path.resolve(wsDir));

  let synced = 0;
  let skipped = 0;
  let deleted = 0;

  // 1) 加载现有 docs (doc_id -> { mtime_ms, size_bytes }) 与 sync_meta
  const existingRows = db.prepare("SELECT doc_id, kind, rel_path, mtime_ms, size_bytes FROM docs").all();
  const existingMap = new Map();
  for (const r of existingRows) {
    existingMap.set(r.doc_id, r);
  }
  const metaRows = db.prepare("SELECT key, value_text, mtime_ms, size_bytes FROM sync_meta").all();
  const syncMetaMap = new Map();
  for (const m of metaRows) {
    syncMetaMap.set(m.key, m);
  }

  const pendingUpserts = [];
  const pendingDeletes = [];
  const pendingMetaSet = [];
  const pendingMetaDel = [];

  // 2) 扫描 Markdown 文件（常规工作区文档 + 可选 kbDirs）
  const mdCandidates = [];
  const wsManagedKinds = new Set();

  if (!onlyKb) {
    for (const src of WS_MD_SOURCES) {
      wsManagedKinds.add(src.kind);
      const list = await walkMarkdownFiles(wsRealRoot, src.subDir, wsRealRoot, {
        recursive: src.recursive,
        exts: [".md"],
      });
      for (const f of list) {
        mdCandidates.push({
          docId: `${src.kind}:${f.relPath}`,
          kind: src.kind,
          group: src.group,
          relPath: f.relPath,
          absPath: f.absPath,
          fileName: f.fileName,
        });
      }
    }

    // topics/灵感选题库.md（单文件）
    const topicHubRel = "topics/灵感选题库.md";
    const topicHubAbs = path.join(wsRealRoot, topicHubRel);
    const topicHubLstat = await fs.lstat(topicHubAbs).catch(() => null);
    if (topicHubLstat && topicHubLstat.isFile() && !topicHubLstat.isSymbolicLink()) {
      mdCandidates.push({
        docId: `topic:file:${topicHubRel}`,
        kind: "topic",
        group: "看板",
        relPath: topicHubRel,
        absPath: topicHubAbs,
        fileName: "灵感选题库.md",
      });
    }
  }

  const kbResult = Array.isArray(kbDirs) && kbDirs.length ? await collectKbEntries(kbDirs) : { entries: [], syncedRoots: [] };
  for (const k of kbResult.entries) {
    mdCandidates.push(k);
  }

  // 批量 stat 并判定增量
  const mdStats = await statInBatches(mdCandidates);
  const changedMdItems = [];
  const seenWsDocIds = new Set();
  const seenKbDocIds = new Set();

  for (let i = 0; i < mdCandidates.length; i++) {
    const item = mdCandidates[i];
    const st = mdStats[i];
    if (!st || !st.isFile()) continue;

    if (item.kind === "kb") seenKbDocIds.add(item.docId);
    else seenWsDocIds.add(item.docId);

    const prev = existingMap.get(item.docId);
    if (prev && prev.mtime_ms === st.mtimeMs && prev.size_bytes === st.size) {
      skipped += 1;
      continue;
    }
    changedMdItems.push({ ...item, mtimeMs: st.mtimeMs, sizeBytes: st.size });
  }

  if (changedMdItems.length) {
    const texts = await readChangedFilesInBatches(changedMdItems);
    const nowTs = Date.now();
    for (let i = 0; i < changedMdItems.length; i++) {
      const item = changedMdItems[i];
      const raw = texts[i];
      if (raw === null) continue;
      const { frontmatterText, body } = stripFrontmatter(raw);
      const fm = extractSimpleFrontmatterFields(frontmatterText);
      const title = extractTitleFromMarkdown(body, item.fileName);
      const date = extractDateFromText(item.fileName || item.relPath, fm.date || fm.period);
      const searchableBody = fm.tags.length ? `${body}\n[标签: ${fm.tags.join(" ")}]` : body;
      const isPrivate = item.kind === "diary" && Boolean(fm.private) ? 1 : 0;
      const metaObj = item.kind === "kb"
        ? { kbDir: item.kbDir, kbHash: item.kbHash, fileName: item.fileName, absPath: item.absPath }
        : {
            ...(fm.tags.length ? { tags: fm.tags } : {}),
            ...(fm.mood !== null ? { mood: fm.mood } : {}),
            ...(fm.level ? { level: fm.level } : {}),
            ...(fm.period ? { period: fm.period } : {}),
            ...(fm.sources.length ? { sources: fm.sources } : {}),
            ...(isPrivate ? { private: true } : {}),
          };

      pendingUpserts.push({
        docId: item.docId,
        kind: item.kind,
        relPath: item.relPath,
        title,
        date,
        body: searchableBody,
        mtimeMs: item.mtimeMs,
        sizeBytes: item.sizeBytes,
        group: item.group,
        metaJson: JSON.stringify(metaObj),
        isPrivate,
        updatedAt: nowTs,
      });
    }
  }

  // 删除磁盘上已不存在的 markdown 文件索引
  if (!onlyKb) {
    for (const r of existingRows) {
      if (wsManagedKinds.has(r.kind) && !seenWsDocIds.has(r.doc_id)) {
        pendingDeletes.push(r.doc_id);
      } else if (r.doc_id === "topic:file:topics/灵感选题库.md" && !seenWsDocIds.has(r.doc_id)) {
        pendingDeletes.push(r.doc_id);
      }
    }
  }
  if (kbResult.syncedRoots.length) {
    const syncedPrefixes = kbResult.syncedRoots.map((sr) => `kb:${sr.rootHash}:`);
    for (const r of existingRows) {
      if (r.kind === "kb" && syncedPrefixes.some((p) => r.doc_id.startsWith(p)) && !seenKbDocIds.has(r.doc_id)) {
        pendingDeletes.push(r.doc_id);
      }
    }
    for (const sr of kbResult.syncedRoots) {
      const metaKey = `kb:${sr.rootHash}`;
      const existingMeta = syncMetaMap.get(metaKey);
      const hasRootChanges =
        pendingUpserts.some((u) => u.kind === "kb" && u.docId.startsWith(`${metaKey}:`)) ||
        pendingDeletes.some((id) => id.startsWith(`${metaKey}:`));
      if (!existingMeta || existingMeta.value_text !== sr.realRoot || hasRootChanges) {
        pendingMetaSet.push({ key: metaKey, valueText: sr.realRoot, mtimeMs: Date.now(), sizeBytes: 0 });
      }
    }
  }

  // 3) 同步 JSON 结构化数据源 (topics.json / artifacts.json / persona-atlas.json)
  if (!onlyKb) {
    const nowTs = Date.now();

    // 3a. state/topics.json
    const topicsRel = "state/topics.json";
    const topicsAbs = path.join(wsRealRoot, topicsRel);
    const topicsStat = await fs.stat(topicsAbs).catch(() => null);
    const topicsMetaKey = "json:topics";
    const prevTopicsMeta = syncMetaMap.get(topicsMetaKey);
    if (!topicsStat) {
      for (const r of existingRows) {
        if (r.kind === "topic" && r.doc_id.startsWith("topic:card:")) pendingDeletes.push(r.doc_id);
      }
      if (prevTopicsMeta) pendingMetaDel.push(topicsMetaKey);
    } else if (!prevTopicsMeta || prevTopicsMeta.mtime_ms !== topicsStat.mtimeMs || prevTopicsMeta.size_bytes !== topicsStat.size) {
      const parsed = await readJsonSafe(topicsAbs);
      const cards = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
      const activeIds = new Set();
      for (const c of cards) {
        if (!c || typeof c !== "object" || !c.id) continue;
        const docId = `topic:card:${c.id}`;
        activeIds.add(docId);
        const body = [c.category, c.status, c.note, c.metrics?.reflection].filter(Boolean).join("\n");
        pendingUpserts.push({
          docId,
          kind: "topic",
          relPath: topicsRel,
          title: String(c.title || "选题卡片"),
          date: String(c.createdAt || "").slice(0, 10),
          body,
          mtimeMs: topicsStat.mtimeMs,
          sizeBytes: topicsStat.size,
          group: "看板",
          metaJson: JSON.stringify({ topicId: c.id, category: c.category || "", status: c.status || "todo" }),
          updatedAt: nowTs,
        });
      }
      for (const r of existingRows) {
        if (r.kind === "topic" && r.doc_id.startsWith("topic:card:") && !activeIds.has(r.doc_id)) {
          pendingDeletes.push(r.doc_id);
        }
      }
      pendingMetaSet.push({ key: topicsMetaKey, valueText: String(cards.length), mtimeMs: topicsStat.mtimeMs, sizeBytes: topicsStat.size });
    }

    // 3b. state/artifacts.json
    const artRel = "state/artifacts.json";
    const artAbs = path.join(wsRealRoot, artRel);
    const artStat = await fs.stat(artAbs).catch(() => null);
    const artMetaKey = "json:artifacts";
    const prevArtMeta = syncMetaMap.get(artMetaKey);
    if (!artStat) {
      for (const r of existingRows) {
        if (r.kind === "artifact") pendingDeletes.push(r.doc_id);
      }
      if (prevArtMeta) pendingMetaDel.push(artMetaKey);
    } else if (!prevArtMeta || prevArtMeta.mtime_ms !== artStat.mtimeMs || prevArtMeta.size_bytes !== artStat.size) {
      const parsed = await readJsonSafe(artAbs);
      const items = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
      const activeIds = new Set();
      for (const a of items) {
        if (!a || typeof a !== "object" || !a.id) continue;
        const docId = `artifact:${a.id}`;
        activeIds.add(docId);
        const body = [a.category, a.sourceRoleName, a.content].filter(Boolean).join("\n");
        pendingUpserts.push({
          docId,
          kind: "artifact",
          relPath: artRel,
          title: String(a.title || "未命名成品"),
          date: String(a.createdAt || "").slice(0, 10),
          body,
          mtimeMs: artStat.mtimeMs,
          sizeBytes: artStat.size,
          group: "成品",
          metaJson: JSON.stringify({
            artifactId: a.id,
            category: a.category || "",
            sourceRoleId: a.sourceRoleId || "",
            sourceRoleName: a.sourceRoleName || "",
          }),
          updatedAt: nowTs,
        });
      }
      for (const r of existingRows) {
        if (r.kind === "artifact" && !activeIds.has(r.doc_id)) {
          pendingDeletes.push(r.doc_id);
        }
      }
      pendingMetaSet.push({ key: artMetaKey, valueText: String(items.length), mtimeMs: artStat.mtimeMs, sizeBytes: artStat.size });
    }

    // 3c. state/persona-atlas.json（仅已确认/已校准且未软删除条目）
    const atlasRel = "state/persona-atlas.json";
    const atlasAbs = path.join(wsRealRoot, atlasRel);
    const atlasStat = await fs.stat(atlasAbs).catch(() => null);
    const atlasMetaKey = "json:atlas";
    const prevAtlasMeta = syncMetaMap.get(atlasMetaKey);
    if (!atlasStat) {
      for (const r of existingRows) {
        if (r.kind === "atlas") pendingDeletes.push(r.doc_id);
      }
      if (prevAtlasMeta) pendingMetaDel.push(atlasMetaKey);
    } else if (!prevAtlasMeta || prevAtlasMeta.mtime_ms !== atlasStat.mtimeMs || prevAtlasMeta.size_bytes !== atlasStat.size) {
      const atlas = await readJsonSafe(atlasAbs);
      const activeIds = new Set();
      if (atlas && typeof atlas === "object" && atlas.sections && typeof atlas.sections === "object") {
        for (const [section, list] of Object.entries(atlas.sections)) {
          if (!Array.isArray(list)) continue;
          for (const item of list) {
            if (!item || typeof item !== "object" || item.deletedAt) continue;
            if (item.status !== "confirmed" && item.status !== "corrected") continue;
            const itemId = item.id || `${section}:${item.title}`;
            const docId = `atlas:${section}:${itemId}`;
            activeIds.add(docId);
            const evQuotes = Array.isArray(item.evidence) ? item.evidence.map((e) => e?.quote).filter(Boolean) : [];
            const body = [item.detail, item.userNote, ...evQuotes].filter(Boolean).join("\n");
            pendingUpserts.push({
              docId,
              kind: "atlas",
              relPath: atlasRel,
              title: String(item.title || ""),
              date: String(item.updatedAt || atlas.updatedAt || "").slice(0, 10),
              body,
              mtimeMs: atlasStat.mtimeMs,
              sizeBytes: atlasStat.size,
              group: "画像",
              metaJson: JSON.stringify({
                section,
                itemId,
                status: item.status,
                privateOnly: Boolean(item.privateOnly),
              }),
              updatedAt: nowTs,
            });
          }
        }
      }
      for (const r of existingRows) {
        if (r.kind === "atlas" && !activeIds.has(r.doc_id)) {
          pendingDeletes.push(r.doc_id);
        }
      }
      pendingMetaSet.push({ key: atlasMetaKey, valueText: "1", mtimeMs: atlasStat.mtimeMs, sizeBytes: atlasStat.size });
    }

    // 3d. 可选：state/threads/*.jsonl
    if (includeThreads) {
      const threadsDir = path.join(wsRealRoot, "state", "threads");
      const threadEnts = await fs.readdir(threadsDir, { withFileTypes: true }).catch(() => []);
      const seenThreadRels = new Set();

      for (const ent of threadEnts) {
        if (!ent.isFile() || !ent.name.endsWith(".jsonl")) continue;
        if (ent.name.includes(".corrupt-") || ent.name.endsWith(".tmp") || ent.name.endsWith(".lock")) continue;
        const threadId = ent.name.slice(0, -6);
        const relPath = `state/threads/${ent.name}`;
        seenThreadRels.add(relPath);
        const absPath = path.join(threadsDir, ent.name);
        const st = await fs.stat(absPath).catch(() => null);
        if (!st) continue;
        const metaKey = `thread:${relPath}`;
        const prevMeta = syncMetaMap.get(metaKey);
        if (prevMeta && prevMeta.mtime_ms === st.mtimeMs && prevMeta.size_bytes === st.size) {
          continue;
        }
        const raw = await fs.readFile(absPath, "utf-8").catch(() => "");
        const msgs = foldJsonlLines(raw);
        const activeMsgDocIds = new Set();
        for (const m of msgs) {
          if (!m || !m.id || m.kind === "topic_divider") continue;
          const text = String(m.text || "").trim();
          if (!text) continue;
          const docId = `thread:${threadId}:${m.id}`;
          activeMsgDocIds.add(docId);
          const dateStr = Number.isFinite(Number(m.ts)) ? getLocalDate(Number(m.ts)) : "";
          pendingUpserts.push({
            docId,
            kind: "thread",
            relPath,
            title: `${m.senderName || threadId}`,
            date: dateStr,
            body: text,
            mtimeMs: st.mtimeMs,
            sizeBytes: st.size,
            group: "对话",
            metaJson: JSON.stringify({ threadId, msgId: String(m.id), sender: m.sender || "" }),
            updatedAt: nowTs,
          });
        }
        for (const r of existingRows) {
          if (r.kind === "thread" && r.rel_path === relPath && !activeMsgDocIds.has(r.doc_id)) {
            pendingDeletes.push(r.doc_id);
          }
        }
        pendingMetaSet.push({ key: metaKey, valueText: String(msgs.length), mtimeMs: st.mtimeMs, sizeBytes: st.size });
      }

      for (const r of existingRows) {
        if (r.kind === "thread" && !seenThreadRels.has(r.rel_path)) {
          pendingDeletes.push(r.doc_id);
        }
      }
      for (const key of syncMetaMap.keys()) {
        if (key.startsWith("thread:") && !seenThreadRels.has(key.slice(7))) {
          pendingMetaDel.push(key);
        }
      }
    }

    if (!syncMetaMap.has("ws_initialized")) {
      pendingMetaSet.push({ key: "ws_initialized", valueText: "1", mtimeMs: nowTs, sizeBytes: 0 });
    }
  }

  // 4) 单事务提交全部增删改（触发器同步 docs_fts，确保绝对原子一致）
  const hasMutations =
    pendingUpserts.length > 0 ||
    pendingDeletes.length > 0 ||
    pendingMetaSet.length > 0 ||
    pendingMetaDel.length > 0;

  if (hasMutations) {
    const upsertStmt = db.prepare(`
      INSERT INTO docs (doc_id, kind, rel_path, title, date, body, mtime_ms, size_bytes, source_group, meta_json, is_private, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(doc_id) DO UPDATE SET
        kind = excluded.kind,
        rel_path = excluded.rel_path,
        title = excluded.title,
        date = excluded.date,
        body = excluded.body,
        mtime_ms = excluded.mtime_ms,
        size_bytes = excluded.size_bytes,
        source_group = excluded.source_group,
        meta_json = excluded.meta_json,
        is_private = excluded.is_private,
        updated_at = excluded.updated_at
    `);
    const deleteStmt = db.prepare("DELETE FROM docs WHERE doc_id = ?");
    const metaSetStmt = db.prepare(`
      INSERT INTO sync_meta (key, value_text, mtime_ms, size_bytes)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value_text = excluded.value_text,
        mtime_ms = excluded.mtime_ms,
        size_bytes = excluded.size_bytes
    `);
    const metaDelStmt = db.prepare("DELETE FROM sync_meta WHERE key = ?");

    db.exec("BEGIN IMMEDIATE");
    try {
      for (const id of pendingDeletes) {
        deleteStmt.run(id);
        deleted += 1;
      }
      for (const u of pendingUpserts) {
        upsertStmt.run(
          u.docId,
          u.kind,
          u.relPath,
          u.title,
          u.date,
          u.body,
          u.mtimeMs,
          u.sizeBytes,
          u.group,
          u.metaJson,
          u.isPrivate ? 1 : 0,
          u.updatedAt
        );
        synced += 1;
      }
      for (const ms of pendingMetaSet) {
        metaSetStmt.run(ms.key, ms.valueText, ms.mtimeMs, ms.sizeBytes);
      }
      for (const mk of pendingMetaDel) {
        metaDelStmt.run(mk);
      }
      db.exec("COMMIT");
    } catch (txErr) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw txErr;
    }
  }

  const totalRow = db.prepare("SELECT COUNT(*) AS cnt FROM docs").get();
  return {
    synced,
    skipped,
    deleted,
    total: Number(totalRow?.cnt || 0),
    syncMs: Number((performance.now() - t0).toFixed(2)),
  };
}

function buildMatchSnippet(body, title, terms = [], maxLen = 140) {
  const { body: cleanBody } = stripFrontmatter(body);
  const src = String(cleanBody || title || "");
  const lowerSrc = src.toLowerCase();
  let bestPos = -1;
  for (const t of terms) {
    const pos = lowerSrc.indexOf(String(t || "").toLowerCase());
    if (pos !== -1 && (bestPos === -1 || pos < bestPos)) {
      bestPos = pos;
    }
  }
  const start = bestPos === -1 ? 0 : Math.max(0, bestPos - 40);
  const rawSlice = src.slice(start, start + maxLen);
  return rawSlice.replace(/\s+/g, " ").trim();
}

function parseMetaJsonSafe(str) {
  try {
    const parsed = JSON.parse(str || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

async function normalizeAuthorizedKbDirs(kbDirs, platform = process.platform) {
  if (!Array.isArray(kbDirs) || !kbDirs.length) return [];
  const byHash = new Map();
  for (const rawDir of kbDirs) {
    const s = String(rawDir || "").trim();
    if (!s) continue;
    let targetPath;
    if (s.startsWith("/") && platform !== "win32" && platform !== process.platform) {
      targetPath = path.posix.resolve(s);
    } else {
      const expanded = path.resolve(s.replace(/^~(?=$|[\\/])/, os.homedir()));
      targetPath = await fs.realpath(expanded).catch(() => expanded);
    }
    const key = normalizeCacheKey(targetPath, platform);
    const rootHash = computeKbRootHash(key, platform);
    if (!byHash.has(rootHash)) {
      byHash.set(rootHash, { key, rootHash });
    }
  }
  return [...byHash.values()];
}

/**
 * 只读批量将外部扫描到的知识库文档写入 SQLite FTS5 索引（绝不回写源目录）。
 */
export async function upsertKbEntriesReadOnly({
  workspaceDir,
  realRoot,
  rootHash,
  entries = [],
} = {}) {
  const { db } = await openIndexDb(workspaceDir);
  const prefix = `kb:${rootHash}:`;
  const existingKbRows = db
    .prepare("SELECT doc_id FROM docs WHERE kind = 'kb' AND doc_id LIKE ? ESCAPE '\\'")
    .all(`${prefix}%`);
  const nextIds = new Set(entries.map((e) => e.docId));
  const deletes = existingKbRows.filter((r) => !nextIds.has(r.doc_id)).map((r) => r.doc_id);

  const upsertStmt = db.prepare(`
    INSERT INTO docs (doc_id, kind, rel_path, title, date, body, mtime_ms, size_bytes, source_group, meta_json, is_private, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
    ON CONFLICT(doc_id) DO UPDATE SET
      kind = excluded.kind,
      rel_path = excluded.rel_path,
      title = excluded.title,
      date = excluded.date,
      body = excluded.body,
      mtime_ms = excluded.mtime_ms,
      size_bytes = excluded.size_bytes,
      source_group = excluded.source_group,
      meta_json = excluded.meta_json,
      is_private = 0,
      updated_at = excluded.updated_at
  `);
  const deleteStmt = db.prepare("DELETE FROM docs WHERE doc_id = ?");
  const metaSetStmt = db.prepare(`
    INSERT INTO sync_meta (key, value_text, mtime_ms, size_bytes)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value_text = excluded.value_text,
      mtime_ms = excluded.mtime_ms,
      size_bytes = excluded.size_bytes
  `);

  const nowTs = Date.now();
  let synced = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const id of deletes) {
      deleteStmt.run(id);
    }
    for (const item of entries) {
      const { frontmatterText, body } = stripFrontmatter(item.raw);
      const fm = extractSimpleFrontmatterFields(frontmatterText);
      const title = extractTitleFromMarkdown(body, item.fileName);
      const date = extractDateFromText(item.fileName || item.relPath, fm.date || fm.period);
      const searchableBody = fm.tags.length ? `${body}\n[标签: ${fm.tags.join(" ")}]` : body;
      const metaObj = {
        kbDir: item.kbDir,
        kbHash: item.kbHash,
        fileName: item.fileName,
        absPath: item.absPath,
      };
      upsertStmt.run(
        item.docId,
        "kb",
        item.relPath,
        title,
        date,
        searchableBody,
        item.mtimeMs,
        item.sizeBytes,
        item.group || "知识库",
        JSON.stringify(metaObj),
        nowTs
      );
      synced += 1;
    }
    metaSetStmt.run(`kb:${rootHash}`, String(realRoot || ""), nowTs, 0);
    db.exec("COMMIT");
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {}
    throw err;
  }

  return { synced, deleted: deletes.length };
}

/**
 * 仅查询当前授权 kbDirs 下的最近私有知识库片段（SQL WHERE 先按授权 rootHash 隔离再 LIMIT）。
 */
export async function listAuthorizedKbDocs({ kbDirs = [], limit = 2, workspaceDir } = {}) {
  const authEntries = await normalizeAuthorizedKbDirs(kbDirs);
  if (!authEntries.length) return [];

  const { db, workspaceDir: wsDir } = await openIndexDb(workspaceDir);
  const missingHashes = authEntries.filter(
    (a) => !db.prepare("SELECT 1 FROM sync_meta WHERE key = ? LIMIT 1").get(`kb:${a.rootHash}`)
  );
  if (missingHashes.length) {
    await syncWorkspaceIndex({ workspaceDir: wsDir, kbDirs, onlyKb: true });
  }

  const effLimit = Math.max(1, Math.min(50, Number(limit) || 2));
  const kbWhereOr = authEntries.map(() => "doc_id LIKE ? ESCAPE '\\'").join(" OR ");
  const kbLikeParams = authEntries.map((a) => `kb:${a.rootHash}:%`);
  const authKbSet = new Set(authEntries.map((a) => a.key));

  const rows = db
    .prepare(
      `SELECT doc_id, rel_path, title, body, meta_json
       FROM docs
       WHERE kind = 'kb' AND (${kbWhereOr})
       ORDER BY updated_at DESC, mtime_ms DESC
       LIMIT ?`
    )
    .all(...kbLikeParams, effLimit);

  const out = [];
  for (const r of rows) {
    const meta = parseMetaJsonSafe(r.meta_json);
    const kbRoot = meta.kbDir ? normalizeCacheKey(String(meta.kbDir)) : "";
    if (!kbRoot || !authKbSet.has(kbRoot)) continue;
    out.push({
      docId: r.doc_id,
      relPath: r.rel_path,
      title: r.title,
      body: r.body,
      meta,
    });
  }
  return out;
}

/**
 * 全文检索：三段式长度兼容 (>=3 走 FTS5 MATCH + BM25；1~2 走转义 LIKE 兜底)，防止任何 FTS5 语法注入。
 */
export async function searchAll({
  query = "",
  kinds = null,
  dateFrom = null,
  dateTo = null,
  sourceGroup = null,
  kbDirs = null,
  limit = 36,
  includeThreads = false,
  excludePrivate = false,
  autoSync = false,
  workspaceDir,
  platform = process.platform,
} = {}) {
  const { db, workspaceDir: wsDir } = await openIndexDb(workspaceDir);

  if (autoSync) {
    await syncWorkspaceIndex({ workspaceDir: wsDir, kbDirs, includeThreads });
  } else {
    const hasInit = db.prepare("SELECT 1 FROM sync_meta WHERE key = 'ws_initialized' LIMIT 1").get();
    const hasDocs = db.prepare("SELECT 1 FROM docs LIMIT 1").get();
    if (!hasInit && !hasDocs) {
      await syncWorkspaceIndex({ workspaceDir: wsDir, kbDirs, includeThreads });
    } else if (Array.isArray(kbDirs) && kbDirs.length) {
      const authEntries = await normalizeAuthorizedKbDirs(kbDirs, platform);
      let missingKb = false;
      for (const a of authEntries) {
        if (!db.prepare("SELECT 1 FROM sync_meta WHERE key = ? LIMIT 1").get(`kb:${a.rootHash}`)) {
          missingKb = true;
          break;
        }
      }
      if (missingKb) {
        await syncWorkspaceIndex({ workspaceDir: wsDir, kbDirs, onlyKb: true });
      }
    }
  }

  const t0 = performance.now();
  const parsedTerms = parseSearchTerms(query);
  if (!parsedTerms.allTerms.length) {
    return { results: [], engine: "sqlite-fts5", queryMs: 0, total: 0 };
  }

  const effLimit = Math.max(1, Math.min(200, Number(limit) || 36));
  const kindList = Array.isArray(kinds)
    ? kinds.map((k) => String(k || "").trim()).filter(Boolean)
    : typeof kinds === "string" && kinds.trim()
    ? kinds.split(",").map((k) => k.trim()).filter(Boolean)
    : null;

  const authEntries = await normalizeAuthorizedKbDirs(kbDirs, platform);
  const authKbSet = new Set(authEntries.map((a) => a.key));
  const allowKb = authEntries.length > 0;
  const kbWhereOr = allowKb ? authEntries.map(() => "d.doc_id LIKE ? ESCAPE '\\'").join(" OR ") : "";
  const kbLikeParams = allowKb ? authEntries.map((a) => `kb:${a.rootHash}:%`) : [];

  const whereClauses = [];
  const params = [];

  if (kindList && kindList.length) {
    const filteredKinds = allowKb ? kindList : kindList.filter((k) => k !== "kb");
    if (!filteredKinds.length) {
      return { results: [], engine: "sqlite-fts5", queryMs: Number((performance.now() - t0).toFixed(2)), total: 0 };
    }
    const nonKbKinds = filteredKinds.filter((k) => k !== "kb");
    const includesKb = filteredKinds.includes("kb");
    if (includesKb && allowKb) {
      if (nonKbKinds.length > 0) {
        whereClauses.push(`(d.kind IN (${nonKbKinds.map(() => "?").join(",")}) OR (d.kind = 'kb' AND (${kbWhereOr})))`);
        params.push(...nonKbKinds, ...kbLikeParams);
      } else {
        whereClauses.push(`(d.kind = 'kb' AND (${kbWhereOr}))`);
        params.push(...kbLikeParams);
      }
    } else {
      whereClauses.push(`d.kind IN (${filteredKinds.map(() => "?").join(",")})`);
      params.push(...filteredKinds);
    }
  } else if (allowKb) {
    whereClauses.push(`(d.kind != 'kb' OR (d.kind = 'kb' AND (${kbWhereOr})))`);
    params.push(...kbLikeParams);
  } else {
    whereClauses.push("d.kind != 'kb'");
  }

  if (dateFrom && /^\d{4}-\d{2}-\d{2}/.test(String(dateFrom))) {
    whereClauses.push("d.date != '' AND d.date >= ?");
    params.push(String(dateFrom).slice(0, 10));
  }
  if (dateTo && /^\d{4}-\d{2}-\d{2}/.test(String(dateTo))) {
    whereClauses.push("d.date != '' AND d.date <= ?");
    params.push(String(dateTo).slice(0, 10));
  }
  if (sourceGroup) {
    whereClauses.push("d.source_group = ?");
    params.push(String(sourceGroup));
  }
  if (excludePrivate) {
    whereClauses.push("COALESCE(d.is_private, 0) = 0");
  }

  // SQL 层已完成授权 kbDir 前缀隔离，可直接精确 LIMIT
  const sqlLimit = effLimit;
  let rows = [];

  if (parsedTerms.ftsMatch) {
    const ftsWhere = ["docs_fts MATCH ?", ...whereClauses];
    const ftsParams = [parsedTerms.ftsMatch, ...params];
    for (const lt of parsedTerms.likeTerms) {
      const pat = `%${escapeLikePattern(lt)}%`;
      ftsWhere.push("(d.title LIKE ? ESCAPE '\\' OR d.body LIKE ? ESCAPE '\\')");
      ftsParams.push(pat, pat);
    }
    const sql = `
      SELECT d.doc_id, d.kind, d.rel_path, d.title, d.date, d.body, d.source_group, d.meta_json, d.is_private, d.mtime_ms,
             bm25(docs_fts, 0.0, 0.0, 3.0, 1.0) AS score
      FROM docs_fts
      JOIN docs d ON d.rowid = docs_fts.rowid
      WHERE ${ftsWhere.join(" AND ")}
      ORDER BY score ASC, d.date DESC, d.mtime_ms DESC
      LIMIT ?
    `;
    rows = db.prepare(sql).all(...ftsParams, sqlLimit);
  } else {
    const likeWhere = [...whereClauses];
    const likeParams = [...params];
    for (const lt of parsedTerms.likeTerms) {
      const pat = `%${escapeLikePattern(lt)}%`;
      likeWhere.push("(d.title LIKE ? ESCAPE '\\' OR d.body LIKE ? ESCAPE '\\')");
      likeParams.push(pat, pat);
    }
    const firstPat = `%${escapeLikePattern(parsedTerms.likeTerms[0])}%`;
    const sql = `
      SELECT d.doc_id, d.kind, d.rel_path, d.title, d.date, d.body, d.source_group, d.meta_json, d.is_private, d.mtime_ms,
             CASE WHEN d.title LIKE ? ESCAPE '\\' THEN -2.0 ELSE -1.0 END AS score
      FROM docs d
      WHERE ${likeWhere.join(" AND ")}
      ORDER BY CASE WHEN d.title LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END, d.date DESC, d.mtime_ms DESC
      LIMIT ?
    `;
    rows = db.prepare(sql).all(firstPat, ...likeParams, firstPat, sqlLimit);
  }

  const results = [];
  for (const r of rows) {
    const meta = parseMetaJsonSafe(r.meta_json);
    const isPriv = Boolean(r.is_private || meta.private);
    if (excludePrivate && isPriv) continue;
    if (r.kind === "kb") {
      const kbRoot = meta.kbDir ? normalizeCacheKey(String(meta.kbDir), platform) : "";
      if (!allowKb || !kbRoot || !authKbSet.has(kbRoot)) continue;
    }
    results.push({
      docId: r.doc_id,
      kind: r.kind,
      relPath: r.rel_path,
      title: r.title,
      date: r.date,
      group: r.source_group,
      private: isPriv,
      snippet: buildMatchSnippet(r.body, r.title, parsedTerms.allTerms),
      score: Number(r.score ?? 0),
      meta,
      body: r.body,
    });
    if (results.length >= effLimit) break;
  }

  const queryMs = Number((performance.now() - t0).toFixed(2));
  return {
    results,
    engine: "sqlite-fts5",
    queryMs,
    total: results.length,
  };
}
