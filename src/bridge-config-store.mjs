import fs from "node:fs/promises";
import path from "node:path";
import { WORKSPACE_DIR } from "./drawer-store.mjs";

export const BRIDGE_CONFIG_PATH = path.join(WORKSPACE_DIR, "state/bridge-config.json");

function sanitizeSection(obj, dropKey) {
  if (!obj || typeof obj !== "object") return null;
  const copy = { ...obj };
  if (dropKey) delete copy[dropKey];
  return copy;
}

export async function loadBridgeConfig() {
  try {
    const raw = JSON.parse(await fs.readFile(BRIDGE_CONFIG_PATH, "utf-8"));
    return {
      feishu: sanitizeSection(raw?.feishu, "appSecret"),
      nasBackup: sanitizeSection(raw?.nasBackup, "webdavPass"),
    };
  } catch {
    return { feishu: null, nasBackup: null };
  }
}

export async function saveBridgeConfig({ feishu = undefined, nasBackup = undefined } = {}) {
  const prev = await loadBridgeConfig();
  const next = {
    feishu: feishu !== undefined ? sanitizeSection(feishu, "appSecret") : prev.feishu,
    nasBackup: nasBackup !== undefined ? sanitizeSection(nasBackup, "webdavPass") : prev.nasBackup,
  };
  await fs.mkdir(path.dirname(BRIDGE_CONFIG_PATH), { recursive: true });
  const tmp = `${BRIDGE_CONFIG_PATH}.tmp.${process.pid}`;
  await fs.writeFile(tmp, JSON.stringify(next, null, 2), "utf-8");
  await fs.rename(tmp, BRIDGE_CONFIG_PATH);
  return next;
}
