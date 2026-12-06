import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getSecretsPath } from "../secrets-store.mjs";
import { createLogger } from "./log.mjs";
import { atomicWriteJson, CorruptFileError, readJsonStrict, withFileLock } from "./storage.mjs";

const log = createLogger("device-identity");

const INVALID_MENTION_CHARS_RE = /[\s@，。！？,.:;：；、\\/|<>"'*?`~\x00-\x1f]/;

/**
 * 获取本机设备身份文件（device.json）路径，默认存放在系统配置目录，绝不进入工作区同步目录。
 */
export function getDeviceIdentityPath({ env = process.env } = {}) {
  const override = String(env?.GEMINIBOT_DEVICE_FILE || "").trim();
  if (override) return path.resolve(override);
  return path.join(path.dirname(getSecretsPath()), "device.json");
}

function buildDefaultDeviceMeta(platform = process.platform, hostname = os.hostname()) {
  const cleanHost = String(hostname || "")
    .replace(/\.local$/i, "")
    .replace(/[\s@，。！？,.:;：；、\\/|<>"'*?]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 20);
  if (platform === "win32") {
    return {
      name: cleanHost ? `Win-${cleanHost}`.slice(0, 24) : "家里Win",
      aliases: ["Win"],
    };
  }
  if (platform === "darwin") {
    return {
      name: cleanHost ? `Mac-${cleanHost}`.slice(0, 24) : "MacBook",
      aliases: ["Mac", "MacBook"].filter((x) => x !== (cleanHost ? `Mac-${cleanHost}`.slice(0, 24) : "MacBook")),
    };
  }
  return {
    name: cleanHost || "Linux桌面",
    aliases: ["Linux"],
  };
}

/**
 * 将飞书 @提及 token 规范化（去掉前置 @，ASCII 小写、Unicode NFC）。
 */
export function normalizeDeviceMentionToken(raw) {
  return String(raw || "")
    .trim()
    .replace(/^@+/, "")
    .normalize("NFC")
    .toLowerCase();
}

function normalizeAliasesInput(aliases, name) {
  const arr = Array.isArray(aliases)
    ? aliases
    : typeof aliases === "string"
      ? aliases.split(/[,，\s]+/)
      : [];
  const normName = normalizeDeviceMentionToken(name);
  const seen = new Set();
  const out = [];
  for (const raw of arr) {
    const clean = String(raw || "").trim().replace(/^@+/, "").normalize("NFC");
    if (!clean) continue;
    const norm = normalizeDeviceMentionToken(clean);
    if (!norm || norm === normName || seen.has(norm)) continue;
    seen.add(norm);
    out.push(clean);
    if (out.length >= 6) break;
  }
  return out;
}

/**
 * 校验设备昵称与 @别名：
 * - 非空且长度 <= 24，不能包含空格/@/标点与路径字符；
 * - 禁止与任意在岗/已归档角色重名；
 * - 禁止与其他设备的名称或别名冲突（ASCII 大小写不敏感）。
 */
export function validateDeviceNameAndAliases({
  name,
  aliases = [],
  bots = [],
  otherDevices = [],
  selfDeviceId = "",
} = {}) {
  const cleanName = String(name || "").trim().replace(/^@+/, "").normalize("NFC");
  if (!cleanName) {
    return { ok: false, error: "INVALID_DEVICE_NAME", message: "设备名称不能为空" };
  }
  if ([...cleanName].length > 24) {
    return { ok: false, error: "INVALID_DEVICE_NAME", message: "设备名称长度不能超过 24 个字符" };
  }
  if (INVALID_MENTION_CHARS_RE.test(cleanName)) {
    return {
      ok: false,
      error: "INVALID_DEVICE_NAME",
      message: "设备名称不能包含空格、@ 或常见标点/路径特殊字符（以便飞书 @设备 精确识别）",
    };
  }

  const cleanAliases = normalizeAliasesInput(aliases, cleanName);
  for (const al of cleanAliases) {
    if ([...al].length > 24 || INVALID_MENTION_CHARS_RE.test(al)) {
      return {
        ok: false,
        error: "INVALID_DEVICE_ALIAS",
        message: `设备别名「${al}」格式不合法（不能包含空格、@ 或标点，且不超过 24 字）`,
      };
    }
  }

  const myTokens = [cleanName, ...cleanAliases].map((t) => ({
    raw: t,
    norm: normalizeDeviceMentionToken(t),
  }));

  const botNameSet = new Set(
    (Array.isArray(bots) ? bots : [])
      .map((b) => normalizeDeviceMentionToken(b?.name))
      .filter(Boolean)
  );
  for (const tok of myTokens) {
    if (botNameSet.has(tok.norm)) {
      return {
        ok: false,
        error: "DEVICE_BOT_NAME_CONFLICT",
        message: `名称或别名「${tok.raw}」与现有角色名冲突，请更换以免飞书 @ 歧义`,
      };
    }
  }

  for (const dev of Array.isArray(otherDevices) ? otherDevices : []) {
    if (!dev || dev.revoked) continue;
    if (selfDeviceId && dev.deviceId === selfDeviceId) continue;
    const peerTokens = new Set(
      [dev.name, ...(Array.isArray(dev.aliases) ? dev.aliases : [])]
        .map(normalizeDeviceMentionToken)
        .filter(Boolean)
    );
    for (const tok of myTokens) {
      if (peerTokens.has(tok.norm)) {
        return {
          ok: false,
          error: "DEVICE_NAME_CONFLICT",
          message: `名称或别名「${tok.raw}」已被设备「${dev.name || dev.deviceId}」占用`,
        };
      }
    }
  }

  return { ok: true, name: cleanName, aliases: cleanAliases };
}

function isValidDeviceDoc(v) {
  return Boolean(v && typeof v === "object" && !Array.isArray(v) && typeof v.deviceId === "string" && v.deviceId.trim());
}

/**
 * 读取或首次生成本机唯一设备身份。
 */
export async function loadOrCreateDeviceIdentity({
  filePath = getDeviceIdentityPath(),
  platform = process.platform,
  arch = process.arch,
  hostname = os.hostname(),
  nowFn = Date.now,
} = {}) {
  return withFileLock(filePath, async () => {
    let existing = null;
    try {
      existing = await readJsonStrict(filePath, {
        validate: isValidDeviceDoc,
        fallback: () => null,
      });
    } catch (err) {
      if (err instanceof CorruptFileError) {
        log.warn("device.json 损坏已隔离，将重新生成设备身份", { filePath, error: err });
        existing = null;
      } else {
        throw err;
      }
    }

    if (existing) {
      return {
        deviceId: String(existing.deviceId).trim(),
        name: String(existing.name || buildDefaultDeviceMeta(platform, hostname).name).trim(),
        aliases: normalizeAliasesInput(existing.aliases, existing.name),
        platform: existing.platform || platform,
        arch: existing.arch || arch,
        hostname: existing.hostname || hostname,
        createdAt: Number(existing.createdAt || nowFn()),
        updatedAt: Number(existing.updatedAt || existing.createdAt || nowFn()),
      };
    }

    const defMeta = buildDefaultDeviceMeta(platform, hostname);
    const created = {
      deviceId: `dev-${crypto.randomBytes(4).toString("hex")}`,
      name: defMeta.name,
      aliases: defMeta.aliases,
      platform,
      arch,
      hostname,
      createdAt: nowFn(),
      updatedAt: nowFn(),
    };
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await atomicWriteJson(filePath, created);
    return created;
  });
}

/**
 * 校验并更新本机设备昵称或别名。
 */
export async function updateDeviceIdentity(
  patch = {},
  { filePath = getDeviceIdentityPath(), bots = [], otherDevices = [], nowFn = Date.now } = {}
) {
  const current = await loadOrCreateDeviceIdentity({ filePath, nowFn });
  const nextName = patch.name !== undefined ? patch.name : current.name;
  const nextAliases = patch.aliases !== undefined ? patch.aliases : current.aliases;
  const check = validateDeviceNameAndAliases({
    name: nextName,
    aliases: nextAliases,
    bots,
    otherDevices,
    selfDeviceId: current.deviceId,
  });
  if (!check.ok) {
    const err = new Error(check.message);
    err.code = check.error;
    throw err;
  }

  return withFileLock(filePath, async () => {
    const updated = {
      ...current,
      name: check.name,
      aliases: check.aliases,
      platform: process.platform,
      arch: process.arch,
      hostname: os.hostname(),
      updatedAt: nowFn(),
    };
    await atomicWriteJson(filePath, updated);
    return updated;
  });
}
