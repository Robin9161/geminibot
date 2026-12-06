import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { getBeijingNow, getWorkspaceDir } from "./drawer-store.mjs";
import { atomicWriteJson, readJsonStrict, withFileLock } from "./lib/storage.mjs";

const MAX_VERSIONS = 25;

export function getCanvasDir(workspaceDir = getWorkspaceDir()) {
  return path.join(workspaceDir, "state", "canvas");
}

export function getCanvasVersionsDir(workspaceDir = getWorkspaceDir()) {
  return path.join(getCanvasDir(workspaceDir), "versions");
}

export function safeCanvasDocId(docId) {
  const safe = String(docId || "").replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!safe || safe === "." || safe === ".." || safe === "versions" || safe.startsWith(".")) {
    throw new Error("Invalid canvas docId");
  }
  return safe;
}

export function getCanvasDocPath(docId, workspaceDir = getWorkspaceDir()) {
  return path.join(getCanvasDir(workspaceDir), `${safeCanvasDocId(docId)}.json`);
}

export function getCanvasVersionsPath(docId, workspaceDir = getWorkspaceDir()) {
  return path.join(getCanvasVersionsDir(workspaceDir), `${safeCanvasDocId(docId)}.json`);
}

function getLegacyCanvasPath(workspaceDir = getWorkspaceDir()) {
  return path.join(workspaceDir, "state", "canvas-docs.json");
}

function getCanvasMigratedMarkerPath(workspaceDir = getWorkspaceDir()) {
  return path.join(getCanvasDir(workspaceDir), ".migrated.json");
}

function unwrapVersions(raw) {
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === "object" && Array.isArray(raw.versions)) return raw.versions;
  return [];
}

async function readVersionsUnlocked(docId, workspaceDir) {
  const verPath = getCanvasVersionsPath(docId, workspaceDir);
  const raw = await readJsonStrict(verPath, {
    fallback: () => [],
    validate: (v) => Array.isArray(v) || (Boolean(v) && typeof v === "object" && Array.isArray(v.versions)),
  });
  return unwrapVersions(raw).slice(0, MAX_VERSIONS);
}

async function writeDocAndVersionsUnlocked(docObj, versions, workspaceDir) {
  const docId = safeCanvasDocId(docObj.id);
  const docPath = getCanvasDocPath(docId, workspaceDir);
  const verPath = getCanvasVersionsPath(docId, workspaceDir);
  const docOnly = { ...docObj };
  delete docOnly.versions;

  const trimmedVers = Array.isArray(versions) ? versions.slice(0, MAX_VERSIONS) : [];
  await atomicWriteJson(verPath, {
    schema: "geminibot.canvas.versions",
    version: 2,
    docId,
    versions: trimmedVers,
  });
  await atomicWriteJson(docPath, {
    schema: "geminibot.canvas.doc",
    version: 2,
    ...docOnly,
  });
  return { ...docOnly, versions: trimmedVers };
}

async function readUnmigratedLegacyCanvasDocs(workspaceDir = getWorkspaceDir()) {
  const legacyPath = getLegacyCanvasPath(workspaceDir);
  if (!fsSync.existsSync(legacyPath)) return { docs: [], legacyStat: null };

  const markerPath = getCanvasMigratedMarkerPath(workspaceDir);
  const st = await fs.stat(legacyPath).catch(() => null);
  if (!st) return { docs: [], legacyStat: null };

  if (fsSync.existsSync(markerPath)) {
    try {
      const marker = JSON.parse(await fs.readFile(markerPath, "utf-8"));
      if (marker && marker.sourceMtimeMs === st.mtimeMs && marker.sourceSize === st.size) {
        return { docs: [], legacyStat: st };
      }
    } catch {}
  }

  const raw = await readJsonStrict(legacyPath, {
    fallback: () => [],
    validate: (v) => Array.isArray(v) || (Boolean(v) && typeof v === "object" && Array.isArray(v.items)),
  });
  const docs = Array.isArray(raw) ? raw : raw.items;
  return { docs: Array.isArray(docs) ? docs : [], legacyStat: st };
}

async function materializeLegacyCanvasIfNeeded(workspaceDir = getWorkspaceDir()) {
  const { docs: legacyDocs, legacyStat } = await readUnmigratedLegacyCanvasDocs(workspaceDir);
  if (!legacyDocs.length) return;

  const canvasDir = getCanvasDir(workspaceDir);
  await withFileLock(canvasDir, async () => {
    const again = await readUnmigratedLegacyCanvasDocs(workspaceDir);
    if (!again.docs.length) return;
    for (const d of again.docs) {
      if (!d || typeof d !== "object" || !d.id) continue;
      const docPath = getCanvasDocPath(d.id, workspaceDir);
      if (!fsSync.existsSync(docPath)) {
        await writeDocAndVersionsUnlocked(d, d.versions || [], workspaceDir);
      }
    }
    if (again.legacyStat || legacyStat) {
      const st = again.legacyStat || legacyStat;
      await atomicWriteJson(getCanvasMigratedMarkerPath(workspaceDir), {
        migratedAt: Date.now(),
        sourceMtimeMs: st.mtimeMs,
        sourceSize: st.size,
      });
    }
  });
}

