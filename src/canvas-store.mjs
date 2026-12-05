import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getBeijingNow, WORKSPACE_DIR } from "./drawer-store.mjs";

const CANVAS_DOCS_JSON = path.join(WORKSPACE_DIR, "state/canvas-docs.json");

export async function loadCanvasDocs() {
  try {
    const raw = JSON.parse(await fs.readFile(CANVAS_DOCS_JSON, "utf-8"));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

export async function saveCanvasDocs(docs) {
  await fs.mkdir(path.dirname(CANVAS_DOCS_JSON), { recursive: true });
  const tmp = `${CANVAS_DOCS_JSON}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(docs, null, 2), "utf-8");
  await fs.rename(tmp, CANVAS_DOCS_JSON);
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
  const docs = await loadCanvasDocs();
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

  const doc = {
    id: `cvs-${now}-${crypto.randomUUID().slice(0, 5)}`,
    title: autoTitle,
    content: String(content || ""),
    sourceThreadId: sourceThreadId || "",
    sourceMsgId: sourceMsgId || "",
    sourceRoleName: sourceRoleName || "",
    topicId: topicId || null,
    createdAt: `${date} ${hhmm}`,
    updatedAt: `${date} ${hhmm}`,
    ts: now,
    versions: [
      {
        id: `v-${now}`,
        ts: now,
        timeLabel: `${date} ${hhmm}`,
        label: "初始底稿",
        content: String(content || ""),
      },
    ],
  };

  docs.unshift(doc);
  await saveCanvasDocs(docs);
  return { doc, docs };
}

export async function saveCanvasDoc({ docId, title, content, label = "手动保存" }) {
  const docs = await loadCanvasDocs();
  const doc = docs.find((d) => d.id === docId);
  if (!doc) throw new Error("Canvas doc not found");

  const now = Date.now();
  const { date, hhmm } = getBeijingNow(now);
  if (typeof title === "string" && title.trim()) doc.title = title.trim();
  const nextContent = String(content ?? doc.content ?? "");
  const latestVer = doc.versions?.[0];
  if (!latestVer || latestVer.content !== nextContent || label !== "自动保存") {
    doc.versions ||= [];
    doc.versions.unshift({
      id: `v-${now}-${crypto.randomUUID().slice(0, 4)}`,
      ts: now,
      timeLabel: `${date} ${hhmm}`,
      label: String(label || "版本快照"),
      content: nextContent,
    });
    if (doc.versions.length > 25) doc.versions = doc.versions.slice(0, 25);
  }
  doc.content = nextContent;
  doc.updatedAt = `${date} ${hhmm}`;
  doc.ts = now;
  await saveCanvasDocs(docs);
  return { doc, docs };
}

export async function restoreCanvasVersion({ docId, versionId }) {
  const docs = await loadCanvasDocs();
  const doc = docs.find((d) => d.id === docId);
  if (!doc) throw new Error("Canvas doc not found");
  const ver = (doc.versions || []).find((v) => v.id === versionId);
  if (!ver) throw new Error("Version not found");

  const now = Date.now();
  const { date, hhmm } = getBeijingNow(now);
  doc.content = ver.content;
  doc.updatedAt = `${date} ${hhmm}`;
  doc.ts = now;
  doc.versions.unshift({
    id: `v-${now}-${crypto.randomUUID().slice(0, 4)}`,
    ts: now,
    timeLabel: `${date} ${hhmm}`,
    label: `回滚自 ${ver.label || ver.timeLabel}`,
    content: ver.content,
  });
  if (doc.versions.length > 25) doc.versions = doc.versions.slice(0, 25);
  await saveCanvasDocs(docs);
  return { doc, docs };
}

export async function deleteCanvasDoc(docId) {
  const docs = (await loadCanvasDocs()).filter((d) => d.id !== docId);
  await saveCanvasDocs(docs);
  return docs;
}
