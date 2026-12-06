import fs from "node:fs/promises";
import path from "node:path";
import { upsertKbEntriesReadOnly } from "./index-db.mjs";
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_IMPORT_FILES,
  isSystemDangerousRoot,
  isWithinRealRoot,
  normalizePathCmp,
  validateSafeKbRoot,
} from "./kb-security.mjs";

export { DEFAULT_MAX_FILE_BYTES, DEFAULT_MAX_IMPORT_FILES, isSystemDangerousRoot, normalizePathCmp };

/**
 * 只读扫描本地 Markdown / Obsidian 目录并安全索引：
 * - 严格拒绝不存在、非目录、符号链接根及系统危险根目录；
 * - 跳过 .obsidian / .git / node_modules / 隐藏点目录及任何符号链接/越界 Junction；
 * - 绝不修改源目录内任何文件或元数据（仅读取并登记 kbDirs + 索引进 index-db）。
 */
export async function importMarkdownFolderReadOnly({
  sourceDir,
  botId = null,
  store = null,
  workspaceDir = null,
  maxFiles = DEFAULT_MAX_IMPORT_FILES,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  maxDepth = 6,
  platform = process.platform,
} = {}) {
  const rootCheck = await validateSafeKbRoot(sourceDir, { platform });
  if (!rootCheck.ok) {
    return rootCheck;
  }
  const { realRoot, rootHash } = rootCheck;

  let explicitTargetBot = null;
  const explicitBotId = typeof botId === "string" ? botId.trim() : "";
  if (explicitBotId) {
    explicitTargetBot = Array.isArray(store?.bots) ? store.bots.find((b) => b.id === explicitBotId) || null : null;
    if (!explicitTargetBot) {
      return {
        ok: false,
        error: "BOT_NOT_FOUND",
        message: `未找到指定角色：${explicitBotId}`,
      };
    }
  }

  const limitFiles = Math.max(1, Math.min(1000, Number(maxFiles) || DEFAULT_MAX_IMPORT_FILES));
  const limitBytes = Math.max(1024, Number(maxFileBytes) || DEFAULT_MAX_FILE_BYTES);

  let scannedFiles = 0;
  let skippedFiles = 0;
  const skipReasons = {
    hiddenOrIgnored: 0,
    symlinks: 0,
    symlinkEscapes: 0,
    unsupportedExt: 0,
    tooLarge: 0,
    maxFilesReached: 0,
    unreadable: 0,
  };
  const accepted = [];

  const walk = async (dirAbs, relPrefix, depth) => {
    if (depth > maxDepth) return;
    const ents = await fs.readdir(dirAbs, { withFileTypes: true }).catch(() => []);
    ents.sort((a, b) => a.name.localeCompare(b.name));

    for (const ent of ents) {
      if (!ent.name) continue;
      if (ent.name.startsWith(".") || ent.name.toLowerCase() === "node_modules") {
        skipReasons.hiddenOrIgnored += 1;
        skippedFiles += 1;
        continue;
      }
      if (ent.isSymbolicLink()) {
        skipReasons.symlinks += 1;
        skippedFiles += 1;
        continue;
      }

      const full = path.join(dirAbs, ent.name);
      const relInside = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;

      if (ent.isDirectory()) {
        if (depth >= maxDepth) {
          skipReasons.hiddenOrIgnored += 1;
          skippedFiles += 1;
          continue;
        }
        const realSub = await fs.realpath(full).catch(() => null);
        if (!isWithinRealRoot(realSub, realRoot)) {
          skipReasons.symlinkEscapes += 1;
          skippedFiles += 1;
          continue;
        }
        await walk(full, relInside, depth + 1);
        continue;
      }

      if (!ent.isFile()) {
        skippedFiles += 1;
        continue;
      }

      const st = await fs.lstat(full).catch(() => null);
      if (!st || st.isSymbolicLink() || !st.isFile()) {
        skipReasons.symlinks += 1;
        skippedFiles += 1;
        continue;
      }

      const realFile = await fs.realpath(full).catch(() => null);
      if (!isWithinRealRoot(realFile, realRoot)) {
        skipReasons.symlinkEscapes += 1;
        skippedFiles += 1;
        continue;
      }

      scannedFiles += 1;
      if (!/\.(md|txt)$/i.test(ent.name)) {
        skipReasons.unsupportedExt += 1;
        skippedFiles += 1;
        continue;
      }
      if (st.size > limitBytes) {
        skipReasons.tooLarge += 1;
        skippedFiles += 1;
        continue;
      }
      if (accepted.length >= limitFiles) {
        skipReasons.maxFilesReached += 1;
        skippedFiles += 1;
        continue;
      }

      const raw = await fs.readFile(full, "utf-8").catch(() => null);
      if (raw === null) {
        skipReasons.unreadable += 1;
        skippedFiles += 1;
        continue;
      }

      accepted.push({
        docId: `kb:${rootHash}:${relInside}`,
        kind: "kb",
        group: "知识库",
        relPath: relInside,
        absPath: full,
        fileName: ent.name,
        kbDir: realRoot,
        kbHash: rootHash,
        mtimeMs: st.mtimeMs,
        sizeBytes: st.size,
        raw,
      });
    }
  };

  await walk(realRoot, "", 0);

  let targetBot = explicitTargetBot;
  let registeredKbDir = false;
  if (store && Array.isArray(store.bots) && store.bots.length > 0) {
    if (!targetBot) {
      targetBot = store.bots.find((b) => b.id === "bot-diary") || store.bots[0];
    }
    if (targetBot) {
      targetBot.kbDirs = Array.isArray(targetBot.kbDirs) ? targetBot.kbDirs : [];
      const exists = targetBot.kbDirs.some((d) => normalizePathCmp(d, platform) === normalizePathCmp(realRoot, platform));
      if (!exists) {
        targetBot.kbDirs.push(realRoot);
        registeredKbDir = true;
      }
    }
  }

  let dbResult = { synced: accepted.length };
  if (workspaceDir) {
    dbResult = await upsertKbEntriesReadOnly({
      workspaceDir,
      realRoot,
      rootHash,
      entries: accepted,
    });
  }

  return {
    ok: true,
    sourceDir: realRoot,
    botId: targetBot?.id || null,
    botName: targetBot?.name || null,
    registeredKbDir,
    scannedFiles,
    indexedFiles: dbResult.synced ?? accepted.length,
    skippedFiles,
    skipReasons,
    filesPreview: accepted.slice(0, 15).map((f) => ({
      relPath: f.relPath,
      sizeBytes: f.sizeBytes,
    })),
  };
}
