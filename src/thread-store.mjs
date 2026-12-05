import fs from "node:fs/promises";
import path from "node:path";
import { WORKSPACE_DIR } from "./drawer-store.mjs";

const THREADS_DIR = path.join(WORKSPACE_DIR, "state/threads");

export function safeThreadFile(threadId) {
  const safeId = String(threadId || "").replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!safeId) throw new Error("Invalid threadId");
  return path.join(THREADS_DIR, `${safeId}.json`);
}

export async function saveThread(threadId, messages = []) {
  const fp = safeThreadFile(threadId);
  await fs.mkdir(THREADS_DIR, { recursive: true });
  const tmp = `${fp}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(Array.isArray(messages) ? messages : [], null, 2), "utf-8");
  await fs.rename(tmp, fp);
}

export async function loadAllThreads(legacyThreadsMap = null) {
  await fs.mkdir(THREADS_DIR, { recursive: true });
  const out = {};
  const files = await fs.readdir(THREADS_DIR).catch(() => []);
  for (const fn of files) {
    if (!fn.endsWith(".json")) continue;
    const tid = fn.slice(0, -5);
    try {
      const parsed = JSON.parse(await fs.readFile(path.join(THREADS_DIR, fn), "utf-8"));
      if (Array.isArray(parsed)) out[tid] = parsed;
    } catch {}
  }

  // One-time lossless migration from monolithic store.json -> state/threads/<id>.json
  if (legacyThreadsMap && typeof legacyThreadsMap === "object") {
    for (const [tid, msgs] of Object.entries(legacyThreadsMap)) {
      if (!Array.isArray(msgs)) continue;
      if (!out[tid] || msgs.length > out[tid].length) {
        out[tid] = msgs;
        await saveThread(tid, msgs);
      }
    }
  }
  return out;
}

export async function deleteThreadFile(threadId) {
  try {
    await fs.unlink(safeThreadFile(threadId));
  } catch {}
}
