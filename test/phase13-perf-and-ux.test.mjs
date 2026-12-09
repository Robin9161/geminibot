import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";

import { getCalendarMonthData, getCalendarYearData, listMdFiles } from "../src/drawer-store.mjs";
import { extractFirstJsonObject, synthesizePersonaFromWish } from "../src/lib/ai-playability.mjs";
import {
  clearAiWorkCollectorCache,
  collectLocalDeviceAiWork,
  collectLocalDeviceAiWorkRange,
} from "../src/lib/ai-work-collectors.mjs";
import { createRoutineScheduler } from "../src/lib/routine-scheduler.mjs";
import { isValidTimezone } from "../src/lib/time.mjs";
import { bindModalDOM, getCmdEntries, renderModal } from "../src/modals.js";
import { renderMessagesDOM } from "../src/ui/chat.js";
import { renderInputDOM, sendText } from "../src/ui/composer.js";
import { bindGlobalShortcuts } from "../src/ui/shell.js";
import { renderSidebarDOM } from "../src/ui/sidebar.js";
import {
  createInitialState,
  getCachedThreadSnapshot,
  MAX_THREAD_CACHE_ENTRIES,
  setCachedThreadSnapshot,
} from "../src/ui/state.js";
import { createTmpWorkspace } from "./helpers/tmp-workspace.mjs";

const ROOT_DIR = path.resolve(import.meta.dirname, "..");

