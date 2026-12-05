import assert from "node:assert/strict";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

import { renderAvatarHtml } from "../src/avatars-data.js";
import { bindDrawerDOM, openDrawer, renderDrawerInner } from "../src/drawer.js";
import { icon } from "../src/icons.js";
import { bindModalDOM, getCmdEntries, renderConfirmDialog, renderModal } from "../src/modals.js";
import { renderSpriteAvatar } from "../src/sprites.js";
import {
  callTool,
  computePollDelay,
  createPollController,
  mergeMessagesById,
  POLL_ACTIVE_MS,
  POLL_ERROR_BACKOFF_MS,
  POLL_IDLE_MS,
  refreshBootstrap,
  refreshDrawerIndex,
} from "../src/ui/api.js";
import { renderHeaderDOM, renderMessagesDOM, renderPollBannerDOM } from "../src/ui/chat.js";
import {
  applyStudioTheme,
  extractErrorMessage,
  findBotByRole,
  isSafeData,
  isTopicEntity,
  openConfirmDialog,
  pickWorkflowGroup,
  showToast,
} from "../src/ui/common.js";
import { renderInputDOM, sendText, uploadBrowserFile } from "../src/ui/composer.js";
import {
  bindRemoteImageButtons,
  clearMdCache,
  getMdCacheStats,
  MAX_CACHE,
  renderMd,
  renderMdCached,
} from "../src/ui/markdown.js";
import { renderSidebarDOM, renderSidebarHtml } from "../src/ui/sidebar.js";
import { mountShell, openCanvasDocFlow, renderMainView } from "../src/ui/shell.js";
import {
  clearThreadDraft,
  createInitialState,
  DRAFT_KEY_PREFIX,
  hydrateThreadDraft,
  loadThreadDraft,
  saveThreadDraft,
} from "../src/ui/state.js";
import { bindAtlasView, loadAtlasData, renderAtlasView } from "../src/view-atlas.js";
import { bindCalendarView, loadCalendarData, renderCalendarView } from "../src/view-calendar.js";
import {
  bindCanvasPane,
  computeLineDiff,
  initCanvasBaseline,
  renderCanvasPane,
  renderLineDiffHtml,
  resolvePartialAnchor,
} from "../src/view-canvas.js";
import { bindDiyView, renderDiyView } from "../src/view-diy.js";
import { bindTodayView, renderTodayView } from "../src/view-today.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

