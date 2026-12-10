import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

import { bindDrawerDOM, renderDrawerInner } from "../src/drawer.js";
import { createClusterRuntime } from "../src/lib/cluster-runtime.mjs";
import { loadLocalDeviceState, patchLocalDeviceState } from "../src/lib/local-device-store.mjs";
import { createStoreManager } from "../src/lib/store-manager.mjs";
import { renderModal } from "../src/modals.js";
import { getNasEnvironmentInfo, parseWindowsNetUseDrives } from "../src/nas-sync.mjs";
import { callTool } from "../src/ui/api.js";
import { renderMessagesDOM } from "../src/ui/chat.js";
import {
  beginGlobalActivity,
  dismissToast,
  endGlobalActivity,
  getGlobalActivityState,
  showToast,
  withButtonBusy,
} from "../src/ui/common.js";
import { renderInputDOM, sendText } from "../src/ui/composer.js";
import { renderSidebarHtml } from "../src/ui/sidebar.js";
import { mountShell } from "../src/ui/shell.js";
import { createInitialState } from "../src/ui/state.js";
import { bindAtlasView, loadAtlasData, renderAtlasView } from "../src/view-atlas.js";
import { bindCalendarView, renderCalendarView } from "../src/view-calendar.js";
import { renderCanvasPane } from "../src/view-canvas.js";
import { bindDiyView, renderDiyView } from "../src/view-diy.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

function createTestDom(extraHtml = "") {
  return new JSDOM(
    `<!DOCTYPE html><html lang="zh-CN"><body>
      <div id="app">
        <div id="gb-top-progress" class="gb-top-progress" aria-hidden="true"><div class="gb-top-progress-bar"></div></div>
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
      ${extraHtml}
    </body></html>`,
    { url: "http://localhost/" }
  );
}

function withDom(dom, fn) {
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevNav = globalThis.navigator;
  const prevLS = globalThis.localStorage;
  const prevEvent = globalThis.Event;

  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, "navigator", { value: dom.window.navigator, configurable: true });
  Object.defineProperty(globalThis, "localStorage", { value: dom.window.localStorage, configurable: true });
  globalThis.Event = dom.window.Event;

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

