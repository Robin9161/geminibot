import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  cleanupOldLogs,
  createLogger,
  getLogDate,
  getLogFilePath,
  installProcessErrorHandlers,
} from "../src/lib/log.mjs";
import { setConfiguredTimezone } from "../src/lib/time.mjs";
import { TOOL_SCHEMAS, validateToolArgs } from "../src/lib/tool-schema.mjs";
import { TOOLS_MANIFEST } from "../src/lib/tools-manifest.mjs";
import { APP_VERSION } from "../src/lib/version.mjs";
import { createFakeAgy } from "./helpers/fake-agy.mjs";
import { createTmpWorkspace } from "./helpers/tmp-workspace.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

function runProcess(proc) {
  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    proc.stdout?.on("data", (d) => {
      stdout += d.toString("utf-8");
    });
    proc.stderr?.on("data", (d) => {
      stderr += d.toString("utf-8");
    });
    proc.on("error", reject);
    proc.on("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

describe("Phase 0 · 工程基线", () => {
  it("版本号在 package.json、plugin.json 与 src/lib/version.mjs 保持完全一致", async () => {
    const pkg = JSON.parse(await fs.readFile(path.join(ROOT_DIR, "package.json"), "utf-8"));
    const plugin = JSON.parse(await fs.readFile(path.join(ROOT_DIR, "plugin.json"), "utf-8"));
    assert.equal(APP_VERSION, "6.3.0");
    assert.equal(pkg.version, APP_VERSION);
    assert.equal(plugin.version, APP_VERSION);
    assert.equal(pkg.engines?.node, ">=22.5.0");
  });

  it("log.mjs 按天写入隔离工作区日志，绝不污染 stdout，且自动清理超过 14 天旧日志", async () => {
    const ws = await createTmpWorkspace();
    setConfiguredTimezone("Asia/Shanghai");
    try {
      const nowMs = Date.UTC(2026, 11, 5, 4, 0, 0); // 北京时间 2026-12-05 12:00:00
      const todayStr = getLogDate(nowMs);
      assert.equal(todayStr, "2026-12-05");

      // 预置 16 天前、15 天前、刚好 14 天前、1 天前的日志及非日志干扰文件
      const dayMs = 86_400_000;
      const old16 = `geminibot-${getLogDate(nowMs - 16 * dayMs)}.log`;
      const old15 = `geminibot-${getLogDate(nowMs - 15 * dayMs)}.log`;
      const edge14 = `geminibot-${getLogDate(nowMs - 14 * dayMs)}.log`;
      const recent1 = `geminibot-${getLogDate(nowMs - 1 * dayMs)}.log`;
      const unrelated = "keep-me.txt";

      for (const name of [old16, old15, edge14, recent1, unrelated]) {
        await fs.writeFile(path.join(ws.logsDir, name), "placeholder\n", "utf-8");
      }

      // 拦截 process.stdout.write 校验写入日志时绝不输出到 stdout
      const origStdoutWrite = process.stdout.write.bind(process.stdout);
      const stdoutChunks = [];
      process.stdout.write = (chunk, ...rest) => {
        stdoutChunks.push(String(chunk));
        return true;
      };

      try {
        const logger = createLogger("phase0-test", { nowFn: () => nowMs });
        logger.info("启动测试日志", { count: 1 });
        logger.warn("测试警告");
        logger.error("测试错误", { err: new Error("simulated-failure") });

        // 验证带抛错 getter 与抛错 Proxy 的 meta 会安全降级而非抛出异常
        const badGetterMeta = {
          get trap() {
            throw new Error("getter-boom");
          },
        };
        const badProxyMeta = new Proxy(
          {},
          {
            ownKeys() {
              throw new Error("proxy-boom");
            },
          }
        );
        logger.error("不可序列化 getter", badGetterMeta);
        logger.error("不可序列化 proxy", badProxyMeta);
      } finally {
        process.stdout.write = origStdoutWrite;
      }

      assert.equal(stdoutChunks.length, 0, "log.mjs 不得向 stdout 写入任何内容");

      const expectedFile = getLogFilePath(nowMs);
      assert.equal(expectedFile, path.join(ws.logsDir, `geminibot-${todayStr}.log`));
      const lines = (await fs.readFile(expectedFile, "utf-8")).trim().split("\n").map((l) => JSON.parse(l));
      assert.equal(lines.length, 5);
      assert.equal(lines[0].level, "info");
      assert.equal(lines[0].component, "phase0-test");
      assert.equal(lines[0].msg, "启动测试日志");
      assert.equal(lines[2].level, "error");
      assert.equal(lines[2].meta.err.message, "simulated-failure");
      assert.equal(lines[3].meta, "[Unserializable]");
      assert.equal(lines[4].meta, "[Unserializable]");

      // 验证超 14 天日志已被清理，14 天内与非日志文件名保留
      assert.equal(fsSync.existsSync(path.join(ws.logsDir, old16)), false);
      assert.equal(fsSync.existsSync(path.join(ws.logsDir, old15)), false);
      assert.equal(fsSync.existsSync(path.join(ws.logsDir, edge14)), true);
      assert.equal(fsSync.existsSync(path.join(ws.logsDir, recent1)), true);
      assert.equal(fsSync.existsSync(path.join(ws.logsDir, unrelated)), true);

      // 直接验证 cleanupOldLogs 返回值
      await fs.writeFile(path.join(ws.logsDir, old15), "again\n", "utf-8");
      const removed = cleanupOldLogs(ws.logsDir, nowMs, 14);
      assert.deepEqual(removed, [old15]);
    } finally {
      setConfiguredTimezone("");
      await ws.cleanup();
    }
  });

  it("installProcessErrorHandlers 注册全局异常处理，发生 unhandledRejection 时仅记日志不崩溃退出", async () => {
    const ws = await createTmpWorkspace();
    try {
      const beforeRej = process.listenerCount("unhandledRejection");
      const beforeExc = process.listenerCount("uncaughtException");
      const uninstall = installProcessErrorHandlers("unit-check");
      assert.equal(process.listenerCount("unhandledRejection"), beforeRej + 1);
      assert.equal(process.listenerCount("uncaughtException"), beforeExc + 1);
      // 重复安装不应叠加监听器数量
      installProcessErrorHandlers("unit-check-2");
      assert.equal(process.listenerCount("unhandledRejection"), beforeRej + 1);
      uninstall();
      assert.equal(process.listenerCount("unhandledRejection"), beforeRej);
      assert.equal(process.listenerCount("uncaughtException"), beforeExc);

      // 在独立子进程中真实触发 unhandledRejection，验证进程不崩溃且日志落盘、stdout 为空
      const logModUrl = pathToFileURL(path.join(ROOT_DIR, "src", "lib", "log.mjs")).href;
      const script = `
        import { installProcessErrorHandlers } from ${JSON.stringify(logModUrl)};
        installProcessErrorHandlers("child-test");
        Promise.reject(new Error("boom-unhandled"));
        setTimeout(() => process.exit(0), 80);
      `;
      const proc = spawn(process.execPath, ["--input-type=module", "-e", script], {
        env: { ...process.env, GEMINIBOT_WORKSPACE: ws.dir },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const res = await runProcess(proc);
      assert.equal(res.code, 0, `子进程意外崩溃: stderr=${res.stderr}`);
      assert.equal(res.stdout, "", "子进程触发日志时 stdout 应保持完全干净");

      const logFile = getLogFilePath(Date.now(), ws.dir);
      const content = await fs.readFile(logFile, "utf-8");
      assert.match(content, /"msg":"unhandledRejection"/);
      assert.match(content, /boom-unhandled/);
      assert.match(content, /"component":"child-test"/);
    } finally {
      await ws.cleanup();
    }
  });

  it("tool-schema.mjs 覆盖全部 24 个工具的合法入参与非法/缺参反例", () => {
    assert.equal(TOOLS_MANIFEST.length, 24);
    assert.equal(Object.keys(TOOL_SCHEMAS).length, 24);

    const unknownRes = validateToolArgs("non_existent_tool", {});
    assert.equal(unknownRes.ok, false);
    assert.equal(unknownRes.error, "UNKNOWN_TOOL");

    const cases = [
      {
        name: "open_geminibot",
        valid: [{}, { threadId: null }, { threadId: "bot-diary" }],
        invalid: [{ threadId: 123 }],
      },
      {
        name: "app_bootstrap",
        valid: [{}],
        invalid: ["not-an-object"],
      },
      {
        name: "app_get_thread",
        valid: [{ threadId: "bot-diary", markRead: true }],
        invalid: [{}, { threadId: "" }, { threadId: "bot-diary", markRead: "yes" }],
      },
      {
        name: "app_chat_send",
        valid: [
          {
            threadId: "bot-diary",
            isGroup: false,
            text: "今天记录一条灵感",
            modelOverride: null,
            refs: [],
            attachments: [],
            activeCanvas: null,
          },
          { threadId: "bot-diary", text: "" },
        ],
        invalid: [{ threadId: "bot-diary" }, { text: "缺 threadId" }, { threadId: "", text: "空 threadId" }],
      },
      {
        name: "app_msg_action",
        valid: [
          { action: "pin_topic", title: "主题标题", text: "详细内容" },
          { action: "insert_divider", threadId: "bot-diary" },
          { action: "forward", targetId: "bot-topic", targetIsGroup: false, text: "转发内容" },
          { action: "craft_feedback", threadId: "bot-diary", msgId: "m-1", feedback: "positive", text: "赞" },
        ],
        invalid: [
          {},
          { action: "unknown_action" },
          { action: "forward", text: "缺 targetId" },
          { action: "adopt_alt", threadId: "bot-diary" },
        ],
      },
      {
        name: "app_stop_job",
        valid: [{ threadId: "bot-diary" }],
        invalid: [{}, { threadId: "   " }],
      },
      {
        name: "app_manage_bot",
        valid: [
          { action: "create", data: { name: "新角色", concise: 60, capsulesText: "abc" } },
          { action: "toggle_archive", botId: "bot-diary" },
          { action: "update_memories", botId: "bot-diary", data: { memories: ["记忆1"] } },
        ],
        invalid: [{ action: "invalid" }, { action: "delete" }],
      },
      {
        name: "app_manage_group",
        valid: [
          { action: "create", data: { name: "测试群", memberIds: ["bot-diary"] } },
          { action: "toggle_pause_node", groupId: "group-1", botId: "bot-diary" },
        ],
        invalid: [{ action: "create_bad" }, { action: "toggle_mode" }],
      },
      {
        name: "app_manage_section",
        valid: [
          { action: "create", data: { name: "日常", icon: "📂" } },
          { action: "toggle_collapse", sectionId: "sec-life" },
        ],
        invalid: [{ action: "delete" }, { action: "bad" }],
      },
      {
        name: "app_drawer",
        valid: [
          { action: "index" },
          { action: "ref_search", query: "" },
          { action: "read", relPath: "diaries/entries/2026-12-05.md" },
          { action: "topic_update", topicId: "tp-1", data: { status: "published" } },
        ],
        invalid: [{ action: "read" }, { action: "topic_delete" }, { action: "artifact_delete" }],
      },
      {
        name: "app_calendar",
        valid: [
          { action: "month", yearMonth: "2026-12", domain: "all" },
          { action: "catchup_digest", items: [], rangeLabel: "近期总结" },
        ],
        invalid: [{}, { action: "bad_cal" }],
      },
      {
        name: "app_studio_config",
        valid: [
          { action: "get_usage" },
          { action: "update_studio", data: { theme: "dark" } },
          { action: "apply_industry_pack", packId: "creator" },
        ],
        invalid: [{ action: "apply_industry_pack" }, { action: "import_pack" }],
      },
      {
        name: "app_quick_capture",
        valid: [{ text: "速记一条想法", targetBotId: null }],
        invalid: [{}, { text: "   " }],
      },
      {
        name: "app_routine_center",
        valid: [{ action: "status" }, { action: "run_now", botId: "bot-diary" }],
        invalid: [{ action: "run_now" }, { action: "unknown" }],
      },
      {
        name: "app_upload_attachment",
        valid: [{ name: "test.png", mime: "image/png", base64: "data:image/png;base64,AAAA" }],
        invalid: [{ name: "test.png" }, { base64: "" }],
      },
      {
        name: "app_fetch_url",
        valid: [{ url: "https://example.com" }],
        invalid: [{}, { url: "" }],
      },
      {
        name: "app_persona",
        valid: [
          { action: "get" },
          { action: "add", section: "traits", title: "测试特质", detail: "详情", privateOnly: false },
          { action: "apply", acceptIds: ["prop-1"], rejectIds: [] },
        ],
        invalid: [{ action: "correct" }, { action: "nope" }],
      },
      {
        name: "app_canvas",
        valid: [
          { action: "list" },
          { action: "open", title: "标题", content: "正文", topicId: null },
          { action: "save", docId: "cvs-1", title: "标题", content: "内容" },
        ],
        invalid: [{ action: "save" }, { action: "restore", docId: "cvs-1" }],
      },
      {
        name: "app_pipeline_control",
        valid: [{ groupId: "group-1", action: "approve", feedbackText: "" }],
        invalid: [{ groupId: "group-1", action: "pause" }, { action: "approve" }],
      },
      {
        name: "app_insights",
        valid: [{ action: "monthly", yearMonth: "2026-12" }],
        invalid: [{}, { action: "weekly" }],
      },
      {
        name: "app_health",
        valid: [{ action: "check", forceRefresh: false }, { action: "run_missed_routines" }],
        invalid: [{}, { action: "repair" }],
      },
      {
        name: "app_feishu",
        valid: [{ action: "status" }, { action: "save", data: { enabled: true } }],
        invalid: [{ action: "connect" }],
      },
      {
        name: "app_nas_backup",
        valid: [
          { action: "sync_now" },
          { action: "save", data: { enabled: false } },
          { action: "list_conflicts" },
          { action: "resolve_conflict", conflictRelPath: "threads/t1.json", resolution: "keep_remote" },
          { action: "materialize_attachment", relPath: "sync/blobs/abc.bin" },
          { action: "force_join_cluster" },
        ],
        invalid: [{ action: "delete_all" }, { action: "resolve_conflict" }, { action: "materialize_attachment" }],
      },
      {
        name: "app_devices",
        valid: [
          { action: "list" },
          { action: "rename", name: "台式机-Win", aliases: ["Win", "台式机"] },
          { action: "set_feishu_role", feishuRole: "primary" },
          { action: "export_pairing_bundle", passphrase: "secret123" },
        ],
        invalid: [
          { action: "rename" },
          { action: "set_feishu_role" },
          { action: "export_pairing_bundle", passphrase: "123" },
          { action: "unknown_op" },
        ],
      },
    ];

    // 确认测试用例精确覆盖了全部 24 个工具
    assert.deepEqual(
      cases.map((c) => c.name).sort(),
      TOOLS_MANIFEST.map((t) => t.name).sort()
    );

    for (const tc of cases) {
      for (const validArgs of tc.valid) {
        const res = validateToolArgs(tc.name, validArgs);
        assert.equal(res.ok, true, `${tc.name} 合法入参被误拒: ${JSON.stringify(validArgs)} -> ${JSON.stringify(res)}`);
      }
      for (const invalidArgs of tc.invalid) {
        const res = validateToolArgs(tc.name, invalidArgs);
        assert.equal(res.ok, false, `${tc.name} 非法入参应被拒绝: ${JSON.stringify(invalidArgs)}`);
        assert.equal(res.error, "INVALID_PARAMS");
        assert.ok(Array.isArray(res.details) && res.details.length > 0);
      }
    }
  });

  it("fake-agy.mjs 可跨平台 spawn 并输出 stream-json / usage / auth_required / timeout", async () => {
    const fake = await createFakeAgy();
    try {
      if (process.platform === "win32") {
        assert.equal(fsSync.existsSync(fake.cmdPath), true);
        assert.equal(fsSync.existsSync(fake.batPath), true);
      } else {
        const st = await fs.stat(fake.posixBinPath);
        assert.ok((st.mode & 0o111) !== 0, "POSIX fake-agy 应具有可执行权限");
      }

      // 1) 通过平台原生入口 spawn 并解析 stream-json
      const streamRes = await runProcess(
        fake.spawn(["-p", "测试提示词", "--output-format", "stream-json"], {
          extraEnv: { FAKE_AGY_RESPONSE: "第一段；第二段", FAKE_AGY_CONV_ID: "conv-win-1" },
        })
      );
      assert.equal(streamRes.code, 0, `stderr: ${streamRes.stderr}`);
      const events = streamRes.stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line));
      assert.equal(events.length, 3);
      assert.equal(events[0].event, "step_update");
      assert.equal(events[2].event, "result");
      assert.equal(events[2].result.conversation_id, "conv-win-1");
      assert.equal(events[2].result.response, "第一段；第二段");

      // 2) 通过 node wrapper spawn
      const wrapperRes = await runProcess(
        fake.spawn(["usage"], { useNodeWrapper: true })
      );
      assert.equal(wrapperRes.code, 0);
      assert.match(wrapperRes.stdout, /Gemini Models Weekly Limit Remaining 85%/);

      // 3) usage 空输出模拟
      const emptyUsageRes = await runProcess(
        fake.spawn(["usage"], { extraEnv: { FAKE_AGY_MODE: "usage_empty" } })
      );
      assert.equal(emptyUsageRes.code, 0);
      assert.equal(emptyUsageRes.stdout.trim(), "");

      // 4) AUTH_REQUIRED 模拟
      const authRes = await runProcess(
        fake.spawn(["-p", "hi"], { extraEnv: { FAKE_AGY_MODE: "auth_required" } })
      );
      assert.notEqual(authRes.code, 0);
      assert.match(authRes.stdout + authRes.stderr, /Authentication required/);

      // 5) timeout 模拟（可被终止不挂死）
      const timeoutProc = fake.spawn(["-p", "slow"], {
        useNodeWrapper: true,
        extraEnv: { FAKE_AGY_MODE: "timeout", FAKE_AGY_DELAY_MS: "30000" },
      });
      await new Promise((r) => setTimeout(r, 80));
      timeoutProc.kill("SIGTERM");
      const timeoutRes = await runProcess(timeoutProc);
      assert.ok(timeoutRes.code !== 0 || timeoutRes.signal === "SIGTERM");

      // 6) buildEnv 应清理 Path 大小写阴影键并只保留唯一 PATH
      const cleanEnv = fake.buildEnv({ Path: "C:\\ShadowPath" });
      const pathKeys = Object.keys(cleanEnv).filter((k) => k.toLowerCase() === "path");
      assert.deepEqual(pathKeys, ["PATH"]);
      assert.ok(cleanEnv.PATH.startsWith(fake.dir + path.delimiter));

      // 7) 含空格临时路径 + 含空格中文多词参数，验证假 agy 完整收到原参数
      const spacedDir = await fs.mkdtemp(path.join(os.tmpdir(), "fake agy with spaces "));
      try {
        const spacedFake = await createFakeAgy({ dir: spacedDir });
        const expectedArgs = ["-p", "你好 GeminiBot 多词 带空格 测试", "--output-format", "stream-json"];
        const spacedRes = await runProcess(spacedFake.spawn(expectedArgs));
        assert.equal(spacedRes.code, 0, `spaced stderr: ${spacedRes.stderr}`);
        const spacedEvents = spacedRes.stdout
          .trim()
          .split(/\r?\n/)
          .map((l) => JSON.parse(l));
        const resultEvt = spacedEvents.find((e) => e.event === "result");
        assert.ok(resultEvt);
        assert.deepEqual(resultEvt.result.argv, expectedArgs);
      } finally {
        await fs.rm(spacedDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
      }
    } finally {
      await fake.cleanup();
    }
  });

  it("MCP Server (server-src.mjs) 在隔离工作区下启动、校验入参且 stdout 保持纯净 JSON-RPC", async () => {
    const ws = await createTmpWorkspace();
    const fake = await createFakeAgy();
    try {
      const proc = spawn(process.execPath, [path.join(ROOT_DIR, "src", "server-src.mjs")], {
        env: fake.buildEnv({
          GEMINIBOT_WORKSPACE: ws.dir,
          GEMINIBOT_APP_HTML: path.join(ROOT_DIR, "README.md"),
        }),
        stdio: ["pipe", "pipe", "pipe"],
      });

      const responses = new Map();
      let buf = "";
      let stderr = "";

      const allReceived = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`MCP Server 响应超时，已收到 ${responses.size} 条，stderr=${stderr}`));
        }, 10_000);

        proc.stdout.on("data", (chunk) => {
          buf += chunk.toString("utf-8");
          const lines = buf.split(/\r?\n/);
          buf = lines.pop() || "";
          for (const line of lines) {
            if (!line.trim()) continue;
            let parsed;
            try {
              parsed = JSON.parse(line);
            } catch (err) {
              clearTimeout(timer);
              reject(new Error(`stdout 包含非 JSON 行: ${line}`));
              return;
            }
            if (parsed.id !== undefined) {
              responses.set(parsed.id, parsed);
              if (responses.size >= 5) {
                clearTimeout(timer);
                resolve();
              }
            }
          }
        });
        proc.stderr.on("data", (d) => {
          stderr += d.toString("utf-8");
        });
        proc.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      const messages = [
        {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1.0.0" } },
        },
        { jsonrpc: "2.0", method: "notifications/initialized" },
        { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "open_geminibot", arguments: {} } },
        { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "app_get_thread", arguments: {} } },
        { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "unknown_tool_xyz", arguments: {} } },
      ];
      for (const m of messages) {
        proc.stdin.write(JSON.stringify(m) + "\n");
      }

      await allReceived;
      proc.stdin.end();
      const exitPromise = new Promise((resolve) => proc.once("close", resolve));
      proc.kill();
      await exitPromise;

      assert.equal(responses.get(1).result.serverInfo.version, APP_VERSION);
      assert.equal(responses.get(2).result.tools.length, 24);
      assert.equal(responses.get(3).result.content[0].text, `已打开 GeminiBot v${APP_VERSION}`);
      assert.equal(responses.get(4).result.structuredContent.ok, false);
      assert.equal(responses.get(4).result.structuredContent.error, "INVALID_PARAMS");
      assert.equal(responses.get(4).result.content[0].text, "参数校验失败");
      assert.equal(responses.get(5).result.structuredContent.ok, false);
      assert.equal(responses.get(5).result.structuredContent.error, "UNKNOWN_TOOL");

      const logFile = getLogFilePath(Date.now(), ws.dir);
      const logContent = await fs.readFile(logFile, "utf-8");
      assert.match(logContent, /GeminiBot MCP Server 初始化完成/);
      assert.match(logContent, /MCP 工具参数校验失败/);
    } finally {
      await fake.cleanup();
      await ws.cleanup();
    }
  });
});
