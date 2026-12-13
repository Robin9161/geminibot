import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { getLocalDate, getLocalNow } from "./time.mjs";
import { shouldSkipSyncPath } from "../nas-sync.mjs";
import { loadOrCreateDeviceIdentity } from "./device-identity.mjs";
import { syncWorkspaceIndex } from "./index-db.mjs";
import { sanitizeStoreForSync } from "./local-device-store.mjs";
import { createLogger } from "./log.mjs";
import { atomicWriteBuffer, atomicWriteJson, atomicWriteText, CorruptFileError, readJsonStrict, withFileLock } from "./storage.mjs";
import {
  buildConflictRelPath,
  computeNormalizedSha1,
  isConflictRelPath,
  isTextSyncRelPath,
  isWindowsUnsafeOrNoisePath,
  mergeStructuredJsonByPath,
  mergeThreadJsonl,
  normalizeSyncBuffer,
  normalizeSyncRelPath,
} from "./sync-merge.mjs";

const log = createLogger("sync-engine");

const SYNC_ALLOWED_TOP = [
  "diaries",
  "topics",
  "digests",
  "reviews",
  "state",
  "attachments",
  "data",
  "archive",
  "README.md",
  "AGENTS.md",
];

const DEFAULT_LAZY_THRESHOLD_BYTES = 1024 * 1024;
const TOMBSTONE_RETENTION_MS = 30 * 86_400_000;

const workspaceSyncQueues = new Map();

function withWorkspaceSyncLock(workspaceDir, fn) {
  const rawKey = path.resolve(workspaceDir || ".");
  const key = process.platform === "win32" ? rawKey.toLowerCase() : rawKey;
  const prev = workspaceSyncQueues.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.then(
    () => {
      if (workspaceSyncQueues.get(key) === tail) workspaceSyncQueues.delete(key);
    },
    () => {
      if (workspaceSyncQueues.get(key) === tail) workspaceSyncQueues.delete(key);
    }
  );
  workspaceSyncQueues.set(key, tail);
  return next;
}

export function getManifestV2Path(workspaceDir) {
  return path.join(workspaceDir, "state", ".nas-sync-manifest-v2.json");
}

export function getRemoteAttachmentsIndexPath(workspaceDir) {
  return path.join(workspaceDir, "state", ".remote-attachments.json");
}

function getPendingTombstonesPath(workspaceDir) {
  return path.join(workspaceDir, "state", "sync-cache", "pending-tombstones.json");
}

function getBaseStoreCachePath(workspaceDir) {
  return path.join(workspaceDir, "state", "sync-cache", "base-store.json");
}

function isMergeableJsonRelPath(relPath) {
  return (
    relPath === "state/store.json" ||
    relPath === "state/persona-atlas.json" ||
    relPath === "state/topics.json" ||
    relPath === "state/artifacts.json" ||
    (relPath.startsWith("state/timeline/") && relPath.endsWith(".json")) ||
    (relPath.startsWith("state/canvas/") && relPath.endsWith(".json"))
  );
}

function getBaseJsonCachePath(workspaceDir, relPath) {
  const hash = crypto.createHash("sha1").update(String(relPath)).digest("hex").slice(0, 16);
  return path.join(workspaceDir, "state", "sync-cache", "base", `${hash}.json`);
}

async function readBaseJsonCache(workspaceDir, relPath) {
  if (!isMergeableJsonRelPath(relPath)) return null;
  const p = getBaseJsonCachePath(workspaceDir, relPath);
  const hit = await readJsonStrict(p, { fallback: () => null }).catch(() => null);
  if (hit) return hit;
  if (relPath === "state/store.json") {
    return readJsonStrict(getBaseStoreCachePath(workspaceDir), { fallback: () => null }).catch(() => null);
  }
  return null;
}

async function writeBaseJsonCache(workspaceDir, relPath, textOrBuf) {
  if (!isMergeableJsonRelPath(relPath)) return;
  const text = Buffer.isBuffer(textOrBuf) ? textOrBuf.toString("utf-8") : String(textOrBuf);
  const p = getBaseJsonCachePath(workspaceDir, relPath);
  await atomicWriteText(p, text).catch(() => {});
  if (relPath === "state/store.json") {
    await atomicWriteText(getBaseStoreCachePath(workspaceDir), text).catch(() => {});
  }
}

async function deleteBaseJsonCache(workspaceDir, relPath) {
  if (!isMergeableJsonRelPath(relPath)) return;
  const p = getBaseJsonCachePath(workspaceDir, relPath);
  await fs.unlink(p).catch(() => {});
  if (relPath === "state/store.json") {
    await fs.unlink(getBaseStoreCachePath(workspaceDir)).catch(() => {});
  }
}

function shouldRefreshSearchIndexForRel(relPath) {
  if (!relPath || relPath.startsWith("state/threads/") || relPath.startsWith("attachments/")) return false;
  if (
    relPath === "state/topics.json" ||
    relPath === "state/artifacts.json" ||
    relPath === "state/persona-atlas.json"
  ) {
    return true;
  }
  return !relPath.startsWith("state/") && isTextSyncRelPath(relPath);
}

function isAllowedSyncTopRel(relPath) {
  return SYNC_ALLOWED_TOP.some((top) => relPath === top || relPath.startsWith(`${top}/`));
}

function resolveSafeWorkspaceRel(workspaceDir, relPath) {
  const norm = normalizeSyncRelPath(relPath);
  if (!norm || isWindowsUnsafeOrNoisePath(norm)) {
    throw new Error(`同步路径不合法或包含受限字符: ${relPath}`);
  }
  const wsAbs = path.resolve(workspaceDir);
  const wsPrefix = wsAbs.endsWith(path.sep) ? wsAbs : wsAbs + path.sep;
  const abs = path.resolve(wsAbs, ...norm.split("/"));
  const cmpWs = process.platform === "win32" ? wsAbs.toLowerCase() : wsAbs;
  const cmpPrefix = process.platform === "win32" ? wsPrefix.toLowerCase() : wsPrefix;
  const cmpAbs = process.platform === "win32" ? abs.toLowerCase() : abs;
  if (cmpAbs !== cmpWs && !cmpAbs.startsWith(cmpPrefix)) {
    throw new Error(`同步路径越界被拒绝: ${relPath}`);
  }
  return { normRel: norm, absPath: abs };
}

