import fs from "node:fs/promises";
import path from "node:path";
import { WORKSPACE_DIR } from "./drawer-store.mjs";

const SECRETS_PATH = path.join(WORKSPACE_DIR, "state/.secrets.local.json");
const EMPTY_SECRETS = { feishuAppSecret: "", nasWebdavPass: "" };

export async function loadSecrets() {
  try {
    const raw = JSON.parse(await fs.readFile(SECRETS_PATH, "utf-8"));
    return {
      feishuAppSecret: String(raw?.feishuAppSecret || ""),
      nasWebdavPass: String(raw?.nasWebdavPass || ""),
    };
  } catch {
    return { ...EMPTY_SECRETS };
  }
}

export async function saveSecrets(patch = {}) {
  const prev = await loadSecrets();
  const next = {
    feishuAppSecret: patch.feishuAppSecret !== undefined ? String(patch.feishuAppSecret || "") : prev.feishuAppSecret,
    nasWebdavPass: patch.nasWebdavPass !== undefined ? String(patch.nasWebdavPass || "") : prev.nasWebdavPass,
  };
  await fs.mkdir(path.dirname(SECRETS_PATH), { recursive: true });
  const tmp = `${SECRETS_PATH}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(next, null, 2), { encoding: "utf-8", mode: 0o600 });
  await fs.rename(tmp, SECRETS_PATH);
  await fs.chmod(SECRETS_PATH, 0o600).catch(() => {});
  return next;
}