function createTestDom(html = "") {
  const dom = new JSDOM(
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
      ${html}
    </body></html>`,
    { url: "http://localhost/" }
  );
  return dom;
}

function withDom(dom, fn) {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevNav = globalThis.navigator;
  const prevLS = globalThis.localStorage;
  const prevEvent = globalThis.Event;
  const prevFileReader = globalThis.FileReader;

  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
  Object.defineProperty(globalThis, "localStorage", { value: dom.window.localStorage, configurable: true });
  globalThis.Event = dom.window.Event;
  if (dom.window.FileReader) globalThis.FileReader = dom.window.FileReader;

  const restore = () => {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevNav === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, "navigator", { value: prevNav, configurable: true });
    if (prevLS === undefined) delete globalThis.localStorage;
    else Object.defineProperty(globalThis, "localStorage", { value: prevLS, configurable: true });
    if (prevEvent === undefined) delete globalThis.Event;
    else globalThis.Event = prevEvent;
    if (prevFileReader === undefined) delete globalThis.FileReader;
    else globalThis.FileReader = prevFileReader;
  };

  try {
    const out = fn();
    if (out && typeof out.then === "function") {
      return out.finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    dump: () => Object.fromEntries(map.entries()),
  };
}

describe("Phase 5 · 前端架构重构与响应式 UX 改造", () => {
  it("1. src/ui/* 模块拆分完整、client.js 为薄入口、原有导出与图标契约完好", async () => {
    const expectedModules = [
      "src/ui/common.js",
      "src/ui/state.js",
      "src/ui/api.js",
      "src/ui/markdown.js",
      "src/ui/sidebar.js",
      "src/ui/shell.js",
      "src/ui/chat.js",
      "src/ui/composer.js",
    ];
    for (const rel of expectedModules) {
      assert.equal(fsSync.existsSync(path.join(ROOT_DIR, rel)), true, `缺少拆分模块 ${rel}`);
    }

    const clientSrc = await fs.readFile(path.join(ROOT_DIR, "src/client.js"), "utf-8");
    const clientLines = clientSrc.split(/\r?\n/).length;
    assert.ok(clientLines < 450, `client.js 应作为薄入口 (<450 行)，当前 ${clientLines} 行`);
    assert.ok(clientSrc.includes("APP_VERSION"), "client.js 必须直接引用 APP_VERSION");

    // 验证关键符号与既有导出存在
    assert.equal(typeof renderAvatarHtml, "function");
    assert.equal(typeof renderSpriteAvatar, "function");
    assert.equal(typeof renderMd, "function");
    assert.equal(typeof renderMdCached, "function");
    assert.equal(typeof bindRemoteImageButtons, "function");
    assert.equal(typeof renderDrawerInner, "function");
    assert.equal(typeof bindDrawerDOM, "function");
    assert.equal(typeof renderModal, "function");
    assert.equal(typeof bindModalDOM, "function");
    assert.equal(typeof renderTodayView, "function");
    assert.equal(typeof bindTodayView, "function");
    assert.equal(typeof renderAtlasView, "function");
    assert.equal(typeof bindAtlasView, "function");
    assert.equal(typeof renderCalendarView, "function");
    assert.equal(typeof bindCalendarView, "function");
    assert.equal(typeof renderDiyView, "function");
    assert.equal(typeof bindDiyView, "function");
    assert.equal(typeof isSafeData, "function");
    assert.equal(isSafeData({ a: 1 }), true);
    assert.equal(isSafeData(JSON.parse('{"__proto__":{"polluted":1}}')), false);
    assert.equal(isSafeData("javascript:alert(1)"), false);

    // 验证 icons.js 补全了 key 图标（view-diy 使用）且不再缺失
    const keySvg = icon("key", 12);
    const fallbackSvg = icon("__non_existent__", 12);
    assert.notEqual(keySvg, fallbackSvg, "icon('key') 应返回专属钥匙图标而非回退 sparkles");

    // 验证 initial state 补齐所有字段
    const st = createInitialState();
    assert.equal(st.feishuPairCode, null);
    assert.equal(st.pollErrorCount, 0);
    assert.equal(st.pollError, "");
    assert.equal(st.confirmDialog, null);
    assert.equal(st.undoAction, null);
    assert.equal(st.drawerIndexError, "");
    assert.equal(st.drawerLoading, false);
    assert.ok(st.viewLoading && typeof st.viewLoading === "object");
    assert.ok(st.viewErrors && typeof st.viewErrors === "object");
  });

  it("2. 发消息与随手记草稿保护：失败保留草稿/引用/附件，成功后清理，且支持按会话隔离的 localStorage 持久化与无 storage 降级", async () => {
    // 2a) localStorage 多会话草稿隔离 & 异常处理
    const memStorage = createMemoryStorage();
    saveThreadDraft("bot-a", "给A的草稿", memStorage);
    saveThreadDraft("bot-b", "给B的草稿", memStorage);
    assert.equal(loadThreadDraft("bot-a", memStorage), "给A的草稿");
    assert.equal(loadThreadDraft("bot-b", memStorage), "给B的草稿");
    assert.equal(memStorage.getItem(`${DRAFT_KEY_PREFIX}bot-a`), "给A的草稿");
    clearThreadDraft("bot-a", memStorage);
    assert.equal(loadThreadDraft("bot-a", memStorage), "");
    assert.equal(loadThreadDraft("bot-b", memStorage), "给B的草稿");

    const brokenStorage = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceeded");
      },
      removeItem: () => {
        throw new Error("SecurityError");
      },
    };
    assert.equal(loadThreadDraft("bot-a", brokenStorage), "");
    assert.equal(saveThreadDraft("bot-a", "test", brokenStorage), false);
    assert.equal(clearThreadDraft("bot-a", brokenStorage), false);

    // 2b) Composer 发消息失败保留全部草稿、引用、附件和 localStorage；成功后清空
    const dom = createTestDom();
    await withDom(dom, async () => {
      const state = createInitialState();
      state.bots = [{ id: "bot-diary", name: "日记师", color: "#EC4899" }];
      state.activeThreadId = "bot-diary";
      state.activeIsGroup = false;
      state.view = "chat";
      state.drafts["bot-diary"] = "千万别丢的草稿内容";
      saveThreadDraft("bot-diary", "千万别丢的草稿内容");
      state.pendingRefs["bot-diary"] = [{ id: "ref-1", kind: "日记", label: "2026-12-05" }];
      state.pendingAttachments["bot-diary"] = [{ id: "att-1", kind: "file", name: "notes.txt" }];

      const mainHost = document.getElementById("gb-main-host");
      mainHost.innerHTML = `<div class="gb-chat-col"><div id="gb-messages"><div id="gb-messages-inner"></div></div><div id="gb-input-host"></div></div>`;

      let failMode = "readonly";
      const app = {
        callServerTool: async ({ name }) => {
          if (name === "app_chat_send") {
            if (failMode === "readonly") {
              return {
                isError: true,
                structuredContent: { ok: false, error: "RECOVERY_MODE_READONLY", message: "只读保护拒写" },
              };
            }
            if (failMode === "throw") {
              throw new Error("网络断开");
            }
            return {
              structuredContent: {
                ok: true,
                userMsg: { id: "u-1", sender: "user", text: "千万别丢的草稿内容", ts: Date.now() },
                activeJob: { jobId: "j-1", status: "running", botName: "日记师" },
              },
            };
          }
          return { structuredContent: { ok: true } };
        },
      };

      const ctx = {
        app,
        state,
        renderMessagesDOM: () => {},
        renderPipeRailDOM: () => {},
        renderSidebarDOM: () => {},
        schedulePoll: () => {},
        resetPollActivity: () => {},
      };
      renderInputDOM(ctx);
      assert.equal(hydrateThreadDraft(state, "bot-diary"), "千万别丢的草稿内容");

      // 第一轮：只读模式返回 ok: false -> 草稿/引用/附件/localStorage 必须全保留
      const r1 = await sendText(ctx);
      assert.equal(r1.ok, false);
      assert.equal(document.getElementById("gb-chat-input").value, "千万别丢的草稿内容");
      assert.equal(state.drafts["bot-diary"], "千万别丢的草稿内容");
      assert.equal(loadThreadDraft("bot-diary"), "千万别丢的草稿内容");
      assert.equal(state.pendingRefs["bot-diary"].length, 1);
      assert.equal(state.pendingAttachments["bot-diary"].length, 1);
      assert.match(document.getElementById("gb-toast").textContent, /只读保护拒写/);

      // 第二轮：抛异常 -> 仍全保留
      failMode = "throw";
      const r2 = await sendText(ctx);
      assert.equal(r2.ok, false);
      assert.equal(document.getElementById("gb-chat-input").value, "千万别丢的草稿内容");
      assert.equal(state.pendingRefs["bot-diary"].length, 1);
      assert.equal(state.pendingAttachments["bot-diary"].length, 1);

      // 第三轮：成功 -> 清空输入框、草稿、引用、附件与 localStorage
      failMode = "ok";
      const r3 = await sendText(ctx);
      assert.equal(r3.ok, true);
      assert.equal(document.getElementById("gb-chat-input").value, "");
      assert.equal(state.drafts["bot-diary"], "");
      assert.equal(loadThreadDraft("bot-diary"), "");
      assert.equal(state.pendingRefs["bot-diary"].length, 0);
      assert.equal(state.pendingAttachments["bot-diary"].length, 0);
      assert.equal(state.messages.length, 1);

      // 2c) 文件读取失败 & 网页抓取失败提示（不抛未捕获异常）
      const prevFR = globalThis.FileReader;
      globalThis.FileReader = class {
        readAsDataURL() {
          setTimeout(() => this.onerror?.(new Error("磁盘读取失败")), 0);
        }
      };
      const upRes = await uploadBrowserFile({
        app,
        state,
        file: { name: "bad.png", type: "image/png" },
      });
      globalThis.FileReader = prevFR;
      assert.equal(upRes.ok, false);
      assert.match(document.getElementById("gb-toast").textContent, /附件处理失败/);

      // 2d) Today 随手记失败保留输入；成功清空但停留在 Today 页（不强行跳转），且正确传递 isGroup
      state.view = "today";
      state.groups = [{ id: "grp-1", name: "创作群" }];
      let captureShouldFail = true;
      let jumpedTarget = null;
      const todayApp = {
        callServerTool: async ({ name }) => {
          if (name === "app_quick_capture") {
            if (captureShouldFail) {
              return { isError: true, structuredContent: { ok: false, message: "随手记写入被拒绝" } };
            }
            return { structuredContent: { ok: true, targetId: "grp-1", targetIsGroup: true, targetName: "创作群" } };
          }
          if (name === "app_drawer") return { structuredContent: { diaries: [], dailyReports: [], topicCards: [] } };
          return { structuredContent: { bots: state.bots, groups: state.groups } };
        },
      };
      mainHost.innerHTML = `<div class="gb-stage-scroll" id="gb-stage-scroll"></div>`;
      const scrollEl = document.getElementById("gb-stage-scroll");
      scrollEl.innerHTML = renderTodayView(state);
      bindTodayView({
        app: todayApp,
        state,
        setView: (v) => {
          state.view = v;
        },
        renderMain: () => {
          scrollEl.innerHTML = renderTodayView(state);
        },
        selectThread: (tid, isGroup) => {
          jumpedTarget = { tid, isGroup };
        },
        openBotArchiveCard: () => {},
        openNewBotModal: () => {},
        openCmd: () => {},
        openDrawerFor: () => {},
        showToast,
        refreshBootstrap: async () => {},
      });

      const capIn = document.getElementById("today-cap-in");
      capIn.value = "别丢掉这条随手记";
      document.getElementById("today-cap-send").click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(document.getElementById("today-cap-in").value, "别丢掉这条随手记", "随手记失败必须保留输入");
      assert.equal(state.view, "today");

      captureShouldFail = false;
      document.getElementById("today-cap-send").click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(document.getElementById("today-cap-in").value, "", "随手记成功后应清空输入");
      assert.equal(state.view, "today", "发送随手记后默认应停留在 Today 页");
      assert.equal(jumpedTarget, null, "发送随手记不应自动跳走");
      const toastAction = document.querySelector("#gb-toast .gb-toast-action");
      assert.ok(toastAction, "Toast 应附带前往对话快捷按钮");
      toastAction.click();
      assert.deepEqual(jumpedTarget, { tid: "grp-1", isGroup: true }, "跳转按钮应准确传递 targetIsGroup=true");
    });
  });

  it("3. 全视图 Loading / Empty / Error+Retry 三态及 DIY 异步错误捕获 + callTool 标准化", async () => {
    const dom = createTestDom();
    await withDom(dom, async () => {
      // 3a) callTool 标准化校验
      const toasts = [];
      const errRes = await callTool(
        {
          callServerTool: async () => ({
            isError: true,
            structuredContent: { ok: false, error: "RECOVERY_MODE_READONLY" },
          }),
        },
        "app_chat_send",
        {},
        { actionLabel: "测试发送", showToast: (m) => toasts.push(m) }
      );
      assert.equal(errRes.ok, false);
      assert.match(errRes.error, /只读恢复模式/);
      assert.match(toasts[0], /测试发送失败/);
      assert.match(extractErrorMessage(new Error("超时")), /超时/);

      // 3b) Today 首屏 bootLoading / bootError + retry
      const st = createInitialState();
      st.bootLoading = true;
      assert.match(renderTodayView(st), /正在唤醒工作台/);
      st.bootLoading = false;
      st.bootError = "MCP 连接超时";
      const todayErrHtml = renderTodayView(st);
      assert.match(todayErrHtml, /工作台初始化失败/);
      assert.match(todayErrHtml, /today-boot-retry/);

      // 3c) Calendar loadCalendarData 失败不再永久卡在「正在加载阅历…」，提供 Error + Retry
      const calState = createInitialState();
      let calFail = true;
      const calApp = {
        callServerTool: async ({ name }) => {
          if (calFail) throw new Error(`${name} 响应超时`);
          if (name === "app_calendar") {
            return { structuredContent: { yearMonth: "2026-12", availableMonths: ["2026-12"], days: {}, diaryMetaByDate: {}, totalCount: 0 } };
          }
          return { structuredContent: { ok: true, insights: { totalRecords: 0, diaryCount: 0, briefCount: 0, moodCurve: [], funnel: {}, keywords: [], roleStats: [] } } };
        },
      };
      const scrollEl = document.getElementById("gb-stage-scroll");
      await loadCalendarData({
        app: calApp,
        state: calState,
        renderMain: () => {
          scrollEl.innerHTML = renderCalendarView(calState);
        },
      });
      assert.equal(calState.calLoading, false);
      assert.match(calState.calError, /app_calendar 响应超时/);
      assert.doesNotMatch(scrollEl.innerHTML, /正在加载阅历/);
      assert.ok(scrollEl.querySelector("#cal-load-retry"), "Calendar 加载失败应渲染重试按钮");

      calFail = false;
      bindCalendarView({
        app: calApp,
        state: calState,
        renderMain: () => {
          scrollEl.innerHTML = renderCalendarView(calState);
        },
        selectThread: () => {},
        openDrawerFor: () => {},
        showToast,
        refreshBootstrap: async () => {},
      });
      scrollEl.querySelector("#cal-load-retry").click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(calState.calError, "");
      assert.ok(calState.calData, "点击重试后应成功加载阅历");

      // 3d) Drawer 加载与文档读取错误重试
      const drState = createInitialState();
      await openDrawer(
        {
          app: {
            callServerTool: async ({ arguments: a }) => {
              if (a.action === "index") return { structuredContent: { diaries: [{ relPath: "diaries/entries/2026-12-05.md" }], dailyReports: [], topicCards: [], artifacts: [] } };
              return { isError: true, structuredContent: { ok: false, error: "FORBIDDEN_PATH", message: "无权读取文件" } };
            },
          },
          state: drState,
          renderDrawerDOM: () => {
            document.getElementById("gb-drawer-host").innerHTML = `<aside class="gb-drawer">${renderDrawerInner(drState, null)}</aside>`;
          },
          showToast,
        },
        { tab: "records" }
      );
      assert.match(document.getElementById("gb-drawer-host").innerHTML, /btn-drawer-retry/);
      assert.match(document.getElementById("gb-drawer-host").innerHTML, /无权读取文件/);

      // 3e) Canvas Loading / Error + Retry
      const cvsState = createInitialState();
      cvsState.canvasLoading = true;
      assert.match(renderCanvasPane(cvsState), /正在打开协同画布/);
      cvsState.canvasLoading = false;
      cvsState.canvasError = "画布服务异常";
      assert.match(renderCanvasPane(cvsState), /cvs-err-retry/);

      // 3f) DIY 异步 tab 捕获错误不产生未处理 rejection，并渲染错误重试态
      const diyState = createInitialState();
      diyState.view = "diy";
      let diyFail = true;
      const diyApp = {
        callServerTool: async ({ name }) => {
          if (diyFail) throw new Error(`${name} 不可达`);
          return { structuredContent: { ok: true, mode: "local_counter", quotaKnown: false, note: "本地计数" } };
        },
      };
      const renderDiy = () => {
        scrollEl.innerHTML = renderDiyView(diyState);
        bindDiyView({
          app: diyApp,
          state: diyState,
          renderAll: renderDiy,
          renderMain: renderDiy,
          refreshBootstrap: async () => {},
          openBotArchiveCard: () => {},
          selectThread: () => {},
          showToast,
        });
      };
      renderDiy();
      scrollEl.querySelector('[data-diy-tab="models"]').click();
      await new Promise((r) => setTimeout(r, 20));
      assert.match(diyState.diyErrors.models, /不可达/);
      assert.ok(scrollEl.querySelector("#diy-usage-retry"), "DIY models 失败应渲染重试按钮");

      diyFail = false;
      scrollEl.querySelector("#diy-usage-retry").click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(diyState.diyErrors.models, "");
      assert.equal(diyState.quotaUsage.mode, "local_counter");
    });
  });

  it("4. 增量轮询 (sinceId/退避/全量重置/重连)、renderMdCached LRU 与流式气泡 DOM 节点复用", async () => {
    const dom = createTestDom();
    await withDom(dom, async () => {
      // 4a) 轮询延迟策略校验
      assert.equal(computePollDelay({ anyRunning: true, unchangedCount: 0, errorCount: 0 }), POLL_ACTIVE_MS);
      assert.equal(computePollDelay({ anyRunning: true, unchangedCount: 2, errorCount: 0 }), POLL_IDLE_MS);
      assert.equal(computePollDelay({ anyRunning: false, unchangedCount: 0, errorCount: 0 }), POLL_IDLE_MS);
      assert.deepEqual(
        [1, 2, 3, 4, 5].map((c) => computePollDelay({ errorCount: c })),
        [1500, 3000, 6000, 10000, 10000]
      );
      assert.deepEqual(POLL_ERROR_BACKOFF_MS, [1500, 3000, 6000, 10000]);

      // 4b) 增量 sinceId、totalCount 缩小触发全量重置、以及错误指数退避和立即重连
      const pState = createInitialState();
      pState.view = "chat";
      pState.activeThreadId = "bot-diary";
      pState.bots = [{ id: "bot-diary", name: "日记师", color: "#EC4899" }];
      pState.messages = [
        { id: "m1", sender: "user", text: "你好", ts: 1000 },
        { id: "m2", sender: "bot", botId: "bot-diary", text: "旧回复", ts: 2000 },
      ];
      const pollCalls = [];
      let mockMode = "append";
      const mainHost = document.getElementById("gb-main-host");
      mainHost.innerHTML = `<div class="gb-chat-col"><div id="gb-poll-host"></div><div id="gb-messages"><div id="gb-messages-inner"></div></div></div>`;

      const pollCtrl = createPollController({
        app: {
          callServerTool: async ({ arguments: a }) => {
            pollCalls.push(a);
            if (mockMode === "fail") throw new Error("连接超时");
            if (mockMode === "append") {
              return {
                structuredContent: {
                  messages: [{ id: "m3", sender: "bot", botId: "bot-diary", text: "新消息", ts: 3000 }],
                  totalCount: 3,
                  activeJob: { jobId: "j1", status: "running", botName: "日记师", streamText: "流式…" },
                },
              };
            }
            if (mockMode === "shrink") {
              if (a.sinceId) {
                return { structuredContent: { messages: [], totalCount: 1, activeJob: null } };
              }
              return {
                structuredContent: {
                  messages: [{ id: "m1", sender: "user", text: "你好", ts: 1000 }],
                  totalCount: 1,
                  activeJob: null,
                },
              };
            }
            return { structuredContent: { messages: [], totalCount: 1, activeJob: null } };
          },
        },
        state: pState,
        onStatusChange: () => renderPollBannerDOM({ state: pState, pollController: pollCtrl }),
      });

      try {
        await pollCtrl.pollOnce();
        assert.equal(pollCalls[0].sinceId, "m2");
        assert.deepEqual(pState.messages.map((m) => m.id), ["m1", "m2", "m3"]);

        // totalCount (1) < prevLen (3) 触发全量重置拉取
        mockMode = "shrink";
        const shrinkRes = await pollCtrl.pollOnce();
        assert.equal(shrinkRes.fullReset, true);
        assert.equal(pollCalls.at(-1).sinceId, undefined);
        assert.deepEqual(pState.messages.map((m) => m.id), ["m1"]);

        // 连续报错记录 pollErrorCount 并显示非阻塞重连条
        mockMode = "fail";
        await pollCtrl.pollOnce();
        await pollCtrl.pollOnce();
        assert.equal(pState.pollErrorCount, 2);
        assert.match(pState.pollError, /连接超时/);
        assert.ok(document.getElementById("gb-poll-banner"));

        // 点击「立即重连」按钮清空报错并重置全量拉取
        mockMode = "ok";
        document.getElementById("btn-poll-reconnect").click();
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(pState.pollErrorCount, 0);
        assert.equal(pState.pollError, "");
        assert.equal(document.getElementById("gb-poll-banner"), null);
      } finally {
        pollCtrl.stop();
      }

      // mergeMessagesById 去重更新
      const merged = mergeMessagesById(
        [{ id: "a", text: "old" }, { id: "b", text: "b1" }],
        [{ id: "b", text: "b2" }, { id: "c", text: "c1" }]
      );
      assert.deepEqual(merged, [{ id: "a", text: "old" }, { id: "b", text: "b2" }, { id: "c", text: "c1" }]);

      // 4c) renderMdCached 缓存命中、外链图片展开刷新与 MAX_CACHE=400 LRU 上限
      clearMdCache(window);
      const mdImgText = "看图 ![pic](https://example.com/demo.png)";
      const html1 = renderMdCached("msg:cache-1", mdImgText, window);
      const html2 = renderMdCached("msg:cache-1", mdImgText, window);
      assert.equal(html1, html2);
      assert.match(html1, /gb-remote-img-btn/);
      const statsAfterHit = getMdCacheStats(window);
      assert.equal(statsAfterHit.misses, 1);
      assert.equal(statsAfterHit.hits, 1);

      const loadedSet = new Set(["https://example.com/demo.png"]);
      const htmlExpanded = renderMdCached("msg:cache-1", mdImgText, window, { loadedRemoteUrls: loadedSet });
      assert.doesNotMatch(htmlExpanded, /gb-remote-img-btn/);
      assert.match(htmlExpanded, /<img[^>]+src="https:\/\/example\.com\/demo\.png"/);

      // 测试 LRU 上限 = 400
      for (let i = 0; i < MAX_CACHE + 25; i++) {
        renderMdCached(`lru:${i}`, `第 ${i} 条`, window);
      }
      assert.equal(getMdCacheStats(window).size, MAX_CACHE);

      // 4d) 流式气泡局部 DOM 更新：严格复用历史消息节点和 [data-streaming-bubble] 节点本身
      const msgState = createInitialState();
      msgState.view = "chat";
      msgState.activeThreadId = "bot-diary";
      msgState.bots = [{ id: "bot-diary", name: "日记师", color: "#EC4899" }];
      msgState.messages = [{ id: "u-100", sender: "user", text: "帮我整理笔记", ts: 10_000 }];
      msgState.activeJob = {
        jobId: "job-stream-1",
        status: "running",
        botId: "bot-diary",
        botName: "日记师",
        phaseLabel: "正在阅读上下文…",
        streamText: "第一段输出",
        screenPreview: null,
      };
      const chatCtx = {
        app: { callServerTool: async () => ({ structuredContent: { ok: true } }) },
        state: msgState,
        renderModalHost: () => {},
        refreshBootstrap: async () => {},
        refreshDrawerIndex: async () => {},
        openDrawerFor: () => {},
        openCanvasDoc: () => {},
        sendText: () => {},
        schedulePoll: () => {},
      };
      renderMessagesDOM(chatCtx);

      const userNodeBefore = document.querySelector('[data-msg-id="u-100"]');
      const streamNodeBefore = document.querySelector("[data-streaming-bubble]");
      assert.ok(userNodeBefore && streamNodeBefore);
      assert.match(streamNodeBefore.textContent, /第一段输出/);

      // 第二次仅更新 streamText / phaseLabel / screenPreview
      msgState.activeJob = {
        ...msgState.activeJob,
        phaseLabel: "正在成稿中…",
        streamText: "第一段输出\n\n第二段增量输出",
        screenPreview: "data:image/png;base64,AAAA",
      };
      renderMessagesDOM(chatCtx);

      const userNodeAfter = document.querySelector('[data-msg-id="u-100"]');
      const streamNodeAfter = document.querySelector("[data-streaming-bubble]");
      assert.equal(userNodeAfter, userNodeBefore, "历史消息 DOM 节点不得被重建闪烁");
      assert.equal(streamNodeAfter, streamNodeBefore, "流式气泡容器节点必须保持严格复用");
      assert.match(streamNodeAfter.querySelector("[data-stream-phase]").textContent, /正在成稿中/);
      assert.match(streamNodeAfter.querySelector("[data-stream-text]").textContent, /第二段增量输出/);
      assert.equal(streamNodeAfter.querySelector("[data-stream-screen] img").getAttribute("src"), "data:image/png;base64,AAAA");
    });
  });

  it("5. 画布全文按行 LCS Diff（超 420 行不截断）、oldText 重锚点保护与 #cvs-title 实时同步", async () => {
    // 5a) 超过 420 行的文本末尾修改完整保留在 Diff 中
    const oldLines = Array.from({ length: 560 }, (_, i) => `第 ${i + 1} 行：保持不变的原始内容`);
    const newLines = [...oldLines];
    newLines[549] = "第 550 行：被删除替换为新表达";
    newLines.push("第 561 行：末尾新增的段落");
    const ops = computeLineDiff(oldLines.join("\n"), newLines.join("\n"));
    assert.ok(ops.some((o) => o.type === "del" && o.line.includes("第 550 行：保持不变")));
    assert.ok(ops.some((o) => o.type === "ins" && o.line.includes("第 550 行：被删除替换为新表达")));
    assert.ok(ops.some((o) => o.type === "ins" && o.line.includes("第 561 行：末尾新增的段落")));

    const diffHtml = renderLineDiffHtml(oldLines.join("\n"), newLines.join("\n"));
    assert.match(diffHtml, /<del class="gb-diff-del">[\s\S]*第 550 行/);
    assert.match(diffHtml, /<ins class="gb-diff-ins">[\s\S]*第 561 行：末尾新增的段落/);

    // 5b) oldText 锚点校验与重定位
    const baseDocText = "开头段落。\n\n中间需要改写的关键句。\n\n结尾段落。";
    const anchorExact = resolvePartialAnchor(baseDocText, {
      start: baseDocText.indexOf("中间需要改写的关键句。"),
      end: baseDocText.indexOf("中间需要改写的关键句。") + "中间需要改写的关键句。".length,
      oldText: "中间需要改写的关键句。",
    });
    assert.equal(anchorExact.ok, true);
    assert.equal(anchorExact.reanchored, false);

    // 若前置插入了新文字导致原坐标偏移，只要 oldText 唯一匹配应自动重锚点
    const shiftedText = "新增的前置说明！\n" + baseDocText;
    const anchorShifted = resolvePartialAnchor(shiftedText, {
      start: baseDocText.indexOf("中间需要改写的关键句。"),
      end: baseDocText.indexOf("中间需要改写的关键句。") + "中间需要改写的关键句。".length,
      oldText: "中间需要改写的关键句。",
    });
    assert.equal(anchorShifted.ok, true);
    assert.equal(anchorShifted.reanchored, true);
    assert.equal(shiftedText.slice(anchorShifted.start, anchorShifted.end), "中间需要改写的关键句。");

    // 若选区原文已被篡改且找不回，必须拒绝覆写
    const tamperedText = "开头段落。\n\n这段已经被手工改成完全不同的样子。\n\n结尾段落。";
    const anchorFail = resolvePartialAnchor(tamperedText, {
      start: 6,
      end: 16,
      oldText: "中间需要改写的关键句。",
    });
    assert.equal(anchorFail.ok, false);

    // 5c) DOM 中测试 #cvs-title 实时同步与应用 Diff 保护
    const dom = createTestDom();
    await withDom(dom, async () => {
      const cvsState = createInitialState();
      cvsState.activeCanvasDoc = initCanvasBaseline({
        id: "cvs-1",
        title: "旧标题",
        content: baseDocText,
        versions: [{ id: "v1", label: "初稿", timeLabel: "2026-12-05 10:00", content: baseDocText }],
      });
      cvsState.canvasDocs = [{ id: "cvs-1", title: "旧标题" }];
      let savedCalls = 0;

      const mainHost = document.getElementById("gb-main-host");
      const renderCvs = () => {
        mainHost.innerHTML = `<div class="gb-canvas-split"><div class="gb-chat-col"></div>${renderCanvasPane(cvsState)}</div>`;
        bindCanvasPane({
          app: {
            callServerTool: async ({ arguments: a }) => {
              if (a.action === "save") {
                savedCalls++;
                const nextDoc = { ...cvsState.activeCanvasDoc, title: a.title, content: a.content };
                return { structuredContent: { ok: true, doc: nextDoc, docs: [{ id: "cvs-1", title: a.title }] } };
              }
              return { structuredContent: { ok: true } };
            },
          },
          state: cvsState,
          renderMain: renderCvs,
          renderModalHost: () => {},
          refreshBootstrap: async () => {},
          showToast,
        });
      };
      renderCvs();

      // 实时修改标题并切换预览再切回编辑，标题不得丢失
      const titleEl = document.getElementById("cvs-title");
      titleEl.value = "实时同步的新标题";
      titleEl.dispatchEvent(new Event("input"));
      assert.equal(cvsState.activeCanvasDoc.title, "实时同步的新标题");

      document.getElementById("cvs-tog-mode").click();
      assert.equal(cvsState.canvasPreview, true);
      assert.equal(document.getElementById("cvs-title").value, "实时同步的新标题");
      document.getElementById("cvs-tog-mode").click();

      // 存在错位 Diff 且选区原文找不到时，点击 #cvs-diff-apply 必须拒绝覆写且正文不被损坏
      cvsState.canvasDiff = {
        isPartial: true,
        start: 0,
        end: 5,
        oldText: "不存在的原文片段",
        newText: "替换文本",
        instruction: "测试防错位",
      };
      renderCvs();
      document.getElementById("cvs-diff-apply").click();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(savedCalls, 0, "锚点失效时严禁覆写保存");
      assert.equal(cvsState.activeCanvasDoc.content, baseDocText);
      assert.match(document.getElementById("gb-toast").textContent, /未找到匹配片段/);

      // 关闭有未保存改动/Diff 的画布触发确认弹窗而不是直接清空
      document.getElementById("cvs-close").click();
      assert.ok(cvsState.confirmDialog, "有未保存 Diff 关闭画布应触发确认弹窗");
      assert.ok(cvsState.activeCanvasDoc, "确认前画布不应直接关闭");
    });
  });

  it("6. 看板状态筛选一致性、NAS/飞书表单切换保留输入字段与安全目标路由", async () => {
    const dom = createTestDom();
    await withDom(dom, async () => {
      // 6a) drawer 看板筛选：进行中排除 published 与 done
      const drState = createInitialState();
      drState.drawerOpen = true;
      drState.drawerTab = "board";
      drState.showDoneTopics = false;
      drState.drawerIndex = {
        diaries: [],
        dailyReports: [],
        artifacts: [],
        topicCards: [
          { id: "t1", title: "待写选题", status: "todo", category: "选题" },
          { id: "t2", title: "已发布选题", status: "published", category: "选题" },
          { id: "t3", title: "已完结选题", status: "done", category: "选题" },
        ],
      };
      const todoHtml = renderDrawerInner(drState, null);
      assert.match(todoHtml, /待写选题/);
      assert.doesNotMatch(todoHtml, /已发布选题/, "进行中筛选必须排除 published 状态");
      assert.doesNotMatch(todoHtml, /已完结选题/);

      drState.showDoneTopics = true;
      const doneHtml = renderDrawerInner(drState, null);
      assert.doesNotMatch(doneHtml, /待写选题/);
      assert.match(doneHtml, /已发布选题/);
      assert.match(doneHtml, /已完结选题/);

      // 无群组时不崩溃，友好提示新建群聊；findBotByRole 不盲目回退到无关 bots[0]
      drState.showDoneTopics = false;
      drState.groups = [];
      drState.bots = [{ id: "bot-unrelated", name: "普通闲聊", drawerKind: "none", archived: false }];
      assert.equal(findBotByRole(drState.bots, "topic", { fallbackFirst: false }), null);
      assert.equal(pickWorkflowGroup(drState), null);
      assert.equal(isTopicEntity({ id: "g1", memberIds: ["b2"] }, { activeIsGroup: true, bots: [{ id: "b2", drawerKind: "topic" }] }), true);

      let dispatched = false;
      document.getElementById("gb-drawer-host").innerHTML = `<aside class="gb-drawer">${renderDrawerInner(drState, null)}</aside>`;
      bindDrawerDOM({
        app: { callServerTool: async () => ({ structuredContent: { ok: true } }) },
        state: drState,
        activeBot: null,
        renderDrawerDOM: () => {},
        dispatchToTarget: () => {
          dispatched = true;
        },
        showToast,
      });
      document.querySelector('[data-tp-group]').click();
      document.querySelector('[data-tp-outline]').click();
      assert.equal(dispatched, false, "无群组与无选题伙伴时不应盲目派发");

      // 6b) DIY NAS 切换模式保留输入字段 + Feishu 生成配对码保留输入字段
      const diyState = createInitialState();
      diyState.view = "diy";
      diyState.diyTab = "nas";
      diyState.studio = { nasBackup: { mode: "webdav", webdavUrl: "" }, feishu: {} };
      const scrollEl = document.getElementById("gb-stage-scroll");
      const renderDiy = () => {
        scrollEl.innerHTML = renderDiyView(diyState);
        bindDiyView({
          app: {
            callServerTool: async ({ name, arguments: a }) => {
              if (name === "app_feishu" && a.action === "generate_pair_code") {
                return { structuredContent: { ok: true, code: "123456", expiresAt: "10m" } };
              }
              return { structuredContent: { ok: true } };
            },
          },
          state: diyState,
          renderAll: renderDiy,
          renderMain: renderDiy,
          refreshBootstrap: async () => {},
          openBotArchiveCard: () => {},
          selectThread: () => {},
          showToast,
        });
      };
      renderDiy();

      // 输入 WebDAV 字段后切到 mount，再切回 webdav，字段应全部保留
      document.getElementById("nas-wd-url").value = "https://nas.example.com:5006";
      document.getElementById("nas-wd-user").value = "ugreen_owner";
      document.querySelector('[data-nas-mode="mount"]').click();
      assert.ok(document.getElementById("nas-mp"));
      document.getElementById("nas-mp").value = "Z:\\GeminiBot";
      document.querySelector('[data-nas-mode="webdav"]').click();
      assert.equal(document.getElementById("nas-wd-url").value, "https://nas.example.com:5006");
      assert.equal(document.getElementById("nas-wd-user").value, "ugreen_owner");

      // 飞书生成配对码前输入的 App ID / Secret 不丢失
      diyState.diyTab = "feishu";
      renderDiy();
      document.getElementById("fs-appid").value = "cli_keep_draft";
      document.getElementById("fs-secret").value = "sec_keep_draft";
      document.getElementById("fs-pair-gen").click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(document.getElementById("fs-appid").value, "cli_keep_draft");
      assert.equal(document.getElementById("fs-secret").value, "sec_keep_draft");
      assert.match(scrollEl.innerHTML, /123456/);
    });
  });

  it("7. 破坏性操作二次确认、Cmd+K 键盘导航与 IME 防断词、Esc 与焦点陷阱、语义化 a11y", async () => {
    const dom = createTestDom();
    await withDom(dom, async () => {
      // 7a) 全部破坏性操作触发自定义确认弹窗，绝不直接使用 window.confirm 或跳过确认直接删除
      const state = createInitialState();
      state.bots = [{ id: "b1", name: "测试角色", memories: ["记住这条"], color: "#E87D3E" }];
      state.groups = [{ id: "g1", name: "测试群", mode: "discuss", memberIds: ["b1"] }];
      state.activeThreadId = "b1";
      state.messages = [
        { id: "m1", sender: "user", text: "你好", ts: 1000 },
        { id: "m2", sender: "bot", botId: "b1", text: "旧答复", ts: 2000 },
      ];
      state.drawerOpen = true;
      state.drawerTab = "board";
      state.drawerIndex = {
        diaries: [],
        dailyReports: [],
        topicCards: [{ id: "tp-1", title: "待删卡片", status: "todo", category: "测试" }],
        artifacts: [{ id: "art-1", title: "待删成品", category: "测试", content: "正文" }],
      };

      const deletedCalls = [];
      const mockApp = {
        callServerTool: async ({ name, arguments: a }) => {
          deletedCalls.push({ name, action: a.action });
          return { structuredContent: { ok: true, topicCards: [], artifacts: [] } };
        },
      };

      const modalHost = document.getElementById("gb-modal-host");
      const renderModalHost = () => {
        modalHost.innerHTML = renderModal(state);
        bindModalDOM({
          app: mockApp,
          state,
          renderModalHost,
          renderAll: () => {},
          refreshBootstrap: async () => {},
          selectThread: () => {},
          setView: () => {},
          showToast,
        });
      };

      // 测试删除角色确认框
      state.modal = { kind: "bot", botId: "b1" };
      renderModalHost();
      const modalDialog = modalHost.querySelector('[role="dialog"]');
      assert.equal(modalDialog.getAttribute("aria-modal"), "true");
      assert.ok(modalDialog.getAttribute("aria-labelledby"));
      assert.ok(modalHost.querySelector("#m-avatar-upload-btn"), "头像上传应为键盘可达 button");

      modalHost.querySelector("#btn-b-del").click();
      assert.ok(state.confirmDialog, "点删除角色应弹出确认框");
      assert.equal(deletedCalls.length, 0, "未点确认前不得发起 delete 调用");
      assert.ok(modalHost.querySelector('#gb-confirm-mask [role="dialog"]'));
      modalHost.querySelector("#gb-confirm-cancel").click();
      assert.equal(state.confirmDialog, null);
      assert.equal(deletedCalls.length, 0);

      modalHost.querySelector("#btn-b-del").click();
      modalHost.querySelector("#gb-confirm-ok").click();
      await new Promise((r) => setTimeout(r, 15));
      assert.deepEqual(deletedCalls.at(-1), { name: "app_manage_bot", action: "delete" });

      // 测试重说确认框
      deletedCalls.length = 0;
      const mainHost = document.getElementById("gb-main-host");
      mainHost.innerHTML = `<div class="gb-chat-col"><header class="gb-chat-header" id="gb-header-host"></header><div id="gb-messages"><div id="gb-messages-inner"></div></div></div>`;
      const chatCtx = {
        app: mockApp,
        state,
        renderModalHost,
        refreshBootstrap: async () => {},
        refreshDrawerIndex: async () => {},
        openDrawerFor: () => {},
        openCanvasDoc: () => {},
        sendText: () => {},
        schedulePoll: () => {},
      };
      renderHeaderDOM(chatCtx);
      assert.equal(document.getElementById("hdr-av-click").tagName, "BUTTON", "聊天头部头像应为 button");
      renderMessagesDOM(chatCtx);
      assert.ok(document.querySelector(".gb-msg-actions"), "消息应具备 .gb-msg-actions");
      document.querySelector('[data-act-regen]').click();
      assert.ok(state.confirmDialog);
      assert.equal(deletedCalls.length, 0);
      modalHost.querySelector("#gb-confirm-cancel").click();

      // 测试看板删除、成品删除、记忆删除确认框
      document.getElementById("gb-drawer-host").innerHTML = `<aside class="gb-drawer" aria-label="右侧档案抽屉">${renderDrawerInner(state, state.bots[0])}</aside>`;
      bindDrawerDOM({
        app: mockApp,
        state,
        activeBot: state.bots[0],
        renderDrawerDOM: () => {},
        renderModalHost,
        refreshBootstrap: async () => {},
        showToast,
      });
      document.querySelector('[data-tp-del="tp-1"]').click();
      assert.ok(state.confirmDialog);
      assert.equal(deletedCalls.length, 0);
      modalHost.querySelector("#gb-confirm-cancel").click();

      // 7b) Cmd+K 上下键移动、IME composition 不重建输入框、Enter 跳转、Esc 关闭并归还焦点
      const triggerBtn = document.createElement("button");
      triggerBtn.type = "button";
      triggerBtn.textContent = "触发器";
      document.body.appendChild(triggerBtn);
      triggerBtn.focus();

      let navDest = "";
      state.modal = { kind: "cmd", query: "", selIdx: 0 };
      const renderCmdHost = () => {
        modalHost.innerHTML = renderModal(state);
        bindModalDOM({
          app: mockApp,
          state,
          renderModalHost: renderCmdHost,
          renderAll: () => {},
          refreshBootstrap: async () => {},
          selectThread: () => {},
          setView: (v) => {
            navDest = v;
          },
          showToast,
        });
      };
      renderCmdHost();
      const cmdInput = document.getElementById("m-cmd-in");
      const cmdEntries = getCmdEntries(state, "");
      assert.ok(cmdEntries.length >= 4);
      assert.equal(document.getElementById("cmd-results").getAttribute("role"), "listbox");

      // 模拟中文 IME composition：输入拼音过程中不得重建 #m-cmd-in
      cmdInput.dispatchEvent(new dom.window.CompositionEvent("compositionstart", { data: "j" }));
      cmdInput.value = "jinri";
      cmdInput.dispatchEvent(new Event("input", { bubbles: true }));
      assert.equal(document.getElementById("m-cmd-in"), cmdInput, "IME 输入过程中不得销毁输入框 DOM");
      cmdInput.dispatchEvent(new dom.window.CompositionEvent("compositionend", { data: "今日" }));
      cmdInput.value = "今日";
      cmdInput.dispatchEvent(new Event("input", { bubbles: true }));
      assert.equal(document.getElementById("m-cmd-in"), cmdInput, "仅应局部更新 #cmd-results 列表");

      // 清空搜索以测 ArrowDown/ArrowUp 循环
      cmdInput.value = "";
      cmdInput.dispatchEvent(new Event("input", { bubbles: true }));
      cmdInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      assert.equal(state.modal.selIdx, 1);
      assert.equal(document.getElementById("cmd-opt-1").getAttribute("aria-selected"), "true");
      cmdInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
      assert.equal(state.modal.selIdx, 0);
      cmdInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      assert.equal(navDest, "today");
      assert.equal(state.modal, null);
      assert.equal(document.activeElement, triggerBtn, "关闭弹窗应归还焦点至触发元素");

      // 焦点陷阱与 Escape 关闭
      state.modal = { kind: "section" };
      renderCmdHost();
      const secDialog = modalHost.querySelector('[role="dialog"]');
      const focusables = [...secDialog.querySelectorAll("button, input")].filter((x) => !x.disabled);
      focusables[focusables.length - 1].focus();
      secDialog.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      assert.equal(document.activeElement, focusables[0], "Tab 到末尾应环回首个可聚焦元素");

      secDialog.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      assert.equal(state.modal, null, "Escape 应关闭当前顶层弹窗");

      // 7c) 语义化 DOM 检验：侧栏、Today 伙伴卡、Drawer 搜索命中、@/# 浮层均无非法嵌套按钮与 clickable div
      state.bots.push({ id: "b-arch", name: "已归档", archived: true, color: "#64748b" });
      state.sections = [{ id: "sec-1", name: "测试组", botIds: ["b1"], collapsed: false }];
      state.showArchived = true;
      const sbHtml = renderSidebarHtml(state);
      const sbDom = new JSDOM(`<!DOCTYPE html><body>${sbHtml}</body>`);
      for (const el of sbDom.window.document.querySelectorAll(".gb-thread-item, [data-sec-tog], #btn-tog-arch")) {
        assert.equal(el.tagName, "BUTTON", `${el.className || el.id} 应为语义化 <button>`);
        assert.equal(el.querySelector("button"), null, "按钮内部不得嵌套子 <button>");
      }

      const todayHtml = renderTodayView(state);
      const todayDom = new JSDOM(`<!DOCTYPE html><body>${todayHtml}</body>`);
      const profBtn = todayDom.window.document.querySelector("[data-card-profile]");
      const chatBtn = todayDom.window.document.querySelector("[data-card-chat]");
      assert.equal(profBtn.tagName, "BUTTON");
      assert.equal(chatBtn.tagName, "BUTTON");
      assert.equal(chatBtn.contains(profBtn), false, "Today 卡片头像按钮与对话按钮不得互相嵌套");

      state.drawerSearchHits = [{ relPath: "diaries/entries/2026-12-05.md", title: "命中", group: "日记", snippet: "摘要" }];
      const hitHtml = renderDrawerInner(state, null);
      const hitDom = new JSDOM(`<!DOCTYPE html><body>${hitHtml}</body>`);
      assert.equal(hitDom.window.document.querySelector("[data-hit]").tagName, "BUTTON");

      // renderConfirmDialog 独立导出验证
      assert.match(renderConfirmDialog({ confirmDialog: { title: "测试确认", message: "确认吗？" } }), /role="dialog"/);
    });
  });

  it("8. CSS @container 规则 (<720px / <900px)、.gb-sprite 动效与 prefers-reduced-motion 且零 100vh 残留", async () => {
    const css = await fs.readFile(path.join(ROOT_DIR, "src/styles.css"), "utf-8");

    assert.match(css, /container-type:\s*inline-size;/);
    assert.match(css, /container-name:\s*gb-main;/);
    assert.match(css, /@container\s+gb-shell\s*\(\s*max-width:\s*720px\s*\)/);
    assert.match(css, /@container\s+gb-main\s*\(\s*max-width:\s*720px\s*\)/);
    assert.match(css, /@container\s+gb-shell\s*\(\s*max-width:\s*900px\s*\)/);
    assert.match(css, /@container\s+gb-main\s*\(\s*max-width:\s*900px\s*\)[\s\S]*?\.gb-canvas-split\s*\{\s*flex-direction:\s*column;/);
    assert.match(css, /@container\s+gb-canvas\s*\(\s*max-width:\s*900px\s*\)/);
    assert.match(css, /\.gb-badge-sm\.gb-badge-wrap[\s\S]*?white-space:\s*normal;/);
    assert.match(css, /@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)/);
    assert.match(css, /\.gb-msg:focus-within\s+\.gb-msg-actions/);
    assert.match(css, /\.gb-float-pop[\s\S]*max-width:\s*calc\(100%\s*-\s*16px\)/);

    // 验证 sprites.js 所有类名均在 styles.css 中补全动画与样式
    for (const cls of [
      ".gb-sprite",
      ".gb-sprite-emoji",
      ".gb-live-dot",
      ".gb-sp-body",
      ".gb-sp-eyes",
      ".gb-sp-pupil",
      ".gb-sp-glint",
      ".gb-sprite.working",
      ".gb-sprite.idle",
    ]) {
      assert.ok(css.includes(cls), `styles.css 缺失 sprites 样式类 ${cls}`);
    }

    // 确认整个 src/ 下绝无 100vh 写死
    const srcFiles = [
      "src/styles.css",
      "src/drawer.js",
      "src/modals.js",
      "src/view-today.js",
      "src/view-atlas.js",
      "src/view-calendar.js",
      "src/view-canvas.js",
      "src/view-diy.js",
      "src/client.js",
    ];
    for (const rel of srcFiles) {
      const text = await fs.readFile(path.join(ROOT_DIR, rel), "utf-8");
      assert.equal(/100vh/i.test(text), false, `${rel} 不得残留 100vh 写死`);
    }
  });

  it("9. Reviewer 缺陷回归：画布 Loading/Error+Retry/脏切保护、轮询跨 stop 与 skipped、sendText 跨会话隔离、空简报清零、URL 规范化与 DIY/Atlas/Drawer", async () => {
    // 9a) Major 1 + Minor 4: openCanvasDocFlow + renderMainView + bindCanvasPane (#cvs-err-retry / #cvs-err-close / 脏切确认)
    const cvsDom = createTestDom();
    await withDom(cvsDom, async () => {
      mountShell();
      const cState = createInitialState();
      cState.bots = [{ id: "b1", name: "测试", color: "#EC4899" }];
      cState.view = "chat";
      cState.activeThreadId = "b1";

      let resolveOpen;
      let openAttempt = 0;
      const openPayloads = [];
      const cvsApp = {
        callServerTool: ({ name, arguments: args }) => {
          if (name === "app_canvas" && args.action === "open") {
            openAttempt++;
            openPayloads.push(args);
            if (openAttempt === 1) {
              return new Promise((r) => {
                resolveOpen = r;
              });
            }
            return Promise.resolve({
              structuredContent: {
                ok: true,
                doc: {
                  id: args.docId || "doc-1",
                  title: args.docId === "doc-2" ? "新文档" : "首篇文档",
                  content: "正文",
                  versions: [{ id: "v1", label: "init", timeLabel: "12-06 00:00" }],
                },
              },
            });
          }
          if (name === "app_canvas" && args.action === "list") {
            return Promise.resolve({ structuredContent: { docs: [] } });
          }
          return Promise.resolve({ structuredContent: { ok: true } });
        },
      };

      const renderModalHostLocal = () => {
        document.getElementById("gb-modal-host").innerHTML = renderModal(cState);
        bindModalDOM({
          app: cvsApp,
          state: cState,
          renderModalHost: renderModalHostLocal,
          renderAll: renderAllLocal,
          refreshBootstrap: async () => {},
          selectThread: async () => {},
          setView: () => {},
          showToast,
        });
      };
      const renderMainLocal = () => {
        renderMainView({
          app: cvsApp,
          state: cState,
          setView: () => {},
          selectThread: async () => {},
          refreshBootstrap: async () => {},
          renderAll: renderAllLocal,
          renderMain: renderMainLocal,
          renderSidebarDOM: () => {},
          renderModalHost: renderModalHostLocal,
          openDrawerFor: () => {},
          openCanvasDoc: (o) => openCanvasDocFlow(cvsCtx, o),
          getChatCtx: () => ({ app: cvsApp, state: cState, renderModalHost: renderModalHostLocal }),
        });
      };
      const renderAllLocal = () => {
        renderMainLocal();
        renderModalHostLocal();
      };
      const cvsCtx = {
        app: cvsApp,
        state: cState,
        renderMain: renderMainLocal,
        renderAll: renderAllLocal,
        renderModalHost: renderModalHostLocal,
        showToast,
      };

      const pOpen = openCanvasDocFlow(cvsCtx, { docId: "doc-1" });
      assert.equal(cState.canvasLoading, true);
      assert.ok(document.getElementById("gb-canvas-pane"), "Loading 时应挂载协同画布分栏");
      assert.match(document.getElementById("gb-canvas-pane").textContent, /正在打开协同画布/);

      resolveOpen({ isError: true, structuredContent: { ok: false, message: "读取画布超时" } });
      await pOpen;
      assert.equal(cState.canvasLoading, false);
      assert.match(cState.canvasError, /读取画布超时/);
      assert.ok(document.getElementById("cvs-err-retry"), "Error 态必须渲染 #cvs-err-retry");
      assert.ok(document.getElementById("cvs-err-close"), "Error 态必须渲染 #cvs-err-close");

      // 点击 #cvs-err-retry 成功恢复打开
      document.getElementById("cvs-err-retry").click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(openPayloads[1].docId, "doc-1");
      assert.equal(cState.activeCanvasDoc?.id, "doc-1");
      assert.equal(cState.canvasError, "");

      // Error 态点击 #cvs-err-close 应关闭错误分栏
      cState.activeCanvasDoc = null;
      cState.canvasError = "测试错误";
      renderMainLocal();
      document.getElementById("cvs-err-close").click();
      assert.equal(cState.canvasError, "");
      assert.equal(document.getElementById("gb-canvas-pane"), null);

      // Minor 4: 有未保存脏修改时通过 openCanvasDocFlow 切换另一文档应先弹确认框
      await openCanvasDocFlow(cvsCtx, { docId: "doc-1", force: true });
      cState.activeCanvasDoc.content = "本地未保存改动";
      const guardRes = await openCanvasDocFlow(cvsCtx, { docId: "doc-2" });
      assert.equal(guardRes.pendingConfirm, true);
      assert.equal(cState.activeCanvasDoc.id, "doc-1");
      assert.ok(cState.confirmDialog, "脏画布切文档前应弹出二次确认框");
      document.getElementById("gb-confirm-ok").click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(cState.activeCanvasDoc.id, "doc-2");
    });

    // 9b) Major 2: 增量轮询跨 stop() 不踩坏单飞锁，且 reconnectNow skipped 时登记 pendingReconnect 补拉
    const pollDom = createTestDom();
    await withDom(pollDom, async () => {
      const pState = createInitialState();
      pState.view = "chat";
      pState.activeThreadId = "t-a";
      pState.pollError = "初始断连";

      let resolveFirst;
      let resolveSecond;
      const callArgs = [];
      let mode = "first";
      const pollCtrl = createPollController({
        app: {
          callServerTool: ({ arguments: args }) => {
            callArgs.push(args);
            if (mode === "first") {
              mode = "second";
              return new Promise((r) => {
                resolveFirst = r;
              });
            }
            if (mode === "second") {
              mode = "follow";
              return new Promise((r) => {
                resolveSecond = r;
              });
            }
            return Promise.resolve({
              structuredContent: { messages: [{ id: "m-fresh", sender: "bot", text: "最新", ts: 2 }], totalCount: 1 },
            });
          },
        },
        state: pState,
        setTimer: () => 999,
        clearTimer: () => {},
        onStatusChange: () => renderPollBannerDOM({ state: pState, pollController: pollCtrl }),
      });

      try {
        // 跨 stop() 单飞锁隔离：Flight 1 晚归不得把 Flight 2 的 inFlight 踩成 false
        const f1 = pollCtrl.pollOnce();
        assert.equal(pollCtrl.getState().inFlight, true);
        pollCtrl.stop();
        pState.activeThreadId = "t-b";
        const f2 = pollCtrl.pollOnce();
        assert.equal(pollCtrl.getState().inFlight, true);
        resolveFirst({ structuredContent: { messages: [{ id: "old-a", sender: "bot", text: "A", ts: 1 }], totalCount: 1 } });
        await f1;
        assert.equal(pollCtrl.getState().inFlight, true, "旧 Flight 完结绝不能把新 Flight 的 inFlight 踩回 false");
        assert.equal(pState.messages.length, 0, "跨 stop 过期响应不得污染新会话 messages");
        resolveSecond({ structuredContent: { messages: [{ id: "b-1", sender: "bot", text: "B", ts: 2 }], totalCount: 1 } });
        await f2;
        assert.equal(pollCtrl.getState().inFlight, false);

        // reconnectNow() skipped + pendingReconnect 补拉
        mode = "first";
        pState.pollError = "网络异常";
        const slowFail = pollCtrl.pollOnce();
        const recSkipped = await pollCtrl.reconnectNow();
        assert.equal(recSkipped.skipped, true);
        assert.equal(pState.pollError, "网络异常", "skipped 时不得误清空错误条");
        assert.equal(pollCtrl.getState().pendingReconnect, true);

        mode = "follow";
        resolveFirst({ isError: true, structuredContent: { ok: false, message: "仍超时" } });
        await slowFail;
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(pState.pollError, "", "pendingReconnect 补拉成功后应清除断连提示");
        assert.equal(callArgs.at(-1).sinceId, undefined, "补拉应强制全量拉取");
        assert.equal(pState.messages.at(-1)?.id, "m-fresh");
      } finally {
        pollCtrl.stop();
      }
    });

    // 9c) Major 3 + Minor 5b: sendText 跨会话防污染、onRetry 绑定原 tid 与 IME keyCode=229 防护
    const compDom = createTestDom();
    await withDom(compDom, async () => {
      const cState = createInitialState();
      cState.bots = [
        { id: "bot-a", name: "伙伴A", color: "#EC4899" },
        { id: "bot-b", name: "伙伴B", color: "#3B82F6" },
      ];
      cState.view = "chat";
      cState.activeThreadId = "bot-a";
      cState.drafts["bot-a"] = "发给A的消息";
      saveThreadDraft("bot-a", "发给A的消息");
      cState.pendingRefs["bot-a"] = [{ id: "ref-a", kind: "日记", label: "A引用" }];
      cState.pendingAttachments["bot-a"] = [{ id: "att-a", kind: "file", name: "a.png" }];
      cState.drafts["bot-b"] = "写给B的未发草稿";
      cState.messages = [{ id: "a-0", sender: "user", text: "A原消息", ts: 1 }];

      const mainHost = document.getElementById("gb-main-host");
      mainHost.innerHTML = `<div class="gb-chat-col"><div id="gb-messages"><div id="gb-messages-inner"></div></div><div id="gb-input-host"></div></div>`;

      let resolveSend;
      const sentCalls = [];
      const compApp = {
        callServerTool: ({ name, arguments: args }) => {
          if (name === "app_chat_send") {
            sentCalls.push(args);
            return new Promise((r) => {
              resolveSend = r;
            });
          }
          return Promise.resolve({ structuredContent: { ok: true } });
        },
      };

      const chatCtx = { app: compApp, state: cState, renderSidebarDOM: () => {}, renderMessagesDOM: () => {}, renderPipeRailDOM: () => {} };
      renderInputDOM(chatCtx);
      const inpA = document.getElementById("gb-chat-input");
      assert.equal(inpA.value, "发给A的消息");

      // Minor 5b: keyCode=229 IME 组词回车不得触发发送
      inpA.dispatchEvent(new compDom.window.KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true }));
      assert.equal(sentCalls.length, 0, "keyCode=229 输入法组词中不得触发发送");

      const sendPromise = sendText(chatCtx);
      // 发送途中切换至 B 会话
      cState.activeThreadId = "bot-b";
      cState.messages = [{ id: "b-0", sender: "user", text: "B会话消息", ts: 2 }];
      renderInputDOM(chatCtx);
      assert.equal(document.getElementById("gb-chat-input").value, "写给B的未发草稿");

      // 第一步让 A 发送失败，校验 B 不受影响且 A 草稿被保护
      resolveSend({ isError: true, structuredContent: { ok: false, message: "A发送失败" } });
      await sendPromise;
      assert.equal(document.getElementById("gb-chat-input").value, "写给B的未发草稿", "A失败不得覆写B输入框");
      assert.equal(cState.drafts["bot-a"], "发给A的消息");
      assert.equal(loadThreadDraft("bot-a"), "发给A的消息");
      assert.equal(cState.pendingAttachments["bot-a"].length, 1);

      // 在 B 会话下点 Toast 重试，必须仍投递给 bot-a 且成功时不污染 B 的 messages/activeJob/input
      const retryBtn = document.getElementById("gb-toast")?.querySelector("button");
      assert.ok(retryBtn, "失败 Toast 应包含重试按钮");
      retryBtn.click();
      resolveSend({
        structuredContent: {
          ok: true,
          userMsg: { id: "a-1", sender: "user", text: "发给A的消息", ts: 3 },
          activeJob: { jobId: "job-a", status: "running" },
        },
      });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(sentCalls.length, 2);
      assert.equal(sentCalls[1].threadId, "bot-a", "重试必须投递给原会话 bot-a");
      assert.equal(cState.drafts["bot-a"], "", "成功后应清理原会话 A 草稿");
      assert.equal(loadThreadDraft("bot-a"), "");
      assert.equal(cState.messages.some((m) => m.id === "a-1"), false, "A 返回消息不得污染 B 消息流");
      assert.equal(cState.activeJob, null, "A activeJob 不得覆盖 B");
      assert.equal(document.getElementById("gb-chat-input").value, "写给B的未发草稿", "A 成功不得清空 B 输入框");
    });

    // 9d) Major 4 + Minor 3: 抽屉从「记录」切到空「简报」页签清空旧文本 & #btn-drawer-close 同步头按钮
    const drwDom = createTestDom();
    await withDom(drwDom, async () => {
      const dState = createInitialState();
      dState.drawerOpen = true;
      dState.drawerIndex = {
        diaries: [{ relPath: "diaries/entries/2026-12-05.md", date: "2026-12-05" }],
        dailyReports: [],
        topicCards: [],
        artifacts: [],
      };
      const drwHost = document.getElementById("gb-drawer-host");
      drwHost.innerHTML = `<button id="btn-tog-drawer" class="active" aria-expanded="true"></button><aside id="drw-box"></aside>`;
      const renderDrw = () => {
        const box = document.getElementById("drw-box");
        box.innerHTML = renderDrawerInner(dState, null);
        bindDrawerDOM({
          app: { callServerTool: async () => ({ structuredContent: { ok: true } }) },
          state: dState,
          renderDrawerDOM: renderDrw,
          renderModalHost: () => {},
          renderMain: () => {},
          refreshBootstrap: async () => {},
        });
      };
      const drwApp = {
        callServerTool: async ({ name, arguments: args }) => {
          if (name === "app_drawer" && args.action === "read") {
            return { structuredContent: { ok: true, text: "昨天写了旧日记", readOnly: true } };
          }
          return { structuredContent: { ok: true } };
        },
      };
      await openDrawer({ app: drwApp, state: dState, renderDrawerDOM: renderDrw, showToast }, { tab: "records" });
      assert.match(document.getElementById("drw-box").textContent, /昨天写了旧日记/);

      await openDrawer({ app: drwApp, state: dState, renderDrawerDOM: renderDrw, showToast }, { tab: "briefs" });
      assert.equal(dState.drawerText, "");
      assert.equal(dState.drawerRelPath, null);
      assert.match(document.getElementById("drw-box").textContent, /暂无每日简报/);
      assert.doesNotMatch(document.getElementById("drw-box").textContent, /昨天写了旧日记/);

      document.getElementById("btn-drawer-close").click();
      assert.equal(dState.drawerOpen, false);
      assert.equal(document.getElementById("btn-tog-drawer").classList.contains("active"), false);
      assert.equal(document.getElementById("btn-tog-drawer").getAttribute("aria-expanded"), "false");
    });

    // 9e) Minor 1: renderMdCached 对大小写与无尾斜杠外链 URL 规范化后重渲染不退回按钮
    const mdDom = createTestDom();
    await withDom(mdDom, () => {
      clearMdCache(window);
      const rawMd = "看图 ![x](HTTPS://Example.COM)";
      const base = renderMdCached("msg:norm-1", rawMd, window);
      assert.match(base, /gb-remote-img-btn/);
      const expNorm = renderMdCached("msg:norm-1", rawMd, window, {
        loadedRemoteUrls: new Set(["https://example.com/"]),
      });
      assert.doesNotMatch(expNorm, /gb-remote-img-btn/);
      assert.match(expNorm, /<img[^>]+src="https:\/\/example\.com\/"/);
      const expRaw = renderMdCached("msg:norm-1", rawMd, window, {
        loadedRemoteUrls: new Set(["HTTPS://Example.COM"]),
      });
      assert.doesNotMatch(expRaw, /gb-remote-img-btn/);
    });

    // 9f) Minor 2 + Minor 5a: DIY NAS 保存后同步 studio.nasBackup 且失败不早清草稿、异步 Tab 切页不跨页重绘、Atlas 全 button type="button"
    const diyDom = createTestDom();
    await withDom(diyDom, async () => {
      const mState = createInitialState();
      mState.view = "diy";
      mState.diyTab = "nas";
      mState.studio = { nasBackup: { mode: "webdav", webdavUrl: "https://old.example:5006" } };

      let resolveFeishu;
      let renderCount = 0;
      const mApp = {
        callServerTool: ({ name, arguments: args }) => {
          if (name === "app_nas_backup" && args.action === "save") return Promise.resolve({ structuredContent: { ok: true } });
          if (name === "app_nas_backup" && args.action === "test") {
            return Promise.resolve({ isError: true, structuredContent: { ok: false, message: "连接失败" } });
          }
          if (name === "app_feishu" && args.action === "status") {
            return new Promise((r) => {
              resolveFeishu = r;
            });
          }
          return Promise.resolve({ structuredContent: { ok: true } });
        },
      };
      const scrollEl = document.getElementById("gb-stage-scroll");
      const renderDiyMain = () => {
        renderCount++;
        scrollEl.innerHTML = renderDiyView(mState);
        bindDiyView({
          app: mApp,
          state: mState,
          renderAll: renderDiyMain,
          renderMain: renderDiyMain,
          renderModalHost: () => {},
          refreshBootstrap: async () => {},
          selectThread: async () => {},
          openBotArchiveCard: () => {},
          showToast,
        });
      };
      renderDiyMain();
      document.getElementById("nas-wd-url").value = "https://new-nas.example:5006";
      document.getElementById("nas-test").click();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(mState.studio.nasBackup.webdavUrl, "https://new-nas.example:5006");

      // 切换至飞书触发异步探测，但在结果返回前切走 view=today，不得再触发 renderDiyMain
      document.querySelector('[data-diy-tab="feishu"]').click();
      const countBeforeLeave = renderCount;
      mState.view = "today";
      resolveFeishu({ structuredContent: { ok: true, status: { connected: true } } });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(renderCount, countBeforeLeave, "切离 DIY 后异步 Tab 回调不得再调用 renderMain");

      // Minor 5a: Atlas 全视图所有 <button> 均有 type="button"
      mState.atlas = {
        headline: "画像",
        sections: {
          traits: [{ id: "it1", title: "冷静", detail: "先观察", status: "confirmed", revisions: [{ title: "旧", editedAt: "2026-12-01" }], evidence: [{ quote: "原文", relPath: "diaries/1.md", verified: true }] }],
          values: [],
          taste: [],
          evolution: [],
        },
        deletedItems: [{ id: "del1", title: "旧条目", section: "traits" }],
        pendingProposal: { changes: [{ id: "p1", title: "提案", detail: "细节", unverified: true }] },
      };
      mState.atlasError = "报错横幅";
      mState.atlasShowTrash = true;
      mState.atlasAddMode = true;
      mState.atlasEditId = "it1";
      mState.atlasShowUnverified = true;
      const atHtml = renderAtlasView(mState);
      const atDoc = new JSDOM(`<!DOCTYPE html><body>${atHtml}</body>`).window.document;
      for (const btn of atDoc.querySelectorAll("button")) {
        assert.equal(btn.getAttribute("type"), "button", `Atlas button (${btn.textContent.trim()}) 缺失 type="button"`);
      }
    });
  });
});