function isWithinRealRoot(candidateReal, rootReal) {
  if (!candidateReal || !rootReal) return false;
  if (process.platform === "win32") {
    const c = candidateReal.toLowerCase();
    const r = rootReal.toLowerCase();
    const rPrefix = r.endsWith(path.sep) ? r : r + path.sep;
    return c === r || c.startsWith(rPrefix);
  }
  const rPrefix = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
  return candidateReal === rootReal || candidateReal.startsWith(rPrefix);
}

async function assertPathSafeInsideWorkspace(workspaceDir, absPath) {
  const wsAbs = path.resolve(workspaceDir);
  const wsReal = await fs.realpath(wsAbs).catch(() => wsAbs);
  const rel = path.relative(wsAbs, absPath);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`同步路径越界被拒绝: ${absPath}`);
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = wsAbs;
  for (const seg of parts) {
    cur = path.join(cur, seg);
    const st = await fs.lstat(cur).catch(() => null);
    if (!st) break;
    if (st.isSymbolicLink()) {
      throw new Error(`同步路径包含符号链接被拒绝: ${rel}`);
    }
    const real = await fs.realpath(cur).catch(() => null);
    if (!isWithinRealRoot(real, wsReal)) {
      throw new Error(`同步真实路径越界被拒绝: ${rel}`);
    }
  }
}

/**
 * 扫描本地工作区中参与双向同步的文件（排除本机状态锁/索引/缓存与 .conflict-* 副本）。
 */
export async function collectBidirectionalLocalFiles(workspaceDir, { excludeThreads = false } = {}) {
  const files = new Map();
  const wsRealRoot = await fs.realpath(workspaceDir).catch(() => path.resolve(workspaceDir));
  const visitedDirs = new Set();

  const walk = async (absPath, relPath) => {
    const normRel = normalizeSyncRelPath(relPath);
    const base = path.posix.basename(normRel);
    if (shouldSkipSyncPath(normRel, base, { excludeThreads })) return;
    if (isWindowsUnsafeOrNoisePath(normRel)) return;
    if (isConflictRelPath(normRel)) return;

    const st = await fs.lstat(absPath).catch(() => null);
    if (!st || st.isSymbolicLink()) return;
    const real = await fs.realpath(absPath).catch(() => null);
    if (!isWithinRealRoot(real, wsRealRoot)) return;

    if (st.isDirectory()) {
      const dirKey = process.platform === "win32" ? real.toLowerCase() : real;
      if (visitedDirs.has(dirKey)) return;
      visitedDirs.add(dirKey);
      const children = await fs.readdir(absPath).catch(() => []);
      for (const ch of children) {
        await walk(path.join(absPath, ch), normRel ? `${normRel}/${ch}` : ch);
      }
    } else if (st.isFile()) {
      files.set(normRel, { relPath: normRel, absPath, size: st.size, mtimeMs: st.mtimeMs });
    }
  };

  for (const top of SYNC_ALLOWED_TOP) {
    await walk(path.join(workspaceDir, top), top);
  }
  return files;
}

function prepareUploadPayload(relPath, buf) {
  const norm = normalizeSyncRelPath(relPath);
  if (norm === "state/store.json") {
    try {
      const parsed = JSON.parse(buf.toString("utf-8"));
      const clean = sanitizeStoreForSync(parsed, { stripMachineOnly: true });
      return Buffer.from(JSON.stringify(clean, null, 2) + "\n", "utf-8");
    } catch {
      return normalizeSyncBuffer(buf, norm);
    }
  }
  return normalizeSyncBuffer(buf, norm);
}

function preparePulledPayload(relPath, buf) {
  const norm = normalizeSyncRelPath(relPath);
  if (norm === "state/store.json") {
    try {
      const parsed = JSON.parse(buf.toString("utf-8"));
      const clean = sanitizeStoreForSync(parsed, { stripMachineOnly: true });
      return Buffer.from(JSON.stringify(clean, null, 2) + "\n", "utf-8");
    } catch {
      return normalizeSyncBuffer(buf, norm);
    }
  }
  return normalizeSyncBuffer(buf, norm);
}

async function writeNormalizedFile(workspaceDir, relPath, buf) {
  const { normRel, absPath } = resolveSafeWorkspaceRel(workspaceDir, relPath);
  await assertPathSafeInsideWorkspace(workspaceDir, absPath);
  await withFileLock(absPath, async () => {
    await atomicWriteBuffer(absPath, buf);
  });
  return { normRel, absPath };
}

async function readManifestV2(workspaceDir) {
  const p = getManifestV2Path(workspaceDir);
  try {
    const raw = await readJsonStrict(p, {
      fallback: () => ({ version: 2, clusterId: "", files: {} }),
      validate: (v) => Boolean(v && typeof v === "object" && !Array.isArray(v)),
    });
    return {
      version: 2,
      clusterId: String(raw.clusterId || ""),
      files: raw.files && typeof raw.files === "object" && !Array.isArray(raw.files) ? raw.files : {},
    };
  } catch (err) {
    if (err instanceof CorruptFileError) {
      return { version: 2, clusterId: "", files: {} };
    }
    throw err;
  }
}

async function writeManifestV2(workspaceDir, manifest) {
  const p = getManifestV2Path(workspaceDir);
  await withFileLock(p, () => atomicWriteJson(p, manifest));
}

