import path from "node:path";
import { getWorkspaceDir, WORKSPACE_DIR } from "./drawer-store.mjs";
import { atomicWriteJson, readJsonStrict, withFileLock } from "./lib/storage.mjs";

export const BRIDGE_CONFIG_PATH = path.join(WORKSPACE_DIR, "state/bridge-config.json");

export function getBridgeConfigPath(workspaceDir = getWorkspaceDir()) {
  return path.join(workspaceDir, "state/bridge-config.json");
}

function sanitizeSection(obj, dropKey) {
  if (!obj || typeof obj !== "object") return null;
  const copy = { ...obj };
  if (dropKey) delete copy[dropKey];
  if (Array.isArray(copy.ownerOpenIds)) {
    copy.ownerOpenIds = [...new Set(copy.ownerOpenIds.map((x) => String(x || "").trim()).filter(Boolean))];
  }
  if (copy.allowGroupChat !== undefined) {
    copy.allowGroupChat = Boolean(copy.allowGroupChat);
  }
  return copy;
}

async function loadBridgeConfigUnlocked(fp) {
  const raw = await readJsonStrict(fp, { fallback: () => null });
  if (!raw || typeof raw !== "object") {
    return { feishu: null, nasBackup: null };
  }
  return {
    feishu: sanitizeSection(raw?.feishu, "appSecret"),
    nasBackup: sanitizeSection(raw?.nasBackup, "webdavPass"),
  };
}

export async function loadBridgeConfig({ workspaceDir = getWorkspaceDir() } = {}) {
  const fp = getBridgeConfigPath(workspaceDir);
  return withFileLock(fp, () => loadBridgeConfigUnlocked(fp));
}

export async function saveBridgeConfig({ feishu = undefined, nasBackup = undefined, workspaceDir = getWorkspaceDir() } = {}) {
  const fp = getBridgeConfigPath(workspaceDir);
  return withFileLock(fp, async () => {
    const prev = await loadBridgeConfigUnlocked(fp);
    const next = {
      feishu: feishu !== undefined ? sanitizeSection(feishu, "appSecret") : prev.feishu,
      nasBackup: nasBackup !== undefined ? sanitizeSection(nasBackup, "webdavPass") : prev.nasBackup,
    };
    await atomicWriteJson(fp, next);
    return next;
  });
}
