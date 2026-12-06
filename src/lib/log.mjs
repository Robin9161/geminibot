import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";
import { getLocalDate } from "./time.mjs";

const DEFAULT_RETENTION_DAYS = 14;
const LOG_FILE_RE = /^geminibot-(\d{4}-\d{2}-\d{2})\.log$/;
const cleanedDayByDir = new Map();

/**
 * 动态解析工作区目录（优先读取 GEMINIBOT_WORKSPACE，保障测试隔离）。
 * @returns {string}
 */
export function getWorkspaceDir() {
  return process.env.GEMINIBOT_WORKSPACE || path.join(os.homedir(), "GeminiBot-Workspace");
}

/**
 * 获取日志文件目录。
 * @param {string} [workspaceDir]
 * @returns {string}
 */
export function getLogDir(workspaceDir = getWorkspaceDir()) {
  return path.join(workspaceDir, "state", "logs");
}

/**
 * 获取当前配置/本地时区 YYYY-MM-DD 日期字符串。
 * @param {number} [tsMs]
 * @param {string} [tz]
 * @returns {string}
 */
export function getLogDate(tsMs = Date.now(), tz) {
  return getLocalDate(tsMs, tz);
}

/**
 * 获取指定时间戳对应的每日日志文件路径。
 * @param {number} [tsMs]
 * @param {string} [workspaceDir]
 * @returns {string}
 */
export function getLogFilePath(tsMs = Date.now(), workspaceDir = getWorkspaceDir()) {
  return path.join(getLogDir(workspaceDir), `geminibot-${getLogDate(tsMs)}.log`);
}

function parseDateUtcMs(dateStr) {
  const [y, m, d] = dateStr.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

/**
 * 清理指定日志目录中超过 retentionDays 天的历史日志。
 * @param {string} [logDir]
 * @param {number} [nowMs]
 * @param {number} [retentionDays]
 * @returns {string[]} 已清理的文件名列表
 */
export function cleanupOldLogs(
  logDir = getLogDir(),
  nowMs = Date.now(),
  retentionDays = DEFAULT_RETENTION_DAYS
) {
  const removed = [];
  let entries;
  try {
    entries = fsSync.readdirSync(logDir, { withFileTypes: true });
  } catch {
    return removed;
  }

  const todayUtcMs = parseDateUtcMs(getLogDate(nowMs));
  const dayMs = 86_400_000;

  for (const ent of entries) {
    if (!ent.isFile()) continue;
    const match = ent.name.match(LOG_FILE_RE);
    if (!match) continue;
    const fileUtcMs = parseDateUtcMs(match[1]);
    const ageDays = (todayUtcMs - fileUtcMs) / dayMs;
    if (ageDays > retentionDays) {
      try {
        fsSync.rmSync(path.join(logDir, ent.name), { force: true });
        removed.push(ent.name);
      } catch {
        // 清理旧日志失败不影响正常业务继续运行
      }
    }
  }
  return removed;
}

function serializeValue(val, seen = new WeakSet()) {
  if (val === null || val === undefined) return val;
  if (val instanceof Error) {
    const out = {
      name: val.name,
      message: val.message,
      ...(val.code !== undefined ? { code: val.code } : {}),
      ...(val.stack ? { stack: val.stack } : {}),
    };
    if (val.cause !== undefined) out.cause = serializeValue(val.cause, seen);
    return out;
  }
  if (typeof val !== "object") {
    if (typeof val === "bigint") return val.toString();
    return val;
  }
  if (seen.has(val)) return "[Circular]";
  seen.add(val);
  if (Array.isArray(val)) {
    return val.map((item) => serializeValue(item, seen));
  }
  const obj = {};
  for (const [k, v] of Object.entries(val)) {
    if (v !== undefined) obj[k] = serializeValue(v, seen);
  }
  return obj;
}

function appendLogRecord(level, component, msg, meta, options = {}) {
  const nowFn = typeof options.nowFn === "function" ? options.nowFn : Date.now;
  const retentionDays =
    typeof options.retentionDays === "number" ? options.retentionDays : DEFAULT_RETENTION_DAYS;
  const tsMs = nowFn();
  const dateStr = getLogDate(tsMs);
  const workspaceDir = options.workspaceDir || getWorkspaceDir();
  const logDir = getLogDir(workspaceDir);
  const logFile = getLogFilePath(tsMs, workspaceDir);

  const tsIso = new Date(tsMs).toISOString();
  const comp = component || "geminibot";

  let line;
  try {
    const record = {
      ts: tsIso,
      level,
      component: comp,
      msg: String(msg ?? ""),
    };
    if (meta !== undefined) {
      record.meta = serializeValue(meta);
    }
    line = JSON.stringify(record);
  } catch {
    line = JSON.stringify({
      ts: tsIso,
      level,
      component: comp,
      msg: typeof msg === "string" ? msg : "[Unserializable message]",
      meta: "[Unserializable]",
    });
  }

  try {
    fsSync.mkdirSync(logDir, { recursive: true });
    if (cleanedDayByDir.get(logDir) !== dateStr) {
      cleanedDayByDir.set(logDir, dateStr);
      cleanupOldLogs(logDir, tsMs, retentionDays);
    }
    fsSync.appendFileSync(logFile, `${line}\n`, "utf-8");
  } catch (err) {
    // 绝不向 stdout 输出日志；仅在落盘失败时写入 stderr
    try {
      process.stderr.write(`[geminibot-log-fallback] ${line} (write error: ${err?.message || err})\n`);
    } catch {}
  }
}

/**
 * 创建带组件名标识的结构化日志记录器（只写日志文件和必要时 stderr，绝不写 stdout）。
 * @param {string} [component]
 * @param {{ nowFn?: () => number, retentionDays?: number, workspaceDir?: string }} [options]
 */
export function createLogger(component = "geminibot", options = {}) {
  return {
    info(msg, meta) {
      appendLogRecord("info", component, msg, meta, options);
    },
    warn(msg, meta) {
      appendLogRecord("warn", component, msg, meta, options);
    },
    error(msg, meta) {
      appendLogRecord("error", component, msg, meta, options);
    },
  };
}

export const log = createLogger("geminibot");

let installedHandlers = null;

/**
 * 注册全局未捕获异常与未处理 Promise 拒绝处理器（只记录日志，不退出进程）。
 * @param {string} [component]
 * @returns {() => void} 卸载函数（主要用于测试清理）
 */
export function installProcessErrorHandlers(component = "geminibot") {
  if (installedHandlers) {
    installedHandlers.component = component;
    return installedHandlers.uninstall;
  }

  const state = { component, uninstall: () => {} };

  const onUnhandledRejection = (reason) => {
    createLogger(state.component).error("unhandledRejection", { reason });
  };

  const onUncaughtException = (err) => {
    createLogger(state.component).error("uncaughtException", { error: err });
  };

  process.on("unhandledRejection", onUnhandledRejection);
  process.on("uncaughtException", onUncaughtException);

  state.uninstall = () => {
    process.off("unhandledRejection", onUnhandledRejection);
    process.off("uncaughtException", onUncaughtException);
    if (installedHandlers === state) {
      installedHandlers = null;
    }
  };

  installedHandlers = state;
  return state.uninstall;
}
