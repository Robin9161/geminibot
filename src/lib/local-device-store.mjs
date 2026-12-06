import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getSecretsPath } from "../secrets-store.mjs";
import { createLogger, getWorkspaceDir } from "./log.mjs";
import { atomicWriteJson, CorruptFileError, readJsonStrict, withFileLock } from "./storage.mjs";

const log = createLogger("local-device-store");

export const NAS_TRANSPORT_KEYS = [
  "mode",
  "webdavUrl",
  "webdavUser",
  "webdavRemoteDir",
  "allowSelfSigned",
  "tlsCertFingerprint",
  "mountPath",
  "sshHost",
  "sshUser",
  "sshPort",
  "sshRemoteDir",
];

export const SYNC_STATE_KEYS = [
  "enabled",
  "syncMode",
  "autoIntervalSec",
  "lazyAttachmentThresholdBytes",
  "excludeThreads",
  "schedule",
  "lastSyncAt",
  "lastStatus",
  "lastFilesSynced",
  "lastError",
];

export const DEFAULT_LOCAL_WORKSPACE_STATE = {
  agySessions: {},
  botLocalMounts: {},
  nasTransport: {
    mode: "webdav",
    webdavUrl: "",
    webdavUser: "",
    webdavRemoteDir: "/GeminiBot",
    allowSelfSigned: false,
    tlsCertFingerprint: "",
    mountPath: "",
    sshHost: "",
    sshUser: "",
    sshPort: 22,
    sshRemoteDir: "/volume1/GeminiBot",
  },
  syncState: {
    enabled: false,
    syncMode: "backup",
    autoIntervalSec: 60,
    lazyAttachmentThresholdBytes: 1024 * 1024,
    excludeThreads: false,
    schedule: "manual",
    lastSyncAt: null,
    lastStatus: "",
    lastFilesSynced: 0,
    lastError: "",
  },
  feishuLocal: {
    enabled: null,
    role: "primary",
    allowFailoverTakeover: true,
    daemonDesired: false,
    holdingFeishuHost: false,
  },
};

export function getLocalDeviceStorePath({ env = process.env } = {}) {
  const override = String(env?.GEMINIBOT_LOCAL_DEVICE_FILE || "").trim();
  if (override) return path.resolve(override);
  return path.join(path.dirname(getSecretsPath()), "local-device.json");
}

function normalizeWorkspaceKey(workspaceDir = getWorkspaceDir()) {
  const raw = String(workspaceDir || "").trim() || path.join(os.homedir(), "GeminiBot-Workspace");
  const resolved = path.resolve(raw).normalize("NFC");
  const cmp = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  return crypto.createHash("sha256").update(cmp).digest("hex").slice(0, 24);
}

function cloneDefaultWsState() {
  return structuredClone(DEFAULT_LOCAL_WORKSPACE_STATE);
}

