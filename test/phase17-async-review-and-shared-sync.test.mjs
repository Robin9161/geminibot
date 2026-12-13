import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";

import {
  exportLocalAiWorkSnapshot,
  listAiWorkReviews,
  listAiWorkSnapshotDates,
  loadDaySnapshots,
  serializeAiWorkFrontmatter,
} from "../src/ai-work-review-store.mjs";
import { createClusterRuntime } from "../src/lib/cluster-runtime.mjs";
import { listConflictFiles } from "../src/lib/sync-engine.mjs";
import { isConflictRelPath } from "../src/lib/sync-merge.mjs";
import { shouldSkipSyncPath } from "../src/nas-sync.mjs";
import { callTool, runAsyncAiWorkGenerate } from "../src/ui/api.js";
import { renderSidebarDOM } from "../src/ui/sidebar.js";
import { createInitialState } from "../src/ui/state.js";
import { bindCalendarView, renderCalendarView } from "../src/view-calendar.js";
import { createTmpWorkspace } from "./helpers/tmp-workspace.mjs";

function withDom(html, fn) {
  const dom = new JSDOM(html, { url: "http://localhost/" });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  const restore = () => {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  };
  try {
    const out = fn(dom);
    if (out && typeof out.then === "function") return out.finally(restore);
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

describe("Phase 17 · 复盘异步防超时、冲突文件屏蔽与双端共享库同步", () => {
  it("1. 冲突识别与屏蔽同时覆盖 .conflict- 与 .sync-conflict-，复盘列表与快照均不被污染", async () => {
    assert.equal(isConflictRelPath("reviews/ai-work/2026-12-12.conflict-Win-20261212.md"), true);
    assert.equal(isConflictRelPath("reviews/ai-work/2026-12-12.sync-conflict-20261212-223927-E5PNY43.md"), true);
    assert.equal(isConflictRelPath("reviews/ai-work/2026-12-12.md"), false);

    assert.equal(shouldSkipSyncPath("reviews/ai-work/2026-12-12.sync-conflict-20261212-223927-E5PNY43.md", "2026-12-12.sync-conflict-20261212-223927-E5PNY43.md"), true);
    assert.equal(shouldSkipSyncPath("state/store.conflict-Mac-1.json", "store.conflict-Mac-1.json"), true);
    assert.equal(shouldSkipSyncPath("reviews/ai-work/2026-12-12.md", "2026-12-12.md"), false);

    const ws = await createTmpWorkspace({ setEnv: false });
    try {
      const revDir = path.join(ws.dir, "reviews", "ai-work");
      const snapDir = path.join(ws.dir, "state", "ai-work-snapshots");
      await fs.mkdir(revDir, { recursive: true });
      await fs.mkdir(snapDir, { recursive: true });

      const fm = serializeAiWorkFrontmatter({
        date: "2026-12-12",
        generatedAt: "2026-12-12T14:38:59.000Z",
        modelId: "claude-opus-5-5-high",
        oneLineSummary: "正式版本",
        sessionCount: 14,
        toolCalls: 439,
      });
      await fs.writeFile(path.join(revDir, "2026-12-12.md"), `${fm}\n\n# 每日 AI 协作复盘（2026-12-12）\n`, "utf-8");
      await fs.writeFile(
        path.join(revDir, "2026-12-12.sync-conflict-20261212-223927-E5PNY43.md"),
        `${fm}\n\n# 冲突副本\n`,
        "utf-8"
      );

      await fs.writeFile(
        path.join(snapDir, "2026-12-12--dev-win.json"),
        JSON.stringify({
          version: 1,
          date: "2026-12-12",
          deviceId: "dev-win",
          deviceName: "Win-Robin",
          platform: "win32",
          contentHash: "aaa111",
          sessions: [{ tool: "Codex", sessionId: "s1", shortId: "s1", userTurns: 2, planTurns: 1, toolCalls: 5, errors: 0 }],
        }),
        "utf-8"
      );
      await fs.writeFile(
        path.join(snapDir, "2026-12-12--dev-win.sync-conflict-20261212-223927-E5PNY43.json"),
        JSON.stringify({
          version: 1,
          date: "2026-12-12",
          deviceId: "dev-win",
          deviceName: "Win-Robin",
          platform: "win32",
          contentHash: "bbb222",
          sessions: [{ tool: "Codex", sessionId: "s2", shortId: "s2", userTurns: 1, planTurns: 1, toolCalls: 3, errors: 0 }],
        }),
        "utf-8"
      );

      const reviews = await listAiWorkReviews({ workspaceDir: ws.dir });
      assert.equal(reviews.length, 1);
      assert.equal(reviews[0].date, "2026-12-12");

      const snapDates = await listAiWorkSnapshotDates({ workspaceDir: ws.dir });
      assert.equal(snapDates.length, 1);
      assert.equal(snapDates[0].deviceCount, 1);

      const daySnap = await loadDaySnapshots({ date: "2026-12-12", workspaceDir: ws.dir });
      assert.equal(daySnap.devices.length, 1);
      assert.equal(daySnap.sessions.length, 1);

      const conflicts = await listConflictFiles(ws.dir);
      assert.equal(conflicts.length, 2);
      assert.ok(conflicts.some((c) => c.originalRelPath === "reviews/ai-work/2026-12-12.md"));
    } finally {
      await ws.cleanup();
    }
  });

  it("2. 历史本机快照导出防缩水：磁盘已有旧会话时重扫不会把历史会话清空", async () => {
    const ws = await createTmpWorkspace({ setEnv: true });
    try {
      const snapDir = path.join(ws.dir, "state", "ai-work-snapshots");
      await fs.mkdir(snapDir, { recursive: true });
      const snapPath = path.join(snapDir, "2026-12-12--dev-win.json");
      await fs.writeFile(
        snapPath,
        JSON.stringify({
          version: 1,
          date: "2026-12-12",
          timezone: "Asia/Shanghai",
          deviceId: "dev-win",
          deviceName: "Win-Robin",
          platform: "win32",
          contentHash: "oldhash",
          updatedAt: "2026-12-12T14:30:00.000Z",
          sessions: [
            { tool: "Antigravity", sessionId: "old-s1", shortId: "old-s1", userTurns: 10, planTurns: 20, toolCalls: 120, errors: 1 },
            { tool: "Codex", sessionId: "old-s2", shortId: "old-s2", userTurns: 4, planTurns: 5, toolCalls: 30, errors: 0 },
          ],
        }),
        "utf-8"
      );

      // 隔离宿主机日志（GEMINIBOT_DISABLE_HOST_LOG_SCAN=1），模拟重扫返回空列表
      const res = await exportLocalAiWorkSnapshot({
        date: "2026-12-12",
        timezone: "Asia/Shanghai",
        workspaceDir: ws.dir,
        deviceIdentity: { deviceId: "dev-win", name: "Win-Robin", platform: "win32" },
        force: true,
      });
      assert.equal(res.ok, true);
      assert.equal(res.empty, false);
      assert.equal(res.snapshot.sessions.length, 2);
      assert.equal(res.snapshot.metrics.toolCalls, 150);
    } finally {
      await ws.cleanup();
    }
  });

  it("3. callTool 支持 timeoutMs 透传，runAsyncAiWorkGenerate 通过后台轮询完成且不触发 60s 超时", async () => {
    const calls = [];
    let pollCount = 0;
    const fakeApp = {
      async callServerTool(params, opts) {
        calls.push({ params, opts });
        const action = params?.arguments?.action;
        if (action === "ai_work_generate") {
          assert.equal(params.arguments.async, true);
          return {
            structuredContent: {
              ok: true,
              async: true,
              jobId: "aiw-job-1",
              date: "2026-12-12",
              jobStatus: "running",
              phase: "正在同步双端数据…",
            },
          };
        }
        if (action === "ai_work_generate_status") {
          pollCount++;
          if (pollCount === 1) {
            return {
              structuredContent: {
                ok: true,
                found: true,
                job: { jobId: "aiw-job-1", date: "2026-12-12", status: "running", phase: "正在调用模型生成复盘…" },
              },
            };
          }
          return {
            structuredContent: {
              ok: true,
              found: true,
              job: {
                jobId: "aiw-job-1",
                date: "2026-12-12",
                status: "done",
                phase: "已完成",
                result: {
                  ok: true,
                  date: "2026-12-12",
                  review: { date: "2026-12-12", body: "# 复盘正文" },
                },
              },
            },
          };
        }
        return { structuredContent: { ok: true } };
      },
    };

    const directRes = await callTool(fakeApp, "app_nas_backup", { action: "sync_now" }, { silent: true, timeoutMs: 180_000 });
    assert.equal(directRes.ok, true);
    assert.equal(calls[0].opts?.timeout, 180_000);

    const phases = [];
    const genRes = await runAsyncAiWorkGenerate({
      app: fakeApp,
      date: "2026-12-12",
      modelId: "claude-opus-5-5-high",
      showToast: () => {},
      pollIntervalMs: 10,
      onProgress: (j) => phases.push(j.phase),
    });
    assert.equal(genRes.ok, true);
    assert.equal(genRes.data?.review?.date, "2026-12-12");
    assert.ok(phases.includes("正在同步双端数据…"));
    assert.ok(phases.includes("正在调用模型生成复盘…"));
  });

  it("4. 侧边栏渲染一键手动同步按钮，点击后触发 sync_now 并调用当前视图刷新回调", async () => {
    await withDom(
      `<!DOCTYPE html><body><div id="gb-sb-backdrop"></div><aside id="gb-sidebar-host"></aside><div id="gb-toast"></div></body>`,
      async () => {
        const state = createInitialState();
        state.clusterSummary = {
          bidirectionalActive: true,
          onlineDevices: 2,
          feishuRole: "worker",
          holdingFeishuHost: false,
          conflictsCount: 0,
        };
        const invoked = [];
        let bootstrapRefreshed = 0;
        let viewRefreshed = 0;
        const fakeApp = {
          async callServerTool(params, opts) {
            invoked.push({ params, opts });
            return { structuredContent: { ok: true, message: "双向同步完成：拉取 2 · 上传 1" } };
          },
        };
        const ctx = {
          app: fakeApp,
          state,
          setView: () => {},
          selectThread: () => {},
          refreshBootstrap: async () => {
            bootstrapRefreshed++;
            return { ok: true };
          },
          renderAll: () => {},
          renderModalHost: () => {},
          onAfterManualSync: async () => {
            viewRefreshed++;
          },
        };
        renderSidebarDOM(ctx);
        const btn = document.getElementById("btn-sb-sync-now");
        assert.ok(btn, "应渲染侧边栏一键手动同步按钮");
        btn.click();
        await new Promise((r) => setTimeout(r, 40));

        assert.equal(invoked.length, 1);
        assert.equal(invoked[0].params.name, "app_nas_backup");
        assert.equal(invoked[0].params.arguments.action, "sync_now");
        assert.equal(invoked[0].opts?.timeout, 180_000);
        assert.equal(bootstrapRefreshed, 1);
        assert.equal(viewRefreshed, 1);
      }
    );
  });

  it("5. 双设备共用共享目录：启动上线自动同步 + 离线写入后手动 syncNow 互通", async () => {
    const wsA = await createTmpWorkspace({ setEnv: false });
    const wsB = await createTmpWorkspace({ setEnv: false });
    const sharedNas = await createTmpWorkspace({ setEnv: false });
    const prevDevFile = process.env.GEMINIBOT_DEVICE_FILE;
    const prevLocalFile = process.env.GEMINIBOT_LOCAL_DEVICE_FILE;

    try {
      const storeA = {
        studio: {
          timezone: "Asia/Shanghai",
          nasBackup: { enabled: true, mode: "mount", syncMode: "bidirectional", mountPath: sharedNas.dir },
        },
        bots: [],
      };
      const storeB = {
        studio: {
          timezone: "Asia/Shanghai",
          nasBackup: { enabled: true, mode: "mount", syncMode: "bidirectional", mountPath: sharedNas.dir },
        },
        bots: [],
      };

      // 设备 A 写入一篇共享日记与快照，通过 beforeSyncExportFn + start() 上线自动同步推送至共享库
      let exportedCount = 0;
      process.env.GEMINIBOT_DEVICE_FILE = path.join(wsA.dir, "_devA.json");
      process.env.GEMINIBOT_LOCAL_DEVICE_FILE = path.join(wsA.dir, "_localA.json");
      await fs.mkdir(path.join(wsA.dir, "diaries"), { recursive: true });
      await fs.writeFile(path.join(wsA.dir, "diaries", "2026-12-13.md"), "# 设备 A 日记\n", "utf-8");

      const rtA = createClusterRuntime({
        getStore: () => storeA,
        getWorkspaceDirFn: () => wsA.dir,
        beforeSyncExportFn: async () => {
          exportedCount++;
        },
        heartbeatIntervalMs: 60_000,
        syncIntervalMs: 60_000,
      });
      rtA.start();
      // 等待上线立即自动同步完成（无需等 60s）
      for (let i = 0; i < 40; i++) {
        const existsOnNas = await fs.access(path.join(sharedNas.dir, "diaries", "2026-12-13.md")).then(() => true, () => false);
        if (existsOnNas) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      await rtA.stop();
      assert.ok(exportedCount >= 1, "上线自动同步前应触发 beforeSyncExportFn");
      const nasText = await fs.readFile(path.join(sharedNas.dir, "diaries", "2026-12-13.md"), "utf-8");
      assert.equal(nasText.trim(), "# 设备 A 日记");

      // 设备 B 离线期间有新文件，上线后手动 syncNow() 双向互通
      process.env.GEMINIBOT_DEVICE_FILE = path.join(wsB.dir, "_devB.json");
      process.env.GEMINIBOT_LOCAL_DEVICE_FILE = path.join(wsB.dir, "_localB.json");
      await fs.mkdir(path.join(wsB.dir, "diaries"), { recursive: true });
      await fs.writeFile(path.join(wsB.dir, "diaries", "2026-12-12.md"), "# 设备 B 离线日记\n", "utf-8");

      const rtB = createClusterRuntime({
        getStore: () => storeB,
        getWorkspaceDirFn: () => wsB.dir,
        heartbeatIntervalMs: 60_000,
        syncIntervalMs: 60_000,
      });
      const syncResB = await rtB.syncNow();
      assert.equal(syncResB.ok, true);
      assert.equal(await fs.readFile(path.join(wsB.dir, "diaries", "2026-12-13.md"), "utf-8").then((s) => s.trim()), "# 设备 A 日记");
      assert.equal(await fs.readFile(path.join(sharedNas.dir, "diaries", "2026-12-12.md"), "utf-8").then((s) => s.trim()), "# 设备 B 离线日记");
    } finally {
      if (prevDevFile === undefined) delete process.env.GEMINIBOT_DEVICE_FILE;
      else process.env.GEMINIBOT_DEVICE_FILE = prevDevFile;
      if (prevLocalFile === undefined) delete process.env.GEMINIBOT_LOCAL_DEVICE_FILE;
      else process.env.GEMINIBOT_LOCAL_DEVICE_FILE = prevLocalFile;
      await wsA.cleanup();
      await wsB.cleanup();
      await sharedNas.cleanup();
    }
  });

  it("6. 复盘页切换模型后重绘不会跳回默认 Opus，且生成时保持所选模型并持久化配置", async () => {
    await withDom(
      `<!DOCTYPE html><body><div id="gb-stage-scroll"></div><div id="gb-toast"></div></body>`,
      async () => {
        const state = createInitialState();
        state.view = "calendar";
        state.calSubView = "ai_work";
        state.aiWorkActiveDate = "2026-12-13";
        state.studio = { aiWorkReview: { modelId: "claude-opus-5-5-high" } };
        state.models = [
          { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
          { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
        ];
        state.aiWorkStatus = { date: "2026-12-13", metrics: { sessionCount: 2 }, devices: [] };

        const calls = [];
        const fakeApp = {
          async callServerTool(params) {
            calls.push(params);
            return { structuredContent: { ok: true } };
          },
        };
        const renderMain = () => {
          const host = document.getElementById("gb-stage-scroll");
          host.innerHTML = renderCalendarView(state);
          bindCalendarView({ app: fakeApp, state, renderMain, showToast: () => {} });
        };

        renderMain();
        const sel = document.getElementById("aiw-model-sel");
        assert.equal(sel.value, "claude-opus-5-5-high");

        sel.value = "gemini-4-neon-high";
        sel.dispatchEvent(new globalThis.window.Event("change", { bubbles: true }));
        assert.equal(state.aiWorkSelectedModel, "gemini-4-neon-high");

        // 触发一次页面重绘（模拟点击生成时的阶段刷新），下拉框必须保持用户选中的模型
        renderMain();
        assert.equal(document.getElementById("aiw-model-sel").value, "gemini-4-neon-high");
        assert.ok(
          calls.some(
            (c) =>
              c.name === "app_studio_config" &&
              c.arguments?.action === "update_studio" &&
              c.arguments?.data?.aiWorkReview?.modelId === "gemini-4-neon-high"
          ),
          "切换模型后应静默持久化至 aiWorkReview.modelId"
        );
      }
    );
  });
});