export async function loadCanvasDocs({ workspaceDir = getWorkspaceDir() } = {}) {
  const canvasDir = getCanvasDir(workspaceDir);
  const ents = await fs.readdir(canvasDir, { withFileTypes: true }).catch(() => []);
  const byId = new Map();

  for (const ent of ents) {
    if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
    if (ent.name.startsWith(".") || ent.name.includes(".corrupt-") || ent.name.endsWith(".tmp")) continue;
    const fp = path.join(canvasDir, ent.name);
    const doc = await withFileLock(fp, async () => {
      const parsed = await readJsonStrict(fp, {
        fallback: () => null,
        validate: (v) => Boolean(v && typeof v === "object" && !Array.isArray(v) && v.id),
      });
      if (!parsed) return null;
      const versions = await readVersionsUnlocked(parsed.id, workspaceDir);
      return { ...parsed, versions };
    });
    if (doc) byId.set(doc.id, doc);
  }

  const { docs: legacyDocs } = await readUnmigratedLegacyCanvasDocs(workspaceDir);
  for (const d of legacyDocs) {
    if (!d || typeof d !== "object" || !d.id) continue;
    if (!byId.has(d.id)) {
      byId.set(d.id, {
        ...d,
        versions: Array.isArray(d.versions) ? d.versions.slice(0, MAX_VERSIONS) : [],
      });
    }
  }

  const out = [...byId.values()];
  out.sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
  return out;
}

export async function saveCanvasDocs(docs, { workspaceDir = getWorkspaceDir() } = {}) {
  const list = Array.isArray(docs) ? docs : [];
  const canvasDir = getCanvasDir(workspaceDir);
  await fs.mkdir(canvasDir, { recursive: true });
  const keepIds = new Set();

  for (const d of list) {
    if (!d || typeof d !== "object" || !d.id) continue;
    const safeId = safeCanvasDocId(d.id);
    keepIds.add(safeId);
    const docPath = getCanvasDocPath(safeId, workspaceDir);
    await withFileLock(docPath, () => writeDocAndVersionsUnlocked(d, d.versions || [], workspaceDir));
  }

  const ents = await fs.readdir(canvasDir, { withFileTypes: true }).catch(() => []);
  for (const ent of ents) {
    if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
    if (ent.name.startsWith(".") || ent.name.includes(".corrupt-")) continue;
    const id = ent.name.slice(0, -5);
    if (!keepIds.has(id)) {
      const docPath = getCanvasDocPath(id, workspaceDir);
      const verPath = getCanvasVersionsPath(id, workspaceDir);
      await withFileLock(docPath, async () => {
        await fs.unlink(docPath).catch(() => {});
        await fs.unlink(verPath).catch(() => {});
      });
    }
  }

  const legacyPath = getLegacyCanvasPath(workspaceDir);
  if (fsSync.existsSync(legacyPath)) {
    const st = await fs.stat(legacyPath).catch(() => null);
    if (st) {
      await atomicWriteJson(getCanvasMigratedMarkerPath(workspaceDir), {
        migratedAt: Date.now(),
        sourceMtimeMs: st.mtimeMs,
        sourceSize: st.size,
      });
    }
  }
}