describe("Phase 16 · 全局交互反馈系统 (P0/P1) 与 Windows 二次开发适配 (P2)", () => {
  it("1. showToast 语义分型、持久 loading 态、句柄安全关闭与 action 按钮兼容", () => {
    const dom = createTestDom();
    withDom(dom, () => {
      const toast = document.getElementById("gb-toast");

      const hLoad = showToast("🔄 正在同步 NAS…", { type: "loading", sticky: true });
      assert.ok(toast.classList.contains("visible"));
      assert.ok(toast.classList.contains("gb-toast-loading"));
      assert.ok(toast.querySelector(".gb-spinner"), "loading toast 应带旋转 Spinner");
      assert.equal(toast.getAttribute("role"), "status");

      // 覆盖新 Toast 后，旧句柄 dismiss 不得误关新 Toast
      const hErr = showToast("❌ 网络超时");
      assert.ok(toast.classList.contains("gb-toast-error"));
      assert.equal(toast.getAttribute("role"), "alert");
      assert.equal(toast.getAttribute("aria-live"), "assertive");
      hLoad.dismiss();
      assert.ok(toast.classList.contains("visible"), "旧句柄不得关闭更新后的 Toast");

      hErr.dismiss();
      assert.ok(!toast.classList.contains("visible"));

      // action 按钮兼容既有契约
      let clicked = 0;
      showToast("✅ 已保存", {
        actionLabel: "撤销",
        onAction: () => {
          clicked += 1;
        },
      });
      assert.ok(toast.classList.contains("gb-toast-success"));
      const actBtn = toast.querySelector(".gb-toast-action");
      assert.ok(actBtn);
      actBtn.click();
      assert.equal(clicked, 1);
      assert.ok(!toast.classList.contains("visible"));

      dismissToast();
    });
  });

  it("2. withButtonBusy 防连点、旋转忙碌态、loadingToast 收起以及 DOM 卸载安全复原", async () => {
    const dom = createTestDom(`<button id="b1" type="button">保存</button><button id="b2" type="button">删掉我</button>`);
    await withDom(dom, async () => {
      const b1 = document.getElementById("b1");
      const toast = document.getElementById("gb-toast");
      let runs = 0;
      let release;
      const gate = new Promise((r) => {
        release = r;
      });

      const p1 = withButtonBusy(
        b1,
        "保存中…",
        async () => {
          runs += 1;
          await gate;
          showToast("✅ 保存成功");
          return "done";
        },
        { loadingToast: "正在提交配置…", showToast }
      );

      assert.equal(b1.disabled, true);
      assert.ok(b1.classList.contains("is-busy"));
      assert.equal(b1.getAttribute("aria-busy"), "true");
      assert.ok(b1.querySelector(".gb-spinner"));
      assert.match(b1.textContent, /保存中/);
      assert.ok(toast.classList.contains("gb-toast-loading"));

      // 重复点击应被忽略，不重入
      const p2 = withButtonBusy(b1, "保存中…", async () => {
        runs += 1;
      });
      assert.equal(await p2, undefined);
      assert.equal(runs, 1);

      release();
      assert.equal(await p1, "done");
      assert.equal(b1.disabled, false);
      assert.ok(!b1.classList.contains("is-busy"));
      assert.equal(b1.getAttribute("aria-busy"), null);
      assert.equal(b1.innerHTML, "保存");
      // fn 内部弹出的成功 Toast 不被 finally 的 loadingToast.dismiss() 冲掉
      assert.ok(toast.classList.contains("visible"));
      assert.ok(toast.classList.contains("gb-toast-success"));

      // 异常路径同样复原，且按钮在执行期间被移除时不抛错
      const b2 = document.getElementById("b2");
      await assert.rejects(
        () =>
          withButtonBusy(b2, "删除中…", async () => {
            b2.remove();
            throw new Error("boom");
          }),
        /boom/
      );
      dismissToast();
    });
  });

  it("3. 全局顶部进度条 #gb-top-progress 与 callTool 活动追踪联动", async () => {
    const dom = createTestDom();
    await withDom(dom, async () => {
      mountShell();
      const bar = document.getElementById("gb-top-progress");
      assert.ok(bar, "mountShell 应挂载 #gb-top-progress");
      assert.equal(bar.getAttribute("aria-hidden"), "true");

      // 在侧边栏挂上状态文本以验证联动
      document.getElementById("gb-sidebar-host").innerHTML =
        `<div id="gb-sb-status"><span id="gb-sb-activity-txt" data-idle-label="插件就绪">插件就绪</span></div>`;

      let finishRpc;
      const mockApp = {
        callServerTool: async () =>
          await new Promise((resolve) => {
            finishRpc = () => resolve({ structuredContent: { ok: true } });
          }),
      };

      const rpcPromise = callTool(mockApp, "app_nas_backup", { action: "sync_now" }, { actionLabel: "同步 NAS" });
      assert.equal(getGlobalActivityState().count, 1);
      await new Promise((r) => setTimeout(r, 175));
      assert.ok(bar.classList.contains("active"), "慢请求超过 140ms 应亮起顶部进度条");
      assert.equal(document.getElementById("gb-sb-activity-txt").textContent, "同步 NAS…");
      assert.ok(document.getElementById("gb-sb-status").classList.contains("is-busy"));

      finishRpc();
      const res = await rpcPromise;
      assert.equal(res.ok, true);
      assert.equal(getGlobalActivityState().count, 0);
      assert.ok(!bar.classList.contains("active"));
      assert.equal(document.getElementById("gb-sb-activity-txt").textContent, "插件就绪");

      // silent 默认不追踪全局活动
      const silentApp = {
        callServerTool: async () => ({ structuredContent: { ok: true } }),
      };
      const idBefore = getGlobalActivityState().count;
      await callTool(silentApp, "app_bootstrap", {}, { silent: true });
      assert.equal(getGlobalActivityState().count, idBefore);

      // 手动 begin/end 对称释放
      const actId = beginGlobalActivity("手工测试");
      assert.equal(getGlobalActivityState().count, 1);
      endGlobalActivity(actId);
      assert.equal(getGlobalActivityState().count, 0);
    });
  });

  it("4. 侧边栏实时运行状态条 #gb-sb-status 与主控/备援/工作机角色精准区分", () => {
    const dom = createTestDom();
    withDom(dom, () => {
      const state = createInitialState();
      state.health = { overall: "ok" };
      state.clusterSummary = {
        bidirectionalActive: true,
        onlineDevices: 2,
        holdingFeishuHost: false,
        feishuRole: "standby",
      };
      const htmlStandby = renderSidebarHtml(state);
      assert.match(htmlStandby, /id="gb-sb-status"/);
      assert.match(htmlStandby, /🛡️ 备援/);
      assert.doesNotMatch(htmlStandby, /⏳ 待接管/);

      state.clusterSummary.feishuRole = "worker";
      assert.match(renderSidebarHtml(state), /⚙️ 工作机/);

      state.clusterSummary.holdingFeishuHost = true;
      assert.match(renderSidebarHtml(state), /👑 主控/);

      state.activeJobs = { "bot-1": { jobId: "j1" } };
      assert.match(renderSidebarHtml(state), /1 个对话生成中/);
    });
  });

  it("5. 聊天即时发送占位气泡、流式计时器/模型徽章与 sendText 发送忙碌态", async () => {
    const dom = createTestDom();
    await withDom(dom, async () => {
      const state = createInitialState();
      state.view = "chat";
      state.activeThreadId = "bot-1";
      state.bots = [{ id: "bot-1", name: "小助", avatarId: "topic", color: "#E87D3E" }];
      state.messages = [];

      document.getElementById("gb-main-host").innerHTML = `
        <div id="gb-messages"><div id="gb-messages-inner"></div></div>
        <div id="gb-input-host"></div>
      `;

      // 1) 发送中占位气泡
      state.chatSending = true;
      state.chatSendingThreadId = "bot-1";
      renderMessagesDOM({ state, app: {}, openConfirmDialog: () => {} });
      assert.ok(document.querySelector('[data-sending-bubble="1"]'), "提交期间应立刻展示占位气泡");

      // 2) 流式生成气泡含模型徽章 + Spinner + 计时器
      state.chatSending = false;
      state.activeJob = {
        jobId: "job-99",
        botName: "小助",
        modelId: "gemini-2.5-pro",
        phaseLabel: "正在推理…",
        startedAt: Date.now() - 4000,
        streamText: "你好，世界",
      };
      renderMessagesDOM({ state, app: {}, openConfirmDialog: () => {} });
      const streamBubble = document.querySelector('[data-streaming-bubble="1"]');
      assert.ok(streamBubble);
      assert.equal(streamBubble.querySelector('[data-stream-model="1"]')?.textContent, "gemini-2.5-pro");
      assert.match(streamBubble.querySelector('[data-stream-elapsed="1"]')?.textContent || "", /已等待 \d+s/);
      assert.ok(streamBubble.querySelector(".gb-spinner"));

      // 清空 activeJob 停止 ticker
      state.activeJob = null;
      renderMessagesDOM({ state, app: {}, openConfirmDialog: () => {} });

      // 3) sendText 期间按钮切换为发送中并恢复
      let releaseSend;
      const app = {
        callServerTool: async () =>
          await new Promise((resolve) => {
            releaseSend = () => resolve({ structuredContent: { ok: true, jobId: "j-next" } });
          }),
      };
      const ctx = {
        app,
        state,
        renderMessagesDOM: () => renderMessagesDOM({ state, app, openConfirmDialog: () => {} }),
        renderSidebarDOM: () => {},
        renderPollBannerDOM: () => {},
        refreshDrawerIndex: async () => {},
        pollNow: () => {},
        schedulePoll: () => {},
      };
      renderInputDOM(ctx);
      const ta = document.getElementById("gb-chat-input");
      const sendBtn = document.getElementById("btn-send");
      ta.value = "测试即时反馈";

      const pSend = sendText(ctx);
      assert.equal(state.chatSending, true);
      assert.equal(sendBtn.disabled, true);
      assert.ok(sendBtn.classList.contains("is-busy"));
      assert.match(sendBtn.textContent, /发送中/);

      releaseSend();
      await pSend;
      assert.equal(state.chatSending, false);
      assert.equal(sendBtn.disabled, false);
      assert.ok(!sendBtn.classList.contains("is-busy"));
    });
  });

  it("6. 二次加载态 (Calendar/Atlas/Canvas/Modal)、Drawer 显式操作按钮与 DIY 未保存指示/乐观主题切换", async () => {
    const dom = createTestDom();
    await withDom(dom, async () => {
      const state = createInitialState();

      // A) Calendar 二次刷新顶部细进度条 + AI 复盘趋势立即高亮
      state.calData = { yearMonth: "2026-12", days: {}, counts: {}, diaryMetaByDate: {}, aiWorkByDate: {} };
      state.calSubView = "ai_work";
      state.aiWorkLoading = true;
      state.aiWorkActiveDate = "2026-12-10";
      state.aiWorkStatus = { date: "2026-12-10", metrics: { sessionCount: 2 }, devices: [] };
      state.aiWorkTrendDays = 7;
      state.aiWorkTrend = { days: 7, series: [{ date: "2026-12-10", toolCalls: 5, errors: 0 }] };
      const calHtml = renderCalendarView(state);
      assert.match(calHtml, /gb-inline-loading-bar/, "AI 复盘二次加载应展示顶部细进度条");

      state.aiWorkLoading = false;
      const calHost = document.getElementById("gb-stage-scroll");
      calHost.innerHTML = renderCalendarView(state);
      let trendReRendered = 0;
      const slowApp = { callServerTool: async () => ({ structuredContent: { ok: true } }) };
      bindCalendarView({
        app: slowApp,
        state,
        renderMain: () => {
          trendReRendered += 1;
        },
        selectThread: async () => {},
        renderSidebarDOM: () => {},
        openModal: () => {},
      });
      const btn30 = calHost.querySelector('[data-aiw-trend-days="30"]');
      assert.ok(btn30, "应存在 30 天趋势切换按钮");
      btn30.click();
      assert.equal(state.aiWorkTrendDays, 30);
      assert.ok(trendReRendered >= 1, "点击 30 天趋势按钮应立即重绘高亮");
      await new Promise((r) => setTimeout(r, 10));

      // B) Atlas atlasFetching 与 atlasLoading 解耦 + 顶部刷新条
      state.atlas = {
        profile: { summary: "测试画像", traits: [], principles: [], patterns: [], tendencies: {} },
        proposals: [{ id: "p1", field: "traits", op: "add", value: "注重反馈", reason: "测试" }],
        snapshots: [],
        decisions: { stats: { total: 0, reviewed: 0, open: 0, hitRate: null, brierScore: null }, items: [] },
      };
      state.atlasFetching = true;
      state.atlasLoading = false;
      const atlasHtml = renderAtlasView(state);
      assert.match(atlasHtml, /gb-inline-loading-bar/);
      assert.equal(state.atlasLoading, false);

      // 验证 loadAtlasData 使用 atlasFetching 而非覆盖 atlasLoading
      let fetchedDuringRpc = null;
      await loadAtlasData({
        app: {
          callServerTool: async () => {
            fetchedDuringRpc = state.atlasFetching;
            return { structuredContent: { ok: true, ...state.atlas } };
          },
        },
        state,
        renderMain: () => {},
      });
      assert.equal(fetchedDuringRpc, true);
      assert.equal(state.atlasFetching, false);

      // 验证 Atlas 采纳提案带 Toast 反馈
      const atlasHost = document.getElementById("gb-stage-scroll");
      atlasHost.innerHTML = renderAtlasView(state);
      bindAtlasView({
        app: {
          callServerTool: async () => ({
            structuredContent: { ok: true, ...state.atlas },
          }),
        },
        state,
        renderMain: () => {},
        selectThread: async () => {},
      });
      const propAcc = atlasHost.querySelector('[data-prop-acc="p1"]');
      if (propAcc) {
        propAcc.click();
        await new Promise((r) => setTimeout(r, 15));
        assert.match(document.getElementById("gb-toast").textContent, /已采纳提案/);
      }

      // C) Canvas 二次切换文档顶部细进度条
      state.activeCanvasDoc = { relPath: "topics/a.md", title: "文档A", body: "内容" };
      state.canvasLoading = true;
      assert.match(renderCanvasPane(state), /gb-inline-loading-bar/);

      // D) Modal: Health 刷新防连点 + Tier Card 切天数非破坏性加载条
      state.modal = { kind: "health", loading: true, data: { overall: "ok", checks: [] } };
      const healthHtml = renderModal(state);
      assert.match(healthHtml, /id="m-hl-refresh"[^>]*disabled/);
      assert.match(healthHtml, /gb-spinner/);

      state.modal = {
        kind: "tier_card",
        days: 30,
        loading: true,
        card: {
          title: "测试战绩",
          periodLabel: "近 30 天",
          grade: "S",
          metrics: [],
          highlights: [],
        },
      };
      const tierHtml = renderModal(state);
      assert.match(tierHtml, /gb-inline-loading-bar/);
      assert.match(tierHtml, /gb-is-dimmed/);

      // E) Drawer 显式搜索/添加按钮与搜索加载态
      state.drawerOpen = true;
      state.drawerTab = "records";
      state.drawerQuery = "交互反馈";
      state.drawerSearching = true;
      const drawerSearchHtml = renderDrawerInner(state, { id: "bot-1", name: "小助", drawerKind: "topic" });
      assert.match(drawerSearchHtml, /id="btn-d-search-go"[^>]*disabled/);
      assert.match(drawerSearchHtml, /正在检索「交互反馈」/);

      state.drawerSearching = false;
      state.drawerTab = "board";
      state.drawerIndex = { topicCards: [], diaries: [] };
      const drawerTopicHtml = renderDrawerInner(state, { id: "bot-1", name: "小助", drawerKind: "topic" });
      assert.match(drawerTopicHtml, /id="btn-new-topic-add"/);

      state.drawerTab = "memories";
      const memBot = { id: "bot-1", name: "小助", memories: ["记忆1"], pendingMemories: [] };
      const drawerMemHtml = renderDrawerInner(state, memBot);
      assert.match(drawerMemHtml, /id="btn-new-mem-add"/);
      const drawerHost = document.getElementById("gb-drawer-host");
      drawerHost.innerHTML = `<div class="gb-drawer">${drawerMemHtml}</div>`;
      let savedMemories = null;
      bindDrawerDOM({
        app: {
          callServerTool: async ({ arguments: args }) => {
            savedMemories = args?.data?.memories;
            return { structuredContent: { ok: true } };
          },
        },
        state,
        activeBot: memBot,
        renderDrawerDOM: () => {},
        refreshBootstrap: async () => {},
      });
      drawerHost.querySelector("#gb-new-mem-in").value = "点击按钮新增的记忆";
      drawerHost.querySelector("#btn-new-mem-add").click();
      await new Promise((r) => setTimeout(r, 15));
      assert.ok(Array.isArray(savedMemories) && savedMemories.length === 2);

      // F) DIY 未保存指示 + 乐观切换皮肤 + Windows 路径分隔符
      state.diyTab = "appearance";
      state.studio.theme = "graphite";
      const diyHost = document.getElementById("gb-stage-scroll");
      diyHost.innerHTML = renderDiyView(state);
      let themeCalls = 0;
      bindDiyView({
        app: {
          callServerTool: async () => {
            themeCalls += 1;
            return { structuredContent: { ok: true } };
          },
        },
        state,
        renderMain: () => {
          diyHost.innerHTML = renderDiyView(state);
        },
        renderAll: () => {
          diyHost.innerHTML = renderDiyView(state);
        },
        renderSidebarDOM: () => {},
        refreshBootstrap: async () => {},
        openModal: () => {},
      });
      diyHost.querySelector('[data-set-skin="paper"]').click();
      assert.equal(state.studio.theme, "paper", "切换主题应即时乐观生效");
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(themeCalls, 1);
      assert.match(document.getElementById("gb-toast").textContent, /暖纸白/);

      // DIY 表单脏态指示
      state.diyTab = "profile";
      state.diyDirty.profile = false;
      diyHost.innerHTML = renderDiyView(state);
      bindDiyView({
        app: { callServerTool: async () => ({ structuredContent: { ok: true } }) },
        state,
        renderMain: () => {},
        renderSidebarDOM: () => {},
        refreshBootstrap: async () => {},
        openModal: () => {},
      });
      const nickIn = diyHost.querySelector("#prof-nick");
      assert.ok(nickIn);
      nickIn.value = "Robin-Win";
      nickIn.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      assert.equal(state.diyDirty.profile, true);
      assert.equal(diyHost.querySelector("#diy-dirty-profile")?.style.display, "inline-flex");

      // Windows 挂载盘点击路径使用反斜杠
      state.diyTab = "nas";
      state.studio.nasBackup = { mode: "mount", mountPath: "" };
      state.nasEnv = { platform: "win32", hasUgreenApp: true, mountedVolumes: ["Z:\\"] };
      const nasHtml = renderDiyView(state);
      assert.match(nasHtml, /已安装绿联云/);
      assert.match(nasHtml, /data-pick-vol="Z:\\GeminiBot"/);

      dismissToast();
    });
  });

  it("7. Windows NAS 环境探测 (parseWindowsNetUseDrives / getNasEnvironmentInfo)、styles.css 与 .gitattributes", async () => {
    // 中英文 net use 输出解析 + 跳过断开盘符
    const sampleEn = [
      "Status       Local     Remote                    Network",
      "-------------------------------------------------------------------------------",
      "OK           Z:        \\\\192.168.1.6\\personal_folder Microsoft Windows Network",
      "Disconnected Y:        \\\\192.168.1.6\\old_share       Microsoft Windows Network",
      "Unavailable  X:        \\\\192.168.1.6\\offline         Microsoft Windows Network",
      "             W:        \\\\192.168.1.6\\public          Microsoft Windows Network",
    ].join("\r\n");
    assert.deepEqual(parseWindowsNetUseDrives(sampleEn), ["W:\\", "Z:\\"]);

    const sampleZh = [
      "状态         本地      远程                      网络",
      "-------------------------------------------------------------------------------",
      "确定         Z:        \\\\192.168.1.6\\personal_folder Microsoft Windows Network",
      "已断开       Y:        \\\\192.168.1.6\\share           Microsoft Windows Network",
      "不可用       X:        \\\\192.168.1.6\\backup          Microsoft Windows Network",
    ].join("\r\n");
    assert.deepEqual(parseWindowsNetUseDrives(sampleZh), ["Z:\\"]);

    // 真实环境调用不抛错且类型完备
    const envInfo = getNasEnvironmentInfo();
    assert.equal(typeof envInfo.hasUgreenApp, "boolean");
    assert.ok(Array.isArray(envInfo.mountedVolumes));

    // CSS 动效与无障碍降级覆盖
    const css = await fs.readFile(path.join(ROOT_DIR, "src", "styles.css"), "utf8");
    for (const cls of [
      ".gb-spinner",
      ".gb-top-progress",
      ".gb-inline-loading-bar",
      ".gb-sb-status",
      ".gb-dirty-pill",
      ".gb-mic-recording",
      ".gb-toast-loading",
      "@keyframes gbSpin",
      "@keyframes gbProgressSlide",
      "prefers-reduced-motion",
    ]) {
      assert.ok(css.includes(cls), `styles.css 应包含 ${cls}`);
    }

    // .gitattributes 包含 css 与 yml 的 LF 规则
    const gitattrs = await fs.readFile(path.join(ROOT_DIR, ".gitattributes"), "utf8");
    assert.match(gitattrs, /\*\.css text eol=lf/);
    assert.match(gitattrs, /\*\.yml text eol=lf/);
  });

  it("8. 飞书角色切换 (set_feishu_role) 与外部 patch 后，persistStore 不得将 standby 覆写回 primary", async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gb-p16-role-"));
    const wsDir = path.join(tmpRoot, "ws");
    const devFile = path.join(tmpRoot, "device.json");
    const localFile = path.join(tmpRoot, "local-device.json");
    await fs.mkdir(wsDir, { recursive: true });

    const prevDev = process.env.GEMINIBOT_DEVICE_FILE;
    const prevLocal = process.env.GEMINIBOT_LOCAL_DEVICE_FILE;
    process.env.GEMINIBOT_DEVICE_FILE = devFile;
    process.env.GEMINIBOT_LOCAL_DEVICE_FILE = localFile;

    try {
      const storeMgr = createStoreManager({
        getWorkspaceDirFn: () => wsDir,
        loadLocalDeviceStateFn: (dir) => loadLocalDeviceState(dir, { filePath: localFile }),
        saveLocalDeviceStateFn: async (dir, data) => {
          const { saveLocalDeviceState } = await import("../src/lib/local-device-store.mjs");
          return saveLocalDeviceState(dir, data, { filePath: localFile });
        },
        loadSecretsFn: async () => ({}),
        saveSecretsFn: async () => {},
      });
      await storeMgr.loadStore();
      const store = storeMgr.getStore();
      assert.equal(store.studio.feishu.localRole, "primary");

      const rt = createClusterRuntime({
        getWorkspaceDirFn: () => wsDir,
        getStore: () => storeMgr.getStore(),
        getSecrets: () => ({}),
        persistStoreFn: () => storeMgr.persistStore(),
      });

      // 1) 通过 clusterRuntime 切换本机飞书角色为 standby，再触发 persistStore()
      const roleRes = await rt.setDeviceFeishuRole({ feishuRole: "standby" });
      assert.equal(roleRes.ok, true);
      assert.equal(storeMgr.getStore().studio.feishu.localRole, "standby");

      storeMgr.getStore().studio.theme = "paper";
      await storeMgr.persistStore();

      const afterPersist1 = await loadLocalDeviceState(wsDir, { filePath: localFile });
      assert.equal(afterPersist1.feishuLocal.role, "standby", "persistStore 不得将刚切换的 standby 覆写回 primary");

      // 2) 模拟外部进程直接 patch local-device.json 为 worker，再触发 persistStore() 也不得回退
      await patchLocalDeviceState(wsDir, { feishuLocal: { role: "worker" } }, { filePath: localFile });
      storeMgr.getStore().studio.theme = "graphite";
      await storeMgr.persistStore();

      const afterPersist2 = await loadLocalDeviceState(wsDir, { filePath: localFile });
      assert.equal(afterPersist2.feishuLocal.role, "worker", "persistStore 应尊重外部已写入的 role 变更");
      assert.equal(storeMgr.getStore().studio.feishu.localRole, "worker");
    } finally {
      if (prevDev === undefined) delete process.env.GEMINIBOT_DEVICE_FILE;
      else process.env.GEMINIBOT_DEVICE_FILE = prevDev;
      if (prevLocal === undefined) delete process.env.GEMINIBOT_LOCAL_DEVICE_FILE;
      else process.env.GEMINIBOT_LOCAL_DEVICE_FILE = prevLocal;
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
    }
  });
});