function createTestDom() {
  return new JSDOM(
    `<!DOCTYPE html><html lang="zh-CN"><body>
      <div id="app" data-skin="graphite">
        <div class="gb-layout gb-shell">
          <div id="gb-sb-backdrop" class="gb-sb-backdrop" aria-hidden="true"></div>
          <aside class="gb-sidebar" id="gb-sidebar-host"></aside>
          <main class="gb-main" id="gb-main-host">
            <div class="gb-chat-col">
              <div id="gb-header-host"></div>
              <div id="gb-pipe-host"></div>
              <div id="gb-messages"><div id="gb-messages-inner"></div></div>
              <div id="gb-input-host"></div>
            </div>
          </main>
          <div id="gb-drawer-host" style="display:contents;"></div>
        </div>
        <div id="gb-modal-host"></div>
        <div id="gb-onboarding-host"></div>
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

describe("Phase 13 — 百倍性能提速与大厂级零等待交互回归测试", () => {
  it("1. 时区缓存、单遍跨日期采集器与 mtimeMs+size 缓存精确失效验证", async () => {
    assert.equal(isValidTimezone("Asia/Shanghai"), true);
    assert.equal(isValidTimezone("America/New_York"), true);
    assert.equal(isValidTimezone("Invalid/Not_A_Zone"), false);

    // 高频 20,000 次时区校验必须在毫秒级完成（避免重复 new Intl.DateTimeFormat）
    const t0 = performance.now();
    for (let i = 0; i < 20_000; i++) {
      isValidTimezone("Asia/Shanghai");
    }
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 50, `20,000 次 isValidTimezone 耗时应 < 50ms，实际 ${elapsed.toFixed(2)}ms`);

    const ws = await createTmpWorkspace({ prefix: "gb-p13-perf-" });
    try {
      clearAiWorkCollectorCache();
      const agyRoot = path.join(ws.dir, "mock-agy");
      const s1Log = path.join(agyRoot, "sess-alpha", ".system_generated", "logs", "transcript.jsonl");
      await fs.mkdir(path.dirname(s1Log), { recursive: true });

      const lines = [
        JSON.stringify({
          created_at: "2026-12-07T03:10:00Z",
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: "<USER_REQUEST>第一天需求拆解</USER_REQUEST>",
        }),
        JSON.stringify({
          created_at: "2026-12-07T03:11:00Z",
          type: "TOOL_RESPONSE",
          content: "x".repeat(32_000),
        }),
        JSON.stringify({
          created_at: "2026-12-07T03:12:00Z",
          type: "PLANNER_RESPONSE",
          model: "claude-opus-5-5-high",
          tool_calls: [{ name: "read_file" }, { name: "edit_file" }],
          content: "已完成第一天拆解",
        }),
        JSON.stringify({
          created_at: "2026-12-08T06:20:00Z",
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: "<USER_REQUEST>第二天性能优化</USER_REQUEST>",
        }),
        JSON.stringify({
          created_at: "2026-12-08T06:22:00Z",
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          tool_calls: [{ name: "run_command" }],
          content: "已完成第二天提速",
        }),
      ];
      await fs.writeFile(s1Log, lines.join("\n") + "\n", "utf8");

      const roots = {
        antigravity: agyRoot,
        codex: path.join(ws.dir, "empty-codex"),
        claudeCode: path.join(ws.dir, "empty-claude"),
        cursor: path.join(ws.dir, "empty-cursor"),
      };

      const rangeMap = await collectLocalDeviceAiWorkRange({
        dates: ["2026-12-07", "2026-12-08", "2026-12-09"],
        timezone: "Asia/Shanghai",
        workspaceDir: ws.dir,
        roots,
      });

      assert.equal(rangeMap.get("2026-12-07")?.sessions.length, 1);
      assert.equal(rangeMap.get("2026-12-07")?.metrics.toolCalls, 2);
      assert.equal(rangeMap.get("2026-12-08")?.sessions.length, 1);
      assert.equal(rangeMap.get("2026-12-08")?.metrics.toolCalls, 1);
      assert.equal(rangeMap.get("2026-12-09")?.sessions.length, 0);

      // 追加新日志后（size 变化），缓存必须立即自动失效并读到最新轮次
      const appended = [
        JSON.stringify({
          created_at: "2026-12-08T07:00:00Z",
          source: "USER_EXPLICIT",
          type: "USER_INPUT",
          content: "<USER_REQUEST>追加第二轮追问</USER_REQUEST>",
        }),
        JSON.stringify({
          created_at: "2026-12-08T07:01:00Z",
          type: "PLANNER_RESPONSE",
          model: "gemini-4-neon-high",
          tool_calls: [{ name: "read_file" }, { name: "read_file" }, { name: "edit_file" }],
          content: "追加完成",
        }),
      ];
      await fs.appendFile(s1Log, appended.join("\n") + "\n", "utf8");

      const updatedDay8 = await collectLocalDeviceAiWork({
        date: "2026-12-08",
        timezone: "Asia/Shanghai",
        workspaceDir: ws.dir,
        roots,
      });
      assert.equal(updatedDay8.metrics.userTurns, 2);
      assert.equal(updatedDay8.metrics.toolCalls, 4);

      // 验证 listMdFiles 的 mtimeMs+size 缓存在文件覆写后即时更新
      const diaryDir = path.join(ws.dir, "diaries", "entries");
      await fs.mkdir(diaryDir, { recursive: true });
      const diaryFile = path.join(diaryDir, "2026-12-08.md");
      await fs.writeFile(diaryFile, "# 初版标题\n\n初版正文", "utf8");
      const list1 = await listMdFiles("diaries/entries", true, { workspaceDir: ws.dir });
      assert.equal(list1[0].title, "初版标题");

      await fs.writeFile(diaryFile, "# 修订版更长标题\n\n修订后的全新正文内容", "utf8");
      const list2 = await listMdFiles("diaries/entries", true, { workspaceDir: ws.dir });
      assert.equal(list2[0].title, "修订版更长标题");
    } finally {
      await ws.cleanup();
    }
  });

  it("2. 会话 LRU 内存缓存、侧栏轮询零闪烁脏检查与 0ms 乐观折叠/换肤回滚", async () => {
    const state = createInitialState();
    for (let i = 0; i < MAX_THREAD_CACHE_ENTRIES + 4; i++) {
      setCachedThreadSnapshot(state, `t-${i}`, {
        messages: [{ id: `m-${i}`, sender: "bot", text: `hi ${i}`, ts: i + 1 }],
        hasMore: false,
        totalCount: 1,
      });
    }
    assert.equal(state.threadCache.size, MAX_THREAD_CACHE_ENTRIES);
    assert.equal(getCachedThreadSnapshot(state, "t-0"), null, "最早写入的超出容量会话应被 LRU 淘汰");
    assert.equal(getCachedThreadSnapshot(state, `t-${MAX_THREAD_CACHE_ENTRIES + 3}`)?.messages[0]?.text, `hi ${MAX_THREAD_CACHE_ENTRIES + 3}`);

    await withDom(async () => {
      const uiState = createInitialState();
      uiState.studio = { theme: "graphite", onboardingCompleted: true };
      uiState.bots = [{ id: "b1", name: "架构师", color: "#E87D3E", speciesLabel: "搭子" }];
      uiState.sections = [{ id: "sec-1", name: "研发组", botIds: ["b1"], collapsed: false }];

      let shouldFailSection = false;
      const app = {
        callServerTool: async ({ name }) => {
          if (name === "app_manage_section" && shouldFailSection) {
            return { isError: true, structuredContent: { ok: false, message: "磁盘拒写" } };
          }
          return { structuredContent: { ok: true } };
        },
      };

      const ctx = {
        app,
        state: uiState,
        setView: () => {},
        selectThread: () => {},
        refreshBootstrap: async () => ({ ok: true }),
        renderAll: () => renderSidebarDOM(ctx),
        renderModalHost: () => {},
      };

      renderSidebarDOM(ctx);
      const firstBtnRef = document.querySelector('[data-tid="b1"]');
      assert.ok(firstBtnRef);

      // 模拟流式轮询期间无状态变化重复调用 renderSidebarDOM -> DOM 节点引用必须保持同一实例（不吞点击）
      renderSidebarDOM(ctx);
      assert.equal(document.querySelector('[data-tid="b1"]'), firstBtnRef, "无状态变化时不得销毁重建侧栏按钮 DOM");

      // 乐观折叠分组：点击瞬间同步收起，无需等待远端返回
      let resolveSecRpc;
      app.callServerTool = () =>
        new Promise((r) => {
          resolveSecRpc = r;
        });
      document.querySelector('[data-sec-tog="sec-1"]').click();
      assert.equal(uiState.sections[0].collapsed, true, "点击分组应 0ms 乐观折叠");
      assert.equal(document.querySelector('[data-tid="b1"]'), null);

      // 模拟后端报错 -> 自动回滚展开
      resolveSecRpc({ isError: true, structuredContent: { ok: false, message: "保存失败" } });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(uiState.sections[0].collapsed, false, "持久化失败时应自动回滚折叠状态");
      assert.ok(document.querySelector('[data-tid="b1"]'));
    });
  });

  it("3. sendText 0ms 乐观气泡即刻上屏、飞行期续写保留与失败无损回滚", async () => {
    await withDom(async () => {
      const state = createInitialState();
      state.view = "chat";
      state.activeThreadId = "bot-1";
      state.bots = [{ id: "bot-1", name: "测试搭子", color: "#10B981" }];
      state.drafts["bot-1"] = "第一条乐观发送消息";

      let resolveSend;
      const app = {
        callServerTool: ({ name }) => {
          if (name === "app_chat_send") {
            return new Promise((r) => {
              resolveSend = r;
            });
          }
          return Promise.resolve({ structuredContent: { ok: true } });
        },
      };

      const ctx = {
        app,
        state,
        renderMessagesDOM: () => renderMessagesDOM(ctx),
        renderPipeRailDOM: () => {},
        renderSidebarDOM: () => {},
        schedulePoll: () => {},
        resetPollActivity: () => {},
      };

      renderInputDOM(ctx);
      renderMessagesDOM(ctx);
      const inputEl = document.getElementById("gb-chat-input");
      assert.equal(inputEl.value, "第一条乐观发送消息");

      // 发起发送但在后端未返回前断言：输入框已立即清空，乐观气泡已立即渲染在 DOM 中
      const p1 = sendText(ctx);
      assert.equal(inputEl.value, "", "按下发送后输入框应 0ms 即刻清空");
      assert.equal(state.messages.length, 1);
      assert.equal(state.messages[0].optimistic, true);
      assert.ok(document.querySelector(".gb-msg.user.optimistic"), "聊天流应 0ms 出现乐观用户气泡");

      // 用户在上一条尚在网络飞行时继续敲入下一句草稿
      inputEl.value = "紧接着敲的第二句";
      state.drafts["bot-1"] = "紧接着敲的第二句";

      resolveSend({
        structuredContent: {
          ok: true,
          userMsg: { id: "real-u1", sender: "user", text: "第一条乐观发送消息", ts: Date.now() },
          activeJob: { jobId: "j-1", status: "running", botName: "测试搭子" },
        },
      });
      await p1;

      assert.equal(state.messages.length, 1, "真实消息返回后应原地替换乐观气泡且不重复");
      assert.equal(state.messages[0].id, "real-u1");
      assert.equal(state.messages[0].optimistic, undefined);
      assert.equal(inputEl.value, "紧接着敲的第二句", "不得吞掉用户在飞行期新输入的下一句草稿");
    });
  });

  it("4. Cmd/Ctrl+K 多词检索、修罗场标签、全局快捷键与悬浮工具栏防挤压 CSS 契约", async () => {
    const state = createInitialState();
    state.studio = { onboardingCompleted: true, theme: "graphite" };
    state.groups = [{ id: "g-arena", name: "产品评审团", mode: "arena", memberIds: ["b1", "b2"] }];

    const allCmds = getCmdEntries(state, "");
    assert.equal(allCmds[0].act, "view:today", "首项保持回到今日以兼容直达回车");
    const arenaEntry = allCmds.find((x) => x.act === "grp:g-arena");
    assert.equal(arenaEntry?.sub, "🔥 红蓝修罗场", "arena 模式群聊在命令面板中应正确显示红蓝修罗场标签");

    const themeHits = getCmdEntries(state, "dark 主题");
    assert.ok(themeHits.some((x) => x.act === "act:toggle_theme"));

    await withDom(async (dom) => {
      let switchedView = "";
      let sbRenderCount = 0;
      bindGlobalShortcuts({
        state,
        setView: (v) => {
          switchedView = v;
        },
        renderAll: () => {},
        renderModalHost: () => {},
        renderDrawerDOM: () => {},
        renderHeaderDOM: () => {},
        renderSidebarDOM: () => {
          sbRenderCount += 1;
        },
        getChatCtx: () => ({}),
      });

      document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "3", metaKey: true, bubbles: true }));
      assert.equal(switchedView, "calendar", "Cmd+3 应直达阅历视图");

      document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "b", metaKey: true, bubbles: true }));
      assert.equal(state.sidebarCollapsed, true, "Cmd+B 应即时收折侧边栏");
      assert.equal(sbRenderCount, 1);
    });

    const css = await fs.readFile(path.join(ROOT_DIR, "src/styles.css"), "utf8");
    assert.match(css, /\.gb-hover-bar[\s\S]*?width:\s*max-content;/, "短气泡悬浮栏需使用 max-content 防止挤成竖条");
    assert.match(css, /\.gb-hover-bar::after/, "悬浮栏需包含隐形桥接区防止移入时断触");
    assert.match(css, /\.gb-modal-head[\s\S]*?flex-wrap:\s*wrap;/, "弹窗顶栏需支持窄屏自动换行");
    assert.equal(/100vh/i.test(css), false, "严禁出现 100vh");
  });

  it("5. 真机 QA 六大隐患回归：同步布尔回调兼容、平衡 JSON 提取、双击防重、日历入参校验与未打包 ESM 启动", async () => {
    const ws = await createTmpWorkspace({ prefix: "gb-p13-qa-" });
    try {
      // (A) createRoutineScheduler 传入同步布尔 canExecuteAutoRoutineFn / 同步 persistStore 时严禁抛 .catch is not a function
      const bot = {
        id: "bot-rt-1",
        name: "主动学习导师",
        drawerKind: "diary",
        routine: { enabled: true, time: "08:00", kind: "diary_checkin", prompt: "追问今日学习进度", lastRunDate: "" },
      };
      const fakeStore = { studio: { timezone: "Asia/Shanghai" }, bots: [bot] };
      let dmRuns = 0;
      const schedBlocked = createRoutineScheduler({
        getStore: () => fakeStore,
        getThreads: () => ({}),
        persistStore: () => {},
        persistThread: () => {},
        activeJobs: new Map(),
        getViewingThreadId: () => null,
        getWorkspaceDirFn: () => ws.dir,
        canExecuteAutoRoutineFn: () => false, // 同步返回 false
        runBotDmTurnFn: async () => {
          dmRuns += 1;
          return { text: "ok" };
        },
      });
      const resBlocked = await schedBlocked.triggerRoutine(bot, { auto: true });
      assert.equal(resBlocked.ok, false);
      assert.equal(resBlocked.reason, "NOT_CLUSTER_HOST");
      assert.equal(dmRuns, 0);

      const schedAllowed = createRoutineScheduler({
        getStore: () => fakeStore,
        getThreads: () => ({}),
        persistStore: () => {}, // 同步无返回值
        persistThread: () => {},
        activeJobs: new Map(),
        getViewingThreadId: () => null,
        getWorkspaceDirFn: () => ws.dir,
        canExecuteAutoRoutineFn: () => true, // 同步返回 true
        claimClusterRunFn: () => ({ claimed: true }), // 同步返回对象
        completeClusterRunFn: () => {}, // 同步无返回值
        runBotDmTurnFn: async () => {
          dmRuns += 1;
          return { text: "已完成追问" };
        },
      });
      const resAllowed = await schedAllowed.triggerRoutine(bot, { auto: true });
      assert.equal(resAllowed.ok, true);
      assert.equal(dmRuns, 1);

      // (B) 平衡大括号 JSON 提取：即使模型回复前后包含 {变量}、Markdown 说明与尾部其它 JSON 块，也必须精准解析
      const noisyLlmOutput =
        "好的（注：支持 {placeholder} 占位），为你生成如下设定：\n\n```json\n" +
        JSON.stringify({
          name: "毒舌总监",
          avatarId: "reflect",
          speciesLabel: "冷面黑猫",
          color: "#6366F1",
          tagline: "专挑方案{漏洞}",
          systemPrompt: "你是毒舌评审总监。",
        }) +
        "\n```\n\n附加元数据：<ai-work-meta>{\"oneLineSummary\":\"尾部其它JSON\"}</ai-work-meta>";

      const extracted = extractFirstJsonObject(noisyLlmOutput);
      assert.equal(extracted?.name, "毒舌总监");
      assert.equal(extracted?.tagline, "专挑方案{漏洞}");

      const synth = await synthesizePersonaFromWish({
        wish: "说话毒舌但一针见血的方案评审总监",
        runAgyStreamFn: async () => ({ response: noisyLlmOutput }),
        cwd: ws.dir,
      });
      assert.equal(synth.fallback, false, "不得因尾部其它大括号退化到 fallback");
      assert.equal(synth.draft.name, "毒舌总监");

      // (C) 弹窗「领养并创建」快速同步双击防重：同一保存周期内只能发出 1 次 create 请求
      await withDom(async () => {
        const uiState = createInitialState();
        uiState.modal = { kind: "bot", botId: null };
        let createCallCount = 0;
        let resolveCreate;
        const app = {
          callServerTool: ({ name, arguments: a }) => {
            if (name === "app_manage_bot" && a.action === "create") {
              createCallCount += 1;
              return new Promise((r) => {
                resolveCreate = r;
              });
            }
            return Promise.resolve({ structuredContent: { ok: true } });
          },
        };
        const renderModalHost = () => {
          const host = document.getElementById("gb-modal-host");
          host.innerHTML = renderModal(uiState);
          bindModalDOM({
            app,
            state: uiState,
            renderModalHost,
            renderAll: () => {},
            refreshBootstrap: async () => ({ ok: true }),
            selectThread: async () => {},
            setView: () => {},
            showToast: () => {},
          });
        };
        renderModalHost();
        const nameIn = document.getElementById("m-bot-name");
        nameIn.value = "防重测试搭子";
        const saveBtn = document.getElementById("btn-b-save");
        saveBtn.click();
        saveBtn.click();
        saveBtn.click();
        assert.equal(createCallCount, 1, "连续快速点击保存按钮只允许触发 1 次创建请求");
        resolveCreate({ structuredContent: { ok: true, bot: { id: "b-new", name: "防重测试搭子" } } });
        await new Promise((r) => setTimeout(r, 10));
      });

      // (D) 日历非法年月 / 年份参数严格校验
      await assert.rejects(
        () => getCalendarMonthData({ yearMonth: "invalid-ym" }),
        /非法年月格式/
      );
      await assert.rejects(
        () => getCalendarYearData({ year: "20x6", workspaceDir: ws.dir }),
        /非法年份格式/
      );

      // (E) 未打包 ESM 直接启动 src/server-src.mjs（不传 GEMINIBOT_APP_HTML）不应抛 __dirname ReferenceError
      const srv = spawn(process.execPath, [path.join(ROOT_DIR, "src/server-src.mjs")], {
        env: {
          ...process.env,
          GEMINIBOT_WORKSPACE: ws.dir,
          GEMINIBOT_DISABLE_HOST_LOG_SCAN: "1",
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      try {
        const initReply = await new Promise((resolve, reject) => {
          let outBuf = "";
          let errBuf = "";
          const timer = setTimeout(() => reject(new Error(`server-src init timeout: ${errBuf}`)), 8000);
          srv.stderr.on("data", (d) => {
            errBuf += d.toString("utf8");
          });
          srv.stdout.on("data", (d) => {
            outBuf += d.toString("utf8");
            for (const line of outBuf.split(/\r?\n/)) {
              if (!line.trim()) continue;
              try {
                const msg = JSON.parse(line);
                if (msg.id === 1) {
                  clearTimeout(timer);
                  resolve(msg);
                }
              } catch {}
            }
          });
          srv.on("exit", (code) => {
            clearTimeout(timer);
            reject(new Error(`server-src exited early (${code}): ${errBuf}`));
          });
          srv.stdin.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "p13", version: "1.0" } },
            }) + "\n"
          );
        });
        assert.ok(initReply?.result?.serverInfo?.name, "未打包 src/server-src.mjs 应能正常完成 MCP 握手");
      } finally {
        srv.kill("SIGTERM");
      }
    } finally {
      await ws.cleanup();
    }
  });
});
