import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { safeCanvasDocId } from "../../canvas-store.mjs";
import { getBeijingNow, getWorkspaceDir } from "../../drawer-store.mjs";
import { createLogger } from "../log.mjs";
import { dehydrateMessage } from "../preview-store.mjs";
import { atomicWriteJson, atomicWriteText, readJsonStrict, withFileLock } from "../storage.mjs";

const log = createLogger("migration-v5-to-v6");

export const V5_SEED_TEXTS = {
  "tr-1": {
    title: "沟通喜欢直接务实，看重真实依据",
    detail: "喜欢先把事实和核心问题理清楚，少空话和套话，希望建议直接能落地。",
  },
  "tr-2": {
    title: "记东西时保留口语原话，分清事实和想法",
    detail: "注重区分「实际发生的事」「个人猜测」和「下一步计划」，保留原本的说话习惯。",
  },
  "val-1": {
    title: "先做出能用的小版本，再边用边改",
    detail: "习惯先把核心流程跑通、看实际结果后再慢慢调整细节，不一开始就追求大而全。",
  },
  "tas-1": {
    title: "写东西喜欢结构清楚、有真实案例支撑",
    detail: "写稿和分析讲究有真实样本或生活观察，不喜欢虚浮的口号和套话。",
  },
  "evo-1": {
    title: "开始用分工协作代替单窗聊天",
    detail: "把「随手记 → 拆选题 → 写文稿 → 复盘归档」串成一个日常工作流。",
  },
};

function formatBackupStamp(nowMs = Date.now()) {
  const { date, hhmm } = getBeijingNow(nowMs);
  const sec = String(new Date(nowMs + 8 * 3600 * 1000).getUTCSeconds()).padStart(2, "0");
  return `${date.replace(/-/g, "")}-${hhmm.replace(":", "")}${sec}`;
}

function shouldExcludeFromBackup(name) {
  if (!name) return true;
  if (name.startsWith(".backup-v5-")) return true;
  if (name === "logs" || name === "inbox") return true;
  if (name.endsWith(".lock")) return true;
  return false;
}

async function copyStateBackup(stateDir, backupDir) {
  await fs.mkdir(backupDir, { recursive: true });
  const copyRecursive = async (srcDir, destDir) => {
    const ents = await fs.readdir(srcDir, { withFileTypes: true }).catch(() => []);
    for (const ent of ents) {
      if (shouldExcludeFromBackup(ent.name)) continue;
      const srcPath = path.join(srcDir, ent.name);
      const destPath = path.join(destDir, ent.name);
      if (ent.isDirectory()) {
        await fs.mkdir(destPath, { recursive: true });
        await copyRecursive(srcPath, destPath);
      } else if (ent.isFile()) {
        await fs.mkdir(path.dirname(destPath), { recursive: true });
        await fs.copyFile(srcPath, destPath);
      }
    }
  };
  await copyRecursive(stateDir, backupDir);
}