function normalizeWsLocalState(raw) {
  const base = cloneDefaultWsState();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return base;
  if (raw.agySessions && typeof raw.agySessions === "object" && !Array.isArray(raw.agySessions)) {
    for (const [bid, sid] of Object.entries(raw.agySessions)) {
      if (sid && typeof sid === "string") base.agySessions[bid] = sid;
    }
  }
  if (raw.botLocalMounts && typeof raw.botLocalMounts === "object" && !Array.isArray(raw.botLocalMounts)) {
    for (const [bid, mounts] of Object.entries(raw.botLocalMounts)) {
      if (!mounts || typeof mounts !== "object") continue;
      base.botLocalMounts[bid] = {
        kbDirs: Array.isArray(mounts.kbDirs) ? mounts.kbDirs.filter((x) => typeof x === "string" && x.trim()) : [],
        mountedDirs: Array.isArray(mounts.mountedDirs)
          ? mounts.mountedDirs.filter((x) => typeof x === "string" && x.trim())
          : [],
      };
    }
  }
  if (raw.nasTransport && typeof raw.nasTransport === "object") {
    for (const k of NAS_TRANSPORT_KEYS) {
      if (raw.nasTransport[k] !== undefined) base.nasTransport[k] = raw.nasTransport[k];
    }
  }
  if (raw.syncState && typeof raw.syncState === "object") {
    for (const k of SYNC_STATE_KEYS) {
      if (raw.syncState[k] !== undefined) base.syncState[k] = raw.syncState[k];
    }
    if (!["backup", "bidirectional"].includes(base.syncState.syncMode)) {
      base.syncState.syncMode = "backup";
    }
    const sec = Number(base.syncState.autoIntervalSec);
    base.syncState.autoIntervalSec = Number.isFinite(sec) && sec >= 15 ? Math.min(3600, Math.round(sec)) : 60;
    const thresh = Number(base.syncState.lazyAttachmentThresholdBytes);
    base.syncState.lazyAttachmentThresholdBytes =
      Number.isFinite(thresh) && thresh >= 65_536 ? Math.round(thresh) : 1024 * 1024;
  }
  if (raw.feishuLocal && typeof raw.feishuLocal === "object") {
    if (typeof raw.feishuLocal.enabled === "boolean" || raw.feishuLocal.enabled === null) {
      base.feishuLocal.enabled = raw.feishuLocal.enabled;
    }
    if (["primary", "standby", "worker"].includes(raw.feishuLocal.role)) {
      base.feishuLocal.role = raw.feishuLocal.role;
    }
    if (raw.feishuLocal.allowFailoverTakeover !== undefined) {
      base.feishuLocal.allowFailoverTakeover = Boolean(raw.feishuLocal.allowFailoverTakeover);
    }
    if (raw.feishuLocal.daemonDesired !== undefined) {
      base.feishuLocal.daemonDesired = Boolean(raw.feishuLocal.daemonDesired);
    }
    if (raw.feishuLocal.holdingFeishuHost !== undefined) {
      base.feishuLocal.holdingFeishuHost = Boolean(raw.feishuLocal.holdingFeishuHost);
    }
  }
  return base;
}

function isRootShape(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v));
}

async function readRootUnlocked(filePath) {
  try {
    const raw = await readJsonStrict(filePath, {
      validate: isRootShape,
      fallback: () => ({ version: 1, workspaces: {} }),
    });
    return {
      version: 1,
      workspaces: raw.workspaces && typeof raw.workspaces === "object" && !Array.isArray(raw.workspaces) ? raw.workspaces : {},
    };
  } catch (err) {
    if (err instanceof CorruptFileError) {
      log.warn("local-device.json 损坏已隔离，已重置为空配置", { filePath, error: err });
      return { version: 1, workspaces: {} };
    }
    throw err;
  }
}

export async function loadLocalDeviceState(workspaceDir = getWorkspaceDir(), { filePath = getLocalDeviceStorePath() } = {}) {
  const key = normalizeWorkspaceKey(workspaceDir);
  return withFileLock(filePath, async () => {
    const root = await readRootUnlocked(filePath);
    return normalizeWsLocalState(root.workspaces[key]);
  });
}

export async function saveLocalDeviceState(
  workspaceDir = getWorkspaceDir(),
  nextState = {},
  { filePath = getLocalDeviceStorePath() } = {}
) {
  const key = normalizeWorkspaceKey(workspaceDir);
  const normalized = normalizeWsLocalState(nextState);
  return withFileLock(filePath, async () => {
    const root = await readRootUnlocked(filePath);
    root.workspaces[key] = normalized;
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await atomicWriteJson(filePath, root);
    return normalized;
  });
}

