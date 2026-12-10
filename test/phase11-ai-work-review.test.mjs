import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";

import {
  checkAndRunNightlyAiWorkReview,
  computeAiWorkTrend,
  detectStaleDeviceSnapshots,
  exportLocalAiWorkSnapshot,
  exportRecentLocalAiWorkSnapshots,
  formatFeishuAiWorkSummary,
  generateAiWorkReview,
  getAiWorkStatus,
  listAiWorkReviews,
  listAiWorkSnapshotDates,
  parseAiWorkFrontmatter,
  pruneOldSnapshots,
  readAiWorkReview,
  summarizeAiWorkMonthByDate,
} from "../src/ai-work-review-store.mjs";
import { generatePeriodDigest } from "../src/digest-store.mjs";
import { readDrawerDoc, saveDrawerDoc, searchWorkspaceDocs } from "../src/drawer-store.mjs";
import {
  collectAntigravitySessions,
  collectClaudeCodeSessions,
  collectCodexSessions,
  collectCursorSessions,
  collectGeminiBotThreads,
  detectCrossToolDuplicates,
  redactSensitiveText,
  stripToolWrappers,
} from "../src/lib/ai-work-collectors.mjs";
import { createStarterStore } from "../src/lib/store-manager.mjs";
import { getLocalDate } from "../src/lib/time.mjs";
import { TOOL_SCHEMAS, validateToolArgs } from "../src/lib/tool-schema.mjs";
import { TOOLS_MANIFEST } from "../src/lib/tools-manifest.mjs";
import { collectSyncFiles, shouldSkipSyncPath } from "../src/nas-sync.mjs";
import { saveThread } from "../src/thread-store.mjs";
import { createInitialState } from "../src/ui/state.js";
import { bindCalendarView, renderCalendarView } from "../src/view-calendar.js";
import { bindDiyView, renderDiyView } from "../src/view-diy.js";
import { bindTodayView, renderTodayView } from "../src/view-today.js";
import { createFakeAgy } from "./helpers/fake-agy.mjs";
import { createTmpWorkspace } from "./helpers/tmp-workspace.mjs";

const ROOT_DIR = path.resolve(import.meta.dirname, "..");

function createTestDom() {
  return new JSDOM(
    `<!DOCTYPE html><html lang="zh-CN"><body>
      <div id="app">
        <div class="gb-layout gb-shell">
          <div id="gb-sb-backdrop" class="gb-sb-backdrop" aria-hidden="true"></div>
          <aside class="gb-sidebar" id="gb-sidebar-host"></aside>
          <main class="gb-main" id="gb-main-host">
            <div class="gb-stage-scroll" id="gb-stage-scroll"></div>
          </main>
          <div id="gb-drawer-host" style="display:contents;"></div>
        </div>
        <div id="gb-modal-host"></div>
        <div id="gb-toast" class="gb-toast" role="status" aria-live="polite" aria-atomic="true"></div>
      </div>
    </body></html>`,
    { url: "http://localhost/" }
  );
}

async function withDom(runFn) {
  const dom = createTestDom();
  const prevWindow = globalThis.window;
  const prevDocument = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  try {
    return await runFn(dom);
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
}

async function startMcpSession({ workspaceDir, env = {}, timeoutMs = 15_000 }) {
  const proc = spawn(process.execPath, [path.join(ROOT_DIR, "src", "server-src.mjs")], {
    env: {
      ...process.env,
      GEMINIBOT_WORKSPACE: workspaceDir,
      GEMINIBOT_APP_HTML: path.join(ROOT_DIR, "README.md"),
      GEMINIBOT_DISABLE_HOST_LOG_SCAN: "1",
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let nextId = 1;
  const pending = new Map();
  let buf = "";

  proc.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf-8");
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || "";
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      try {
        const msg = JSON.parse(t);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const { resolve, timer } = pending.get(msg.id);
          clearTimeout(timer);
          pending.delete(msg.id);
          resolve(msg);
        }
      } catch {}
    }
  });

  function sendRaw(obj) {
    proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request timeout: ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  await request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "phase11-test", version: "1.0.0" },
  });
  sendRaw({ jsonrpc: "2.0", method: "notifications/initialized" });

  return {
    listTools: () => request("tools/list", {}),
    callTool: (name, args = {}) => request("tools/call", { name, arguments: args }),
    close: async () => {
      for (const { timer } of pending.values()) clearTimeout(timer);
      pending.clear();
      try {
        proc.stdin.end();
      } catch {}
      await new Promise((resolve) => {
        const killer = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {}
          resolve();
        }, 1200);
        proc.once("exit", () => {
          clearTimeout(killer);
          resolve();
        });
      });
    },
  };
}