async function migrateThreadsToJsonl(stateDir, workspaceDir, legacyThreads = null) {
  const threadsDir = path.join(stateDir, "threads");
  await fs.mkdir(threadsDir, { recursive: true });
  const files = await fs.readdir(threadsDir, { withFileTypes: true }).catch(() => []);
  let convertedCount = 0;

  for (const ent of files) {
    if (!ent.isFile() || !ent.name.endsWith(".json")) continue;
    if (ent.name.includes(".corrupt-") || ent.name.endsWith(".tmp")) continue;
    const tid = ent.name.slice(0, -5);
    const jsonPath = path.join(threadsDir, ent.name);
    const jsonlPath = path.join(threadsDir, `${tid}.jsonl`);

    if (fsSync.existsSync(jsonlPath)) continue;
    const parsed = await readJsonStrict(jsonPath, { fallback: () => [] });
    const list = Array.isArray(parsed) ? parsed : [];
    await withFileLock(jsonlPath, async () => {
      if (fsSync.existsSync(jsonlPath)) return;
      const lines = [];
      for (let idx = 0; idx < list.length; idx++) {
        const raw = list[idx];
        if (!raw || typeof raw !== "object") continue;
        const withId = raw.id ? raw : { ...raw, id: `m-${idx}-${crypto.randomUUID().slice(0, 5)}` };
        const dehydrated = await dehydrateMessage(withId, workspaceDir);
        lines.push(JSON.stringify({ op: "msg", msg: dehydrated }));
      }
      await atomicWriteText(jsonlPath, lines.length ? `${lines.join("\n")}\n` : "");
      convertedCount++;
    });
  }

  if (legacyThreads && typeof legacyThreads === "object") {
    for (const [tid, msgs] of Object.entries(legacyThreads)) {
      if (!Array.isArray(msgs)) continue;
      const safeId = String(tid || "").replace(/[^a-zA-Z0-9._-]/g, "_");
      if (!safeId || safeId === "." || safeId === "..") continue;
      const jsonlPath = path.join(threadsDir, `${safeId}.jsonl`);
      if (fsSync.existsSync(jsonlPath)) continue;
      await withFileLock(jsonlPath, async () => {
        if (fsSync.existsSync(jsonlPath)) return;
        const lines = [];
        for (let idx = 0; idx < msgs.length; idx++) {
          const raw = msgs[idx];
          if (!raw || typeof raw !== "object") continue;
          const withId = raw.id ? raw : { ...raw, id: `m-${idx}-${crypto.randomUUID().slice(0, 5)}` };
          const dehydrated = await dehydrateMessage(withId, workspaceDir);
          lines.push(JSON.stringify({ op: "msg", msg: dehydrated }));
        }
        await atomicWriteText(jsonlPath, lines.length ? `${lines.join("\n")}\n` : "");
        convertedCount++;
      });
    }
  }
  return convertedCount;
}

async function migrateWrappedList(filePath, schemaName) {
  if (!fsSync.existsSync(filePath)) return false;
  return withFileLock(filePath, async () => {
    const raw = await readJsonStrict(filePath, {
      fallback: () => null,
      validate: (v) => Array.isArray(v) || (Boolean(v) && typeof v === "object" && Array.isArray(v.items)),
    });
    if (!raw || (!Array.isArray(raw) && raw.version === 2 && raw.schema === schemaName)) {
      return false;
    }
    const items = Array.isArray(raw) ? raw : raw.items;
    await atomicWriteJson(filePath, {
      schema: schemaName,
      version: 2,
      items: Array.isArray(items) ? items : [],
    });
    return true;
  });
}

async function migrateTimelineToMonthly(stateDir) {
  const legacyPath = path.join(stateDir, "timeline.json");
  if (!fsSync.existsSync(legacyPath)) return 0;

  const st = await fs.stat(legacyPath).catch(() => null);
  const raw = await readJsonStrict(legacyPath, {
    fallback: () => [],
    validate: (v) => Array.isArray(v) || (Boolean(v) && typeof v === "object" && Array.isArray(v.items)),
  });
  const items = Array.isArray(raw) ? raw : raw.items;
  const byMonth = new Map();
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const s = String(item.date || "").trim();
    const ym = /^\d{4}-\d{2}/.test(s) ? s.slice(0, 7) : getBeijingNow().yearMonth;
    if (!byMonth.has(ym)) byMonth.set(ym, []);
    byMonth.get(ym).push(item);
  }

  const tlDir = path.join(stateDir, "timeline");
  await fs.mkdir(tlDir, { recursive: true });
  let monthsWritten = 0;

  for (const [ym, ymItems] of byMonth.entries()) {
    const monthPath = path.join(tlDir, `${ym}.json`);
    await withFileLock(monthPath, async () => {
      let existing = [];
      if (fsSync.existsSync(monthPath)) {
        const curRaw = await readJsonStrict(monthPath, {
          fallback: () => ({ items: [] }),
          validate: (v) => Array.isArray(v) || (Boolean(v) && typeof v === "object" && Array.isArray(v.items)),
        });
        existing = Array.isArray(curRaw) ? curRaw : curRaw.items;
      }
      const byId = new Map();
      for (const it of existing) {
        if (it?.id) byId.set(it.id, it);
      }
      const merged = [...existing];
      for (const it of ymItems) {
        if (it?.id && byId.has(it.id)) continue;
        if (it?.id) byId.set(it.id, it);
        merged.push(it);
      }
      merged.sort((a, b) => (String(b.date || "") + String(b.time || "")).localeCompare(String(a.date || "") + String(a.time || "")));
      await atomicWriteJson(monthPath, {
        schema: "geminibot.timeline",
        version: 2,
        yearMonth: ym,
        items: merged,
      });
      monthsWritten++;
    });
  }

  if (st) {
    await atomicWriteJson(path.join(tlDir, ".migrated.json"), {
      migratedAt: Date.now(),
      sourceMtimeMs: st.mtimeMs,
      sourceSize: st.size,
    });
  }
  return monthsWritten;
}