async function loadAndEnsureClusterId(backend, storeMgr, workspaceDir, { forceJoinCluster = false, nowFn = Date.now } = {}) {
  const storeObj = storeMgr?.getStore?.() || {};
  const initialLocalClusterId = String(storeObj?.studio?.clusterId || "").trim();
  let localClusterId = initialLocalClusterId;
  const clusterPath = "sync/cluster.json";
  const got = await backend.getBuffer(clusterPath);

  if (got.ok && got.buffer) {
    let remoteDoc = null;
    try {
      remoteDoc = JSON.parse(got.buffer.toString("utf-8"));
    } catch {}
    const remoteClusterId = String(remoteDoc?.clusterId || "").trim();
    if (remoteClusterId && localClusterId && remoteClusterId !== localClusterId && !forceJoinCluster) {
      return {
        ok: false,
        error: "CLUSTER_MISMATCH",
        localClusterId,
        remoteClusterId,
        message: `绿联 NAS 共享目录属于另一个工作室集群（${remoteClusterId.slice(0, 8)}），当前工作区集群为 ${localClusterId.slice(0, 8)}，已停止自动合并以防串库。`,
      };
    }
    if (remoteClusterId && (!localClusterId || forceJoinCluster)) {
      if (storeObj.studio) storeObj.studio.clusterId = remoteClusterId;
      localClusterId = remoteClusterId;
      await storeMgr?.persistStore?.().catch(() => {});
    }
    const finalId = localClusterId || remoteClusterId;
    return {
      ok: true,
      clusterId: finalId,
      clusterSwitched: Boolean(initialLocalClusterId && finalId && initialLocalClusterId !== finalId),
    };
  }

  // 远端尚未初始化 cluster.json -> 确保本地存在 clusterId 后原子抢占初始化远端
  const hadLocalClusterId = Boolean(localClusterId);
  if (!localClusterId) {
    localClusterId = crypto.randomUUID();
    if (storeObj.studio) storeObj.studio.clusterId = localClusterId;
    await storeMgr?.persistStore?.().catch(() => {});
  }
  const initRes = await backend.putBuffer(
    clusterPath,
    Buffer.from(JSON.stringify({ version: 1, clusterId: localClusterId, createdAt: nowFn() }, null, 2), "utf-8"),
    { ifNoneMatch: "*" }
  );
  if (initRes.conflict) {
    const racedGot = await backend.getBuffer(clusterPath);
    let racedDoc = null;
    try {
      if (racedGot.ok && racedGot.buffer) racedDoc = JSON.parse(racedGot.buffer.toString("utf-8"));
    } catch {}
    const winnerId = String(racedDoc?.clusterId || "").trim();
    if (winnerId) {
      if (hadLocalClusterId && winnerId !== localClusterId && !forceJoinCluster) {
        return {
          ok: false,
          error: "CLUSTER_MISMATCH",
          localClusterId,
          remoteClusterId: winnerId,
          message: `绿联 NAS 共享目录已被并发初始化为另一个集群（${winnerId.slice(0, 8)}），当前工作区集群为 ${localClusterId.slice(0, 8)}，已停止合并以防串库。`,
        };
      }
      if (!hadLocalClusterId || forceJoinCluster) {
        if (storeObj.studio) storeObj.studio.clusterId = winnerId;
        localClusterId = winnerId;
        await storeMgr?.persistStore?.().catch(() => {});
      }
      return {
        ok: true,
        clusterId: localClusterId,
        clusterSwitched: Boolean(initialLocalClusterId && localClusterId && initialLocalClusterId !== localClusterId),
      };
    }
  }
  return { ok: true, clusterId: localClusterId, clusterSwitched: false };
}

async function loadMergedTombstones(backend, workspaceDir, nowMs) {
  const pendingPath = getPendingTombstonesPath(workspaceDir);
  const pending = await withFileLock(pendingPath, () =>
    readJsonStrict(pendingPath, {
      fallback: () => ({ items: {} }),
    })
  ).catch(() => ({ items: {} }));
  const localItems = pending?.items && typeof pending.items === "object" ? { ...pending.items } : {};

  let remoteEtag = null;
  let remoteItems = {};
  const got = await backend.getBuffer("sync/tombstones.json");
  if (got.ok && got.buffer) {
    remoteEtag = got.etag || null;
    try {
      const parsed = JSON.parse(got.buffer.toString("utf-8"));
      if (parsed?.items && typeof parsed.items === "object") remoteItems = parsed.items;
    } catch {}
  }

  const merged = {};
  let hasExpiredRemote = false;
  const overriddenCutoffs = new Map();
  for (const src of [remoteItems, localItems]) {
    const isRemote = src === remoteItems;
    for (const [rawRel, rec] of Object.entries(src)) {
      const norm = normalizeSyncRelPath(rawRel);
      if (!norm || !rec) continue;
      const delAt = Number(rec.deletedAt || 0);
      if (delAt > 0 && nowMs - delAt > TOMBSTONE_RETENTION_MS) {
        if (isRemote) hasExpiredRemote = true;
        continue;
      }
      const prev = merged[norm];
      if (!prev || delAt >= Number(prev.deletedAt || 0)) {
        merged[norm] = {
          deletedAt: delAt || nowMs,
          deletedByDeviceId: String(rec.deletedByDeviceId || ""),
        };
      }
    }
  }

  return { merged, localItems, remoteEtag, hasExpiredRemote, overriddenCutoffs };
}

async function syncMergedTombstonesBack(backend, workspaceDir, tombInfo, nowMs = Date.now()) {
  const dirty = Object.keys(tombInfo?.localItems || {}).length > 0;
  const hasRemoved = (tombInfo?.overriddenCutoffs?.size || 0) > 0 || Boolean(tombInfo?.hasExpiredRemote);
  if (!dirty && !hasRemoved && tombInfo?.remoteEtag) return;

  let curEtag = tombInfo?.remoteEtag || "";
  let bodyItems = tombInfo?.merged || {};
  let writeSucceeded = false;

  for (let attempt = 0; attempt < 3; attempt++) {
    const payload = Buffer.from(JSON.stringify({ version: 1, items: bodyItems }, null, 2), "utf-8");
    const putRes = await backend.putBuffer(
      "sync/tombstones.json",
      payload,
      curEtag ? { ifMatch: curEtag } : {}
    );
    if (!putRes.conflict && putRes.ok !== false) {
      writeSucceeded = true;
      break;
    }

    const latest = await backend.getBuffer("sync/tombstones.json").catch(() => null);
    curEtag = latest?.etag || "";
    let latestItems = {};
    if (latest?.ok && latest.buffer) {
      try {
        latestItems = JSON.parse(latest.buffer.toString("utf-8"))?.items || {};
      } catch {}
    }
    const filteredLatest = {};
    for (const [rawKey, rec] of Object.entries(latestItems)) {
      const normKey = normalizeSyncRelPath(rawKey);
      if (!normKey || !rec) continue;
      const delAt = Number(rec.deletedAt || 0);
      if (delAt > 0 && nowMs - delAt > TOMBSTONE_RETENTION_MS) continue;
      if (tombInfo?.overriddenCutoffs?.has(normKey)) {
        const cutoff = Number(tombInfo.overriddenCutoffs.get(normKey) || 0);
        if (delAt <= cutoff) continue;
      }
      filteredLatest[normKey] = rec;
    }
    bodyItems = { ...filteredLatest, ...(tombInfo?.merged || {}) };
  }

  if (!writeSucceeded) {
    log.warn("sync/tombstones.json CAS 回写失败，保留本地待推送删除记录待下轮重试", {
      dirtyCount: Object.keys(tombInfo?.localItems || {}).length,
    });
    return;
  }

  if (dirty) {
    const p = getPendingTombstonesPath(workspaceDir);
    await withFileLock(p, async () => {
      const curPending = await readJsonStrict(p, { fallback: () => ({ items: {} }) }).catch(() => ({ items: {} }));
      const nextItems = curPending?.items && typeof curPending.items === "object" ? { ...curPending.items } : {};
      for (const [rawKey, handledRec] of Object.entries(tombInfo.localItems || {})) {
        const curRec = nextItems[rawKey];
        if (!curRec) continue;
        if (Number(curRec.deletedAt || 0) <= Number(handledRec?.deletedAt || 0)) {
          delete nextItems[rawKey];
        }
      }
      await atomicWriteJson(p, { items: nextItems });
    }).catch(() => {});
  }
}