export async function patchLocalDeviceState(
  workspaceDir = getWorkspaceDir(),
  patch = {},
  { filePath = getLocalDeviceStorePath() } = {}
) {
  const key = normalizeWorkspaceKey(workspaceDir);
  return withFileLock(filePath, async () => {
    const root = await readRootUnlocked(filePath);
    const cur = normalizeWsLocalState(root.workspaces[key]);
    const merged = normalizeWsLocalState({
      ...cur,
      ...(patch.agySessions ? { agySessions: { ...cur.agySessions, ...patch.agySessions } } : {}),
      ...(patch.botLocalMounts ? { botLocalMounts: { ...cur.botLocalMounts, ...patch.botLocalMounts } } : {}),
      ...(patch.nasTransport ? { nasTransport: { ...cur.nasTransport, ...patch.nasTransport } } : {}),
      ...(patch.syncState ? { syncState: { ...cur.syncState, ...patch.syncState } } : {}),
      ...(patch.feishuLocal ? { feishuLocal: { ...cur.feishuLocal, ...patch.feishuLocal } } : {}),
    });
    root.workspaces[key] = merged;
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await atomicWriteJson(filePath, root);
    return merged;
  });
}

/**
 * 从内存 store 中提取属于本机设备隔离层的字段。
 */
export function extractLocalFieldsFromStore(store = {}, prevLocalState = null) {
  const base = normalizeWsLocalState(prevLocalState);
  const next = cloneDefaultWsState();
  next.agySessions = { ...base.agySessions };
  next.botLocalMounts = { ...base.botLocalMounts };
  next.nasTransport = { ...base.nasTransport };
  next.syncState = { ...base.syncState };
  next.feishuLocal = { ...base.feishuLocal };

  for (const b of Array.isArray(store?.bots) ? store.bots : []) {
    if (!b?.id) continue;
    if (b.agySessionId !== undefined) {
      if (b.agySessionId) next.agySessions[b.id] = String(b.agySessionId);
      else delete next.agySessions[b.id];
    }
    if (b.kbDirs !== undefined || b.mountedDirs !== undefined) {
      next.botLocalMounts[b.id] = {
        kbDirs: Array.isArray(b.kbDirs) ? [...b.kbDirs] : next.botLocalMounts[b.id]?.kbDirs || [],
        mountedDirs: Array.isArray(b.mountedDirs) ? [...b.mountedDirs] : next.botLocalMounts[b.id]?.mountedDirs || [],
      };
    }
  }

  const nb = store?.studio?.nasBackup;
  if (nb && typeof nb === "object") {
    for (const k of NAS_TRANSPORT_KEYS) {
      if (nb[k] !== undefined) next.nasTransport[k] = nb[k];
    }
    for (const k of SYNC_STATE_KEYS) {
      if (nb[k] !== undefined) next.syncState[k] = nb[k];
    }
  }

  const fsCfg = store?.studio?.feishu;
  if (fsCfg && typeof fsCfg === "object") {
    if (typeof fsCfg.enabled === "boolean") {
      next.feishuLocal.enabled = fsCfg.enabled;
    }
    if (["primary", "standby", "worker"].includes(fsCfg.localRole)) {
      next.feishuLocal.role = fsCfg.localRole;
    }
    if (fsCfg.allowFailoverTakeover !== undefined) {
      next.feishuLocal.allowFailoverTakeover = Boolean(fsCfg.allowFailoverTakeover);
    }
  }

  return normalizeWsLocalState(next);
}

function hasAnyConfiguredTransport(nasTransport = {}) {
  return Boolean(
    String(nasTransport.webdavUrl || "").trim() ||
      String(nasTransport.webdavUser || "").trim() ||
      String(nasTransport.mountPath || "").trim() ||
      String(nasTransport.sshHost || "").trim() ||
      String(nasTransport.sshUser || "").trim() ||
      String(nasTransport.tlsCertFingerprint || "").trim() ||
      nasTransport.allowSelfSigned === true
  );
}

/**
 * 将本机设备配置安全叠加到内存 store 对象中（确保上层与已有测试继续无缝读写）。
 */