describe("Phase 11 · 每日 AI 协作复盘（多工具 + 多设备 + 闭环）", () => {
  it("1. 多源本机采集器、包装剥离、私密过滤、敏感脱敏与跨工具重复检测", async () => {
    const ws = await createTmpWorkspace({ prefix: "gb-p11-col-" });
    try {
      const tz = "Asia/Shanghai";
      const targetDate = "2026-12-08";

      // 1a. 敏感脱敏与标签剥离
      const redacted = redactSensitiveText(
        "key=sk-testfake1234567890abcdef auth=Bearer mysecrettokenvalue1234 url=https://alice:topsecret@nas.local"
      );
      assert.ok(!redacted.includes("sk-testfake1234567890abcdef"));
      assert.ok(!redacted.includes("mysecrettokenvalue1234"));
      assert.ok(!redacted.includes("topsecret"));
      assert.ok(redacted.includes("[REDACTED]"));

      const cleanAgPrompt = stripToolWrappers(
        "<USER_REQUEST> 排查 200G 代理流量异常 </USER_REQUEST> <ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>"
      );
      assert.equal(cleanAgPrompt, "排查 200G 代理流量异常");

      const cleanCodexPrompt = stripToolWrappers(
        "# AGENTS.md instructions for repo\n<INSTRUCTIONS>ignore me</INSTRUCTIONS>\n<environment_context>cwd</environment_context>"
      );
      assert.equal(cleanCodexPrompt, "");

      // 1b. Antigravity 真实用户会话 + 纯子代理过滤
      const agRoot = path.join(ws.dir, "_fake_logs", "ag_brain");
      const userLogDir = path.join(agRoot, "sess-user-001", ".system_generated", "logs");
      const subLogDir = path.join(agRoot, "sess-sub-999", ".system_generated", "logs");
      await fs.mkdir(userLogDir, { recursive: true });
      await fs.mkdir(subLogDir, { recursive: true });

      const sharedPrompt = "帮我分析一下 GitHub Actions 为什么重复发送失败告警邮件";
      await fs.writeFile(
        path.join(userLogDir, "transcript.jsonl"),
        [
          JSON.stringify({
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            status: "DONE",
            created_at: "2026-12-08T02:10:00Z", // 10:10 CST
            content: `<USER_REQUEST> ${sharedPrompt} token=sk-testfake9988776655443322 </USER_REQUEST> <ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>`,
          }),
          JSON.stringify({
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-08T02:11:00Z",
            model: "gemini-4-neon-xhigh",
            input_tokens: 1200,
            cache_read_tokens: 4000,
            output_tokens: 300,
            tool_calls: [{ name: "read_file" }, { name: "invoke_subagent" }],
          }),
          JSON.stringify({
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "ERROR",
            created_at: "2026-12-08T02:12:00Z",
            model: "gemini-4-neon-xhigh",
            content: "已定位 ci.yml 同时监听了 push 和 pull_request",
          }),
        ].join("\n"),
        "utf-8"
      );
      await fs.writeFile(
        path.join(subLogDir, "transcript.jsonl"),
        JSON.stringify({
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          created_at: "2026-12-08T02:15:00Z",
          content: "background subagent without explicit user turn",
        }) + "\n",
        "utf-8"
      );

      const agSessions = await collectAntigravitySessions({ date: targetDate, timezone: tz, rootDir: agRoot });
      assert.equal(agSessions.length, 1);
      assert.equal(agSessions[0].sessionId, "sess-user-001");
      assert.equal(agSessions[0].toolCalls, 2);
      assert.equal(agSessions[0].subagents, 1);
      assert.equal(agSessions[0].errors, 1);
      assert.equal(agSessions[0].tokens.in, 1200);
      assert.ok(!agSessions[0].prompts[0].text.includes("sk-testfake9988776655443322"));
      assert.ok(agSessions[0].prompts[0].text.includes("[REDACTED]"));

      // 1c. Codex CLI response_item + 包装剥离 + 5s 去重
      const codexRoot = path.join(ws.dir, "_fake_logs", "codex", "2026", "12", "08");
      await fs.mkdir(codexRoot, { recursive: true });
      await fs.writeFile(
        path.join(codexRoot, "rollout-2026-12-08T10-20-00-abc.jsonl"),
        [
          JSON.stringify({ timestamp: "2026-12-08T02:20:00Z", type: "session_meta", payload: { id: "cx-001" } }),
          JSON.stringify({ timestamp: "2026-12-08T02:20:01Z", type: "turn_context", payload: { model: "gpt-5.3-codex" } }),
          JSON.stringify({
            timestamp: "2026-12-08T02:20:02Z",
            type: "response_item",
            payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>skip</environment_context>" }] },
          }),
          JSON.stringify({
            timestamp: "2026-12-08T02:20:03Z",
            type: "response_item",
            payload: { type: "message", role: "user", content: [{ type: "input_text", text: sharedPrompt }] },
          }),
          JSON.stringify({
            timestamp: "2026-12-08T02:20:04Z",
            type: "event_msg",
            payload: { type: "user_message", message: sharedPrompt },
          }),
          JSON.stringify({
            timestamp: "2026-12-08T02:20:05Z",
            type: "response_item",
            payload: { type: "function_call", name: "shell" },
          }),
          JSON.stringify({
            timestamp: "2026-12-08T02:20:08Z",
            type: "response_item",
            payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "建议收窄 push 分支范围" }] },
          }),
        ].join("\n"),
        "utf-8"
      );

      const cxSessions = await collectCodexSessions({ date: targetDate, timezone: tz, rootDir: path.join(ws.dir, "_fake_logs", "codex") });
      assert.equal(cxSessions.length, 1);
      assert.equal(cxSessions[0].userTurns, 1);
      assert.equal(cxSessions[0].toolCalls, 1);
      assert.equal(cxSessions[0].models["gpt-5.3-codex"], 1);

      // 跨工具重复检测
      const dups = detectCrossToolDuplicates([...agSessions, ...cxSessions]);
      assert.equal(dups.length, 1);
      assert.deepEqual(dups[0].tools.sort(), ["Antigravity", "Codex"]);

      // 1d. Claude Code 过滤 isMeta / 纯 tool_result
      const ccRoot = path.join(ws.dir, "_fake_logs", "claude", "projA");
      await fs.mkdir(ccRoot, { recursive: true });
      await fs.writeFile(
        path.join(ccRoot, "c1.jsonl"),
        [
          JSON.stringify({
            type: "user",
            isMeta: true,
            timestamp: "2026-12-08T03:00:00Z",
            sessionId: "cc-sess-1",
            message: { role: "user", content: "meta init message" },
          }),
          JSON.stringify({
            type: "user",
            timestamp: "2026-12-08T03:01:00Z",
            sessionId: "cc-sess-1",
            message: { role: "user", content: "重构一下状态管理模块" },
          }),
          JSON.stringify({
            type: "assistant",
            timestamp: "2026-12-08T03:01:20Z",
            sessionId: "cc-sess-1",
            message: {
              role: "assistant",
              model: "claude-opus-5-5",
              content: [{ type: "tool_use", name: "Read" }, { type: "text", text: "已读取完毕" }],
            },
          }),
          JSON.stringify({
            type: "user",
            timestamp: "2026-12-08T03:01:30Z",
            sessionId: "cc-sess-1",
            message: { role: "user", content: [{ type: "tool_result", is_error: true, content: "fail" }] },
          }),
        ].join("\n"),
        "utf-8"
      );

      const ccSessions = await collectClaudeCodeSessions({ date: targetDate, timezone: tz, rootDir: path.join(ws.dir, "_fake_logs", "claude") });
      assert.equal(ccSessions.length, 1);
      assert.equal(ccSessions[0].userTurns, 1);
      assert.equal(ccSessions[0].toolCalls, 1);
      assert.equal(ccSessions[0].errors, 1);
      assert.equal(ccSessions[0].prompts[0].text, "重构一下状态管理模块");

      // 1e. Cursor SQLite 只读采集（含缺失安全降级）
      const missingCur = await collectCursorSessions({ date: targetDate, timezone: tz, storageDir: path.join(ws.dir, "missing_cursor") });
      assert.equal(missingCur.sessions.length, 0);

      const curDir = path.join(ws.dir, "_fake_logs", "cursor");
      await fs.mkdir(curDir, { recursive: true });
      const db = new DatabaseSync(path.join(curDir, "state.vscdb"));
      db.exec("CREATE TABLE cursorDiskKV (key TEXT PRIMARY KEY, value TEXT);");
      db.exec("CREATE TABLE composerHeaders (composerId TEXT PRIMARY KEY, isSubagent INTEGER, createdAt INTEGER, lastUpdatedAt INTEGER, recency INTEGER);");
      const curTsMs = Date.parse("2026-12-08T04:00:00Z");
      db.prepare("INSERT INTO composerHeaders VALUES (?, 0, ?, ?, ?)").run("cur-1", curTsMs, curTsMs, curTsMs);
      db.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run("composerData:cur-1", JSON.stringify({ composerId: "cur-1", createdAt: curTsMs }));
      db.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
        "bubbleId:cur-1:b1",
        JSON.stringify({ type: 1, text: "帮我优化一下 CSS 网格布局", createdAt: "2026-12-08T04:00:00Z" })
      );
      db.prepare("INSERT INTO cursorDiskKV VALUES (?, ?)").run(
        "bubbleId:cur-1:b2",
        JSON.stringify({ type: 2, text: "可以改用 minmax(0, 1fr)", createdAt: "2026-12-08T04:00:10Z", modelInfo: { modelName: "claude-sonnet" } })
      );
      db.close();

      const curRes = await collectCursorSessions({ date: targetDate, timezone: tz, storageDir: curDir });
      assert.equal(curRes.sessions.length, 1);
      assert.equal(curRes.sessions[0].tool, "Cursor");
      assert.equal(curRes.sessions[0].prompts[0].text, "帮我优化一下 CSS 网格布局");

      // 1f. GeminiBot 线程采集（跳过 private: true）
      const store = createStarterStore();
      await saveThread(
        "bot-diary",
        [
          { id: "m1", sender: "user", ts: Date.parse("2026-12-08T05:00:00Z"), text: "秘密心情不想被复盘", private: true },
          { id: "m2", sender: "user", ts: Date.parse("2026-12-08T05:10:00Z"), text: "今天沙盘升级V19挺顺的", deviceName: "MacBook" },
          { id: "m3", sender: "bot", ts: Date.parse("2026-12-08T05:10:15Z"), text: "已为你记录", modelId: "claude-sonnet-5-5-medium" },
        ],
        { workspaceDir: ws.dir }
      );
      const gbSessions = await collectGeminiBotThreads({ date: targetDate, timezone: tz, workspaceDir: ws.dir, store });
      assert.equal(gbSessions.length, 1);
      assert.equal(gbSessions[0].userTurns, 1);
      assert.ok(!gbSessions[0].prompts.some((p) => p.text.includes("秘密心情")));
    } finally {
      await ws.cleanup();
    }
  });

  it("2. Map-Reduce 多设备快照导出幂等、NAS 同步白名单、新设备漂移检测与 90 天清理", async () => {
    const ws = await createTmpWorkspace({ prefix: "gb-p11-map-" });
    try {
      const targetDate = "2026-12-08";
      const agRoot = path.join(ws.dir, "_logs_ag");
      const d1 = path.join(agRoot, "s1", ".system_generated", "logs");
      await fs.mkdir(d1, { recursive: true });
      await fs.writeFile(
        path.join(d1, "transcript.jsonl"),
        [
          JSON.stringify({ source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: "2026-12-08T01:30:00Z", content: "先导出 Mac 快照测试一下" }),
          JSON.stringify({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-12-08T01:31:00Z", model: "gemini-4-neon-medium", tool_calls: [{ name: "run_command" }] }),
        ].join("\n"),
        "utf-8"
      );

      const devMac = { deviceId: "dev-mac", name: "MacBook", platform: "darwin" };
      const exp1 = await exportLocalAiWorkSnapshot({
        date: targetDate,
        timezone: "Asia/Shanghai",
        workspaceDir: ws.dir,
        deviceIdentity: devMac,
        roots: { antigravity: agRoot },
      });
      assert.equal(exp1.ok, true);
      assert.equal(exp1.changed, true);
      assert.equal(exp1.relPath, "state/ai-work-snapshots/2026-12-08--dev-mac.json");

      // 无变更再次导出严格幂等不写盘
      const exp2 = await exportLocalAiWorkSnapshot({
        date: targetDate,
        timezone: "Asia/Shanghai",
        workspaceDir: ws.dir,
        deviceIdentity: devMac,
        roots: { antigravity: agRoot },
      });
      assert.equal(exp2.changed, false);

      // 白名单与 NAS 增量文件收集均包含快照与复盘文档
      assert.equal(shouldSkipSyncPath("state/ai-work-snapshots/2026-12-08--dev-mac.json", "2026-12-08--dev-mac.json"), false);
      assert.equal(shouldSkipSyncPath("reviews/ai-work/2026-12-08.md", "2026-12-08.md"), false);
      const syncFiles = await collectSyncFiles({ workspaceDir: ws.dir });
      assert.ok(syncFiles.some((f) => f.relPath === "state/ai-work-snapshots/2026-12-08--dev-mac.json"));

      // 先基于 Mac 设备生成复盘
      const fakeModelRes = [
        "# 每日 AI 协作复盘（2026-12-08）",
        "",
        "## 一、干了什么",
        "**一句话总结**：跑通了键盘声学与跨端导出闭环。",
        "",
        "## 二、做的好的部分",
        "1. 边界很清楚。",
        "",
        "## 三、存在的问题",
        "### 1、问题一：开头静态画面过长",
        "- **存在的问题**：测试问题描述",
        "- **证据**：来自 s1 日志",
        "- **第一性原理拆解**：缺少硬数字规则",
        "- **正确思路应该是怎么样的**：设置 3 秒切换上限",
        "",
        "## 四、总结",
        "- 先锁分镜表再批产",
        '<ai-work-meta>{"oneLineSummary":"重点测试了 Mac 与 Win 多机联动","problemTitles":["开头静态画面过长"],"problemTags":["主观词盲改"],"actionItems":["先锁分镜表再开子代理"]}</ai-work-meta>',
      ].join("\n");

      const genMacOnly = await generateAiWorkReview({
        date: targetDate,
        timezone: "Asia/Shanghai",
        store: createStarterStore(),
        skipLocalExport: true,
        workspaceDir: ws.dir,
        deviceIdentity: devMac,
        runAgyStreamFn: async () => ({ ok: true, response: fakeModelRes }),
      });
      assert.equal(genMacOnly.ok, true);

      // 稍后 Windows 4090D 设备通过 NAS 同步落盘其 2026-12-08 快照
      const winSnapRel = "state/ai-work-snapshots/2026-12-08--dev-win.json";
      await fs.writeFile(
        path.join(ws.dir, winSnapRel),
        JSON.stringify({
          version: 1,
          date: targetDate,
          deviceId: "dev-win",
          deviceName: "公司4090D",
          platform: "win32",
          contentHash: "winhash99887766",
          updatedAt: new Date().toISOString(),
          sessions: [{ tool: "Codex", sessionId: "win-1", shortId: "win-1", userTurns: 2, planTurns: 3, toolCalls: 5, errors: 0, prompts: [{ time: "16:00", text: "跑4090D重建", len: 10 }] }],
          crossToolDuplicates: [],
          metrics: { sessionCount: 1, userTurns: 2, planTurns: 3, toolCalls: 5, errors: 0, errorRatePct: 0, subagents: 0 },
        }),
        "utf-8"
      );

      const readAfterWin = await readAiWorkReview({ date: targetDate, workspaceDir: ws.dir });
      assert.equal(readAfterWin.hasNewerDeviceSnapshots, true);
      assert.equal(readAfterWin.staleDevices.length, 1);
      assert.equal(readAfterWin.staleDevices[0].deviceId, "dev-win");
      assert.equal(readAfterWin.staleDevices[0].reason, "new_device");

      const directCheck = detectStaleDeviceSnapshots(readAfterWin.frontmatter, readAfterWin.snapshots);
      assert.equal(directCheck.hasNewerDeviceSnapshots, true);

      // 清理超出保留天数的旧快照
      await fs.writeFile(path.join(ws.dir, "state/ai-work-snapshots/2026-01-01--dev-mac.json"), "{}", "utf-8");
      const pruned = await pruneOldSnapshots({ workspaceDir: ws.dir, retentionDays: 90, today: targetDate });
      assert.ok(pruned.deletedFiles.includes("state/ai-work-snapshots/2026-01-01--dev-mac.json"));
      assert.equal(fsSync.existsSync(path.join(ws.dir, "state/ai-work-snapshots/2026-12-08--dev-mac.json")), true);
    } finally {
      await ws.cleanup();
    }
  });

  it("3. 空日不造假、模型降级不落盘、高推理模型保持、抽屉只读、FTS5 检索与多级摘要联动", async () => {
    const ws = await createTmpWorkspace({ prefix: "gb-p11-gen-" });
    try {
      const store = createStarterStore();

      // 空日不造假
      const emptyRes = await generateAiWorkReview({
        date: "2026-12-02",
        store,
        workspaceDir: ws.dir,
        runAgyStreamFn: async () => {
          throw new Error("should not call model on empty day");
        },
      });
      assert.equal(emptyRes.ok, true);
      assert.equal(emptyRes.empty, true);
      assert.equal(fsSync.existsSync(path.join(ws.dir, "reviews/ai-work/2026-12-02.md")), false);

      // 准备有真实会话的 2026-12-08 快照
      await fs.mkdir(path.join(ws.dir, "state/ai-work-snapshots"), { recursive: true });
      await fs.writeFile(
        path.join(ws.dir, "state/ai-work-snapshots/2026-12-08--dev-a.json"),
        JSON.stringify({
          version: 1,
          date: "2026-12-08",
          deviceId: "dev-a",
          deviceName: "Mac主力机",
          platform: "darwin",
          contentHash: "hash-a1",
          updatedAt: new Date().toISOString(),
          sessions: [
            {
              tool: "Antigravity",
              sessionId: "ag-1",
              shortId: "ag-1",
              userTurns: 4,
              planTurns: 12,
              toolCalls: 20,
              subagents: 2,
              errors: 1,
              models: { "gemini-4-neon-xhigh": 12 },
              spanStart: "10:00",
              spanEnd: "11:00",
              prompts: [{ time: "10:05", text: "把键盘声学视频改顺一点", len: 12 }],
              lastOutcome: "已更新",
            },
          ],
          crossToolDuplicates: [],
          metrics: { sessionCount: 1, userTurns: 4, planTurns: 12, toolCalls: 20, subagents: 2, errors: 1, errorRatePct: 3.1 },
        }),
        "utf-8"
      );

      // 模型失败降级不写假文件
      const failRes = await generateAiWorkReview({
        date: "2026-12-08",
        store,
        skipLocalExport: true,
        workspaceDir: ws.dir,
        runAgyStreamFn: async () => ({ ok: false, error: "upstream error" }),
      });
      assert.equal(failRes.ok, false);
      assert.equal(failRes.degraded, true);
      assert.equal(fsSync.existsSync(path.join(ws.dir, "reviews/ai-work/2026-12-08.md")), false);

      // 验证高推理模型未被强降为 -low，且剥离 <ai-work-meta>
      let seenModelId = "";
      let seenEffort = "";
      const okRes = await generateAiWorkReview({
        date: "2026-12-08",
        store,
        skipLocalExport: true,
        workspaceDir: ws.dir,
        runAgyStreamFn: async ({ modelId, effort }) => {
          seenModelId = modelId;
          seenEffort = effort;
          return {
            ok: true,
            response: `# 每日 AI 协作复盘（2026-12-08）\n\n## 一、干了什么\n优化键盘声学视频。\n\n## 二、做的好的部分\n1. 控制良好。\n\n## 三、存在的问题\n### 1、问题一：主观描述过多\n- **存在的问题**：不够具体\n- **证据**：ag-1\n- **第一性原理拆解**：缺验收标准\n- **正确思路应该是怎么样的**：列出负面清单\n\n## 四、总结\n- 明天固定抽帧检查\n<ai-work-meta>{"oneLineSummary":"聚焦键盘声学视频打磨","problemTitles":["主观描述过多"],"problemTags":["主观词盲改"],"actionItems":["片头改为每2秒抽帧先过目"]}</ai-work-meta>`,
          };
        },
      });
      assert.equal(okRes.ok, true);
      assert.equal(seenModelId, "claude-opus-5-5-high");
      assert.equal(seenEffort, "high");
      assert.ok(!okRes.review.body.includes("<ai-work-meta>"));

      // Frontmatter 往返解析与 FTS5 检索 & 抽屉只读保护
      const rawSaved = await fs.readFile(path.join(ws.dir, "reviews/ai-work/2026-12-08.md"), "utf-8");
      const parsedFm = parseAiWorkFrontmatter(rawSaved);
      assert.equal(parsedFm.hasFrontmatter, true);
      assert.equal(parsedFm.frontmatter.modelId, "claude-opus-5-5-high");
      assert.deepEqual(parsedFm.frontmatter.problemTags, ["主观词盲改"]);
      assert.deepEqual(parsedFm.frontmatter.actionItems, ["片头改为每2秒抽帧先过目"]);

      const drawerDoc = await readDrawerDoc("reviews/ai-work/2026-12-08.md");
      assert.equal(drawerDoc.readOnly, true);
      assert.ok(!drawerDoc.text.startsWith("---\n"));
      await assert.rejects(saveDrawerDoc("reviews/ai-work/2026-12-08.md", "# hijack"), /只读/);

      const ftsHits = await searchWorkspaceDocs("键盘声学", { workspaceDir: ws.dir, kinds: ["ai_work_review"] });
      assert.ok(ftsHits.some((h) => h.relPath === "reviews/ai-work/2026-12-08.md"));

      // 周报多级摘要自动纳入 ai_work_review
      const weekDigest = await generatePeriodDigest({
        level: "weekly",
        period: "2026-W50",
        store,
        workspaceDir: ws.dir,
        runAgyStreamFn: async () => ({ ok: true, response: "# 2026-W50 每周摘要\n已归纳每日 AI 协作复盘。" }),
      });
      assert.equal(weekDigest.ok, true);
      assert.ok(weekDigest.sources.includes("reviews/ai-work/2026-12-08.md"));

      // 趋势统计
      const trend = await computeAiWorkTrend({ days: 30, workspaceDir: ws.dir, today: "2026-12-08" });
      assert.equal(trend.reviewCount, 1);
      assert.equal(trend.topProblemTags[0].tag, "主观词盲改");
    } finally {
      await ws.cleanup();
    }
  });

  it("4. 夜间 22:30 自动调度：启动防雪崩、集群幂等锁防重跑与飞书精简摘要推送", async () => {
    const ws = await createTmpWorkspace({ prefix: "gb-p11-sched-" });
    try {
      const store = createStarterStore();
      store.studio.timezone = "Asia/Shanghai";
      store.studio.feishu.enabled = true;

      await fs.mkdir(path.join(ws.dir, "state/ai-work-snapshots"), { recursive: true });
      await fs.writeFile(
        path.join(ws.dir, "state/ai-work-snapshots/2026-12-08--dev-mac.json"),
        JSON.stringify({
          version: 1,
          date: "2026-12-08",
          deviceId: "dev-mac",
          deviceName: "MacBook",
          platform: "darwin",
          contentHash: "sched-hash-1",
          sessions: [{ tool: "Antigravity", sessionId: "s1", shortId: "s1", userTurns: 3, planTurns: 5, toolCalls: 9, errors: 0, prompts: [{ time: "21:00", text: "写代码", len: 3 }] }],
          crossToolDuplicates: [],
          metrics: { sessionCount: 1, userTurns: 3, planTurns: 5, toolCalls: 9, errors: 0, errorRatePct: 0, subagents: 0 },
        }),
        "utf-8"
      );

      const now2235Ms = Date.parse("2026-12-08T14:35:00Z"); // 22:35 CST

      // 启动时间 22:32 晚于 22:30 -> 防雪崩跳过
      const missed = await checkAndRunNightlyAiWorkReview({
        store,
        startupDate: "2026-12-08",
        startupHhmm: "22:32",
        nowMs: now2235Ms,
        workspaceDir: ws.dir,
      });
      assert.equal(missed.skipped, true);
      assert.equal(missed.reason, "MISSED_BEFORE_STARTUP");

      // 模拟全集群认领 + 飞书精简推送
      const pushes = [];
      let clusterDone = false;
      const runOk = await checkAndRunNightlyAiWorkReview({
        store,
        secrets: { feishuAppSecret: "sec-test" },
        startupDate: "2026-12-08",
        startupHhmm: "20:00",
        nowMs: now2235Ms,
        workspaceDir: ws.dir,
        claimClusterRunFn: async () => ({ claimed: true }),
        completeClusterRunFn: async (p) => {
          if (p.status === "done") clusterDone = true;
        },
        pushToFeishuFn: async (msg) => {
          pushes.push(msg);
          return { ok: true };
        },
        runAgyStreamFn: async () => ({
          ok: true,
          response: "# 每日 AI 协作复盘（2026-12-08）\n\n## 一、干了什么\n完成了测试。\n\n## 二、做的好的部分\n1. 很稳。\n\n## 三、存在的问题\n### 1、问题一：示例\n- **存在的问题**：a\n- **证据**：b\n- **第一性原理拆解**：c\n- **正确思路应该是怎么样的**：d\n\n## 四、总结\n- 坚持每日复盘\n<ai-work-meta>{\"oneLineSummary\":\"夜跑稳定完成\",\"problemTitles\":[\"示例\"],\"problemTags\":[\"稳态测试\"],\"actionItems\":[\"坚持每日复盘\"]}</ai-work-meta>",
        }),
      });
      assert.equal(runOk.ok, true);
      assert.equal(runOk.feishuPushed, true);
      assert.equal(clusterDone, true);
      assert.equal(pushes.length, 1);
      assert.ok(pushes[0].title.includes("2026-12-08"));
      assert.ok(formatFeishuAiWorkSummary(runOk.review).includes("夜跑稳定完成"));
      assert.equal(store.studio.aiWorkReview.lastAutoRunDate, "2026-12-08");
    } finally {
      await ws.cleanup();
    }
  });

  it("5. 24 工具 Schema 一致性与真实 MCP stdio 闭环（snapshot / generate / list / read / trend）", async () => {
    assert.equal(TOOLS_MANIFEST.length, 24);
    assert.equal(Object.keys(TOOL_SCHEMAS).length, 24);
    for (const act of [
      "ai_work_status",
      "ai_work_sync_snapshot",
      "ai_work_list",
      "ai_work_read",
      "ai_work_generate",
      "ai_work_trend",
      "ai_work_push_feishu",
    ]) {
      assert.equal(validateToolArgs("app_insights", { action: act }).ok, true);
    }

    const shanghaiToday = getLocalDate(Date.now(), "Asia/Shanghai");
    const ws = await createTmpWorkspace({ prefix: "gb-p11-mcp-" });
    const fakeAgyDir = path.join(ws.dir, "_fake_agy");
    const brainDir = path.join(ws.dir, "_mcp_ag_brain");
    const sessDir = path.join(brainDir, "mcp-s1", ".system_generated", "logs");
    await fs.mkdir(sessDir, { recursive: true });
    await fs.writeFile(
      path.join(sessDir, "transcript.jsonl"),
      [
        JSON.stringify({ source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", created_at: `${shanghaiToday}T04:00:00Z`, content: "MCP 闭环生成测试" }),
        JSON.stringify({ source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: `${shanghaiToday}T04:01:00Z`, model: "gemini-4-neon-medium", tool_calls: [{ name: "read_file" }] }),
      ].join("\n"),
      "utf-8"
    );

    const fakeResponse =
      `# 每日 AI 协作复盘（${shanghaiToday}）\n\n## 一、干了什么\n跑通 MCP。\n\n## 二、做的好的部分\n1. 快。\n\n## 三、存在的问题\n### 1、问题一：样本少\n- **存在的问题**：仅1会话\n- **证据**：mcp-s1\n- **第一性原理拆解**：样少\n- **正确思路应该是怎么样的**：多积累\n\n## 四、总结\n- 继续保持\n<ai-work-meta>{"oneLineSummary":"MCP全链路闭环通过","problemTitles":["样本少"],"problemTags":["测试标签"],"actionItems":["继续积累真实样本"]}</ai-work-meta>`;

    const fake = await createFakeAgy({ dir: fakeAgyDir, config: { responseText: fakeResponse } });
    let mcp = null;
    try {
      mcp = await startMcpSession({
        workspaceDir: ws.dir,
        env: fake.buildEnv({
          GEMINIBOT_AGY_BRAIN_DIR: brainDir,
        }),
      });

      const listToolsRes = await mcp.listTools();
      assert.equal(listToolsRes.result.tools.length, 24);

      await mcp.callTool("app_studio_config", {
        action: "update_studio",
        data: { timezone: "Asia/Shanghai" },
      });

      const syncRes = (
        await mcp.callTool("app_insights", { action: "ai_work_sync_snapshot", date: shanghaiToday, force: true })
      ).result.structuredContent;
      assert.equal(syncRes.ok, true);
      assert.equal(syncRes.empty, false);

      const genRes = (
        await mcp.callTool("app_insights", { action: "ai_work_generate", date: shanghaiToday })
      ).result.structuredContent;
      assert.equal(genRes.ok, true);
      assert.equal(genRes.relPath, `reviews/ai-work/${shanghaiToday}.md`);
      assert.equal(genRes.review.frontmatter.oneLineSummary, "MCP全链路闭环通过");

      const listRes = (await mcp.callTool("app_insights", { action: "ai_work_list" })).result.structuredContent;
      assert.equal(listRes.ok, true);
      assert.equal(listRes.reviews.length, 1);
      assert.equal(Array.isArray(listRes.snapshotDates), true);
      assert.equal(listRes.snapshotDates.some((s) => s.date === shanghaiToday), true);

      const calMonthRes = (
        await mcp.callTool("app_calendar", { action: "month", yearMonth: shanghaiToday.slice(0, 7), domain: "all" })
      ).result.structuredContent;
      assert.ok(calMonthRes.aiWorkByDate);
      assert.ok(calMonthRes.aiWorkByDate[shanghaiToday]);
      assert.equal(calMonthRes.aiWorkByDate[shanghaiToday].hasReview, true);

      const readRes = (await mcp.callTool("app_insights", { action: "ai_work_read", date: shanghaiToday })).result.structuredContent;
      assert.equal(readRes.ok, true);
      assert.ok(readRes.review.body.includes("MCP"));

      const trendRes = (await mcp.callTool("app_insights", { action: "ai_work_trend", days: 7 })).result.structuredContent;
      assert.equal(trendRes.ok, true);
      assert.equal(trendRes.trend.reviewCount, 1);

      const updRes = (
        await mcp.callTool("app_studio_config", {
          action: "update_studio",
          data: { aiWorkReview: { scheduleTime: "23:15", autoPushFeishu: false } },
        })
      ).result.structuredContent;
      assert.equal(updRes.ok, true);
      assert.equal(updRes.studio.aiWorkReview.scheduleTime, "23:15");
      assert.equal(updRes.studio.aiWorkReview.autoPushFeishu, false);

      const bootRes = (await mcp.callTool("app_bootstrap", {})).result.structuredContent;
      assert.ok(bootRes.aiWorkSummary);
      assert.equal(bootRes.aiWorkSummary.metrics.toolCalls >= 1, true);
    } finally {
      if (mcp) await mcp.close();
      await ws.cleanup();
    }
  });

  it("6. JSDOM 前端闭环：今日复盘卡、阅历 AI 协作复盘（漂移横幅/转承诺/追问）与 DIY 设定", async () => {
    await withDom(async (dom) => {
      const doc = dom.window.document;
      const stage = doc.getElementById("gb-stage-scroll");

      // 6a) Today 视图渲染与跳转到 AI 协作复盘
      const tState = createInitialState();
      tState.view = "today";
      tState.bots = [{ id: "bot-reflect", name: "反思师", drawerKind: "reflect", color: "#8B5CF6", avatarId: "reflect" }];
      tState.aiWorkSummary = {
        date: "2026-12-08",
        metrics: { sessionCount: 5, toolCalls: 88, errors: 3 },
        devices: [{ deviceId: "d1", deviceName: "Mac" }, { deviceId: "d2", deviceName: "Win" }],
        hasTodayReview: true,
        todayReview: {
          date: "2026-12-08",
          oneLineSummary: "今天完成了跨端部署",
          problemTitles: ["主观词较多"],
        },
        hasNewerDeviceSnapshots: true,
      };
      stage.innerHTML = renderTodayView(tState);
      assert.ok(stage.querySelector("#today-ai-work-card"));
      assert.ok(stage.querySelector("#today-aiw-merge"));

      let switchedView = "";
      bindTodayView({
        app: { callServerTool: async () => ({ structuredContent: { ok: true } }) },
        state: tState,
        setView: (v) => {
          switchedView = v;
        },
        renderMain: () => {},
        selectThread: async () => {},
        showToast: () => {},
        openDrawerFor: () => {},
      });
      stage.querySelector("#today-aiw-open").click();
      assert.equal(switchedView, "calendar");
      assert.equal(tState.calSubView, "ai_work");

      // 6b) 阅历 -> AI 协作复盘渲染、漂移提示、转为个人承诺 & 继续追问
      const cState = createInitialState();
      cState.view = "calendar";
      cState.calSubView = "ai_work";
      cState.bots = [{ id: "bot-reflect", name: "反思师", drawerKind: "reflect" }];
      cState.aiWorkActiveDate = "2026-12-08";
      cState.aiWorkStatus = {
        date: "2026-12-08",
        metrics: { sessionCount: 2, userTurns: 9, planTurns: 30, toolCalls: 50, errors: 1, errorRatePct: 1.3, subagents: 2, crossToolDuplicateCount: 1 },
        devices: [{ deviceId: "d1", deviceName: "Mac", platform: "darwin", sessionCount: 2, metrics: { toolCalls: 50, errors: 1 } }],
        hasNewerDeviceSnapshots: true,
        staleDevices: [{ deviceId: "d2", deviceName: "4090D", reason: "new_device" }],
      };
      cState.aiWorkList = [{ date: "2026-12-08", sessionCount: 2, errors: 1, oneLineSummary: "一句话摘要" }];
      cState.aiWorkTrend = {
        days: 30,
        reviewCount: 1,
        totalToolCalls: 50,
        avgErrorRatePct: 1.3,
        totalDuplicates: 1,
        topProblemTags: [{ tag: "主观词盲改", count: 2 }],
        series: [{ date: "2026-12-08", toolCalls: 50, errorRatePct: 1.3 }],
      };
      cState.aiWorkActiveDoc = {
        date: "2026-12-08",
        relPath: "reviews/ai-work/2026-12-08.md",
        frontmatter: {
          date: "2026-12-08",
          modelId: "claude-opus-5-5-high",
          sessionCount: 2,
          toolCalls: 50,
          errors: 1,
          oneLineSummary: "一句话摘要",
          problemTags: ["主观词盲改"],
          actionItems: ["新选题必须先开新窗口"],
        },
        body: "# 每日 AI 协作复盘（2026-12-08）\n\n## 一、干了什么\n正测试。\n\n## 四、总结\n- 新选题必须先开新窗口",
        hasNewerDeviceSnapshots: true,
        staleDevices: [{ deviceId: "d2", deviceName: "4090D", reason: "new_device" }],
      };

      const calCalls = [];
      let jumpedBot = "";
      const renderCal = () => {
        stage.innerHTML = renderCalendarView(cState);
        bindCalendarView({
          app: {
            callServerTool: async ({ name, arguments: args }) => {
              calCalls.push({ name, args });
              return { structuredContent: { ok: true } };
            },
          },
          state: cState,
          renderMain: renderCal,
          selectThread: async (id) => {
            jumpedBot = id;
          },
          showToast: () => {},
          openDrawerFor: () => {},
          refreshBootstrap: async () => {},
        });
      };
      renderCal();

      assert.ok(stage.querySelector(".gb-aiw-stale-banner"));
      assert.ok(stage.querySelector(".gb-aiw-md").innerHTML.includes("正测试"));

      stage.querySelector('[data-aiw-commit="新选题必须先开新窗口"]').click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(calCalls[0].name, "app_insights");
      assert.equal(calCalls[0].args.action, "decision_create");
      assert.equal(calCalls[0].args.kind, "commitment");
      assert.equal(calCalls[0].args.title, "新选题必须先开新窗口");

      stage.querySelector("#aiw-followup-chat").click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(jumpedBot, "bot-reflect");
      assert.ok(cState.pendingRefs["bot-reflect"].some((r) => r.relPath === "reviews/ai-work/2026-12-08.md"));

      // 6c) DIY -> 定时任务 保存 AI 协作复盘设定
      const dState = createInitialState();
      dState.view = "diy";
      dState.diyTab = "routines";
      dState.models = [{ id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" }];
      dState.studio = {
        aiWorkReview: {
          enabled: true,
          autoNightly: true,
          scheduleTime: "22:30",
          autoPushFeishu: true,
          modelId: "claude-opus-5-5-high",
          sources: { antigravity: true, geminibot: true, codex: true, claudeCode: true, cursor: false },
        },
      };
      const diyCalls = [];
      stage.innerHTML = renderDiyView(dState);
      bindDiyView({
        app: {
          callServerTool: async ({ name, arguments: args }) => {
            diyCalls.push({ name, args });
            return { structuredContent: { ok: true, studio: dState.studio } };
          },
        },
        state: dState,
        renderAll: () => {},
        renderMain: () => {},
        renderModalHost: () => {},
        refreshBootstrap: async () => {},
        selectThread: async () => {},
        showToast: () => {},
      });
      stage.querySelector("#diy-aiw-time").value = "23:00";
      stage.querySelector("#diy-aiw-save").click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(diyCalls[0].name, "app_studio_config");
      assert.equal(diyCalls[0].args.action, "update_studio");
      assert.equal(diyCalls[0].args.data.aiWorkReview.scheduleTime, "23:00");
      assert.equal(diyCalls[0].args.data.aiWorkReview.sources.cursor, false);
    });
  });

  it("7. 多端快照聚合（近 7 天批量导出、待复盘快照日期列表、月历 AI 轨迹点亮与直达跳转）", async () => {
    const ws = await createTmpWorkspace();
    try {
      const store = createStarterStore();
      store.studio.timezone = "Asia/Shanghai";
      const brainDir = path.join(ws.dir, "fixtures-brain-range");
      const conv1 = path.join(brainDir, "conv-d1", ".system_generated", "logs");
      const conv2 = path.join(brainDir, "conv-d2", ".system_generated", "logs");
      await fs.mkdir(conv1, { recursive: true });
      await fs.mkdir(conv2, { recursive: true });
      await fs.writeFile(
        path.join(conv1, "transcript.jsonl"),
        `${JSON.stringify({ source: "USER_EXPLICIT", step_index: 1, type: "USER_INPUT", status: "DONE", created_at: "2026-12-07T04:00:00Z", content: "排查双端同步" })}\n`,
        "utf-8"
      );
      await fs.writeFile(
        path.join(conv2, "transcript.jsonl"),
        `${JSON.stringify({ source: "USER_EXPLICIT", step_index: 1, type: "USER_INPUT", status: "DONE", created_at: "2026-12-09T05:00:00Z", content: "整理阅历展示" })}\n`,
        "utf-8"
      );

      const batch1 = await exportRecentLocalAiWorkSnapshots({
        days: 5,
        endDate: "2026-12-10",
        timezone: "Asia/Shanghai",
        workspaceDir: ws.dir,
        store,
        deviceIdentity: { deviceId: "dev-mac-1", name: "Mac-Pro", platform: "darwin" },
        roots: {
          antigravity: brainDir,
          codex: path.join(ws.dir, "none-codex"),
          claudeCode: path.join(ws.dir, "none-cc"),
          cursor: path.join(ws.dir, "none-cur"),
        },
      });
      assert.equal(batch1.ok, true);
      assert.equal(batch1.changedCount, 2);

      // 二次无变化补扫应零写盘
      const batch2 = await exportRecentLocalAiWorkSnapshots({
        days: 5,
        endDate: "2026-12-10",
        timezone: "Asia/Shanghai",
        workspaceDir: ws.dir,
        store,
        deviceIdentity: { deviceId: "dev-mac-1", name: "Mac-Pro", platform: "darwin" },
        roots: {
          antigravity: brainDir,
          codex: path.join(ws.dir, "none-codex"),
          claudeCode: path.join(ws.dir, "none-cc"),
          cursor: path.join(ws.dir, "none-cur"),
        },
      });
      assert.equal(batch2.changedCount, 0);

      // 模拟另一台 Win 设备同步过来的 2026-12-07 快照
      const winSnapPath = path.join(ws.dir, "state", "ai-work-snapshots", "2026-12-07--dev-win-1.json");
      await fs.writeFile(
        winSnapPath,
        JSON.stringify({
          version: 1,
          date: "2026-12-07",
          deviceId: "dev-win-1",
          deviceName: "Win-Robin",
          platform: "win32",
          contentHash: "win-hash-07",
          metrics: { sessionCount: 12, userTurns: 25, toolCalls: 90, errors: 2 },
          sessions: Array.from({ length: 12 }, (_, idx) => ({ id: `w-${idx}`, tool: "antigravity" })),
        }),
        "utf-8"
      );

      const snapDates = await listAiWorkSnapshotDates({ workspaceDir: ws.dir });
      assert.equal(snapDates.length, 2);
      assert.equal(snapDates[0].date, "2026-12-09");
      assert.equal(snapDates[1].date, "2026-12-07");
      assert.equal(snapDates[1].deviceCount, 2);
      assert.equal(snapDates[1].sessionCount, 13);

      const monthMap = await summarizeAiWorkMonthByDate({ yearMonth: "2026-12", workspaceDir: ws.dir });
      assert.equal(monthMap["2026-12-07"].deviceCount, 2);
      assert.equal(monthMap["2026-12-07"].hasReview, false);
      assert.equal(monthMap["2026-12-09"].sessionCount, 1);

      // JSDOM：按天翻看月历格子 + 右侧双端轨迹卡 + 点击一键跳转 AI 复盘 + 左侧待复盘列表
      await withDom(async (dom) => {
        const doc = dom.window.document;
        const stage = doc.getElementById("gb-stage-scroll");
        const st = createInitialState();
        st.view = "calendar";
        st.calSubView = "calendar";
        st.calMonth = "2026-12";
        st.selectedCalDate = "2026-12-07";
        st.calData = {
          yearMonth: "2026-12",
          availableMonths: ["2026-12"],
          days: {},
          diaryMetaByDate: {},
          aiWorkByDate: monthMap,
          totalCount: 0,
          unreadStats: { count: 0, daysCount: 0 },
        };

        const renderCal = () => {
          stage.innerHTML = renderCalendarView(st);
          bindCalendarView({
            app: {
              callServerTool: async ({ arguments: args }) => {
                if (args.action === "ai_work_list") {
                  return { structuredContent: { ok: true, reviews: [], snapshotDates: snapDates } };
                }
                if (args.action === "ai_work_status") {
                  return {
                    structuredContent: {
                      ok: true,
                      status: {
                        date: args.date || "2026-12-07",
                        metrics: { sessionCount: 13, toolCalls: 90, errors: 2 },
                        devices: monthMap["2026-12-07"].devices,
                      },
                    },
                  };
                }
                return { structuredContent: { ok: true } };
              },
            },
            state: st,
            renderMain: renderCal,
            selectThread: async () => {},
            showToast: () => {},
            openDrawerFor: () => {},
            refreshBootstrap: async () => {},
          });
        };

        renderCal();
        const cell07 = stage.querySelector('[data-cal-day="2026-12-07"]');
        assert.ok(cell07.innerHTML.includes("AI 13场·2端"));
        assert.ok(stage.querySelector(".gb-cal-aiw-card"));
        assert.ok(stage.querySelector('[data-cal-open-aiw="2026-12-07"]'));

        stage.querySelector('[data-cal-open-aiw="2026-12-07"]').click();
        await new Promise((r) => setTimeout(r, 30));
        assert.equal(st.calSubView, "ai_work");
        assert.equal(st.aiWorkActiveDate, "2026-12-07");
        assert.ok(stage.querySelector('[data-aiw-pick-date="2026-12-07"]'));
        assert.ok(stage.querySelector('[data-aiw-pick-date="2026-12-09"]'));
        assert.ok(stage.innerHTML.includes("待复盘"));
        assert.ok(stage.innerHTML.includes("Win-Robin 12"));
      });
    } finally {
      await ws.cleanup();
    }
  });
});