export async function openOrCreateCanvas({
  docId = null,
  title = "",
  content = "",
  sourceThreadId = "",
  sourceMsgId = "",
  sourceRoleName = "",
  topicId = null,
} = {}) {
  const workspaceDir = getWorkspaceDir();
  await materializeLegacyCanvasIfNeeded(workspaceDir);

  const docs = await loadCanvasDocs({ workspaceDir });
  let existing = docId ? docs.find((d) => d.id === docId) : null;
  if (!existing && sourceMsgId) {
    existing = docs.find((d) => d.sourceMsgId === sourceMsgId);
  }
  if (existing) {
    return { doc: existing, docs };
  }

  const now = Date.now();
  const { date, hhmm } = getBeijingNow(now);
  const autoTitle =
    String(title || "").trim() ||
    String(content || "")
      .split(/\n+/)
      .map((l) => l.replace(/^[#>*\s-]+/, "").trim())
      .find(Boolean)
      ?.slice(0, 48) ||
    `协同文稿 · ${date} ${hhmm}`;

  const newId = `cvs-${now}-${crypto.randomUUID().slice(0, 5)}`;
  const initialVersions = [
    {
      id: `v-${now}`,
      ts: now,
      timeLabel: `${date} ${hhmm}`,
      label: "初始底稿",
      content: String(content || ""),
    },
  ];
  const docRecord = {
    id: newId,
    title: autoTitle,
    content: String(content || ""),
    sourceThreadId: sourceThreadId || "",
    sourceMsgId: sourceMsgId || "",
    sourceRoleName: sourceRoleName || "",
    topicId: topicId || null,
    createdAt: `${date} ${hhmm}`,
    updatedAt: `${date} ${hhmm}`,
    ts: now,
  };

  const docPath = getCanvasDocPath(newId, workspaceDir);
  const createdDoc = await withFileLock(docPath, () =>
    writeDocAndVersionsUnlocked(docRecord, initialVersions, workspaceDir)
  );
  const nextDocs = await loadCanvasDocs({ workspaceDir });
  return { doc: createdDoc, docs: nextDocs };
}

export async function saveCanvasDoc({ docId, title, content, label = "手动保存" }) {
  const workspaceDir = getWorkspaceDir();
  await materializeLegacyCanvasIfNeeded(workspaceDir);
  const docPath = getCanvasDocPath(docId, workspaceDir);

  const updatedDoc = await withFileLock(docPath, async () => {
    const doc = await readJsonStrict(docPath, {
      fallback: () => null,
      validate: (v) => Boolean(v && typeof v === "object" && !Array.isArray(v) && v.id),
    });
    if (!doc) throw new Error("Canvas doc not found");
    const versions = await readVersionsUnlocked(docId, workspaceDir);

    const now = Date.now();
    const { date, hhmm } = getBeijingNow(now);
    if (typeof title === "string" && title.trim()) doc.title = title.trim();
    const nextContent = String(content ?? doc.content ?? "");
    const latestVer = versions[0];
    if (!latestVer || latestVer.content !== nextContent || label !== "自动保存") {
      versions.unshift({
        id: `v-${now}-${crypto.randomUUID().slice(0, 4)}`,
        ts: now,
        timeLabel: `${date} ${hhmm}`,
        label: String(label || "版本快照"),
        content: nextContent,
      });
    }
    doc.content = nextContent;
    doc.updatedAt = `${date} ${hhmm}`;
    doc.ts = now;
    return writeDocAndVersionsUnlocked(doc, versions.slice(0, MAX_VERSIONS), workspaceDir);
  });

  const docs = await loadCanvasDocs({ workspaceDir });
  return { doc: updatedDoc, docs };
}

export async function restoreCanvasVersion({ docId, versionId }) {
  const workspaceDir = getWorkspaceDir();
  await materializeLegacyCanvasIfNeeded(workspaceDir);
  const docPath = getCanvasDocPath(docId, workspaceDir);

  const restoredDoc = await withFileLock(docPath, async () => {
    const doc = await readJsonStrict(docPath, {
      fallback: () => null,
      validate: (v) => Boolean(v && typeof v === "object" && !Array.isArray(v) && v.id),
    });
    if (!doc) throw new Error("Canvas doc not found");
    const versions = await readVersionsUnlocked(docId, workspaceDir);
    const ver = versions.find((v) => v.id === versionId);
    if (!ver) throw new Error("Version not found");

    const now = Date.now();
    const { date, hhmm } = getBeijingNow(now);
    doc.content = ver.content;
    doc.updatedAt = `${date} ${hhmm}`;
    doc.ts = now;
    versions.unshift({
      id: `v-${now}-${crypto.randomUUID().slice(0, 4)}`,
      ts: now,
      timeLabel: `${date} ${hhmm}`,
      label: `回滚自 ${ver.label || ver.timeLabel}`,
      content: ver.content,
    });
    return writeDocAndVersionsUnlocked(doc, versions.slice(0, MAX_VERSIONS), workspaceDir);
  });

  const docs = await loadCanvasDocs({ workspaceDir });
  return { doc: restoredDoc, docs };
}

export async function deleteCanvasDoc(docId) {
  const workspaceDir = getWorkspaceDir();
  await materializeLegacyCanvasIfNeeded(workspaceDir);
  const docPath = getCanvasDocPath(docId, workspaceDir);
  const verPath = getCanvasVersionsPath(docId, workspaceDir);

  await withFileLock(docPath, async () => {
    await fs.unlink(docPath).catch(() => {});
    await fs.unlink(verPath).catch(() => {});
  });
  return loadCanvasDocs({ workspaceDir });
}