async function migrateCanvasDocs(stateDir) {
  const legacyPath = path.join(stateDir, "canvas-docs.json");
  if (!fsSync.existsSync(legacyPath)) return 0;

  const st = await fs.stat(legacyPath).catch(() => null);
  const raw = await readJsonStrict(legacyPath, {
    fallback: () => [],
    validate: (v) => Array.isArray(v) || (Boolean(v) && typeof v === "object" && Array.isArray(v.items)),
  });
  const docs = Array.isArray(raw) ? raw : raw.items;
  const canvasDir = path.join(stateDir, "canvas");
  const verDir = path.join(canvasDir, "versions");
  await fs.mkdir(verDir, { recursive: true });

  let count = 0;
  for (const doc of docs) {
    if (!doc || typeof doc !== "object") continue;
    const rawId = doc.id || `cvs-${Date.now()}-${crypto.randomUUID().slice(0, 5)}`;
    const safeId = safeCanvasDocId(rawId);
    const docPath = path.join(canvasDir, `${safeId}.json`);
    const verPath = path.join(verDir, `${safeId}.json`);

    await withFileLock(docPath, async () => {
      if (!fsSync.existsSync(docPath)) {
        const docOnly = { ...doc, id: safeId };
        delete docOnly.versions;
        await atomicWriteJson(docPath, {
          schema: "geminibot.canvas.doc",
          version: 2,
          ...docOnly,
        });
        count++;
      }
      if (!fsSync.existsSync(verPath)) {
        const versions = Array.isArray(doc.versions) ? doc.versions.slice(0, 25) : [];
        await atomicWriteJson(verPath, {
          schema: "geminibot.canvas.versions",
          version: 2,
          docId: safeId,
          versions,
        });
      }
    });
  }

  if (st) {
    await atomicWriteJson(path.join(canvasDir, ".migrated.json"), {
      migratedAt: Date.now(),
      sourceMtimeMs: st.mtimeMs,
      sourceSize: st.size,
    });
  }
  return count;
}

async function migratePersonaAtlasSeeds(stateDir) {
  const atlasPath = path.join(stateDir, "persona-atlas.json");
  if (!fsSync.existsSync(atlasPath)) return 0;

  return withFileLock(atlasPath, async () => {
    const atlas = await readJsonStrict(atlasPath, {
      fallback: () => null,
      validate: (v) => Boolean(v && typeof v === "object" && !Array.isArray(v) && v.sections),
    });
    if (!atlas?.sections) return 0;

    let updated = 0;
    for (const secKey of ["traits", "values", "taste", "evolution"]) {
      const list = atlas.sections[secKey];
      if (!Array.isArray(list)) continue;
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const preset = V5_SEED_TEXTS[item.id];
        if (!preset) continue;
        if (item.status === "corrected") continue;
        if (item.title === preset.title && item.detail === preset.detail && item.status !== "suggested") {
          item.status = "suggested";
          updated++;
        }
      }
    }

    if (updated > 0) {
      await atomicWriteJson(atlasPath, atlas);
    }
    return updated;
  });
}

