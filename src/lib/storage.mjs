import { AsyncLocalStorage } from "node:async_hooks";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import lockfile from "proper-lockfile";
import { createLogger } from "./log.mjs";

const log = createLogger("storage");
const RETRYABLE_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const inProcessQueues = new Map();
const activeLockAls = new AsyncLocalStorage();

/**
 * 同一异步调用链内对同一文件路径重复加锁时抛出的重入异常（避免自死锁）。
 */
export class LockReentrancyError extends Error {
  constructor(message, filePath) {
    super(message);
    this.name = "LockReentrancyError";
    this.code = "ERR_LOCK_REENTRANCY";
    this.filePath = filePath;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 文件内容损坏（如 JSON 截断或语法非法）错误，携带原始路径、隔离副本路径与底层原因。
 */
export class CorruptFileError extends Error {
  constructor(message, { filePath, quarantinePath = null, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "CorruptFileError";
    this.code = "ERR_CORRUPT_FILE";
    this.filePath = filePath;
    this.quarantinePath = quarantinePath;
    this.cause = cause;
  }
}

/**
 * 针对 Windows 上常见的临时文件占用（EPERM / EBUSY / EACCES）执行指数退避重命名重试。
 */
export async function renameWithRetry(
  src,
  dest,
  { maxRetries = 8, baseDelayMs = 15, renameFn = fs.rename } = {}
) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await renameFn(src, dest);
    } catch (err) {
      if (!RETRYABLE_FS_CODES.has(err?.code) || attempt >= maxRetries) {
        throw err;
      }
      await sleep(baseDelayMs * 2 ** attempt);
    }
  }
}

/**
 * 原子写入二进制 Buffer（同目录唯一临时文件 + renameWithRetry，失败自动清理临时文件）。
 */
