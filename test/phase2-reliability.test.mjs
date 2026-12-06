import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";

import {
  loadBridgeConfig,
  saveBridgeConfig,
} from "../src/bridge-config-store.mjs";
import {
  deleteCanvasDoc,
  loadCanvasDocs,
  openOrCreateCanvas,
  saveCanvasDoc,
} from "../src/canvas-store.mjs";
import {
  addArtifact,
  addTopicCard,
  appendTimelineEntry,
  loadArtifacts,
  loadTimeline,
  loadTopicCards,
  markTimelineRead,
} from "../src/drawer-store.mjs";
import { sendFeishuMessage } from "../src/feishu-bridge.mjs";
import { checkAndPushMorningBrief, createDaemonStateController, routeDaemonEvent } from "../src/lib/daemon-controller.mjs";
import { needsV5ToV6Migration, runMigrations } from "../src/lib/migrations/index.mjs";
import { V5_SEED_TEXTS } from "../src/lib/migrations/v5-to-v6.mjs";
import { hydratePreviewFromDisk } from "../src/lib/preview-store.mjs";
import {
  atomicWriteJson,
  atomicWriteText,
  CorruptFileError,
  listBackups,
  LockReentrancyError,
  readJsonStrict,
  renameWithRetry,
  rotateBackups,
  withFileLock,
} from "../src/lib/storage.mjs";
import { createStoreManager } from "../src/lib/store-manager.mjs";
import {
  acquireWriterLease,
  clearServerHeartbeat,
  consumeInboxEvents,
  readWriterLease,
  releaseWriterLease,
  renewWriterLease,
  writeServerHeartbeat,
} from "../src/lib/writer-lease.mjs";
import {
  buildRsyncArgs,
  collectSyncFiles,
  DEFAULT_NAS_CONFIG,
  getIsoWeekLabel,
  getNasEnvironmentInfo,
  syncToNas,
  testNasConnection,
} from "../src/nas-sync.mjs";
import { loadPersonaAtlas, savePersonaAtlas } from "../src/persona-store.mjs";
import { validateToolArgs } from "../src/lib/tool-schema.mjs";
import {
  appendThreadMessage,
  loadAllThreads,
  patchThreadMessage,
  readThread,
  saveThread,
} from "../src/thread-store.mjs";
import { createFakeAgy } from "./helpers/fake-agy.mjs";
import { createTmpWorkspace } from "./helpers/tmp-workspace.mjs";

const ROOT_DIR = path.resolve(import.meta.dirname, "..");

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const TINY_PNG_DATA_URL = `data:image/png;base64,${TINY_PNG_BASE64}`;

async function startMcpSession({ workspaceDir, env = {}, timeoutMs = 12_000 }) {
  const proc = spawn(process.execPath, [path.join(ROOT_DIR, "src", "server-src.mjs")], {
    env: {
      ...process.env,
      GEMINIBOT_WORKSPACE: workspaceDir,
      GEMINIBOT_APP_HTML: path.join(ROOT_DIR, "README.md"),
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let nextId = 1;
  const pending = new Map();
  let buf = "";
  let stderr = "";

  proc.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf-8");
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (parsed.id !== undefined && pending.has(parsed.id)) {
        const { resolve, timer } = pending.get(parsed.id);
        clearTimeout(timer);
        pending.delete(parsed.id);
        resolve(parsed);
      }
    }
  });
  proc.stderr.on("data", (d) => {
    stderr += d.toString("utf-8");
  });

  function sendRaw(obj) {
    proc.stdin.write(JSON.stringify(obj) + "\n");
  }

  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP 请求超时 (${method}), stderr=${stderr}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  await request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "phase2-test", version: "1.0.0" },
  });
  sendRaw({ jsonrpc: "2.0", method: "notifications/initialized" });

  return {
    proc,
    callTool: (name, args = {}) => request("tools/call", { name, arguments: args }),
    close: async () => {
      for (const { timer, reject } of pending.values()) {
        clearTimeout(timer);
        reject(new Error("MCP session closed"));
      }
      pending.clear();
      try {
        proc.stdin.end();
      } catch {}
      const closed = new Promise((resolve) => {
        if (proc.exitCode !== null || proc.signalCode !== null) {
          resolve();
          return;
        }
        proc.once("close", resolve);
      });
      proc.kill();
      await Promise.race([closed, new Promise((r) => setTimeout(r, 2000))]);
    },
  };
}

function runWorker(script, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d.toString("utf-8")));
    child.stderr.on("data", (d) => (err += d.toString("utf-8")));
    child.once("close", (code) => {
      if (code === 0) resolve({ out, err });
      else reject(new Error(`Worker exited ${code}: stdout=${out} stderr=${err}`));
    });
  });
}

