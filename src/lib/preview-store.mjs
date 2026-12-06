import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { getWorkspaceDir } from "./log.mjs";
import { atomicWriteBuffer } from "./storage.mjs";

const DATA_URL_IMAGE_RE = /^data:image\/(png|jpeg|jpg|gif|webp);base64,([A-Za-z0-9+/=\s]+)$/i;
const EXT_TO_MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

function isWithinBoundary(target, boundary) {
  if (process.platform === "win32") {
    const t = target.toLowerCase();
    const b = boundary.toLowerCase();
    return t === b || t.startsWith(b + path.sep);
  }
  return target === boundary || target.startsWith(boundary + path.sep);
}

async function resolveSafePreviewPath(relPath, workspaceDir) {
  const raw = String(relPath || "").trim();
  if (!raw || raw.includes("\0") || /^[a-zA-Z]:/.test(raw) || raw.startsWith("\\\\")) {
    return null;
  }
  const clean = raw.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!clean.startsWith("attachments/previews/")) {
    return null;
  }
  const wsRoot = path.resolve(workspaceDir);
  const previewsRoot = path.join(wsRoot, "attachments", "previews");
  const resolved = path.resolve(wsRoot, clean);

  // 严格收紧到 attachments/previews/ 边界内（不能是 previewsRoot 本身）
  if (process.platform === "win32") {
    if (!resolved.toLowerCase().startsWith(previewsRoot.toLowerCase() + path.sep)) return null;
  } else {
    if (!resolved.startsWith(previewsRoot + path.sep)) return null;
  }

  const previewsReal = await fs.realpath(previewsRoot).catch(() => null);
  if (!previewsReal) return null;

  const lstat = await fs.lstat(resolved).catch(() => null);
  if (!lstat || lstat.isSymbolicLink() || !lstat.isFile()) return null;

  const targetReal = await fs.realpath(resolved).catch(() => null);
  if (!targetReal || !isWithinBoundary(targetReal, previewsReal) || targetReal === previewsReal) {
    return null;
  }
  return targetReal;
}

/**
 * 将 data:image/...;base64,... 提取落盘至 attachments/previews/<sha8>.<ext>，返回相对路径。
 */
export async function extractPreviewToDisk(dataUrl, workspaceDir = getWorkspaceDir()) {
  if (typeof dataUrl !== "string") return null;
  const m = dataUrl.trim().match(DATA_URL_IMAGE_RE);
  if (!m) return null;

  const buf = Buffer.from(m[2].replace(/\s+/g, ""), "base64");
  if (!buf.length) return null;

  const rawExt = m[1].toLowerCase();
  const ext = rawExt === "jpeg" ? "jpg" : rawExt;
  const sha8 = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 8);
  const relPath = `attachments/previews/${sha8}.${ext}`;
  const absPath = path.join(workspaceDir, "attachments", "previews", `${sha8}.${ext}`);

  if (!fsSync.existsSync(absPath)) {
    await atomicWriteBuffer(absPath, buf);
  }
  return relPath;
}

/**
 * 根据相对路径读取预览图并恢复为 data:image/...;base64,... 字符串。
 */
export async function hydratePreviewFromDisk(relPath, workspaceDir = getWorkspaceDir()) {
  const absPath = await resolveSafePreviewPath(relPath, workspaceDir);
  if (!absPath) return null;
  try {
    const buf = await fs.readFile(absPath);
    if (!buf.length) return null;
    const ext = path.extname(absPath).toLowerCase();
    const mime = EXT_TO_MIME[ext] || "image/png";
    return `data:${mime};base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

/**
 * 剥离消息（或补丁）中的内联 base64 图片预览，改存相对路径（不修改入参原对象）。
 */
export async function dehydrateMessage(msg, workspaceDir = getWorkspaceDir()) {
  if (!msg || typeof msg !== "object") return msg;
  const copy = { ...msg };

  if (typeof copy.screenPreview === "string" && copy.screenPreview) {
    const rel = await extractPreviewToDisk(copy.screenPreview, workspaceDir);
    if (rel) {
      copy.screenPreviewRelPath = rel;
      delete copy.screenPreview;
    }
  }

  if (Array.isArray(copy.attachments)) {
    copy.attachments = await Promise.all(
      copy.attachments.map(async (att) => {
        if (!att || typeof att !== "object") return att;
        if (typeof att.previewDataUrl === "string" && att.previewDataUrl) {
          const rel = await extractPreviewToDisk(att.previewDataUrl, workspaceDir);
          if (rel) {
            const nextAtt = { ...att, previewRelPath: rel };
            delete nextAtt.previewDataUrl;
            return nextAtt;
          }
        }
        return { ...att };
      })
    );
  }
  return copy;
}

/**
 * 按需将消息中的 previewRelPath / screenPreviewRelPath 水合回 base64 data URL 供前端展示。
 */
export async function hydrateMessage(msg, workspaceDir = getWorkspaceDir()) {
  if (!msg || typeof msg !== "object") return msg;
  const copy = { ...msg };

  if (copy.screenPreviewRelPath && !copy.screenPreview) {
    const url = await hydratePreviewFromDisk(copy.screenPreviewRelPath, workspaceDir);
    if (url) copy.screenPreview = url;
  }

  if (Array.isArray(copy.attachments)) {
    copy.attachments = await Promise.all(
      copy.attachments.map(async (att) => {
        if (!att || typeof att !== "object") return att;
        if (att.previewRelPath && !att.previewDataUrl) {
          const url = await hydratePreviewFromDisk(att.previewRelPath, workspaceDir);
          if (url) return { ...att, previewDataUrl: url };
        }
        return { ...att };
      })
    );
  }
  return copy;
}