/**
 * 判断 store 对象是否为需要迁移到 v6 的旧格式。
 */
export function needsV5ToV6Migration(storeObj) {
  if (!storeObj || typeof storeObj !== "object") return false;
  return Number(storeObj.version || 0) < 6 || storeObj.storageMode !== "v6_jsonl";
}

/**
 * 执行幂等的 v5 → v6 无损迁移：
 * 1) 加法备份 state/ 到 state/.backup-v5-<YYYYMMDD-HHmmss>/；
 * 2) threads/*.json -> threads/*.jsonl（含 base64 预览剥离）；
 * 3) topics.json / artifacts.json 封装 v2；
 * 4) timeline.json 按月拆分 state/timeline/YYYY-MM.json；
 * 5) canvas-docs.json 拆分为每篇独立文件 + 版本文件（≤25）；
 * 6) persona-atlas.json 未修改预置种子改为 status: "suggested"；
 * 7) store.json 升级为 version: 6, storageMode: "v6_jsonl"。
 */
export async function migrateV5ToV6({ workspaceDir = getWorkspaceDir(), storeData = null, nowMs = Date.now() } = {}) {
  const stateDir = path.join(workspaceDir, "state");
  const storePath = path.join(stateDir, "store.json");

  let currentStore = storeData;
  if (!currentStore) {
    if (!fsSync.existsSync(storePath)) {
      return { migrated: false, reason: "NO_STORE" };
    }
    currentStore = await readJsonStrict(storePath);
  }

  if (!needsV5ToV6Migration(currentStore)) {
    return { migrated: false, reason: "ALREADY_V6", store: currentStore };
  }

  const backupDir = path.join(stateDir, `.backup-v5-${formatBackupStamp(nowMs)}-${crypto.randomUUID().slice(0, 4)}`);
  await copyStateBackup(stateDir, backupDir);

  const legacyThreads = currentStore.threads && typeof currentStore.threads === "object" ? currentStore.threads : null;
  const threadsMigrated = await migrateThreadsToJsonl(stateDir, workspaceDir, legacyThreads);
  const topicsMigrated = await migrateWrappedList(path.join(stateDir, "topics.json"), "geminibot.topics");
  const artifactsMigrated = await migrateWrappedList(path.join(stateDir, "artifacts.json"), "geminibot.artifacts");
  const timelineMonths = await migrateTimelineToMonthly(stateDir);
  const canvasDocs = await migrateCanvasDocs(stateDir);
  const personaSeedsUpdated = await migratePersonaAtlasSeeds(stateDir);

  const upgradedStore = {
    ...currentStore,
    version: 6,
    storageMode: "v6_jsonl",
    sections: Array.isArray(currentStore.sections)
      ? currentStore.sections.map((s) => (s && typeof s === "object" ? { ...s, botIds: Array.isArray(s.botIds) ? s.botIds : [] } : s))
      : [],
  };
  delete upgradedStore.threads;

  await withFileLock(storePath, async () => {
    await atomicWriteJson(storePath, upgradedStore);
  });

  log.info("已完成 v5 -> v6 无损迁移", {
    backupDir,
    threadsMigrated,
    topicsMigrated,
    artifactsMigrated,
    timelineMonths,
    canvasDocs,
    personaSeedsUpdated,
  });

  return {
    migrated: true,
    backupDir,
    threadsMigrated,
    topicsMigrated,
    artifactsMigrated,
    timelineMonths,
    canvasDocs,
    personaSeedsUpdated,
    store: upgradedStore,
  };
}