describe("Phase 2 · 数据可靠性", () => {
  describe("1. 核心存储原语 (storage.mjs) 与不中毒写链", () => {
    it("renameWithRetry 遇到 3 次 EPERM 后指数退避重试并成功，超限后报错", async () => {
      let calls = 0;
      await renameWithRetry("a.tmp", "a.json", {
        maxRetries: 8,
        baseDelayMs: 5,
        renameFn: async () => {
          calls++;
          if (calls <= 3) {
            const err = new Error("EPERM lock");
            err.code = "EPERM";
            throw err;
          }
        },
      });
      assert.equal(calls, 4);

      let failCalls = 0;
      await assert.rejects(
        () =>
          renameWithRetry("b.tmp", "b.json", {
            maxRetries: 2,
            baseDelayMs: 2,
            renameFn: async () => {
              failCalls++;
              const err = new Error("still busy");
              err.code = "EBUSY";
              throw err;
            },
          }),
        { code: "EBUSY" }
      );
      assert.equal(failCalls, 3);
    });

    it("atomicWriteJson 在重命名失败时清理临时文件，成功时不留 .tmp", async () => {
      const ws = await createTmpWorkspace({ setEnv: false });
      try {
        const target = path.join(ws.stateDir, "sample.json");
        await assert.rejects(
          () =>
            atomicWriteJson(target, { ok: true }, {
              maxRetries: 1,
              baseDelayMs: 1,
              renameFn: async () => {
                const err = new Error("perm denied");
                err.code = "EACCES";
                throw err;
              },
            }),
          { code: "EACCES" }
        );
        const filesAfterFail = await fs.readdir(ws.stateDir);
        assert.equal(filesAfterFail.filter((f) => f.endsWith(".tmp")).length, 0);

        await atomicWriteJson(target, { ok: true, count: 42 });
        const filesAfterOk = await fs.readdir(ws.stateDir);
        assert.equal(filesAfterOk.filter((f) => f.endsWith(".tmp")).length, 0);
        const parsed = await readJsonStrict(target);
        assert.deepEqual(parsed, { ok: true, count: 42 });
      } finally {
        await ws.cleanup();
      }
    });

    it("readJsonStrict 仅在 ENOENT 调用 fallback；损坏 JSON 复制隔离并抛 CorruptFileError 且不覆盖原文件", async () => {
      const ws = await createTmpWorkspace({ setEnv: false });
      try {
        const missingPath = path.join(ws.stateDir, "missing.json");
        let fbCalls = 0;
        const fbVal = await readJsonStrict(missingPath, {
          fallback: () => {
            fbCalls++;
            return { fresh: true };
          },
        });
        assert.equal(fbCalls, 1);
        assert.deepEqual(fbVal, { fresh: true });
        assert.equal(fsSync.existsSync(missingPath), false);

        const corruptPath = path.join(ws.stateDir, "broken.json");
        const rawBroken = '{"version":6,"bots":[{"id":"b1"';
        await fs.writeFile(corruptPath, rawBroken, "utf-8");

        let fbOnCorrupt = 0;
        let caught = null;
        try {
          await readJsonStrict(corruptPath, {
            fallback: () => {
              fbOnCorrupt++;
              return { fresh: true };
            },
          });
        } catch (err) {
          caught = err;
        }
        assert.equal(fbOnCorrupt, 0);
        assert.ok(caught instanceof CorruptFileError);
        assert.equal(caught.filePath, corruptPath);
        assert.ok(caught.quarantinePath.includes(".corrupt-"));
        assert.ok(caught.cause instanceof Error);
        assert.equal(await fs.readFile(corruptPath, "utf-8"), rawBroken);
        assert.equal(await fs.readFile(caught.quarantinePath, "utf-8"), rawBroken);
      } finally {
        await ws.cleanup();
      }
    });

    it("withFileLock 队列异常不中毒；rotateBackups 维护 .bak.1 ~ .bak.3", async () => {
      const ws = await createTmpWorkspace({ setEnv: false });
      try {
        const target = path.join(ws.stateDir, "queue-test.json");
        await atomicWriteJson(target, { seq: 0 });

        await assert.rejects(
          () =>
            withFileLock(target, async () => {
              throw new Error("boom in lock");
            }),
          /boom in lock/
        );

        const nextOut = await withFileLock(target, async () => {
          await atomicWriteJson(target, { seq: 1 });
          return "recovered";
        });
        assert.equal(nextOut, "recovered");

        for (let i = 1; i <= 4; i++) {
          await rotateBackups(target, 3);
          await atomicWriteJson(target, { version: i });
        }
        const baks = await listBackups(target);
        assert.deepEqual(
          baks.map((b) => b.name),
          ["queue-test.json.bak.1", "queue-test.json.bak.2", "queue-test.json.bak.3"]
        );
        const bak1 = JSON.parse(await fs.readFile(baks[0].path, "utf-8"));
        const bak3 = JSON.parse(await fs.readFile(baks[2].path, "utf-8"));
        assert.equal(bak1.version, 3);
        assert.equal(bak3.version, 1);
      } finally {
        await ws.cleanup();
      }
    });

    it("persistStore 单次写入失败后，writeChain 不中毒且后续 persistStore 正常落盘并轮转备份；withFileLock 重入抛 LockReentrancyError", async () => {
      const ws2 = await createTmpWorkspace();
      try {
        const lockTarget = path.join(ws2.stateDir, "reentrant.json");
        await assert.rejects(
          () =>
            withFileLock(lockTarget, async () => {
              return withFileLock(lockTarget, async () => "never");
            }),
          (err) => err instanceof LockReentrancyError && err.code === "ERR_LOCK_REENTRANCY"
        );

        await atomicWriteJson(path.join(ws2.stateDir, "store.json"), {
          version: 6,
          storageMode: "v6_jsonl",
          studio: { userProfile: { nickname: "初始" }, feishu: {}, nasBackup: {} },
          bots: [],
          groups: [],
          sections: [],
        });

        let failOnce = true;
        const mgr = createStoreManager({
          atomicWriteJsonFn: async (fp, data, opts) => {
            if (failOnce && fp.endsWith("store.json")) {
              failOnce = false;
              throw new Error("TRANSIENT_IO_FAIL");
            }
            return atomicWriteJson(fp, data, opts);
          },
        });
        await mgr.loadStore();

        mgr.getStore().studio.userProfile.nickname = "失败那次";
        await assert.rejects(() => mgr.persistStore(), /TRANSIENT_IO_FAIL/);

        mgr.getStore().studio.userProfile.nickname = "恢复后成功";
        await mgr.persistStore();

        const saved = await readJsonStrict(path.join(ws2.stateDir, "store.json"));
        assert.equal(saved.studio.userProfile.nickname, "恢复后成功");
        const baks = await listBackups(path.join(ws2.stateDir, "store.json"));
        assert.ok(baks.some((b) => b.name === "store.json.bak.1"));
      } finally {
        await ws2.cleanup();
      }
    });
  });

  describe("2. v5 -> v6 版本迁移与幂等性", () => {
    it("完整迁移 v5 store/threads/topics/artifacts/timeline/canvas/persona，并保证幂等", async () => {
      const ws = await createTmpWorkspace();
      try {
        await fs.mkdir(path.join(ws.stateDir, "threads"), { recursive: true });
        await fs.mkdir(path.join(ws.stateDir, "inbox"), { recursive: true });
        await fs.writeFile(path.join(ws.stateDir, "inbox", "ignored.json"), "{}", "utf-8");
        await fs.writeFile(path.join(ws.stateDir, "logs", "old.log"), "log", "utf-8");
        await fs.writeFile(path.join(ws.stateDir, "dummy.lock"), "lock", "utf-8");

        const v5Store = {
          version: 5,
          studio: { userProfile: { nickname: "Robin" } },
          sections: [{ id: "sec-life", name: "生活", icon: "✨", collapsed: false, botIds: ["bot-diary"] }],
          bots: [{ id: "bot-diary", name: "日记师", drawerKind: "diary", memories: [] }],
          groups: [],
        };
        await atomicWriteJson(path.join(ws.stateDir, "store.json"), v5Store);

        await atomicWriteJson(path.join(ws.stateDir, "threads", "bot-diary.json"), [
          {
            id: "m1",
            sender: "user",
            text: "发张图片",
            attachments: [{ id: "a1", name: "pic.png", isImage: true, previewDataUrl: TINY_PNG_DATA_URL }],
            screenPreview: TINY_PNG_DATA_URL,
            ts: 1700000001000,
          },
          { id: "m2", sender: "bot", text: "已收到", ts: 1700000002000 },
        ]);

        await atomicWriteJson(path.join(ws.stateDir, "topics.json"), [{ id: "tp-1", title: "AI 工作流", status: "todo" }]);
        await atomicWriteJson(path.join(ws.stateDir, "artifacts.json"), [{ id: "art-1", title: "第一篇草稿", content: "正文" }]);
        await atomicWriteJson(path.join(ws.stateDir, "timeline.json"), [
          { id: "tl-1", date: "2026-10-15", headline: "十月记录", unread: true },
          { id: "tl-2", date: "2026-11-02", headline: "十一月记录", unread: true },
        ]);

        const manyVersions = Array.from({ length: 30 }, (_, idx) => ({
          id: `v-${29 - idx}`,
          savedAt: 1700000000000 + (29 - idx) * 1000,
          title: "长文稿",
          content: `第 ${29 - idx} 版`,
        }));
        await atomicWriteJson(path.join(ws.stateDir, "canvas-docs.json"), [
          { id: "doc-long", title: "长文稿", content: "终稿", updatedAt: 1700000099000, versions: manyVersions },
          { id: "doc-short", title: "短稿", content: "内容", updatedAt: 1700000088000, versions: [] },
        ]);

        await atomicWriteJson(path.join(ws.stateDir, "persona-atlas.json"), {
          version: 1,
          sections: {
            traits: [
              { id: "tr-1", title: V5_SEED_TEXTS["tr-1"].title, detail: V5_SEED_TEXTS["tr-1"].detail, status: "confirmed" },
              { id: "tr-custom", title: "自定义特质", detail: "个人新增", status: "confirmed" },
            ],
            values: [
              { id: "val-1", title: V5_SEED_TEXTS["val-1"].title, detail: V5_SEED_TEXTS["val-1"].detail, status: "corrected" },
            ],
            taste: [
              { id: "tas-1", title: "用户改写过的品味", detail: "被修改过", status: "active" },
            ],
            evolution: [
              { id: "evo-1", title: V5_SEED_TEXTS["evo-1"].title, detail: V5_SEED_TEXTS["evo-1"].detail, status: "active" },
            ],
          },
        });

        assert.equal(needsV5ToV6Migration(v5Store), true);
        const mig1 = await runMigrations({ storeData: v5Store, workspaceDir: ws.dir });
        assert.equal(mig1.migrated, true);

        // 1. Additive backup excluding logs/inbox/*.lock/.backup-v5-*
        const stateEntries = await fs.readdir(ws.stateDir);
        const backupDirs = stateEntries.filter((n) => n.startsWith(".backup-v5-"));
        assert.equal(backupDirs.length, 1);
        const bakDir = path.join(ws.stateDir, backupDirs[0]);
        assert.equal(fsSync.existsSync(path.join(bakDir, "store.json")), true);
        assert.equal(fsSync.existsSync(path.join(bakDir, "logs")), false);
        assert.equal(fsSync.existsSync(path.join(bakDir, "inbox")), false);
        assert.equal(fsSync.existsSync(path.join(bakDir, "dummy.lock")), false);

        // 2. Threads JSON -> JSONL & base64 stripped
        const jsonlRaw = await fs.readFile(path.join(ws.stateDir, "threads", "bot-diary.jsonl"), "utf-8");
        assert.equal(jsonlRaw.includes("data:image/png;base64"), false);
        assert.ok(jsonlRaw.includes("previewRelPath"));
        assert.ok(jsonlRaw.includes("screenPreviewRelPath"));
        const previewsDir = path.join(ws.dir, "attachments", "previews");
        const previews = await fs.readdir(previewsDir);
        assert.equal(previews.length, 1);
        assert.match(previews[0], /^[0-9a-f]{8}\.png$/);

        // 3. topics / artifacts v2 envelope
        const topicsRaw = await readJsonStrict(path.join(ws.stateDir, "topics.json"));
        assert.equal(topicsRaw.version, 2);
        assert.equal(topicsRaw.items.length, 1);
        const artifactsRaw = await readJsonStrict(path.join(ws.stateDir, "artifacts.json"));
        assert.equal(artifactsRaw.version, 2);
        assert.equal(artifactsRaw.items.length, 1);

        // 4. timeline split monthly
        const oct = await readJsonStrict(path.join(ws.stateDir, "timeline", "2026-10.json"));
        const nov = await readJsonStrict(path.join(ws.stateDir, "timeline", "2026-11.json"));
        assert.equal(oct.yearMonth, "2026-10");
        assert.equal(oct.version, 2);
        assert.equal(oct.items.length, 1);
        assert.equal(nov.items[0].id, "tl-2");
        const loadedTl = await loadTimeline();
        assert.equal(loadedTl.length, 2);

        // 5. canvas per-doc + versions capped at 25
        const docLong = await readJsonStrict(path.join(ws.stateDir, "canvas", "doc-long.json"));
        const verLong = await readJsonStrict(path.join(ws.stateDir, "canvas", "versions", "doc-long.json"));
        assert.equal(docLong.title, "长文稿");
        assert.equal(verLong.versions.length, 25);
        assert.equal(verLong.versions[0].id, "v-29");
        assert.equal(verLong.versions[24].id, "v-5");
        const canvasDocs = await loadCanvasDocs();
        assert.equal(canvasDocs.length, 2);

        // 6. persona-atlas unmodified seeds -> "suggested" without deletion
        const atlas = await loadPersonaAtlas(v5Store);
        assert.equal(atlas.sections.traits.find((x) => x.id === "tr-1")?.status, "suggested");
        assert.equal(atlas.sections.traits.find((x) => x.id === "tr-custom")?.status, "confirmed");
        assert.equal(atlas.sections.values.find((x) => x.id === "val-1")?.status, "corrected");
        assert.equal(atlas.sections.taste.find((x) => x.id === "tas-1")?.status, "active");
        assert.equal(atlas.sections.evolution.find((x) => x.id === "evo-1")?.status, "suggested");

        // 7. store.json v6 + idempotent re-run
        const upgraded = await readJsonStrict(path.join(ws.stateDir, "store.json"));
        assert.equal(upgraded.version, 6);
        assert.equal(upgraded.storageMode, "v6_jsonl");
        assert.equal(needsV5ToV6Migration(upgraded), false);
        const mig2 = await runMigrations({ storeData: upgraded, workspaceDir: ws.dir });
        assert.equal(mig2.migrated, false);
        const backupDirsAfter = (await fs.readdir(ws.stateDir)).filter((n) => n.startsWith(".backup-v5-"));
        assert.equal(backupDirsAfter.length, 1);
      } finally {
        await ws.cleanup();
      }
    });
  });

  describe("3. 只读恢复模式、备份恢复与 botIds 防御 (MCP Server)", () => {
    it("store.json 损坏进入只读恢复模式并禁止写盘；restore_backup 恢复后解除只读且 app_manage_bot 不缺 botIds", async () => {
      const ws = await createTmpWorkspace();
      const fake = await createFakeAgy();
      let mcp = null;
      try {
        const storePath = path.join(ws.stateDir, "store.json");
        const validBackup = {
          version: 6,
          storageMode: "v6_jsonl",
          studio: { userProfile: { nickname: "备份主人" }, feishu: {}, nasBackup: {} },
          sections: [{ id: "sec-nobotids", name: "无数组板块", icon: "📁", collapsed: false }],
          bots: [{ id: "bot-1", name: "小助手", drawerKind: "none", updatedAt: 1 }],
          groups: [],
        };
        await atomicWriteJson(storePath, validBackup);
        await rotateBackups(storePath, 3);

        const corruptContent = '{"version":6,"bots":[{"id":"broken"';
        await fs.writeFile(storePath, corruptContent, "utf-8");

        mcp = await startMcpSession({
          workspaceDir: ws.dir,
          env: fake.buildEnv({ GEMINIBOT_WORKSPACE: ws.dir }),
        });

        const bootRes = await mcp.callTool("app_bootstrap", {});
        const boot = bootRes.result.structuredContent;
        assert.equal(boot.recoveryMode, true);
        assert.equal(boot.health.recoveryMode, true);
        assert.ok(boot.recoveryInfo.quarantinePath.includes(".corrupt-"));
        assert.ok(boot.recoveryInfo.backups.some((b) => b.name === "store.json.bak.1"));

        // Corrupt file was NOT overwritten
        assert.equal(await fs.readFile(storePath, "utf-8"), corruptContent);

        // Mutating tools across drawer / canvas / calendar / persona / bot must ALL be rejected with RECOVERY_MODE_READONLY
        for (const [toolName, toolArgs] of [
          ["app_manage_bot", { action: "create", data: { name: "不应创建", sectionId: "sec-nobotids" } }],
          ["app_drawer", { action: "save", relPath: "diaries/2026-12-06.md", content: "不应该写入" }],
          ["app_drawer", { action: "topic_update", topicId: "tp-1", data: { status: "done" } }],
          ["app_canvas", { action: "save", docId: "doc-1", title: "x", content: "y" }],
          ["app_calendar", { action: "mark_read", yearMonth: "2026-12" }],
          ["app_persona", { action: "add", section: "traits", title: "不应写入", detail: "d" }],
        ]) {
          const attempt = await mcp.callTool(toolName, toolArgs);
          assert.equal(attempt.result.structuredContent.ok, false, `${toolName} should fail in recoveryMode`);
          assert.equal(attempt.result.structuredContent.error, "RECOVERY_MODE_READONLY");
        }
        assert.equal(await fs.readFile(storePath, "utf-8"), corruptContent);
        assert.equal(fsSync.existsSync(path.join(ws.dir, "diaries", "2026-12-06.md")), false);

        // restore_backup rejects traversal ../ names and corrupt backup files cleanly
        const traversalRes = await mcp.callTool("app_health", {
          action: "restore_backup",
          backupName: "../store.json",
        });
        assert.equal(traversalRes.result.structuredContent.ok, false);
        assert.equal(traversalRes.result.structuredContent.error, "INVALID_BACKUP_NAME");

        const bak2Path = path.join(ws.stateDir, "store.json.bak.2");
        await fs.writeFile(bak2Path, "{broken-backup", "utf-8");
        const badBakRes = await mcp.callTool("app_health", {
          action: "restore_backup",
          backupName: "store.json.bak.2",
        });
        assert.equal(badBakRes.result.structuredContent.ok, false);
        assert.equal(badBakRes.result.structuredContent.error, "CORRUPT_BACKUP");

        // Restore from backup via app_health restore_backup
        const restoreRes = await mcp.callTool("app_health", {
          action: "restore_backup",
          backupName: "store.json.bak.1",
        });
        assert.equal(restoreRes.result.structuredContent.ok, true);
        assert.equal(restoreRes.result.structuredContent.recoveryMode, false);

        const bootAfter = (await mcp.callTool("app_bootstrap", {})).result.structuredContent;
        assert.equal(bootAfter.recoveryMode, false);
        assert.equal(bootAfter.studio.userProfile.nickname, "备份主人");

        // Regression check: sec.botIds ||= [] on section missing botIds (create + update)
        const createRes = await mcp.callTool("app_manage_bot", {
          action: "create",
          data: { name: "新伙伴A", sectionId: "sec-nobotids" },
        });
        assert.equal(createRes.result.structuredContent.ok, true);
        const createdId = createRes.result.structuredContent.bot.id;

        const updateRes = await mcp.callTool("app_manage_bot", {
          action: "update",
          botId: "bot-1",
          data: { sectionId: "sec-nobotids" },
        });
        assert.equal(updateRes.result.structuredContent.ok, true);

        const bootFinal = (await mcp.callTool("app_bootstrap", {})).result.structuredContent;
        const sec = bootFinal.sections.find((s) => s.id === "sec-nobotids");
        assert.ok(sec.botIds.includes(createdId));
        assert.ok(sec.botIds.includes("bot-1"));

        // Schema validation checks for new pagination & restore_backup params
        assert.equal(validateToolArgs("app_get_thread", { threadId: "bot-1", beforeId: "m-1", limit: 50 }).ok, true);
        assert.equal(validateToolArgs("app_get_thread", { threadId: "bot-1", sinceId: "m-1", limit: 20 }).ok, true);
        assert.equal(validateToolArgs("app_health", { action: "restore_backup", backupName: "store.json.bak.1" }).ok, true);
        assert.equal(validateToolArgs("app_health", { action: "restore_backup" }).ok, false);
        assert.equal(validateToolArgs("app_health", { action: "restore_backup", backupName: "  " }).ok, false);
      } finally {
        if (mcp) await mcp.close();
        await fake.cleanup();
        await ws.cleanup();
      }
    });

    it("单个 .jsonl 对话全行损坏时不阻断 MCP Server 启动，并在 health.threadWarnings 中报告隔离路径", async () => {
      const ws = await createTmpWorkspace();
      const fake = await createFakeAgy();
      let mcp = null;
      try {
        await atomicWriteJson(path.join(ws.stateDir, "store.json"), {
          version: 6,
          storageMode: "v6_jsonl",
          studio: { userProfile: { nickname: "正常主人" }, feishu: {}, nasBackup: {} },
          sections: [],
          bots: [{ id: "bot-ok", name: "正常角色", drawerKind: "none", updatedAt: 1 }],
          groups: [],
        });
        await fs.mkdir(path.join(ws.stateDir, "threads"), { recursive: true });
        await fs.writeFile(
          path.join(ws.stateDir, "threads", "bot-ok.jsonl"),
          '{"op":"msg","msg":{"id":"ok-1","sender":"bot","text":"正常消息"}}\n',
          "utf-8"
        );
        await fs.writeFile(
          path.join(ws.stateDir, "threads", "corrupt-one.jsonl"),
          "{broken-jsonl-line-1\n{broken-jsonl-line-2\n",
          "utf-8"
        );

        mcp = await startMcpSession({
          workspaceDir: ws.dir,
          env: fake.buildEnv({ GEMINIBOT_WORKSPACE: ws.dir }),
        });

        const boot = (await mcp.callTool("app_bootstrap", {})).result.structuredContent;
        assert.equal(boot.recoveryMode, false);
        assert.equal(boot.health.threadWarnings.length, 1);
        assert.equal(boot.health.threadWarnings[0].threadId, "corrupt-one");
        assert.ok(boot.health.threadWarnings[0].quarantinePath.includes(".corrupt-"));

        const okThread = (await mcp.callTool("app_get_thread", { threadId: "bot-ok" })).result.structuredContent;
        assert.equal(okThread.messages.length, 1);
        assert.equal(okThread.messages[0].text, "正常消息");
      } finally {
        if (mcp) await mcp.close();
        await fake.cleanup();
        await ws.cleanup();
      }
    });
  });

  describe("4. 对话 JSONL 并发写入、压缩、预览剥离与分页", () => {
    it("双真实子进程并发各写 500 条消息到同一 thread，最终合计严格 1000 条不丢不乱码", async () => {
      const ws = await createTmpWorkspace();
      try {
        const threadStoreUrl = pathToFileURL(path.join(ROOT_DIR, "src", "thread-store.mjs")).href;
        const workerCode = `
          import { appendThreadMessage } from ${JSON.stringify(threadStoreUrl)};
          const tag = process.env.WORKER_TAG;
          for (let i = 0; i < 500; i++) {
            await appendThreadMessage("concurrent-bot", {
              id: tag + "-" + String(i).padStart(4, "0"),
              sender: "user",
              text: tag + " message #" + i,
              ts: 1700000000000 + i,
            });
          }
        `;
        await Promise.all([
          runWorker(workerCode, { GEMINIBOT_WORKSPACE: ws.dir, WORKER_TAG: "p1" }),
          runWorker(workerCode, { GEMINIBOT_WORKSPACE: ws.dir, WORKER_TAG: "p2" }),
        ]);

        const all = await readThread("concurrent-bot", { limit: 0, hydrate: false });
        assert.equal(all.totalCount, 1000);
        assert.equal(all.messages.length, 1000);
        const ids = new Set(all.messages.map((m) => m.id));
        assert.equal(ids.size, 1000);
      } finally {
        await ws.cleanup();
      }
    });

    it("preview 剥离外存、>500 行自动压缩、beforeId/sinceId/limit 分页按需水合与 saveThread 并发安全归并", async () => {
      const ws = await createTmpWorkspace();
      try {
        // 1. Preview stripping + hydration on paginated slice
        for (let i = 0; i < 10; i++) {
          await appendThreadMessage("pic-bot", {
            id: `m-${i}`,
            sender: "user",
            text: `第 ${i} 条`,
            ...(i === 2 ? { screenPreview: TINY_PNG_DATA_URL } : {}),
            ...(i === 8
              ? { attachments: [{ id: "att-8", name: "img.png", isImage: true, previewDataUrl: TINY_PNG_DATA_URL }] }
              : {}),
            ts: 1700000000000 + i,
          });
        }

        const jsonlText = await fs.readFile(path.join(ws.stateDir, "threads", "pic-bot.jsonl"), "utf-8");
        assert.equal(jsonlText.includes("data:image/png;base64"), false);
        assert.ok(jsonlText.includes("previewRelPath"));

        const tail = await readThread("pic-bot", { limit: 3, hydrate: true });
        assert.equal(tail.totalCount, 10);
        assert.equal(tail.hasMore, true);
        assert.deepEqual(
          tail.messages.map((m) => m.id),
          ["m-7", "m-8", "m-9"]
        );
        assert.equal(tail.messages[1].attachments[0].previewDataUrl, TINY_PNG_DATA_URL);

        const older = await readThread("pic-bot", { beforeId: "m-4", limit: 3, hydrate: true });
        assert.deepEqual(
          older.messages.map((m) => m.id),
          ["m-1", "m-2", "m-3"]
        );
        assert.equal(older.messages[1].screenPreview, TINY_PNG_DATA_URL);
        assert.equal(older.hasMore, true);

        const newer = await readThread("pic-bot", { sinceId: "m-6", limit: 2, hydrate: false });
        assert.deepEqual(
          newer.messages.map((m) => m.id),
          ["m-7", "m-8"]
        );
        assert.equal(newer.hasMore, true);

        // 2. Non-clobbering saveThread merge
        await saveThread("pic-bot", [
          { id: "m-0", sender: "user", text: "第 0 条" },
          { id: "m-local-new", sender: "bot", text: "本地新增", ts: 1700000000999 },
        ]);
        const merged = await readThread("pic-bot", { limit: 0, hydrate: false });
        assert.equal(merged.totalCount, 11);
        assert.ok(merged.messages.some((m) => m.id === "m-8"));
        assert.ok(merged.messages.some((m) => m.id === "m-local-new"));

        // 3. >500 line compaction on repeated patches to same message
        await appendThreadMessage("compact-bot", { id: "target", sender: "bot", text: "v0", ts: 1 });
        for (let i = 1; i <= 505; i++) {
          await patchThreadMessage("compact-bot", "target", { text: `v${i}` });
        }
        const compactedRaw = await fs.readFile(path.join(ws.stateDir, "threads", "compact-bot.jsonl"), "utf-8");
        const lineCount = compactedRaw.trim().split("\n").length;
        assert.ok(lineCount < 20, `expected compaction to <20 lines, got ${lineCount}`);
        const folded = await loadAllThreads();
        assert.equal(folded["compact-bot"][0].text, "v505");

        // 4. preview-store traversal defense (attachments/previews/../../state/store.json)
        await atomicWriteJson(path.join(ws.stateDir, "store.json"), { secret: "must-not-read" });
        assert.equal(await hydratePreviewFromDisk("attachments/previews/../../state/store.json", ws.dir), null);
        assert.equal(await hydratePreviewFromDisk("attachments\\previews\\..\\..\\state\\store.json", ws.dir), null);

        // 5. Partial corrupt trailing line in JSONL isolates once and self-heals without duplicate .corrupt-*
        const partialPath = path.join(ws.stateDir, "threads", "partial-bot.jsonl");
        await fs.writeFile(
          partialPath,
          '{"op":"msg","msg":{"id":"m-valid","sender":"user","text":"有效行"}}\n{"op":"msg","msg":{"id":"m-half"\n',
          "utf-8"
        );
        const r1 = await readThread("partial-bot", { limit: 0 });
        assert.equal(r1.messages.length, 1);
        assert.equal(r1.messages[0].id, "m-valid");
        const corruptAfterFirst = (await fs.readdir(path.join(ws.stateDir, "threads"))).filter((f) =>
          f.startsWith("partial-bot.jsonl.corrupt-")
        );
        assert.equal(corruptAfterFirst.length, 1);

        const r2 = await readThread("partial-bot", { limit: 0 });
        assert.equal(r2.messages.length, 1);
        const corruptAfterSecond = (await fs.readdir(path.join(ws.stateDir, "threads"))).filter((f) =>
          f.startsWith("partial-bot.jsonl.corrupt-")
        );
        assert.equal(corruptAfterSecond.length, 1);
      } finally {
        await ws.cleanup();
      }
    });
  });

  describe("5. 单写入者模型 (writer-lease / inbox) 与早报推送修复", () => {
    it("server 在线时 daemon 投递到 inbox 并按顺序消费；server 离线/死 PID 时 daemon 获取租约本地处理", async () => {
      const ws = await createTmpWorkspace();
      try {
        // Server online -> routeDaemonEvent puts event into state/inbox/
        await writeServerHeartbeat({ workspaceDir: ws.dir, pid: process.pid });
        const srvLease = await acquireWriterLease({ owner: "server", pid: process.pid, workspaceDir: ws.dir });
        assert.equal(srvLease.ok, true);

        let localCalls = 0;
        const r1 = await routeDaemonEvent({
          workspaceDir: ws.dir,
          eventPayload: { kind: "message", text: "第一条", chatId: "oc_1", openId: "ou_1" },
          onLocalExecute: async () => {
            localCalls++;
          },
        });
        assert.equal(r1.routed, "inbox");
        assert.equal(localCalls, 0);

        await new Promise((r) => setTimeout(r, 10));
        await routeDaemonEvent({
          workspaceDir: ws.dir,
          eventPayload: { kind: "card_action", val: { action: "open_panel" }, openId: "ou_1" },
          onLocalExecute: async () => {
            localCalls++;
          },
        });

        const consumed = [];
        const count = await consumeInboxEvents({
          workspaceDir: ws.dir,
          handler: async (evt) => {
            consumed.push(evt.kind);
          },
        });
        assert.equal(count, 2);
        assert.deepEqual(consumed, ["message", "card_action"]);
        const remaining = await fs.readdir(path.join(ws.stateDir, "inbox"));
        assert.equal(remaining.length, 0);

        // Dead server PID -> server offline -> daemon can acquire lease & execute locally
        await clearServerHeartbeat({ workspaceDir: ws.dir, pid: process.pid });
        await writeServerHeartbeat({ workspaceDir: ws.dir, pid: 9999999 });
        await atomicWriteJson(path.join(ws.stateDir, ".writer.lock.json"), {
          owner: "server",
          pid: 9999999,
          acquiredAt: Date.now() - 1000,
          expiresAt: Date.now() + 60_000,
        });

        const r2 = await routeDaemonEvent({
          workspaceDir: ws.dir,
          isPidAliveFn: (p) => Number(p) === process.pid,
          eventPayload: { kind: "message", text: "离线兜底" },
          onLocalExecute: async (lease) => {
            localCalls++;
            assert.equal(lease.owner, "daemon");
            return "executed_local";
          },
        });
        assert.equal(r2.routed, "local");
        assert.equal(r2.result, "executed_local");
        assert.equal(localCalls, 1);

        const curLease = await readWriterLease({ workspaceDir: ws.dir });
        assert.equal(curLease.owner, "daemon");
        const renewed = await renewWriterLease({ owner: "daemon", pid: process.pid, workspaceDir: ws.dir });
        assert.equal(renewed.ok, true);
        await releaseWriterLease({ owner: "daemon", pid: process.pid, workspaceDir: ws.dir });
        assert.equal(await readWriterLease({ workspaceDir: ws.dir }), null);
      } finally {
        await ws.cleanup();
      }
    });

    it("早报推送仅在 pushToFeishu ok:true 后标记当日，且共享 routine.lastBriefPushedDate 防重复推送", async () => {
      const today = "2026-12-06";
      const store = {
        studio: { vacationMode: false, feishu: { autoPushBriefs: true } },
        bots: [
          {
            id: "bot-topic",
            name: "选题参谋",
            drawerKind: "topic",
            archived: false,
            routine: { enabled: true, lastRunDate: today, lastBriefPushedDate: "" },
          },
        ],
      };
      const threads = {
        "bot-topic": [
          { id: "msg-b1", sender: "bot", badge: "⏰ 自动例行", text: "今日 AI 热点早报正文" },
        ],
      };
      const briefState = { lastBriefDate: null };

      // Case 1: Early morning push fails -> MUST NOT mark lastBriefDate or lastBriefPushedDate
      let persistedCount = 0;
      const failRes = await checkAndPushMorningBrief({
        store,
        threads,
        nowDateFn: () => today,
        state: briefState,
        pushToFeishuFn: async () => ({ ok: false, message: "network down" }),
        persistStoreFn: async () => {
          persistedCount++;
        },
      });
      assert.equal(failRes.pushed, false);
      assert.equal(failRes.reason, "push_failed");
      assert.equal(briefState.lastBriefDate, null);
      assert.equal(store.bots[0].routine.lastBriefPushedDate, "");
      assert.equal(persistedCount, 0);

      // Case 2: Subsequent attempt succeeds -> BOTH flags updated & persisted
      let pushCalls = 0;
      const okRes = await checkAndPushMorningBrief({
        store,
        threads,
        nowDateFn: () => today,
        state: briefState,
        pushToFeishuFn: async () => {
          pushCalls++;
          return { ok: true };
        },
        persistStoreFn: async () => {
          persistedCount++;
        },
      });
      assert.equal(okRes.pushed, true);
      assert.equal(briefState.lastBriefDate, today);
      assert.equal(store.bots[0].routine.lastBriefPushedDate, today);
      assert.equal(persistedCount, 1);

      // Case 3: Fresh daemon process state (lastBriefDate=null) sees shared lastBriefPushedDate === today -> no duplicate push
      const secondProcState = { lastBriefDate: null };
      const dupRes = await checkAndPushMorningBrief({
        store,
        threads,
        nowDateFn: () => today,
        state: secondProcState,
        pushToFeishuFn: async () => {
          pushCalls++;
          return { ok: true };
        },
      });
      assert.equal(dupRes.pushed, false);
      assert.equal(dupRes.reason, "already_pushed_shared");
      assert.equal(pushCalls, 1);
    });

    it("inbox 坏消息与连续失败 3 次事件转入 .deadletter 且绝不阻塞后续正常事件", async () => {
      const ws = await createTmpWorkspace();
      try {
        const inboxDir = path.join(ws.stateDir, "inbox");
        await fs.mkdir(inboxDir, { recursive: true });
        await fs.writeFile(path.join(inboxDir, "01-bad.json"), "{truncated-bad-json", "utf-8");
        await fs.writeFile(path.join(inboxDir, "02-array.json"), "[1,2,3]", "utf-8");
        await atomicWriteJson(path.join(inboxDir, "03-fail.json"), { kind: "message", text: "always_fail" });
        await atomicWriteJson(path.join(inboxDir, "04-good.json"), { kind: "message", text: "ok_trailing" });

        const delivered = [];
        const handler = async (evt) => {
          if (evt.text === "always_fail") throw new Error("handler_boom");
          delivered.push(evt.text);
        };

        // Pass 1: 01 & 02 go straight to .badjson, 03 records _attempts=1, 04 succeeds immediately!
        const c1 = await consumeInboxEvents({ workspaceDir: ws.dir, handler });
        assert.equal(c1, 1);
        assert.deepEqual(delivered, ["ok_trailing"]);
        assert.equal(fsSync.existsSync(path.join(inboxDir, "01-bad.json")), false);
        assert.equal(fsSync.existsSync(path.join(inboxDir, "02-array.json")), false);
        assert.equal(fsSync.existsSync(path.join(inboxDir, "04-good.json")), false);
        assert.equal((await readJsonStrict(path.join(inboxDir, "03-fail.json")))._attempts, 1);

        // Pass 2 & Pass 3: 03 fails 2nd and 3rd times -> quarantined to .deadletter/*.failed.json
        await consumeInboxEvents({ workspaceDir: ws.dir, handler });
        assert.equal((await readJsonStrict(path.join(inboxDir, "03-fail.json")))._attempts, 2);
        await consumeInboxEvents({ workspaceDir: ws.dir, handler });
        assert.equal(fsSync.existsSync(path.join(inboxDir, "03-fail.json")), false);

        const dlFiles = await fs.readdir(path.join(inboxDir, ".deadletter"));
        assert.equal(dlFiles.filter((f) => f.endsWith(".badjson")).length, 2);
        assert.equal(dlFiles.filter((f) => f.endsWith(".failed.json")).length, 1);
      } finally {
        await ws.cleanup();
      }
    });

    it("feishu-daemon 在 store/bridge 损坏时不崩溃、不重复生成 .corrupt-*，且 sendFeishuMessage 无 WS 可按需发信", async () => {
      const ws = await createTmpWorkspace();
      try {
        const storePath = path.join(ws.stateDir, "store.json");
        const bridgePath = path.join(ws.stateDir, "bridge-config.json");
        await fs.writeFile(storePath, "{corrupt-store", "utf-8");
        await fs.writeFile(bridgePath, "{corrupt-bridge", "utf-8");

        const storeObj = { studio: {}, bots: [], groups: [], sections: [] };
        let recoveredCalls = 0;
        const ctrl = createDaemonStateController({
          getWorkspaceDirFn: () => ws.dir,
          getBridgeConfigPathFn: () => bridgePath,
          loadBridgeConfigFn: loadBridgeConfig,
          loadSecretsFn: async () => ({ feishuAppSecret: "", nasWebdavPass: "" }),
          loadAllThreadsFn: loadAllThreads,
          applyOverlayFn: () => {},
        });

        const first = await ctrl.reloadState({ store: storeObj });
        assert.equal(first.recoveryMode, true);
        assert.equal(ctrl.isRecoveryMode(), true);

        // Poll multiple times with unchanged files -> MUST NOT create extra .corrupt-* copies
        for (let i = 0; i < 4; i++) {
          const p = await ctrl.pollChanges({
            store: storeObj,
            onRecovered: async () => {
              recoveredCalls++;
            },
          });
          assert.equal(p.skippedDuplicateRead, true);
        }
        const corruptCopies = (await fs.readdir(ws.stateDir)).filter((f) => f.startsWith("store.json.corrupt-"));
        assert.equal(corruptCopies.length, 1);

        // Fix store.json -> next poll automatically recovers & exits recoveryMode
        await new Promise((r) => setTimeout(r, 20));
        await atomicWriteJson(storePath, {
          version: 6,
          storageMode: "v6_jsonl",
          studio: { feishu: {}, nasBackup: {} },
          bots: [{ id: "b1", name: "测试" }],
          groups: [],
          sections: [],
        });
        const afterFix = await ctrl.pollChanges({
          store: storeObj,
          onRecovered: async () => {
            recoveredCalls++;
          },
        });
        assert.equal(afterFix.ok, true);
        assert.equal(ctrl.isRecoveryMode(), false);
        assert.equal(recoveredCalls, 1);

        // Also spawn actual feishu-daemon-src.mjs against corrupt store.json to verify it stays alive cleanly
        await fs.writeFile(storePath, "{corrupt-again", "utf-8");
        const daemonProc = spawn(process.execPath, [path.join(ROOT_DIR, "src", "feishu-daemon-src.mjs")], {
          env: { ...process.env, GEMINIBOT_WORKSPACE: ws.dir },
          stdio: ["ignore", "pipe", "pipe"],
        });
        await new Promise((r) => setTimeout(r, 500));
        assert.equal(daemonProc.exitCode, null, "feishu-daemon must not crash on corrupt store.json");
        const closed = new Promise((r) => daemonProc.once("close", r));
        daemonProc.kill();
        await Promise.race([closed, new Promise((r) => setTimeout(r, 1500))]);

        // sendFeishuMessage initializes REST client on-demand without WS bridge
        const sentPayloads = [];
        let createdCreds = null;
        const sendRes = await sendFeishuMessage({
          chatId: "oc_test",
          text: "无需 WS 直连回复",
          appId: "cli_test_app",
          appSecret: "sec_test_123",
          clientFactory: (creds) => {
            createdCreds = creds;
            return {
              im: {
                v1: {
                  message: {
                    create: async (payload) => {
                      sentPayloads.push(payload);
                      return { code: 0 };
                    },
                  },
                },
              },
            };
          },
        });
        assert.equal(sendRes.ok, true);
        assert.deepEqual(createdCreds, { appId: "cli_test_app", appSecret: "sec_test_123" });
        assert.equal(sentPayloads.length, 1);
      } finally {
        await ws.cleanup();
      }
    });
  });

  describe("6. drawer / persona / canvas / bridge-config 损坏保护与按月 timeline", () => {
    it("topics / artifacts / timeline / persona / canvas / bridge-config 损坏时抛 CorruptFileError 且绝不覆盖", async () => {
      const ws = await createTmpWorkspace();
      try {
        const corruptCases = [
          {
            file: path.join(ws.stateDir, "topics.json"),
            fn: () => loadTopicCards(),
          },
          {
            file: path.join(ws.stateDir, "artifacts.json"),
            fn: () => loadArtifacts(),
          },
          {
            file: path.join(ws.stateDir, "timeline", "2026-12.json"),
            fn: () => loadTimeline(),
          },
          {
            file: path.join(ws.stateDir, "persona-atlas.json"),
            fn: () => loadPersonaAtlas({}),
          },
          {
            file: path.join(ws.stateDir, "canvas", "doc-1.json"),
            fn: () => loadCanvasDocs(),
          },
          {
            file: path.join(ws.stateDir, "bridge-config.json"),
            fn: () => loadBridgeConfig(),
          },
        ];

        for (const c of corruptCases) {
          await fs.mkdir(path.dirname(c.file), { recursive: true });
          const brokenRaw = "{broken-json-payload";
          await fs.writeFile(c.file, brokenRaw, "utf-8");
          await assert.rejects(c.fn, (err) => err instanceof CorruptFileError && err.filePath === c.file);
          assert.equal(await fs.readFile(c.file, "utf-8"), brokenRaw);
        }
      } finally {
        await ws.cleanup();
      }
    });

    it("按月写入与标记 timeline 已读，以及 canvas 独立文件版本保留 <= 25 与 bridge-config 原子读写", async () => {
      const ws = await createTmpWorkspace();
      try {
        await addTopicCard({ title: "新选题", category: "测试" });
        const topicsEnvelope = await readJsonStrict(path.join(ws.stateDir, "topics.json"));
        assert.equal(topicsEnvelope.version, 2);
        // Phase 3 已移除 SEED_TOPICS 预置假选题，新工作区添加首条选题后总数为 1
        assert.equal(topicsEnvelope.items.length, 1);
        assert.equal(topicsEnvelope.items[0].title, "新选题");

        await addArtifact({ title: "新成稿", content: "正文内容" });
        const artEnvelope = await readJsonStrict(path.join(ws.stateDir, "artifacts.json"));
        assert.equal(artEnvelope.version, 2);
        assert.equal(artEnvelope.items.length, 1);

        await appendTimelineEntry({ date: "2026-11-20", domain: "diary", headline: "十一月", unread: true });
        await appendTimelineEntry({ date: "2026-12-01", domain: "topic", headline: "十二月", unread: true });
        await markTimelineRead({ yearMonth: "2026-11" });
        const nov = await readJsonStrict(path.join(ws.stateDir, "timeline", "2026-11.json"));
        const dec = await readJsonStrict(path.join(ws.stateDir, "timeline", "2026-12.json"));
        assert.equal(nov.items[0].unread, false);
        assert.equal(dec.items[0].unread, true);

        const { doc } = await openOrCreateCanvas({ title: "测试文档", content: "v0" });
        for (let i = 1; i <= 27; i++) {
          await saveCanvasDoc({ docId: doc.id, title: "测试文档", content: `v${i}`, pushVersion: true });
        }
        const verFile = await readJsonStrict(path.join(ws.stateDir, "canvas", "versions", `${doc.id}.json`));
        assert.equal(verFile.versions.length, 25);
        await deleteCanvasDoc(doc.id);
        assert.equal((await loadCanvasDocs()).length, 0);

        await savePersonaAtlas({
          version: 1,
          sections: {
            traits: [{ id: "t1", title: "习惯", detail: "细节", status: "confirmed" }],
            values: [],
            taste: [],
            evolution: [],
          },
        });
        const loadedAtlas = await loadPersonaAtlas({});
        assert.equal(loadedAtlas.sections.traits[0].title, "习惯");

        await saveBridgeConfig({ feishu: { enabled: true, appId: "cli_test" }, nasBackup: { mode: "webdav" } });
        const bcfg = await loadBridgeConfig();
        assert.equal(bcfg.feishu.appId, "cli_test");
      } finally {
        await ws.cleanup();
      }
    });
  });

  describe("7. NAS 安全备份：无 --delete、.versions/.snapshots、WebDAV 断点续传与平台探测", () => {
    it("rsync 参数包含 --backup/--backup-dir 且绝不含 --delete；mount 纯 Node 增量复制保留旧版到 .versions、限制周快照<=8且尊重排除开关", async () => {
      const ws = await createTmpWorkspace();
      const destDir = path.join(ws.dir, "nas-target-external");
      const extDir = await fs.mkdtemp(path.join(os.tmpdir(), "geminibot-nas-dest-"));
      try {
        void destDir;
        await fs.mkdir(path.join(ws.dir, "diaries"), { recursive: true });
        await fs.mkdir(path.join(ws.stateDir, "threads"), { recursive: true });
        await fs.mkdir(path.join(ws.stateDir, "inbox"), { recursive: true });
        await fs.mkdir(path.join(ws.stateDir, ".backup-v5-20260101-010101"), { recursive: true });

        await fs.writeFile(path.join(ws.dir, "diaries", "2026-12-01.md"), "第1版日记", "utf-8");
        await fs.writeFile(path.join(ws.stateDir, "threads", "b1.jsonl"), '{"op":"msg","msg":{"id":"1"}}\n', "utf-8");
        // Files that MUST always be skipped
        await fs.writeFile(path.join(ws.stateDir, "store.json"), '{"version":6}', "utf-8");
        await fs.writeFile(path.join(ws.stateDir, "store.json.lock"), "lock", "utf-8");
        await fs.writeFile(path.join(ws.stateDir, "store.json.corrupt-1"), "{bad", "utf-8");
        await fs.writeFile(path.join(ws.stateDir, ".writer.lock.json"), "{}", "utf-8");
        await fs.writeFile(path.join(ws.stateDir, ".server-status.json"), "{}", "utf-8");
        await fs.writeFile(path.join(ws.stateDir, "index.db-wal"), "wal", "utf-8");
        await fs.writeFile(path.join(ws.stateDir, "inbox", "evt.json"), "{}", "utf-8");
        await fs.writeFile(path.join(ws.stateDir, ".backup-v5-20260101-010101", "store.json"), "{}", "utf-8");

        // Verify rsync args never include --delete and include --backup-dir
        const rArgs = buildRsyncArgs("/mnt/nas/", [], { excludeThreads: true, todayDate: "2026-12-06", workspaceDir: ws.dir });
        assert.equal(rArgs.includes("--delete"), false);
        assert.ok(rArgs.includes("--backup"));
        assert.ok(rArgs.includes("--backup-dir=.versions/2026-12-06"));
        assert.ok(rArgs.includes("--exclude=/state/threads"));

        // Seed 9 older snapshots to verify pruning down to 8
        const snapRoot = path.join(extDir, ".snapshots");
        for (let w = 1; w <= 9; w++) {
          const wDir = path.join(snapRoot, `2025-W${String(w).padStart(2, "0")}`);
          await fs.mkdir(wDir, { recursive: true });
          const oldDate = new Date(Date.now() - (20 - w) * 86400_000);
          await fs.utimes(wDir, oldDate, oldDate);
        }

        // 1st mount sync (default excludeThreads: false)
        assert.equal(DEFAULT_NAS_CONFIG.excludeThreads, false);
        const s1 = await syncToNas({ mode: "mount", mountPath: extDir, _forceNodeMount: true });
        assert.equal(s1.ok, true);
        assert.equal(s1.engine, "node");
        assert.equal(fsSync.existsSync(path.join(extDir, "diaries", "2026-12-01.md")), true);
        assert.equal(fsSync.existsSync(path.join(extDir, "state", "threads", "b1.jsonl")), true);
        // Excluded files must NOT exist on NAS target
        assert.equal(fsSync.existsSync(path.join(extDir, "state", "store.json.lock")), false);
        assert.equal(fsSync.existsSync(path.join(extDir, "state", "store.json.corrupt-1")), false);
        assert.equal(fsSync.existsSync(path.join(extDir, "state", ".writer.lock.json")), false);
        assert.equal(fsSync.existsSync(path.join(extDir, "state", ".server-status.json")), false);
        assert.equal(fsSync.existsSync(path.join(extDir, "state", "index.db-wal")), false);
        assert.equal(fsSync.existsSync(path.join(extDir, "state", "inbox")), false);
        assert.equal(fsSync.existsSync(path.join(extDir, "state", ".backup-v5-20260101-010101")), false);

        // Snapshots pruned to <= 8 and includes current week
        const snaps = await fs.readdir(snapRoot);
        assert.equal(snaps.length, 8);
        assert.ok(snaps.includes(getIsoWeekLabel()));

        // Modify diary + delete with excludeThreads:true -> moved to .versions/<today>/, NOT deleted directly
        await fs.writeFile(path.join(ws.dir, "diaries", "2026-12-01.md"), "第2版修改日记内容更长", "utf-8");
        const s2 = await syncToNas({ mode: "mount", mountPath: extDir, excludeThreads: true, _forceNodeMount: true });
        assert.equal(s2.ok, true);
        assert.equal(await fs.readFile(path.join(extDir, "diaries", "2026-12-01.md"), "utf-8"), "第2版修改日记内容更长");
        assert.equal(fsSync.existsSync(path.join(extDir, "state", "threads", "b1.jsonl")), false);
        const vers = await fs.readdir(path.join(extDir, ".versions"));
        assert.equal(vers.length, 1);
        const versionDir = path.join(extDir, ".versions", vers[0]);
        assert.equal(await fs.readFile(path.join(versionDir, "diaries", "2026-12-01.md"), "utf-8"), "第1版日记");
        assert.equal(fsSync.existsSync(path.join(versionDir, "state", "threads", "b1.jsonl")), true);
      } finally {
        await fs.rm(extDir, { recursive: true, force: true }).catch(() => {});
        await ws.cleanup();
      }
    });

    it("getNasEnvironmentInfo 探测 rsync/ssh，缺失 rsync 时 ssh 模式给出清晰中文错误并拦截注入目标", async () => {
      const prevRsync = process.env.GEMINIBOT_RSYNC_BIN;
      process.env.GEMINIBOT_RSYNC_BIN = path.join(os.tmpdir(), "nonexistent-rsync-bin-xyz");
      try {
        const info = getNasEnvironmentInfo();
        assert.equal(info.hasRsync, false);
        assert.equal(info.rsyncPath, null);
        assert.equal(typeof info.hasSsh, "boolean");

        const testRes = await testNasConnection({
          mode: "ssh",
          sshHost: "100.64.0.2",
          sshUser: "robin",
          sshPort: 22,
          sshRemoteDir: "/vol1/gb",
        });
        assert.equal(testRes.ok, false);
        assert.equal(testRes.error, "RSYNC_NOT_AVAILABLE");
        assert.match(testRes.message, /rsync/);

        await assert.rejects(
          () =>
            syncToNas({
              mode: "ssh",
              sshHost: "100.64.0.2",
              sshUser: "robin",
              sshPort: 22,
              sshRemoteDir: "/vol1/gb",
            }),
          /未检测到 rsync/
        );
      } finally {
        if (prevRsync === undefined) delete process.env.GEMINIBOT_RSYNC_BIN;
        else process.env.GEMINIBOT_RSYNC_BIN = prevRsync;
      }
    });

    it("WebDAV 校验 PROPFIND、MKCOL 报错、PUT 失败 3 次退避重试、单文件即时写入 manifest 断点续传与远端被删重传", async () => {
      const ws = await createTmpWorkspace();
      const stored = new Map();
      let failMkcol = false;
      let transientPutMap = new Map();
      let permanentFailName = null;

      const server = http.createServer(async (req, res) => {
        const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = Buffer.concat(chunks);

        if (req.method === "MKCOL") {
          if (failMkcol) {
            res.writeHead(500);
            res.end("mkcol error");
            return;
          }
          res.writeHead(201);
          res.end();
          return;
        }

        if (req.method === "PROPFIND") {
          const responsesXml = [...stored.keys()]
            .map((p) => `<d:response><d:href>${p}</d:href><d:propstat><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`)
            .join("");
          res.writeHead(207, { "Content-Type": "application/xml" });
          res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/GeminiBot/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>${responsesXml}</d:multistatus>`);
          return;
        }

        if (req.method === "PUT") {
          if (permanentFailName && urlPath.endsWith(permanentFailName)) {
            res.writeHead(500);
            res.end("perm fail");
            return;
          }
          const left = transientPutMap.get(urlPath) || 0;
          if (left > 0) {
            transientPutMap.set(urlPath, left - 1);
            res.writeHead(503);
            res.end("retry me");
            return;
          }
          stored.set(urlPath, body);
          res.writeHead(201);
          res.end();
          return;
        }

        res.writeHead(405);
        res.end();
      });

      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = server.address().port;
      const webdavUrl = `http://127.0.0.1:${port}`;

      try {
        await fs.mkdir(path.join(ws.dir, "diaries"), { recursive: true });
        await fs.writeFile(path.join(ws.dir, "diaries", "a.md"), "alpha", "utf-8");
        await fs.writeFile(path.join(ws.dir, "diaries", "b.md"), "beta", "utf-8");

        // 1. MKCOL fails explicitly (non-200/201/204/405)
        failMkcol = true;
        await assert.rejects(
          () => syncToNas({ mode: "webdav", webdavUrl, webdavRemoteDir: "/GeminiBot", _putRetryDelayMs: 5 }),
          /创建 WebDAV 远端目录.*失败/
        );
        failMkcol = false;

        // 2. One file succeeds & persists immediately in manifest before another permanently fails (resumable checkpoint)
        permanentFailName = "/b.md";
        await assert.rejects(
          () => syncToNas({ mode: "webdav", webdavUrl, webdavRemoteDir: "/GeminiBot", _putRetryDelayMs: 5 }),
          /diaries\/b\.md/
        );
        permanentFailName = null;
        const midManifest = await readJsonStrict(path.join(ws.stateDir, ".nas-sync-manifest.json"));
        assert.ok(midManifest["diaries/a.md"], "a.md should be persisted immediately after upload");
        assert.equal(midManifest["diaries/b.md"], undefined);

        // 3. Transient 503 x2 on b.md recovers via retry; a.md is skipped by manifest + PROPFIND!
        transientPutMap.set("/GeminiBot/diaries/b.md", 2);
        const sOk = await syncToNas({ mode: "webdav", webdavUrl, webdavRemoteDir: "/GeminiBot", _putRetryDelayMs: 5 });
        assert.equal(sOk.ok, true);
        assert.equal(sOk.filesSynced, 1);
        assert.equal(stored.get("/GeminiBot/diaries/a.md").toString("utf-8"), "alpha");
        assert.equal(stored.get("/GeminiBot/diaries/b.md").toString("utf-8"), "beta");

        // 4. Remote deletes a.md -> PROPFIND detects missing -> re-uploads even though local file & manifest didn't change
        stored.delete("/GeminiBot/diaries/a.md");
        const sReupload = await syncToNas({ mode: "webdav", webdavUrl, webdavRemoteDir: "/GeminiBot", _putRetryDelayMs: 5 });
        assert.equal(sReupload.ok, true);
        assert.equal(sReupload.filesSynced, 1);
        assert.equal(stored.get("/GeminiBot/diaries/a.md").toString("utf-8"), "alpha");
      } finally {
        server.close();
        await ws.cleanup();
      }
    });

    it("collectSyncFiles 与 syncToNas 彻底跳过工作区外符号链接/Junction；WebDAV 支持中文路径与 Depth:1 回退匹配", async () => {
      const ws = await createTmpWorkspace();
      const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), "geminibot-secret-out-"));
      const nasDest = await fs.mkdtemp(path.join(os.tmpdir(), "geminibot-nas-sym-"));
      const davStored = new Map();
      const davServer = http.createServer(async (req, res) => {
        const urlPath = decodeURIComponent((req.url || "/").split("?")[0]);
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = Buffer.concat(chunks);

        if (req.method === "MKCOL") {
          res.writeHead(201);
          res.end();
          return;
        }
        if (req.method === "PROPFIND") {
          const depth = String(req.headers.depth || "");
          if (depth.toLowerCase() === "infinity") {
            res.writeHead(400);
            res.end("infinity disabled");
            return;
          }
          const normDir = urlPath.replace(/\/+$/, "");
          let childrenXml = "";
          if (normDir === "/GeminiBot") {
            childrenXml = `<d:response><d:href>${encodeURI("/GeminiBot/diaries/")}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>`;
          } else if (normDir === "/GeminiBot/diaries") {
            childrenXml = [...davStored.keys()]
              .filter((k) => k.startsWith("/GeminiBot/diaries/"))
              .map(
                (k) =>
                  `<d:response><d:href>${encodeURI(k)}</d:href><d:propstat><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
              )
              .join("");
          }
          res.writeHead(207, { "Content-Type": "application/xml" });
          res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${childrenXml}</d:multistatus>`);
          return;
        }
        if (req.method === "PUT") {
          davStored.set(urlPath, body);
          res.writeHead(201);
          res.end();
          return;
        }
        res.writeHead(405);
        res.end();
      });

      await new Promise((resolve) => davServer.listen(0, "127.0.0.1", resolve));
      const davUrl = `http://127.0.0.1:${davServer.address().port}`;

      try {
        await fs.mkdir(path.join(ws.dir, "diaries"), { recursive: true });
        await fs.writeFile(path.join(ws.dir, "diaries", "中文日记.md"), "真实内容", "utf-8");
        await fs.writeFile(path.join(outsideDir, "secret.txt"), "TOP_SECRET_OUTSIDE", "utf-8");

        const linkTargetDir = path.join(ws.dir, "diaries", "escape-dir");
        await fs.symlink(outsideDir, linkTargetDir, process.platform === "win32" ? "junction" : "dir");

        const collected = await collectSyncFiles({ workspaceDir: ws.dir });
        assert.ok(collected.some((f) => f.relPath === "diaries/中文日记.md"));
        assert.equal(
          collected.some((f) => f.relPath.includes("escape-dir") || f.relPath.includes("secret.txt")),
          false
        );

        await syncToNas({ mode: "mount", mountPath: nasDest, _forceNodeMount: true });
        assert.equal(fsSync.existsSync(path.join(nasDest, "diaries", "中文日记.md")), true);
        assert.equal(fsSync.existsSync(path.join(nasDest, "diaries", "escape-dir")), false);

        // WebDAV Depth:1 + Chinese filename percent-encoded PROPFIND verification
        const w1 = await syncToNas({ mode: "webdav", webdavUrl: davUrl, webdavRemoteDir: "/GeminiBot", _putRetryDelayMs: 5 });
        assert.equal(w1.ok, true);
        assert.equal(w1.filesSynced, 1);
        assert.equal(davStored.get("/GeminiBot/diaries/中文日记.md").toString("utf-8"), "真实内容");

        const w2 = await syncToNas({ mode: "webdav", webdavUrl: davUrl, webdavRemoteDir: "/GeminiBot", _putRetryDelayMs: 5 });
        assert.equal(w2.filesSynced, 0, "Depth:1 percent-encoded Chinese path should match manifest without re-upload");
      } finally {
        davServer.close();
        await fs.rm(outsideDir, { recursive: true, force: true }).catch(() => {});
        await fs.rm(nasDest, { recursive: true, force: true }).catch(() => {});
        await ws.cleanup();
      }
    });
  });
});
