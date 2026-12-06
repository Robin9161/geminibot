import fs from "node:fs/promises";
import path from "node:path";
import { getWorkspaceDir, WORKSPACE_DIR } from "./drawer-store.mjs";

export const BRIDGE_CONFIG_PATH = path.join(WORKSPACE_DIR, "state/bridge-config.json");

export function getBridgeConfigPath() {
  return path.join(getWorkspaceDir(), "state/bridge-config.json");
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

export async function loadBridgeConfig() {
  const fp = getBridgeConfigPath();
  try {
    const raw = JSON.parse(await fs.readFile(fp, "utf-8"));
    return {
      feishu: sanitizeSection(raw?.feishu, "appSecret"),
      nasBackup: sanitizeSection(raw?.nasBackup, "webdavPass"),
    };
  } catch {
    return { feishu: null, nasBackup: null };
  }
}

export async function saveBridgeConfig({ feishu = undefined, nasBackup = undefined } = {}) {
  const fp = getBridgeConfigPath();
  const prev = await loadBridgeConfig();
  const next = {
    feishu: feishu !== undefined ? sanitizeSection(feishu, "appSecret") : prev.feishu,
    nasBackup: nasBackup !== undefined ? sanitizeSection(nasBackup, "webdavPass") : prev.nasBackup,
  };
  await fs.mkdir(path.dirname(fp), { recursive: true });
  const tmp = `${fp}.tmp.${process.pid}.${Date.now()}`;
  await fs.writeFile(tmp, JSON.stringify(next, null, 2), "utf-8");
  await fs.rename(tmp, fp);
  return next;
}