export function applyLocalDeviceOverlay(store = {}, localState = null) {
  if (!store || typeof store !== "object") return store;
  const loc = normalizeWsLocalState(localState);

  for (const b of Array.isArray(store.bots) ? store.bots : []) {
    if (!b?.id) continue;
    if (loc.agySessions[b.id]) {
      b.agySessionId = loc.agySessions[b.id];
    }
    const mounts = loc.botLocalMounts[b.id];
    if (mounts) {
      b.kbDirs = [...mounts.kbDirs];
      b.mountedDirs = [...mounts.mountedDirs];
    }
    b.kbDirs ||= [];
    b.mountedDirs ||= [];
  }

  store.studio ||= {};
  if (store.studio.nasBackup && typeof store.studio.nasBackup === "object") {
    const nb = store.studio.nasBackup;
    const localHasCfg =
      loc.syncState.enabled ||
      loc.syncState.syncMode === "bidirectional" ||
      Boolean(loc.syncState.lastSyncAt) ||
      hasAnyConfiguredTransport(loc.nasTransport);
    if (localHasCfg) {
      for (const k of NAS_TRANSPORT_KEYS) {
        if (loc.nasTransport[k] !== undefined) nb[k] = loc.nasTransport[k];
      }
      for (const k of SYNC_STATE_KEYS) {
        if (loc.syncState[k] !== undefined) nb[k] = loc.syncState[k];
      }
    } else {
      // 保留首次兼容，确保新字段始终存在
      if (nb.syncMode === undefined) nb.syncMode = loc.syncState.syncMode;
      if (nb.autoIntervalSec === undefined) nb.autoIntervalSec = loc.syncState.autoIntervalSec;
      if (nb.lazyAttachmentThresholdBytes === undefined) {
        nb.lazyAttachmentThresholdBytes = loc.syncState.lazyAttachmentThresholdBytes;
      }
    }
    delete nb.webdavPass;
  }

  if (store.studio.feishu && typeof store.studio.feishu === "object") {
    const fsCfg = store.studio.feishu;
    if (typeof loc.feishuLocal.enabled === "boolean") {
      fsCfg.enabled = loc.feishuLocal.enabled;
    }
    fsCfg.localRole = loc.feishuLocal.role;
    fsCfg.allowFailoverTakeover = loc.feishuLocal.allowFailoverTakeover;
    delete fsCfg.appSecret;
  }

  return store;
}

/**
 * 剥离本机独占字段，产出仅含跨设备共享语义的 store 副本（供写入共享 store.json 或上传 NAS）。
 */
export function sanitizeStoreForSync(store = {}, { stripMachineOnly = true } = {}) {
  const copy = structuredClone(store || {});
  copy.version = 6;
  copy.storageMode = "v6_jsonl";
  copy.studio ||= {};

  if (Array.isArray(copy.bots)) {
    copy.bots = copy.bots.map((b) => {
      if (!b || typeof b !== "object") return b;
      const cleanBot = { ...b };
      if (stripMachineOnly) {
        delete cleanBot.agySessionId;
        delete cleanBot.kbDirs;
        delete cleanBot.mountedDirs;
      }
      return cleanBot;
    });
  }

  if (copy.studio.feishu && typeof copy.studio.feishu === "object") {
    delete copy.studio.feishu.appSecret;
    if (stripMachineOnly) {
      delete copy.studio.feishu.enabled;
      delete copy.studio.feishu.lastError;
      delete copy.studio.feishu.localRole;
      delete copy.studio.feishu.allowFailoverTakeover;
    }
  }

  if (copy.studio.nasBackup && typeof copy.studio.nasBackup === "object") {
    delete copy.studio.nasBackup.webdavPass;
    if (stripMachineOnly) {
      copy.studio.nasBackup = {
        syncMode: copy.studio.nasBackup.syncMode === "bidirectional" ? "bidirectional" : "backup",
        excludeThreads: Boolean(copy.studio.nasBackup.excludeThreads),
      };
    }
  }

  return copy;
}
