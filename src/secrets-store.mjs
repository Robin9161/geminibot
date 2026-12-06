import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { WORKSPACE_DIR } from "./drawer-store.mjs";
import { createLogger } from "./lib/log.mjs";
import { renameWithRetry } from "./lib/storage.mjs";

const log = createLogger("secrets-store");
const EMPTY_SECRETS = { feishuAppSecret: "", nasWebdavPass: "" };
let secretsQueue = Promise.resolve();

function enqueueSecretsOp(fn) {
  const run = secretsQueue.then(fn, fn);
  secretsQueue = run.catch(() => {});
  return run;
}

function normalizeSecrets(raw) {
  return {
    feishuAppSecret: String(raw?.feishuAppSecret || ""),
    nasWebdavPass: String(raw?.nasWebdavPass || ""),
  };
}

export function getSecretsPath() {
  const override = String(process.env.GEMINIBOT_SECRETS_FILE || "").trim();
  if (override) return path.resolve(override);
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "geminibot", "secrets.json");
  }
  const xdgConfig = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(xdgConfig, "geminibot", "secrets.json");
}

export function getFeishuPairPath() {
  return path.join(path.dirname(getSecretsPath()), "feishu-pair.json");
}

export function getLegacySecretsPath() {
  const ws = String(process.env.GEMINIBOT_WORKSPACE || "").trim() || WORKSPACE_DIR;
  return path.join(ws, "state", ".secrets.local.json");
}

export async function applyStrictPermissions(targetPath, { execFileSyncFn = execFileSync } = {}) {
  if (process.platform === "win32") {
    const username = os.userInfo().username;
    const grantPrincipal = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\\${username}` : username;
    try {
      execFileSyncFn("icacls", [targetPath, "/inheritance:r", "/grant:r", `${grantPrincipal}:F`], {
        stdio: "pipe",
      });
    } catch (err) {
      log.error("设置安全文件 Windows ACL 权限失败", { targetPath, grantPrincipal, error: err });
      throw new Error(`设置安全文件 Windows ACL 权限失败: ${err?.message || String(err)}`);
    }
  } else {
    await fs.chmod(targetPath, 0o600);
  }
}

export async function writeSecuredJsonFile(targetPath, payload, { execFileSyncFn = execFileSync } = {}) {
  await fs.mkdir(path.dirname(targetPath), { recursive: true, mode: 0o700 });
  const tmp = `${targetPath}.tmp.${process.pid}.${crypto.randomUUID().slice(0, 8)}`;
  try {
    await fs.writeFile(tmp, JSON.stringify(payload, null, 2), { encoding: "utf-8", mode: 0o600 });
    await applyStrictPermissions(tmp, { execFileSyncFn });
    await renameWithRetry(tmp, targetPath);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
  await applyStrictPermissions(targetPath, { execFileSyncFn });
}

async function migrateLegacySecretsUnlocked({
  secretsPath = getSecretsPath(),
  legacyPath = getLegacySecretsPath(),
  execFileSyncFn = execFileSync,
} = {}) {
  if (fsSync.existsSync(secretsPath) || !fsSync.existsSync(legacyPath)) {
    return null;
  }
  let rawLegacy;
  try {
    rawLegacy = JSON.parse(await fs.readFile(legacyPath, "utf-8"));
  } catch (err) {
    log.warn("读取旧工作区密钥文件失败，跳过迁移", { legacyPath, error: err });
    return null;
  }
  const migrated = normalizeSecrets(rawLegacy);
  await writeSecuredJsonFile(secretsPath, migrated, { execFileSyncFn });
  const readBack = normalizeSecrets(JSON.parse(await fs.readFile(secretsPath, "utf-8")));
  if (
    readBack.feishuAppSecret !== migrated.feishuAppSecret ||
    readBack.nasWebdavPass !== migrated.nasWebdavPass
  ) {
    throw new Error("密钥迁移后校验不一致，已中止删除旧密钥文件");
  }
  await fs.unlink(legacyPath).catch((err) => {
    if (err?.code !== "ENOENT") throw err;
  });
  log.info("已完成旧密钥向系统配置目录的安全迁移", { secretsPath });
  return migrated;
}

export function migrateLegacySecretsIfNeeded(opts = {}) {
  return enqueueSecretsOp(() => migrateLegacySecretsUnlocked(opts));
}

async function loadSecretsUnlocked(opts = {}) {
  const secretsPath = opts.secretsPath || getSecretsPath();
  const legacyPath = opts.legacyPath || getLegacySecretsPath();
  const migrated = await migrateLegacySecretsUnlocked({
    secretsPath,
    legacyPath,
    execFileSyncFn: opts.execFileSyncFn,
  });
  if (migrated) return migrated;

  try {
    const raw = JSON.parse(await fs.readFile(secretsPath, "utf-8"));
    return normalizeSecrets(raw);
  } catch (err) {
    if (err?.code !== "ENOENT") {
      log.warn("读取或解析密钥文件失败，已回退空配置", { secretsPath, error: err });
    }
    return { ...EMPTY_SECRETS };
  }
}

export function loadSecrets(opts = {}) {
  return enqueueSecretsOp(() => loadSecretsUnlocked(opts));
}

export function saveSecrets(patch = {}, opts = {}) {
  return enqueueSecretsOp(async () => {
    const secretsPath = opts.secretsPath || getSecretsPath();
    const prev = await loadSecretsUnlocked({ ...opts, secretsPath });
    const next = {
      feishuAppSecret: patch.feishuAppSecret !== undefined ? String(patch.feishuAppSecret || "") : prev.feishuAppSecret,
      nasWebdavPass: patch.nasWebdavPass !== undefined ? String(patch.nasWebdavPass || "") : prev.nasWebdavPass,
    };
    await writeSecuredJsonFile(secretsPath, next, { execFileSyncFn: opts.execFileSyncFn });
    return next;
  });
}