/**
 * 登记一次本地显式文件删除，待下次同步传播软删除墓碑（绝不因缺文件盲删远端）。
 */
export async function recordSoftDelete({ workspaceDir, relPath, deviceId = "" }) {
  const norm = normalizeSyncRelPath(relPath);
  if (!norm) return;
  const p = getPendingTombstonesPath(workspaceDir);
  await withFileLock(p, async () => {
    const doc = await readJsonStrict(p, { fallback: () => ({ items: {} }) }).catch(() => ({ items: {} }));
    doc.items ||= {};
    doc.items[norm] = { deletedAt: Date.now(), deletedByDeviceId: String(deviceId || "") };
    await atomicWriteJson(p, doc);
  });
}

async function loadLazyAttachmentsIndex(workspaceDir) {
  const p = getRemoteAttachmentsIndexPath(workspaceDir);
  return readJsonStrict(p, {
    fallback: () => ({ files: {} }),
  }).catch(() => ({ files: {} }));
}

async function saveLazyAttachmentsIndex(workspaceDir, doc) {
  const p = getRemoteAttachmentsIndexPath(workspaceDir);
  await withFileLock(p, () => atomicWriteJson(p, { files: doc?.files || {} }));
}

/**
 * 按需将 >阈值 的远端大附件从绿联 NAS 下载到本地工作区并更新懒加载索引。
 */
export async function ensureAttachmentMaterialized({ workspaceDir, backend, relPath }) {
  return withWorkspaceSyncLock(workspaceDir, async () => {
    const norm = normalizeSyncRelPath(relPath);
    if (!norm.startsWith("attachments/")) {
      throw new Error(`仅支持对 attachments/ 路径按需拉取: ${relPath}`);
    }
    const { absPath } = resolveSafeWorkspaceRel(workspaceDir, norm);
    await assertPathSafeInsideWorkspace(workspaceDir, absPath);
    if (fsSync.existsSync(absPath)) {
      return { ok: true, alreadyLocal: true, relPath: norm, absPath };
    }
    const got = await backend.getBuffer(norm);
    if (!got.ok || !got.buffer) {
      return { ok: false, error: "REMOTE_ATTACHMENT_NOT_FOUND", message: `远端未找到附件：${norm}` };
    }
    await writeNormalizedFile(workspaceDir, norm, got.buffer);

    const lazyIdx = await loadLazyAttachmentsIndex(workspaceDir);
    if (lazyIdx.files?.[norm]) {
      delete lazyIdx.files[norm];
      await saveLazyAttachmentsIndex(workspaceDir, lazyIdx);
    }
    const manifest = await readManifestV2(workspaceDir);
    manifest.files[norm] = {
      localSha1: computeNormalizedSha1(got.buffer, norm),
      remoteEtag: got.etag || "",
      remoteSize: got.buffer.length,
      syncedAt: Date.now(),
    };
    await writeManifestV2(workspaceDir, manifest);
    return { ok: true, downloaded: true, relPath: norm, absPath, size: got.buffer.length };
  });
}

/**
 * 列出本地工作区中所有待处理冲突副本 (*.conflict-*)。
 */
