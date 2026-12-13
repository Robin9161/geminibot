import crypto from "node:crypto";
import path from "node:path";
import { foldJsonlText } from "../thread-store.mjs";
import { sanitizeStoreForSync } from "./local-device-store.mjs";

const TOMBSTONE_RETENTION_MS = 30 * 86_400_000;
const TEXT_EXT_RE = /\.(?:md|markdown|txt|json|jsonl|csv|yml|yaml)$/i;
const WIN_RESERVED_NAMES_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;
const WIN_ILLEGAL_CHARS_RE = /[<>:"|?*\x00-\x1f]/;

/**
 * 统一相对路径为 POSIX + Unicode NFC（消除 Windows \ 分隔符与 macOS APFS NFD 拆音符差异）。
 */
export function normalizeSyncRelPath(relPath) {
  return String(relPath || "")
    .trim()
    .replace(/\\/g, "/")
    .split("/")
    .filter((s) => s && s !== ".")
    .map((s) => s.normalize("NFC"))
    .join("/");
}

/**
 * 检查相对路径是否包含 Windows 非法文件名字符、保留设备名或平台噪音文件。
 */
export function isWindowsUnsafeOrNoisePath(relPath) {
  const norm = normalizeSyncRelPath(relPath);
  if (!norm) return true;
  const segs = norm.split("/");
  const base = segs[segs.length - 1];
  const lowerBase = base.toLowerCase();
  if (lowerBase === ".ds_store" || lowerBase === "thumbs.db" || lowerBase === "desktop.ini") {
    return true;
  }
  for (const seg of segs) {
    if (seg === "..") return true;
    if (WIN_ILLEGAL_CHARS_RE.test(seg)) return true;
    if (/[ .]$/.test(seg)) return true;
    if (WIN_RESERVED_NAMES_RE.test(seg)) return true;
  }
  return false;
}

export function isConflictRelPath(relPath) {
  return /\.(?:sync-)?conflict-[^/]+$/i.test(normalizeSyncRelPath(relPath));
}

export function isTextSyncRelPath(relPath) {
  return TEXT_EXT_RE.test(String(relPath || ""));
}

/**
 * 对文本文件统一将 CRLF 归一化为 LF（UTF-8），防止 Win/Mac 换行符差异造成误同步。
 */
export function normalizeSyncBuffer(buf, relPath) {
  const rawBuf = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf ?? ""), "utf-8");
  if (!isTextSyncRelPath(relPath)) return rawBuf;
  const text = rawBuf.toString("utf-8").replace(/\r\n/g, "\n");
  return Buffer.from(text, "utf-8");
}

export function computeNormalizedSha1(buf, relPath) {
  const normBuf = normalizeSyncBuffer(buf, relPath);
  return crypto.createHash("sha1").update(normBuf).digest("hex");
}

