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

export const PAIRING_BUNDLE_PREFIX = "GBPAIR1.";
export const PAIRING_BUNDLE_TTL_MS = 15 * 60_000;
const PAIRING_SCRYPT_OPTS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

/**
 * 使用临时口令与 AES-256-GCM 生成一次性加密配对迁移包（绝不将明文密钥写入 NAS）。
 */
export async function exportEncryptedPairingBundle({
  passphrase,
  secrets = null,
  nasTransportHint = {},
  feishuAppId = "",
  clusterId = "",
  ttlMs = PAIRING_BUNDLE_TTL_MS,
  nowFn = Date.now,
  secretsPath = null,
} = {}) {
  const pass = String(passphrase || "");
  if (pass.length < 6) {
    const err = new Error("配对加密口令长度不能少于 6 位");
    err.code = "WEAK_PASSPHRASE";
    throw err;
  }
  const loaded = secrets
    ? normalizeSecrets(secrets)
    : await loadSecrets(secretsPath ? { secretsPath } : {});

  const now = nowFn();
  const safeTtl = Math.max(60_000, Math.min(24 * 3600_000, Number(ttlMs || PAIRING_BUNDLE_TTL_MS)));
  const expiresAt = now + safeTtl;
  const payload = {
    v: 1,
    iat: now,
    exp: expiresAt,
    clusterId: String(clusterId || ""),
    feishuAppId: String(feishuAppId || ""),
    nasTransportHint: {
      mode: nasTransportHint?.mode || "webdav",
      webdavUrl: String(nasTransportHint?.webdavUrl || ""),
      webdavUser: String(nasTransportHint?.webdavUser || ""),
      webdavRemoteDir: String(nasTransportHint?.webdavRemoteDir || "/GeminiBot"),
      allowSelfSigned: Boolean(nasTransportHint?.allowSelfSigned),
      tlsCertFingerprint: String(nasTransportHint?.tlsCertFingerprint || ""),
    },
    secrets: loaded,
  };

  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(pass, salt, 32, PAIRING_SCRYPT_OPTS);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const plainBuf = Buffer.from(JSON.stringify(payload), "utf-8");
  const encrypted = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  const envelope = Buffer.concat([Buffer.from([1]), salt, iv, tag, encrypted]);

  return {
    ok: true,
    bundle: `${PAIRING_BUNDLE_PREFIX}${envelope.toString("base64url")}`,
    expiresAt,
    expiresInSeconds: Math.max(1, Math.round(safeTtl / 1000)),
  };
}

/**
 * 使用临时口令解开加密配对迁移包，并将密钥安全写入本机 secrets.json。
 */
export async function importEncryptedPairingBundle({
  bundle,
  passphrase,
  secretsPath = null,
  execFileSyncFn = execFileSync,
  nowFn = Date.now,
} = {}) {
  const rawBundle = String(bundle || "").trim();
  const pass = String(passphrase || "");
  if (!rawBundle.startsWith(PAIRING_BUNDLE_PREFIX)) {
    return { ok: false, error: "INVALID_BUNDLE", message: "配对码格式无效，需以 GBPAIR1. 开头" };
  }
  if (!pass) {
    return { ok: false, error: "EMPTY_PASSPHRASE", message: "请输入生成配对码时设置的口令" };
  }

  let envelope;
  try {
    envelope = Buffer.from(rawBundle.slice(PAIRING_BUNDLE_PREFIX.length), "base64url");
  } catch {
    return { ok: false, error: "INVALID_BUNDLE", message: "配对码编码损坏，请重新复制" };
  }
  if (envelope.length < 1 + 16 + 12 + 16 + 2 || envelope[0] !== 1) {
    return { ok: false, error: "INVALID_BUNDLE", message: "配对码结构或版本不受支持" };
  }

  const salt = envelope.subarray(1, 17);
  const iv = envelope.subarray(17, 29);
  const tag = envelope.subarray(29, 45);
  const ciphertext = envelope.subarray(45);

  let payload;
  try {
    const key = crypto.scryptSync(pass, salt, 32, PAIRING_SCRYPT_OPTS);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf-8");
    payload = JSON.parse(plain);
  } catch {
    return { ok: false, error: "DECRYPT_FAILED", message: "口令错误或配对码已被篡改，无法解密" };
  }

  if (!payload || typeof payload !== "object" || Number(payload.exp || 0) <= 0) {
    return { ok: false, error: "INVALID_BUNDLE", message: "配对包内部载荷格式异常" };
  }
  if (nowFn() > Number(payload.exp)) {
    return { ok: false, error: "BUNDLE_EXPIRED", message: "加密配对包已过期，请在旧设备上重新生成" };
  }

  const sec = normalizeSecrets(payload.secrets || {});
  const patch = {};
  if (sec.feishuAppSecret) patch.feishuAppSecret = sec.feishuAppSecret;
  if (sec.nasWebdavPass) patch.nasWebdavPass = sec.nasWebdavPass;
  if (Object.keys(patch).length > 0) {
    await saveSecrets(patch, {
      ...(secretsPath ? { secretsPath } : {}),
      execFileSyncFn,
    });
  }

  return {
    ok: true,
    clusterId: String(payload.clusterId || ""),
    feishuAppId: String(payload.feishuAppId || ""),
    nasTransportHint: payload.nasTransportHint && typeof payload.nasTransportHint === "object" ? payload.nasTransportHint : {},
    hasFeishuSecret: Boolean(sec.feishuAppSecret),
    hasNasPass: Boolean(sec.nasWebdavPass),
  };
}