export async function listConflictFiles(workspaceDir) {
  const conflicts = [];
  const walk = async (dirAbs, relPrefix) => {
    const ents = await fs.readdir(dirAbs, { withFileTypes: true }).catch(() => []);
    for (const ent of ents) {
      if (!ent.name || ent.name.startsWith(".") || ent.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name.normalize("NFC")}` : ent.name.normalize("NFC");
      const full = path.join(dirAbs, ent.name);
      if (ent.isDirectory()) {
        if (["node_modules", "workspaces"].includes(ent.name)) continue;
        await walk(full, rel);
      } else if (ent.isFile() && isConflictRelPath(rel)) {
        const st = await fs.stat(full).catch(() => null);
        const origRel = rel.replace(/\.(?:sync-)?conflict-[^.]+(\.[^.]+)?$/i, "$1");
        conflicts.push({
          conflictRelPath: rel,
          originalRelPath: origRel,
          size: st?.size || 0,
          mtimeMs: st?.mtimeMs || 0,
        });
      }
    }
  };
  await walk(workspaceDir, "");
  conflicts.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return conflicts;
}

/**
 * 处理单个冲突副本：keep_remote（删除冲突副本保留主文件）/ keep_local（用冲突副本覆盖主文件）/ keep_both（将冲突副本重命名为归档副本）。
 */
export async function resolveConflictFile({ workspaceDir, conflictRelPath, resolution = "keep_remote" }) {
  const { normRel: conflictNorm, absPath: conflictAbs } = resolveSafeWorkspaceRel(workspaceDir, conflictRelPath);
  await assertPathSafeInsideWorkspace(workspaceDir, conflictAbs);
  const lst = await fs.lstat(conflictAbs).catch(() => null);
  if (!isConflictRelPath(conflictNorm) || !lst || lst.isSymbolicLink() || !lst.isFile()) {
    return { ok: false, error: "CONFLICT_NOT_FOUND", message: `未找到冲突文件：${conflictRelPath}` };
  }
  const origRel = conflictNorm.replace(/\.(?:sync-)?conflict-[^.]+(\.[^.]+)?$/i, "$1");
  const { absPath: origAbs } = resolveSafeWorkspaceRel(workspaceDir, origRel);
  await assertPathSafeInsideWorkspace(workspaceDir, origAbs);

  if (resolution === "keep_local") {
    const buf = await fs.readFile(conflictAbs);
    await writeNormalizedFile(workspaceDir, origRel, buf);
    await fs.unlink(conflictAbs).catch(() => {});
    return { ok: true, resolution, resolvedRelPath: origRel };
  }
  if (resolution === "keep_both") {
    const parsed = path.posix.parse(origRel);
    const archivedRel = parsed.dir
      ? `${parsed.dir}/${parsed.name}-保留副本-${Date.now()}${parsed.ext}`
      : `${parsed.name}-保留副本-${Date.now()}${parsed.ext}`;
    const buf = await fs.readFile(conflictAbs);
    await writeNormalizedFile(workspaceDir, archivedRel, buf);
    await fs.unlink(conflictAbs).catch(() => {});
    return { ok: true, resolution, resolvedRelPath: archivedRel, originalRelPath: origRel };
  }
  await fs.unlink(conflictAbs).catch(() => {});
  return { ok: true, resolution: "keep_remote", resolvedRelPath: origRel, targetExists: fsSync.existsSync(origAbs) };
}

/**
 * 合并两个本地/远端文件并写入两边（自动处理 412 冲突重试）。
 */
async function mergeAndPushTwoSided({
  workspaceDir,
  backend,
  relPath,
  localBuf,
  remoteEntry,
  deviceName,
  nowFn,
  conflicts,
  ignoreBaseCache = false,
}) {
  const nowMs = nowFn();
  const cleanLocal = prepareUploadPayload(relPath, localBuf);
  const localSha = computeNormalizedSha1(cleanLocal, relPath);
  const baseObj = ignoreBaseCache ? null : await readBaseJsonCache(workspaceDir, relPath);

  for (let attempt = 0; attempt < 3; attempt++) {
    const gotRemote = await backend.getBuffer(relPath);
    if (!gotRemote.ok || !gotRemote.buffer) {
      const putRes = await backend.putBuffer(relPath, cleanLocal, { ifNoneMatch: "*" });
      if (putRes.ok) {
        await writeBaseJsonCache(workspaceDir, relPath, cleanLocal);
        return {
          action: "pushed",
          localSha,
          remoteEtag: putRes.etag || "",
          remoteSize: cleanLocal.length,
        };
      }
      continue;
    }

    const cleanRemote = preparePulledPayload(relPath, gotRemote.buffer);
    const remoteSha = computeNormalizedSha1(cleanRemote, relPath);
    const currentEtag = gotRemote.etag || remoteEntry?.etag || "";

    if (remoteSha === localSha) {
      await writeBaseJsonCache(workspaceDir, relPath, cleanRemote);
      return {
        action: "noop",
        localSha,
        remoteEtag: currentEtag,
        remoteSize: cleanRemote.length,
      };
    }

    // 1) JSONL 对话流水 -> 确定性无损并集合并
    if (relPath.startsWith("state/threads/") && relPath.endsWith(".jsonl")) {
      const mergedText = mergeThreadJsonl(cleanLocal.toString("utf-8"), cleanRemote.toString("utf-8"), { nowMs });
      const mergedBuf = Buffer.from(mergedText, "utf-8");
      const putRes = await backend.putBuffer(relPath, mergedBuf, currentEtag ? { ifMatch: currentEtag } : {});
      if (putRes.conflict) continue;
      await writeNormalizedFile(workspaceDir, relPath, mergedBuf);
      return {
        action: "merged",
        localChangedDisk: true,
        localSha: computeNormalizedSha1(mergedBuf, relPath),
        remoteEtag: putRes.etag || "",
        remoteSize: mergedBuf.length,
      };
    }

    // 2) 结构化 JSON -> 对象/实体级 3-way 合并
    if (relPath.endsWith(".json")) {
      let lObj = null;
      let rObj = null;
      try {
        lObj = JSON.parse(cleanLocal.toString("utf-8"));
        rObj = JSON.parse(cleanRemote.toString("utf-8"));
      } catch {}
      if (lObj && rObj) {
        const res = mergeStructuredJsonByPath(relPath, lObj, rObj, {
          baseObj,
          nowMs,
        });
        if (res.mergeable && res.merged) {
          const mergedPayload = prepareUploadPayload(relPath, Buffer.from(JSON.stringify(res.merged, null, 2) + "\n", "utf-8"));
          const putRes = await backend.putBuffer(relPath, mergedPayload, currentEtag ? { ifMatch: currentEtag } : {});
          if (putRes.conflict) continue;
          await writeNormalizedFile(workspaceDir, relPath, mergedPayload);
          await writeBaseJsonCache(workspaceDir, relPath, mergedPayload);
          return {
            action: "merged",
            localChangedDisk: true,
            localSha: computeNormalizedSha1(mergedPayload, relPath),
            remoteEtag: putRes.etag || "",
            remoteSize: mergedPayload.length,
          };
        }
      }
    }

    // 3) Markdown / 其他文本双侧并发改动 -> 保留远端原文件 + 本地另存 .conflict-*.md（零静默覆盖）
    const conflictRel = buildConflictRelPath(relPath, deviceName, nowMs);
    await writeNormalizedFile(workspaceDir, conflictRel, cleanLocal);
    await writeNormalizedFile(workspaceDir, relPath, cleanRemote);
    conflicts.push({
      relPath,
      conflictRelPath: conflictRel,
      reason: "CONCURRENT_EDIT",
    });
    return {
      action: "conflict",
      localChangedDisk: true,
      localSha: remoteSha,
      remoteEtag: currentEtag,
      remoteSize: cleanRemote.length,
    };
  }

  throw new Error(`同步文件 ${relPath} 多次遇到远端并发修改（HTTP 412），请稍后重试`);
}

/**
 * 执行一次完整的 3-way 双向增量同步（Win 挂载盘 Z:\GeminiBot ↔ NAS ↔ 外网穿透 Mac WebDAV）。
 */
export async function runBidirectionalSync({
  workspaceDir,
  backend,
  deviceIdentity = null,
  localDeviceState = null,
  storeMgr = null,
  forceJoinCluster = false,
  nowFn = Date.now,
} = {}) {
  if (!backend) throw new Error("缺少 NAS 同步后端实例");
  return withWorkspaceSyncLock(workspaceDir, async () => {
    const nowMs = nowFn();
    const { date: todayDate, hhmm } = getLocalNow(nowMs);
    const dev = deviceIdentity || (await loadOrCreateDeviceIdentity());
    const excludeThreads = Boolean(localDeviceState?.syncState?.excludeThreads);
    const lazyThreshold = Number(localDeviceState?.syncState?.lazyAttachmentThresholdBytes || DEFAULT_LAZY_THRESHOLD_BYTES);

    const clusterCheck = await loadAndEnsureClusterId(backend, storeMgr, workspaceDir, { forceJoinCluster, nowFn });
    if (!clusterCheck.ok) {
      return clusterCheck;
    }

    const [manifest, tombInfo, localFiles, remoteList, lazyIdx] = await Promise.all([
      readManifestV2(workspaceDir),
      loadMergedTombstones(backend, workspaceDir, nowMs),
      collectBidirectionalLocalFiles(workspaceDir, { excludeThreads }),
      backend.listTree("", { excludePrefixes: [".versions/", ".snapshots/", "sync/"] }),
      loadLazyAttachmentsIndex(workspaceDir),
    ]);

    const prevManifestClusterId = String(manifest.clusterId || "").trim();
    const clusterSwitched = Boolean(
      clusterCheck.clusterSwitched ||
      (prevManifestClusterId && prevManifestClusterId !== clusterCheck.clusterId)
    );
    manifest.clusterId = clusterCheck.clusterId;
    if (clusterSwitched) {
      // 跨集群合并时禁止沿用旧集群 manifest/base 缓存，强制所有双端共有文件走无损合并流程以防远端旧版本覆盖本地较新文件
      manifest.files = {};
    }
    const remoteMap = new Map();
    for (const r of remoteList) {
      const norm = normalizeSyncRelPath(r.relPath);
      if (!norm || isWindowsUnsafeOrNoisePath(norm) || isConflictRelPath(norm)) continue;
      if (!isAllowedSyncTopRel(norm)) continue;
      if (shouldSkipSyncPath(norm, path.posix.basename(norm), { excludeThreads })) continue;
      remoteMap.set(norm, { ...r, relPath: norm });
    }

    const allPaths = new Set([...localFiles.keys(), ...remoteMap.keys(), ...Object.keys(manifest.files || {})]);
    const orderedPaths = [...allPaths].sort((a, b) => {
      const aAtt = a.startsWith("attachments/") ? 1 : 0;
      const bAtt = b.startsWith("attachments/") ? 1 : 0;
      if (aAtt !== bAtt) return aAtt - bAtt; // 文本与状态文件（Stage 1）严格先于附件（Stage 2）
      return a.localeCompare(b);
    });

    let pulled = 0;
    let pushed = 0;
    let merged = 0;
    let deleted = 0;
    let localTouched = false;
    let localNonThreadMarkdownTouched = false;
    const conflicts = [];
    const nextLazyFiles = { ...(lazyIdx.files || {}) };

    for (const relPath of orderedPaths) {
      const localMeta = localFiles.get(relPath) || null;
      const remoteMeta = remoteMap.get(relPath) || null;
      const baseEntry = manifest.files[relPath] || null;
      const tomb = tombInfo.merged[relPath] || null;

      // 显式软删除墓碑裁决
      if (tomb) {
        const remoteNewer = Boolean(remoteMeta && remoteMeta.lastModifiedMs > tomb.deletedAt + 2000 && (!baseEntry || remoteMeta.etag !== baseEntry.remoteEtag));
        let localNewer = false;
        if (localMeta) {
          const lBuf = await fs.readFile(localMeta.absPath);
          const lSha = computeNormalizedSha1(prepareUploadPayload(relPath, lBuf), relPath);
          localNewer = Boolean(baseEntry ? lSha !== baseEntry.localSha1 : localMeta.mtimeMs > tomb.deletedAt + 2000);
        }

        if (!remoteNewer && !localNewer) {
          if (remoteMeta) {
            await backend.moveToVersionBackup(relPath, todayDate);
            deleted++;
          }
          if (localMeta && fsSync.existsSync(localMeta.absPath)) {
            await fs.unlink(localMeta.absPath).catch(() => {});
            localTouched = true;
            if (shouldRefreshSearchIndexForRel(relPath)) localNonThreadMarkdownTouched = true;
          }
          await deleteBaseJsonCache(workspaceDir, relPath);
          delete manifest.files[relPath];
          delete nextLazyFiles[relPath];
          continue;
        }
        // 若删除后又有更新编辑，记录截止时间并移除墓碑，确保回写同步防止次轮复删
        tombInfo.overriddenCutoffs.set(relPath, Number(tomb.deletedAt || 0));
        delete tombInfo.merged[relPath];
      }

      // 仅 manifest 中残留、双端都已消失
      if (!localMeta && !remoteMeta) {
        delete manifest.files[relPath];
        delete nextLazyFiles[relPath];
        continue;
      }

      // Case 1: 仅远端存在
      if (!localMeta && remoteMeta) {
        if (relPath.startsWith("attachments/") && remoteMeta.size > lazyThreshold) {
          nextLazyFiles[relPath] = {
            relPath,
            size: remoteMeta.size,
            etag: remoteMeta.etag || "",
            lastModifiedMs: remoteMeta.lastModifiedMs || 0,
          };
          continue;
        }
        const got = await backend.getBuffer(relPath);
        if (!got.ok || !got.buffer) continue;
        const cleanBuf = preparePulledPayload(relPath, got.buffer);
        await writeNormalizedFile(workspaceDir, relPath, cleanBuf);
        await writeBaseJsonCache(workspaceDir, relPath, cleanBuf);
        manifest.files[relPath] = {
          localSha1: computeNormalizedSha1(cleanBuf, relPath),
          remoteEtag: got.etag || remoteMeta.etag || "",
          remoteSize: cleanBuf.length,
          syncedAt: nowMs,
        };
        delete nextLazyFiles[relPath];
        pulled++;
        localTouched = true;
        if (shouldRefreshSearchIndexForRel(relPath)) {
          localNonThreadMarkdownTouched = true;
        }
        continue;
      }

      // 读取本地文件内容并规范化 Hash
      const rawLocalBuf = await fs.readFile(localMeta.absPath);
      const cleanLocalBuf = prepareUploadPayload(relPath, rawLocalBuf);
      const localSha = computeNormalizedSha1(cleanLocalBuf, relPath);

      // Case 2: 仅本地存在（新文件上传，使用 If-None-Match: "*" 防止并发覆盖先上传者的文件）
      if (localMeta && !remoteMeta) {
        const putRes = await backend.putBuffer(relPath, cleanLocalBuf, { ifNoneMatch: "*" });
        if (putRes.conflict) {
          const res = await mergeAndPushTwoSided({
            workspaceDir,
            backend,
            relPath,
            localBuf: rawLocalBuf,
            remoteEntry: null,
            deviceName: dev.name,
            nowFn,
            conflicts,
            ignoreBaseCache: clusterSwitched,
          });
          manifest.files[relPath] = {
            localSha1: res.localSha,
            remoteEtag: res.remoteEtag,
            remoteSize: res.remoteSize,
            syncedAt: nowMs,
          };
          if (res.action === "merged") merged++;
          else if (res.action === "pushed") pushed++;
          if (res.localChangedDisk) {
            localTouched = true;
            if (shouldRefreshSearchIndexForRel(relPath)) localNonThreadMarkdownTouched = true;
          }
          continue;
        }
        await writeBaseJsonCache(workspaceDir, relPath, cleanLocalBuf);
        manifest.files[relPath] = {
          localSha1: localSha,
          remoteEtag: putRes.etag || "",
          remoteSize: cleanLocalBuf.length,
          syncedAt: nowMs,
        };
        pushed++;
        continue;
      }

      // Case 3: 双端均存在 -> 3-way 判断变更侧
      const localChanged = !baseEntry || baseEntry.localSha1 !== localSha;
      const remoteChanged =
        !baseEntry ||
        (remoteMeta.etag && baseEntry.remoteEtag
          ? remoteMeta.etag !== baseEntry.remoteEtag
          : remoteMeta.size !== baseEntry.remoteSize);

      if (!localChanged && !remoteChanged) {
        continue;
      }

      if (!localChanged && remoteChanged) {
        if (relPath.startsWith("attachments/") && remoteMeta.size > lazyThreshold) {
          nextLazyFiles[relPath] = {
            relPath,
            size: remoteMeta.size,
            etag: remoteMeta.etag || "",
            lastModifiedMs: remoteMeta.lastModifiedMs || 0,
          };
          continue;
        }
        const got = await backend.getBuffer(relPath);
        if (!got.ok || !got.buffer) continue;
        const cleanRemote = preparePulledPayload(relPath, got.buffer);
        const remoteSha = computeNormalizedSha1(cleanRemote, relPath);
        if (remoteSha === localSha) {
          await writeBaseJsonCache(workspaceDir, relPath, cleanRemote);
          manifest.files[relPath] = {
            localSha1: localSha,
            remoteEtag: got.etag || remoteMeta.etag || "",
            remoteSize: cleanRemote.length,
            syncedAt: nowMs,
          };
          continue;
        }
        await writeNormalizedFile(workspaceDir, relPath, cleanRemote);
        await writeBaseJsonCache(workspaceDir, relPath, cleanRemote);
        manifest.files[relPath] = {
          localSha1: remoteSha,
          remoteEtag: got.etag || remoteMeta.etag || "",
          remoteSize: cleanRemote.length,
          syncedAt: nowMs,
        };
        delete nextLazyFiles[relPath];
        pulled++;
        localTouched = true;
        if (shouldRefreshSearchIndexForRel(relPath)) {
          localNonThreadMarkdownTouched = true;
        }
        continue;
      }

      if (localChanged && !remoteChanged) {
        const putRes = await backend.putBuffer(relPath, cleanLocalBuf, baseEntry?.remoteEtag ? { ifMatch: baseEntry.remoteEtag } : {});
        if (!putRes.conflict) {
          await writeBaseJsonCache(workspaceDir, relPath, cleanLocalBuf);
          manifest.files[relPath] = {
            localSha1: localSha,
            remoteEtag: putRes.etag || "",
            remoteSize: cleanLocalBuf.length,
            syncedAt: nowMs,
          };
          pushed++;
          continue;
        }
        // 遇 412 竞态冲突，立即转入双侧合并流程
      }

      // 双侧均变更（或遇 412 冲突）
      const res = await mergeAndPushTwoSided({
        workspaceDir,
        backend,
        relPath,
        localBuf: rawLocalBuf,
        remoteEntry: remoteMeta,
        deviceName: dev.name,
        nowFn,
        conflicts,
        ignoreBaseCache: clusterSwitched,
      });
      manifest.files[relPath] = {
        localSha1: res.localSha,
        remoteEtag: res.remoteEtag,
        remoteSize: res.remoteSize,
        syncedAt: nowMs,
      };
      if (res.action === "merged") merged++;
      else if (res.action === "pushed") pushed++;
      if (res.localChangedDisk) {
        localTouched = true;
        if (shouldRefreshSearchIndexForRel(relPath)) localNonThreadMarkdownTouched = true;
      }
    }

    await syncMergedTombstonesBack(backend, workspaceDir, tombInfo, nowMs);
    await Promise.all([
      writeManifestV2(workspaceDir, manifest),
      saveLazyAttachmentsIndex(workspaceDir, { files: nextLazyFiles }),
    ]);

    if (localTouched && storeMgr?.reloadAfterSync) {
      await storeMgr.reloadAfterSync({ reloadThreads: true });
    }
    if (localNonThreadMarkdownTouched) {
      await syncWorkspaceIndex({ workspaceDir }).catch((err) => {
        log.warn("双向同步后刷新 FTS5 索引失败", { error: err?.message });
      });
    }

    const syncedAt = `${todayDate} ${hhmm}`;
    const lazyCount = Object.keys(nextLazyFiles).length;
    const totalChanges = pulled + pushed + merged + deleted;
    const summaryParts = [];
    if (pulled) summaryParts.push(`拉取 ${pulled}`);
    if (pushed) summaryParts.push(`上传 ${pushed}`);
    if (merged) summaryParts.push(`无损合并 ${merged}`);
    if (deleted) summaryParts.push(`同步删除 ${deleted}`);
    if (conflicts.length) summaryParts.push(`冲突副本 ${conflicts.length}`);
    if (lazyCount) summaryParts.push(`大附件按需(${lazyCount})`);

    return {
      ok: true,
      mode: backend.kind,
      syncMode: "bidirectional",
      clusterId: clusterCheck.clusterId,
      pulled,
      pushed,
      merged,
      deleted,
      filesSynced: totalChanges,
      conflicts,
      lazyAttachmentsCount: lazyCount,
      lazyAttachments: Object.values(nextLazyFiles),
      syncedAt,
      message:
        summaryParts.length > 0
          ? `双向同步完成：${summaryParts.join(" · ")}`
          : `多设备已与绿联 NAS 完全一致（无需传输${lazyCount ? ` · ${lazyCount} 个大附件按需加载` : ""}）`,
    };
  });
}

/**
 * 局部脏文件快速推送（供对话/保存日记后 3 秒防抖触发，不扫全盘）。
 */
export async function pushDirtyFiles({
  workspaceDir,
  backend,
  relPaths = [],
  deviceIdentity = null,
  localDeviceState = null,
  storeMgr = null,
  forceJoinCluster = false,
  nowFn = Date.now,
} = {}) {
  const uniquePaths = [...new Set((Array.isArray(relPaths) ? relPaths : []).map(normalizeSyncRelPath).filter(Boolean))];
  if (!uniquePaths.length) return { ok: true, pushed: 0, merged: 0, conflicts: [] };
  if (!backend) throw new Error("缺少 NAS 同步后端实例");

  return withWorkspaceSyncLock(workspaceDir, async () => {
    const clusterCheck = await loadAndEnsureClusterId(backend, storeMgr, workspaceDir, { forceJoinCluster, nowFn });
    if (!clusterCheck.ok) {
      return clusterCheck;
    }

    const excludeThreads = Boolean(localDeviceState?.syncState?.excludeThreads);
    const dev = deviceIdentity || (await loadOrCreateDeviceIdentity());
    const manifest = await readManifestV2(workspaceDir);
    const prevManifestClusterId = String(manifest.clusterId || "").trim();
    const clusterSwitched = Boolean(
      clusterCheck.clusterSwitched ||
      (prevManifestClusterId && prevManifestClusterId !== clusterCheck.clusterId)
    );
    manifest.clusterId = clusterCheck.clusterId;
    if (clusterSwitched) {
      // 跨集群合并时禁止沿用旧集群 manifest/base 缓存，强制所有双端共有文件走无损合并流程以防远端旧版本覆盖本地较新文件
      manifest.files = {};
    }
    const nowMs = nowFn();
    let pushed = 0;
    let merged = 0;
    let localTouched = false;
    let localSearchIndexTouched = false;
    const conflicts = [];

    for (const relPath of uniquePaths) {
      if (isWindowsUnsafeOrNoisePath(relPath) || isConflictRelPath(relPath)) continue;
      if (!isAllowedSyncTopRel(relPath)) continue;
      if (shouldSkipSyncPath(relPath, path.posix.basename(relPath), { excludeThreads })) continue;
      const { absPath } = resolveSafeWorkspaceRel(workspaceDir, relPath);
      await assertPathSafeInsideWorkspace(workspaceDir, absPath);
      const lst = await fs.lstat(absPath).catch(() => null);
      if (!lst || lst.isSymbolicLink() || !lst.isFile()) continue;
      const rawBuf = await fs.readFile(absPath);
      const cleanBuf = prepareUploadPayload(relPath, rawBuf);
      const localSha = computeNormalizedSha1(cleanBuf, relPath);
      const baseEntry = manifest.files[relPath] || null;
      if (baseEntry && baseEntry.localSha1 === localSha) continue;

      const putRes = await backend.putBuffer(
        relPath,
        cleanBuf,
        baseEntry?.remoteEtag ? { ifMatch: baseEntry.remoteEtag } : { ifNoneMatch: "*" }
      );
      if (!putRes.conflict) {
        await writeBaseJsonCache(workspaceDir, relPath, cleanBuf);
        manifest.files[relPath] = {
          localSha1: localSha,
          remoteEtag: putRes.etag || "",
          remoteSize: cleanBuf.length,
          syncedAt: nowMs,
        };
        pushed++;
        continue;
      }

      const res = await mergeAndPushTwoSided({
        workspaceDir,
        backend,
        relPath,
        localBuf: rawBuf,
        remoteEntry: null,
        deviceName: dev.name,
        nowFn,
        conflicts,
        ignoreBaseCache: clusterSwitched,
      });
      manifest.files[relPath] = {
        localSha1: res.localSha,
        remoteEtag: res.remoteEtag,
        remoteSize: res.remoteSize,
        syncedAt: nowMs,
      };
      if (res.action === "merged") merged++;
      else if (res.action === "pushed") pushed++;
      if (res.localChangedDisk) {
        localTouched = true;
        if (shouldRefreshSearchIndexForRel(relPath)) localSearchIndexTouched = true;
      }
    }

    await writeManifestV2(workspaceDir, manifest);
    if (localTouched && storeMgr?.reloadAfterSync) {
      await storeMgr.reloadAfterSync({ reloadThreads: true });
    }
    if (localSearchIndexTouched) {
      await syncWorkspaceIndex({ workspaceDir }).catch((err) => {
        log.warn("脏推送合并后刷新 FTS5 索引失败", { error: err?.message });
      });
    }
    return { ok: true, pushed, merged, conflicts };
  });
}