export async function atomicWriteBuffer(filePath, buf, opts = {}) {
  await fs.mkdir(path.dirname(filePath), {
    recursive: true,
    ...(opts.dirMode !== undefined ? { mode: opts.dirMode } : {}),
  });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  try {
    const writeOpts = opts.mode !== undefined ? { mode: opts.mode } : undefined;
    await fs.writeFile(tmpPath, buf, writeOpts);
    await renameWithRetry(tmpPath, filePath, opts);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * 原子写入 UTF-8 文本文件（同目录唯一临时文件 + renameWithRetry，失败自动清理临时文件）。
 */
export async function atomicWriteText(filePath, content, opts = {}) {
  await fs.mkdir(path.dirname(filePath), {
    recursive: true,
    ...(opts.dirMode !== undefined ? { mode: opts.dirMode } : {}),
  });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
  try {
    const writeOpts = {
      encoding: opts.encoding || "utf-8",
      ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
    };
    await fs.writeFile(tmpPath, String(content ?? ""), writeOpts);
    await renameWithRetry(tmpPath, filePath, opts);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * 原子写入 JSON 文件（默认 2 空格缩进）。
 */
export async function atomicWriteJson(filePath, data, opts = {}) {
  const jsonText = JSON.stringify(data, null, opts.spaces ?? 2);
  await atomicWriteText(filePath, jsonText, opts);
}

/**
 * 严格读取并解析 JSON：
 * - 仅当 ENOENT 时调用 fallback（若提供）；
 * - 遇到 EBUSY / EPERM / EACCES 短暂退避重试后再读取；
 * - 解析失败时复制隔离原文件至 .corrupt-<ts>-<rand4> 并抛出 CorruptFileError，绝不覆盖原文件。
 */
export async function readJsonStrict(filePath, opts = {}) {
  const {
    maxRetries = 4,
    baseDelayMs = 15,
    readFileFn = fs.readFile,
    copyFileFn = fs.copyFile,
    validate = null,
  } = opts;
  const hasFallback = Object.hasOwn(opts, "fallback") && opts.fallback !== undefined;

  let raw;
  for (let attempt = 0; ; attempt++) {
    try {
      raw = await readFileFn(filePath, "utf-8");
      break;
    } catch (err) {
      if (err?.code === "ENOENT") {
        if (hasFallback) {
          return typeof opts.fallback === "function" ? await opts.fallback() : opts.fallback;
        }
        throw err;
      }
      if (RETRYABLE_FS_CODES.has(err?.code) && attempt < maxRetries) {
        await sleep(baseDelayMs * 2 ** attempt);
        continue;
      }
      throw err;
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
    if (typeof validate === "function" && !validate(parsed)) {
      throw new Error("JSON schema validation failed");
    }
    return parsed;
  } catch (parseErr) {
    const quarantinePath = `${filePath}.corrupt-${Date.now()}-${crypto.randomUUID().slice(0, 4)}`;
    try {
      await copyFileFn(filePath, quarantinePath);
    } catch (copyErr) {
      log.warn("隔离损坏文件副本失败", { filePath, quarantinePath, error: copyErr });
    }
    throw new CorruptFileError(
      `JSON 解析失败（原文件已保留，损坏副本已隔离至 ${path.basename(quarantinePath)}）`,
      { filePath, quarantinePath, cause: parseErr }
    );
  }
}

/**
 * 进程内同路径串行队列 + proper-lockfile 跨进程文件锁。
 */
export async function withFileLock(filePath, fn, opts = {}) {
  const resolved = path.resolve(filePath);
  const queueKey = process.platform === "win32" ? resolved.toLowerCase() : resolved;
  const heldSet = activeLockAls.getStore();
  if (heldSet?.has(queueKey)) {
    throw new LockReentrancyError(`检测到同调用链重复获取文件锁（防自死锁）：${resolved}`, resolved);
  }

  const runCrossProcess = async () => {
    await fs.mkdir(path.dirname(resolved), { recursive: true });
    const release = await lockfile.lock(resolved, {
      realpath: false,
      stale: opts.stale ?? 15_000,
      retries: opts.retries ?? {
        retries: 40,
        factor: 1.25,
        minTimeout: 15,
        maxTimeout: 250,
        randomize: true,
      },
      onCompromised: (err) => {
        log.warn("跨进程文件锁租约异常/被抢占", { filePath: resolved, error: err });
        opts.onCompromised?.(err);
      },
    });
    const nextHeld = new Set(heldSet || []);
    nextHeld.add(queueKey);
    try {
      return await activeLockAls.run(nextHeld, fn);
    } finally {
      for (let attempt = 0; ; attempt++) {
        try {
          await release();
          break;
        } catch (err) {
          if (err?.code === "ERELEASED" || err?.code === "ENOTACQUIRED" || err?.code === "ENOENT") {
            break;
          }
          if (RETRYABLE_FS_CODES.has(err?.code) && attempt < 3) {
            await sleep(50 * 2 ** attempt);
            continue;
          }
          log.warn("释放跨进程文件锁失败", { filePath: resolved, error: err });
          break;
        }
      }
    }
  };

  const prev = inProcessQueues.get(queueKey) || Promise.resolve();
  const task = prev.then(runCrossProcess, runCrossProcess);
  const tail = task.catch(() => {});
  inProcessQueues.set(queueKey, tail);

  try {
    return await task;
  } finally {
    if (inProcessQueues.get(queueKey) === tail) {
      inProcessQueues.delete(queueKey);
    }
  }
}

/**
 * 列出指定文件的可用轮转备份（.bak.1 ~ .bak.N），按序号升序返回。
 */
export async function listBackups(filePath) {
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const bakRe = new RegExp(`^${escaped}\\.bak\\.(\\d+)$`);

  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const out = [];
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const m = ent.name.match(bakRe);
    if (!m) continue;
    const index = Number(m[1]);
    const fullPath = path.join(dir, ent.name);
    const st = await fs.stat(fullPath).catch(() => null);
    if (!st) continue;
    out.push({
      name: ent.name,
      path: fullPath,
      index,
      size: st.size,
      mtimeMs: st.mtimeMs,
    });
  }
  out.sort((a, b) => a.index - b.index);
  return out;
}

/**
 * 维护 .bak.1 ~ .bak.<maxBackups> 轮转备份（写入新版本前备份当前有效文件）。
 */
export async function rotateBackups(filePath, maxBackups = 3) {
  if (maxBackups <= 0 || !fsSync.existsSync(filePath)) {
    return [];
  }

  for (let i = maxBackups; i >= 2; i--) {
    const prevBak = `${filePath}.bak.${i - 1}`;
    const nextBak = `${filePath}.bak.${i}`;
    if (fsSync.existsSync(prevBak)) {
      await renameWithRetry(prevBak, nextBak);
    }
  }

  const bak1 = `${filePath}.bak.1`;
  const tmpBak = `${bak1}.${process.pid}.${crypto.randomUUID().slice(0, 6)}.tmp`;
  try {
    await fs.copyFile(filePath, tmpBak);
    await renameWithRetry(tmpBak, bak1);
  } catch (err) {
    await fs.unlink(tmpBak).catch(() => {});
    throw err;
  }
  return listBackups(filePath);
}
