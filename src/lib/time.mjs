const formatterCache = new Map();
const validTzCache = new Map();
let cachedSystemTimezone = null;

function getDateTimeFormatter(timeZone) {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    if (formatterCache.size > 64) formatterCache.clear();
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

/**
 * 校验字符串是否为合法 IANA 时区名称（带内存缓存，避免高频重复实例化 Intl.DateTimeFormat）。
 * @param {unknown} tz
 * @returns {boolean}
 */
export function isValidTimezone(tz) {
  if (typeof tz !== "string") return false;
  const trimmed = tz.trim();
  if (!trimmed) return false;
  const cached = validTzCache.get(trimmed);
  if (cached !== undefined) return cached;
  let valid = false;
  try {
    getDateTimeFormatter(trimmed);
    valid = true;
  } catch {
    valid = false;
  }
  if (validTzCache.size > 128) validTzCache.clear();
  validTzCache.set(trimmed, valid);
  return valid;
}

/**
 * 获取当前宿主系统默认时区（异常或缺失时回退 Asia/Shanghai）。
 * @returns {string}
 */
export function getSystemTimezone() {
  if (cachedSystemTimezone) return cachedSystemTimezone;
  try {
    const sys = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (sys && isValidTimezone(sys)) {
      cachedSystemTimezone = sys;
      return sys;
    }
  } catch {}
  cachedSystemTimezone = "Asia/Shanghai";
  return cachedSystemTimezone;
}

let configuredTimezone = null;

/**
 * 获取当前生效的时区（已配置合法 IANA 时区优先，否则取系统默认时区）。
 * @returns {string}
 */
export function getConfiguredTimezone() {
  if (configuredTimezone) {
    return configuredTimezone;
  }
  return getSystemTimezone();
}

/**
 * 设置全局默认时区；非法或空值时安全回退为系统默认时区（或 Asia/Shanghai）。
 * @param {unknown} tz
 * @returns {string} 生效的时区名
 */
export function setConfiguredTimezone(tz) {
  if (typeof tz === "string" && isValidTimezone(tz)) {
    configuredTimezone = tz.trim();
  } else {
    configuredTimezone = null;
  }
  return getConfiguredTimezone();
}

/**
 * 规范化 Intl.DateTimeFormat("en-CA") 返回的 parts（处理 hour === "24" 边界为 "00"）。
 * @param {Array<{ type: string, value: string }>} parts
 * @param {string} [timeZone]
 */
export function normalizeLocalParts(parts, timeZone = getConfiguredTimezone()) {
  const map = {};
  for (const p of parts || []) {
    if (p && p.type && p.type !== "literal") {
      map[p.type] = p.value;
    }
  }
  const year = String(map.year || "1970").padStart(4, "0");
  const month = String(map.month || "01").padStart(2, "0");
  const day = String(map.day || "01").padStart(2, "0");
  let hour = String(map.hour || "00").padStart(2, "0");
  if (hour === "24") hour = "00";
  const minute = String(map.minute || "00").padStart(2, "0");
  const second = String(map.second || "00").padStart(2, "0");

  return {
    date: `${year}-${month}-${day}`,
    hhmm: `${hour}:${minute}`,
    yearMonth: `${year}-${month}`,
    year,
    month,
    day,
    hour,
    minute,
    second,
    timezone: timeZone,
  };
}

/**
 * 获取指定时间戳在目标时区下的日期、时分与年月信息。
 * @param {number} [tsMs]
 * @param {string} [tz]
 */
export function getLocalNow(tsMs = Date.now(), tz) {
  const numericTs = Number(tsMs);
  const resolvedTs = Number.isFinite(numericTs) ? numericTs : Date.now();
  const timeZone = isValidTimezone(tz) ? tz.trim() : getConfiguredTimezone();
  const fmt = getDateTimeFormatter(timeZone);
  return normalizeLocalParts(fmt.formatToParts(resolvedTs), timeZone);
}

/**
 * 获取 YYYY-MM-DD 日期字符串。
 * @param {number} [tsMs]
 * @param {string} [tz]
 * @returns {string}
 */
export function getLocalDate(tsMs = Date.now(), tz) {
  return getLocalNow(tsMs, tz).date;
}

/**
 * 获取指定时间戳在目标时区下的星期数字（0 = 周日 .. 6 = 周六）。
 * @param {number} [tsMs]
 * @param {string} [tz]
 * @returns {number}
 */
export function getLocalDayOfWeek(tsMs = Date.now(), tz) {
  const dateStr = getLocalDate(tsMs, tz);
  return new Date(`${dateStr}T12:00:00Z`).getUTCDay();
}

/**
 * 根据 YYYY-MM-DD 日期字符串返回中文星期（"周日" .. "周六"）。
 * @param {string} dateStr
 * @returns {string}
 */
export function getLocalWeekday(dateStr) {
  const s = String(dateStr || "").trim();
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : getLocalDate();
  const d = new Date(`${valid}T12:00:00Z`);
  const day = Number.isNaN(d.getTime()) ? getLocalDayOfWeek() : d.getUTCDay();
  return "周" + ["日", "一", "二", "三", "四", "五", "六"][day];
}

/**
 * 严格校验 YYYY-MM-DD 是否为真实公历日期（拒绝 2026-02-30、2026-13-01 等非法日期）。
 * @param {unknown} dateStr
 * @returns {boolean}
 */
export function isStrictCalendarDate(dateStr) {
  const s = String(dateStr ?? "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * 基于 UTC 日历对 YYYY-MM-DD 执行精确天数偏移（跨月、跨年、闰年安全）。
 * @param {string} dateStr
 * @param {number} deltaDays
 * @returns {string}
 */
export function addCalendarDays(dateStr, deltaDays = 0) {
  const clean = String(dateStr ?? "").trim().replace(/\//g, "-");
  const base = isStrictCalendarDate(clean) ? clean : getLocalDate();
  const [y, m, d] = base.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + Number(deltaDays || 0)));
  return dt.toISOString().slice(0, 10);
}