export function buildConflictRelPath(relPath, deviceName = "device", nowMs = Date.now()) {
  const norm = normalizeSyncRelPath(relPath);
  const parsed = path.posix.parse(norm);
  const dt = new Date(nowMs);
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${dt.getFullYear()}${pad(dt.getMonth() + 1)}${pad(dt.getDate())}-${pad(dt.getHours())}${pad(dt.getMinutes())}${pad(dt.getSeconds())}-${crypto.randomBytes(2).toString("hex")}`;
  const safeDev =
    String(deviceName || "device")
      .trim()
      .normalize("NFC")
      .replace(/[^\w\-\u4e00-\u9fa5]+/g, "_")
      .slice(0, 18) || "device";
  const fileName = `${parsed.name}.conflict-${safeDev}-${stamp}${parsed.ext || ".md"}`;
  return parsed.dir ? `${parsed.dir}/${fileName}` : fileName;
}

/**
 * 合并双侧对同一对话线程 JSONL 的并发追加、patch 与 30 天内 delete 墓碑，
 * 产出确定性排序的无损合并文本（绝不丢任何一侧的新消息）。
 */
export function mergeThreadJsonl(localText, remoteText, { nowMs = Date.now() } = {}) {
  const left = localText ? foldJsonlText(localText, "local.jsonl", { nowMs }) : { messages: [], tombstones: [] };
  const right = remoteText ? foldJsonlText(remoteText, "remote.jsonl", { nowMs }) : { messages: [], tombstones: [] };

  const tombMap = new Map();
  for (const t of [...(left.tombstones || []), ...(right.tombstones || [])]) {
    if (!t?.id) continue;
    const delAt = Number(t.deletedAt || 0);
    if (delAt > 0 && nowMs - delAt > TOMBSTONE_RETENTION_MS) continue;
    const prev = tombMap.get(String(t.id));
    if (!prev || delAt >= Number(prev.deletedAt || 0)) {
      tombMap.set(String(t.id), {
        id: String(t.id),
        deletedAt: delAt || nowMs,
        ...(t.deviceId ? { deviceId: String(t.deviceId) } : {}),
      });
    }
  }

  const msgMap = new Map();
  const upsertMsg = (m) => {
    if (!m || typeof m !== "object" || !m.id) return;
    const id = String(m.id);
    const cur = msgMap.get(id);
    if (!cur) {
      msgMap.set(id, m);
      return;
    }
    const curUpdated = Number(cur.updatedAt || cur.ts || 0);
    const nextUpdated = Number(m.updatedAt || m.ts || 0);
    const merged =
      nextUpdated > curUpdated
        ? { ...cur, ...m }
        : nextUpdated < curUpdated
          ? { ...m, ...cur }
          : JSON.stringify(m).length >= JSON.stringify(cur).length
            ? { ...cur, ...m }
            : { ...m, ...cur };
    msgMap.set(id, merged);
  };

  for (const m of left.messages || []) upsertMsg(m);
  for (const m of right.messages || []) upsertMsg(m);

  // 过滤掉被较新 delete 墓碑删除的消息
  for (const [mid, tomb] of tombMap.entries()) {
    const cur = msgMap.get(mid);
    if (!cur) continue;
    const msgUpd = Number(cur.updatedAt || cur.ts || 0);
    if (Number(tomb.deletedAt || 0) >= msgUpd) {
      msgMap.delete(mid);
    }
  }

  const sortedMsgs = [...msgMap.values()].sort((a, b) => {
    const dt = Number(a.ts || 0) - Number(b.ts || 0);
    if (dt !== 0) return dt;
    const dDev = String(a.deviceId || "").localeCompare(String(b.deviceId || ""));
    if (dDev !== 0) return dDev;
    return String(a.id || "").localeCompare(String(b.id || ""));
  });

  const sortedTombs = [...tombMap.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const lines = [
    ...sortedMsgs.map((m) => JSON.stringify({ op: "msg", msg: m })),
    ...sortedTombs.map((t) => JSON.stringify({ op: "delete", ...t })),
  ];
  return lines.length ? `${lines.join("\n")}\n` : "";
}

function jsonEq(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function parseComparableTs(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const s = String(val || "").trim();
  if (!s) return 0;
  if (/^\d+$/.test(s)) return Number(s);
  const isoCand = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?$/.test(s)
    ? s.replace(" ", "T") + (s.length === 16 ? ":00" : "")
    : s;
  const parsed = Date.parse(isoCand);
  return Number.isFinite(parsed) ? parsed : 0;
}

function getEntityTs(item, timeField = "updatedAt") {
  if (!item || typeof item !== "object") return 0;
  return Math.max(parseComparableTs(item[timeField]), parseComparableTs(item.ts));
}

function mergeOrderedStringSet(baseList = null, localList = [], remoteList = [], { validSet = null } = {}) {
  const clean = (arr) => (Array.isArray(arr) ? arr.filter((id) => id && (!validSet || validSet.has(id))) : []);
  const lArr = clean(localList);
  const rArr = clean(remoteList);
  if (!Array.isArray(baseList)) {
    return [...new Set([...lArr, ...rArr])];
  }
  const bSet = new Set(clean(baseList));
  const lSet = new Set(lArr);
  const rSet = new Set(rArr);
  const out = [];
  const seen = new Set();
  for (const id of [...lArr, ...rArr]) {
    if (seen.has(id)) continue;
    const inB = bSet.has(id);
    const inL = lSet.has(id);
    const inR = rSet.has(id);
    // 单侧显式移出且另一侧未变化 -> 尊重移出；其余情况（任一侧新增或双侧均保留）-> 保留
    if (inB && (!inL || !inR)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * 通用对象实体数组 3-way 合并（支持 id 匹配、updatedAt 取新、软删除墓碑与基于 base 的单侧删除识别）。
 */
export function mergeEntityArray({
  baseArr = null,
  localArr = [],
  remoteArr = [],
  tombstones = [],
  keyField = "id",
  timeField = "updatedAt",
  nowMs = Date.now(),
} = {}) {
  const tombMap = new Map();
  for (const t of Array.isArray(tombstones) ? tombstones : []) {
    if (!t || !t[keyField] && !t.id) continue;
    const id = String(t[keyField] || t.id);
    const delAt = Number(t.deletedAt || t.deletedTs || 0);
    if (delAt > 0 && nowMs - delAt > TOMBSTONE_RETENTION_MS) continue;
    const prev = tombMap.get(id);
    if (!prev || delAt >= prev) tombMap.set(id, delAt || nowMs);
  }

  const baseMap = new Map();
  if (Array.isArray(baseArr)) {
    for (const item of baseArr) {
      if (item && typeof item === "object" && item[keyField]) {
        baseMap.set(String(item[keyField]), item);
      }
    }
  }
  const localMap = new Map();
  for (const item of Array.isArray(localArr) ? localArr : []) {
    if (item && typeof item === "object" && item[keyField]) {
      localMap.set(String(item[keyField]), item);
    }
  }
  const remoteMap = new Map();
  for (const item of Array.isArray(remoteArr) ? remoteArr : []) {
    if (item && typeof item === "object" && item[keyField]) {
      remoteMap.set(String(item[keyField]), item);
    }
  }

  const allIds = new Set([...localMap.keys(), ...remoteMap.keys()]);
  const out = [];

  for (const id of allIds) {
    const b = baseMap.get(id);
    const l = localMap.get(id);
    const r = remoteMap.get(id);
    const tombTs = tombMap.get(id) || 0;

    if (l && !r) {
      if (tombTs > getEntityTs(l, timeField)) continue;
      // 若 base 有、远端显式移除了，而本地未改过，则尊重远端删除
      if (b && jsonEq(b, l)) continue;
      out.push(l);
      continue;
    }
    if (!l && r) {
      if (tombTs > getEntityTs(r, timeField)) continue;
      if (b && jsonEq(b, r)) continue;
      out.push(r);
      continue;
    }
    // 两侧都在
    const lTs = getEntityTs(l, timeField);
    const rTs = getEntityTs(r, timeField);
    if (tombTs > Math.max(lTs, rTs)) continue;
    if (b) {
      if (jsonEq(b, l) && !jsonEq(b, r)) {
        out.push(r);
        continue;
      }
      if (jsonEq(b, r) && !jsonEq(b, l)) {
        out.push(l);
        continue;
      }
    }
    if (rTs > lTs) out.push(r);
    else if (lTs > rTs) out.push(l);
    else if (b) out.push(mergeThreeWayPlainObject(b, l, r, "remote"));
    else out.push({ ...l, ...r });
  }
  return out;
}

function mergeThreeWayPlainObject(baseObj = {}, localObj = {}, remoteObj = {}, prefer = "remote") {
  const b = baseObj && typeof baseObj === "object" ? baseObj : {};
  const l = localObj && typeof localObj === "object" ? localObj : {};
  const r = remoteObj && typeof remoteObj === "object" ? remoteObj : {};
  const keys = new Set([...Object.keys(b), ...Object.keys(l), ...Object.keys(r)]);
  const out = {};
  for (const k of keys) {
    const hasB = Object.hasOwn(b, k);
    const hasL = Object.hasOwn(l, k);
    const hasR = Object.hasOwn(r, k);
    if (!hasL && hasR) {
      if (hasB && jsonEq(b[k], r[k])) continue;
      out[k] = structuredClone(r[k]);
      continue;
    }
    if (hasL && !hasR) {
      if (hasB && jsonEq(b[k], l[k])) continue;
      out[k] = structuredClone(l[k]);
      continue;
    }
    if (!hasL && !hasR) continue;
    if (hasB) {
      if (jsonEq(b[k], l[k]) && !jsonEq(b[k], r[k])) {
        out[k] = structuredClone(r[k]);
        continue;
      }
      if (jsonEq(b[k], r[k]) && !jsonEq(b[k], l[k])) {
        out[k] = structuredClone(l[k]);
        continue;
      }
    }
    out[k] = structuredClone(prefer === "local" ? l[k] : r[k]);
  }
  return out;
}

function mergeDeletedEntitiesMap(localDel = {}, remoteDel = {}, nowMs = Date.now()) {
  const out = { bots: [], groups: [], sections: [] };
  for (const kind of ["bots", "groups", "sections"]) {
    const map = new Map();
    for (const item of [...(localDel?.[kind] || []), ...(remoteDel?.[kind] || [])]) {
      if (!item?.id) continue;
      const delAt = Number(item.deletedAt || 0);
      if (delAt > 0 && nowMs - delAt > TOMBSTONE_RETENTION_MS) continue;
      const prev = map.get(item.id);
      if (!prev || delAt >= prev.deletedAt) {
        map.set(String(item.id), { id: String(item.id), deletedAt: delAt || nowMs });
      }
    }
    out[kind] = [...map.values()];
  }
  return out;
}

/**
 * 对共享 store.json 执行对象与字段级 3-way 无损合并（始终保留或剥离本机独有字段外延由调用方叠加）。
 */
export function mergeStoreJson(baseRaw, localRaw, remoteRaw, { nowMs = Date.now() } = {}) {
  const b = baseRaw ? sanitizeStoreForSync(baseRaw, { stripMachineOnly: true }) : null;
  const l = sanitizeStoreForSync(localRaw || {}, { stripMachineOnly: true });
  const r = sanitizeStoreForSync(remoteRaw || {}, { stripMachineOnly: true });

  const mergedDeleted = mergeDeletedEntitiesMap(l.deletedEntities, r.deletedEntities, nowMs);

  const mergedBots = mergeEntityArray({
    baseArr: b?.bots || null,
    localArr: l.bots || [],
    remoteArr: r.bots || [],
    tombstones: mergedDeleted.bots,
    nowMs,
  });
  const mergedGroups = mergeEntityArray({
    baseArr: b?.groups || null,
    localArr: l.groups || [],
    remoteArr: r.groups || [],
    tombstones: mergedDeleted.groups,
    nowMs,
  });
  const mergedSections = mergeEntityArray({
    baseArr: b?.sections || null,
    localArr: l.sections || [],
    remoteArr: r.sections || [],
    tombstones: mergedDeleted.sections,
    nowMs,
  });

  // 合并 section.botIds：基于 base.botIds 做 3-way 集合合并，保留双端各自新绑定的角色并清理孤儿引用
  const validBotIds = new Set(mergedBots.map((x) => x.id));
  const baseSecMap = new Map((b?.sections || []).map((s) => [s?.id, s]));
  const localSecMap = new Map((l.sections || []).map((s) => [s?.id, s]));
  const remoteSecMap = new Map((r.sections || []).map((s) => [s?.id, s]));
  for (const sec of mergedSections) {
    const bSec = baseSecMap.get(sec.id);
    const lSec = localSecMap.get(sec.id);
    const rSec = remoteSecMap.get(sec.id);
    if (lSec && rSec) {
      sec.botIds = mergeOrderedStringSet(
        bSec ? bSec.botIds || [] : null,
        lSec.botIds || [],
        rSec.botIds || [],
        { validSet: validBotIds }
      );
    } else {
      sec.botIds = [...new Set((sec.botIds || []).filter((id) => validBotIds.has(id)))];
    }
  }

  const lStudioTs = Math.max(0, ...((l.bots || []).map((x) => Number(x.updatedAt || 0))));
  const rStudioTs = Math.max(0, ...((r.bots || []).map((x) => Number(x.updatedAt || 0))));
  const prefer = lStudioTs > rStudioTs ? "local" : "remote";

  const bSt = b?.studio || {};
  const lSt = l.studio || {};
  const rSt = r.studio || {};

  const mergedStudio = mergeThreeWayPlainObject(bSt, lSt, rSt, prefer);
  mergedStudio.clusterId = rSt.clusterId || lSt.clusterId || bSt.clusterId;
  mergedStudio.userProfile = mergeThreeWayPlainObject(bSt.userProfile, lSt.userProfile, rSt.userProfile, prefer);
  mergedStudio.modules = mergeThreeWayPlainObject(bSt.modules, lSt.modules, rSt.modules, prefer);
  mergedStudio.todayCards = mergeThreeWayPlainObject(bSt.todayCards, lSt.todayCards, rSt.todayCards, prefer);
  mergedStudio.feishu = mergeThreeWayPlainObject(bSt.feishu, lSt.feishu, rSt.feishu, prefer);
  mergedStudio.modelRouting = mergeThreeWayPlainObject(bSt.modelRouting, lSt.modelRouting, rSt.modelRouting, prefer);

  if (Array.isArray(lSt.feishu?.ownerOpenIds) || Array.isArray(rSt.feishu?.ownerOpenIds)) {
    const bOwners = bSt.feishu?.ownerOpenIds || [];
    const lOwners = lSt.feishu?.ownerOpenIds || [];
    const rOwners = rSt.feishu?.ownerOpenIds || [];
    if (b && jsonEq(bOwners, lOwners) && !jsonEq(bOwners, rOwners)) {
      mergedStudio.feishu.ownerOpenIds = [...rOwners];
    } else if (b && jsonEq(bOwners, rOwners) && !jsonEq(bOwners, lOwners)) {
      mergedStudio.feishu.ownerOpenIds = [...lOwners];
    } else {
      mergedStudio.feishu.ownerOpenIds = [...new Set([...lOwners, ...rOwners])];
    }
  }

  return {
    version: 6,
    storageMode: "v6_jsonl",
    studio: mergedStudio,
    bots: mergedBots,
    groups: mergedGroups,
    sections: mergedSections,
    deletedEntities: mergedDeleted,
  };
}

function mergePersonaAtlasJson(baseObj, localObj, remoteObj, nowMs = Date.now()) {
  const b = baseObj && typeof baseObj === "object" ? baseObj : null;
  const l = localObj && typeof localObj === "object" ? localObj : {};
  const r = remoteObj && typeof remoteObj === "object" ? remoteObj : {};

  // 使用 3-way 合并 deletedItems：若某侧执行了 restore_deleted（从 deletedItems 移除），且另一侧未生成更新的 deletedTs，则不复活墓碑
  const mergedDeletedItems = mergeEntityArray({
    baseArr: b?.deletedItems || null,
    localArr: l.deletedItems || [],
    remoteArr: r.deletedItems || [],
    keyField: "id",
    timeField: "deletedTs",
    nowMs,
  }).filter((item) => {
    const delTs = Number(item?.deletedTs || 0);
    return !delTs || nowMs - delTs <= TOMBSTONE_RETENTION_MS;
  });

  const tombstones = mergedDeletedItems.map((d) => ({
    id: d.id,
    deletedAt: Number(d.deletedTs || 0),
  }));

  const sections = {};
  for (const sec of ["traits", "values", "taste", "evolution", "patterns"]) {
    sections[sec] = mergeEntityArray({
      baseArr: b?.sections?.[sec] || null,
      localArr: l?.sections?.[sec] || [],
      remoteArr: r?.sections?.[sec] || [],
      tombstones,
      nowMs,
    });
  }

  const lDate = String(l.updatedAt || "");
  const rDate = String(r.updatedAt || "");
  const preferRemote = rDate >= lDate;
  const primary = preferRemote ? r : l;
  const secondary = preferRemote ? l : r;

  return {
    version: Number(primary.version || secondary.version || 1),
    updatedAt: rDate > lDate ? rDate : lDate,
    headline: primary.headline || secondary.headline || "",
    onboardingPending:
      typeof l.onboardingPending === "boolean" && typeof r.onboardingPending === "boolean"
        ? l.onboardingPending && r.onboardingPending
        : Boolean(primary.onboardingPending ?? secondary.onboardingPending),
    sections,
    deletedItems: mergedDeletedItems,
    pendingProposal: primary.pendingProposal ?? secondary.pendingProposal ?? null,
    ...(primary.lastAutoProposeDate || secondary.lastAutoProposeDate
      ? { lastAutoProposeDate: primary.lastAutoProposeDate || secondary.lastAutoProposeDate }
      : {}),
  };
}

/**
 * 按相对路径识别结构化 JSON 类型并执行无损合并；不可直接结构合并的文件返回 { mergeable: false }。
 */
export function mergeStructuredJsonByPath(relPath, localObj, remoteObj, { baseObj = null, nowMs = Date.now() } = {}) {
  const norm = normalizeSyncRelPath(relPath);
  if (norm === "state/store.json") {
    return {
      mergeable: true,
      merged: mergeStoreJson(baseObj, localObj, remoteObj, { nowMs }),
    };
  }
  if (norm === "state/persona-atlas.json") {
    return {
      mergeable: true,
      merged: mergePersonaAtlasJson(baseObj, localObj, remoteObj, nowMs),
    };
  }
  if (norm === "state/topics.json") {
    const unwrap = (o) => (Array.isArray(o) ? o : Array.isArray(o?.items) ? o.items : []);
    const items = mergeEntityArray({
      baseArr: baseObj ? unwrap(baseObj) : null,
      localArr: unwrap(localObj),
      remoteArr: unwrap(remoteObj),
      nowMs,
    });
    return { mergeable: true, merged: { schema: "geminibot.topics", version: 2, items } };
  }
  if (norm === "state/artifacts.json") {
    const unwrap = (o) => (Array.isArray(o) ? o : Array.isArray(o?.items) ? o.items : []);
    const items = mergeEntityArray({
      baseArr: baseObj ? unwrap(baseObj) : null,
      localArr: unwrap(localObj),
      remoteArr: unwrap(remoteObj),
      nowMs,
    });
    return { mergeable: true, merged: { schema: "geminibot.artifacts", version: 2, items } };
  }
  if (/^state\/timeline\/\d{4}-\d{2}\.json$/.test(norm) || norm === "state/timeline.json") {
    const unwrap = (o) => (Array.isArray(o) ? o : Array.isArray(o?.items) ? o.items : []);
    const items = mergeEntityArray({
      baseArr: baseObj ? unwrap(baseObj) : null,
      localArr: unwrap(localObj),
      remoteArr: unwrap(remoteObj),
      nowMs,
    });
    items.sort((a, b) =>
      (String(b.date || "") + String(b.time || "")).localeCompare(String(a.date || "") + String(a.time || ""))
    );
    if (norm === "state/timeline.json") {
      return { mergeable: true, merged: items };
    }
    const ym = norm.match(/(\d{4}-\d{2})/)?.[1] || "";
    return { mergeable: true, merged: { schema: "geminibot.timeline", version: 2, yearMonth: ym, items } };
  }
  if (/^state\/canvas\/versions\/([^/]+)\.json$/.test(norm)) {
    const unwrap = (o) => (Array.isArray(o) ? o : Array.isArray(o?.versions) ? o.versions : []);
    const merged = mergeEntityArray({
      baseArr: baseObj ? unwrap(baseObj) : null,
      localArr: unwrap(localObj),
      remoteArr: unwrap(remoteObj),
      keyField: "id",
      timeField: "ts",
      nowMs,
    });
    merged.sort((a, b) => Number(b.ts || 0) - Number(a.ts || 0));
    const docId =
      String(remoteObj?.docId || localObj?.docId || baseObj?.docId || norm.match(/^state\/canvas\/versions\/([^/]+)\.json$/)?.[1] || "");
    return {
      mergeable: true,
      merged: {
        schema: "geminibot.canvas.versions",
        version: 2,
        docId,
        versions: merged.slice(0, 25),
      },
    };
  }
  if (/^state\/canvas\/[^/]+\.json$/.test(norm)) {
    const lTs = getEntityTs(localObj, "updatedAt");
    const rTs = getEntityTs(remoteObj, "updatedAt");
    if (lTs !== rTs) {
      return { mergeable: true, merged: lTs > rTs ? localObj : remoteObj };
    }
    const lStr = String(localObj?.updatedAt || "");
    const rStr = String(remoteObj?.updatedAt || "");
    return { mergeable: true, merged: lStr > rStr ? localObj : remoteObj };
  }
  return { mergeable: false, merged: null };
}
