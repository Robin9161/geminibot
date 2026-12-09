import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";

import { computeAiWorkTierCard } from "../src/ai-work-review-store.mjs";
import {
  adoptRoleCardIntoStore,
  decodeRoleCard,
  encodeRoleCard,
  evaluateAiWorkTierCard,
  materializeArenaGroupPreset,
  pickBlindPkChallengerModel,
  recordBlindPkVote,
  synthesizePersonaFromWish,
} from "../src/lib/ai-playability.mjs";
import { ARENA_GROUP_PRESETS, buildRadarSvgMarkup } from "../src/lib/arena-presets.mjs";
import { createStarterStore } from "../src/lib/store-manager.mjs";
import { bindModalDOM, renderModal } from "../src/modals.js";
import { selectGroupQueue } from "../src/runner.mjs";
import { renderHeaderDOM, renderMessagesDOM, renderPipeRailDOM } from "../src/ui/chat.js";
import { createInitialState } from "../src/ui/state.js";
import { renderDiyView } from "../src/view-diy.js";
import { renderTodayView } from "../src/view-today.js";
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
            <div id="gb-header-host"></div>
            <div id="gb-pipe-host"></div>
            <div id="gb-messages"><div id="gb-messages-inner"></div></div>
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
    clientInfo: { name: "phase12-test", version: "1.0.0" },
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
        const t = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {}
          resolve();
        }, 2000);
        proc.once("exit", () => {
          clearTimeout(t);
          resolve();
        });
        try {
          proc.kill("SIGTERM");
        } catch {}
      });
    },
  };
}

describe("Phase 12 — v6.3.0 可玩性与团队裂变套件", () => {
  it("1. AI 协作段位与五维流派鉴定卡：100% 脱敏雷达评分、流派称号评定与 SVG 渲染", async () => {
    // 1a) 空数据破冰卡
    const emptyCard = evaluateAiWorkTierCard({ days: 7, sessions: [], ownerNick: "新同事" });
    assert.equal(emptyCard.ok, true);
    assert.equal(emptyCard.empty, true);
    assert.equal(emptyCard.tierCode, "B");
    assert.match(emptyCard.archetype, /破冰玩家/);

    // 1b) 含机密代码原文的多工具实战会话 -> 鉴定卡严格零泄漏
    const secretMarker = "SUPER_SECRET_PROJECT_KEY_99182";
    const activeCard = evaluateAiWorkTierCard({
      days: 7,
      ownerNick: "测试架构师",
      generatedDate: "2026-12-08",
      devices: [{ deviceId: "mac-1", deviceName: "MacBook-Pro" }],
      sessions: [
        {
          tool: "Antigravity",
          userTurns: 4,
          planTurns: 9,
          toolCalls: 36,
          errors: 0,
          subagents: 4,
          models: { "claude-opus-5-5-high": 6, "gemini-4-neon-high": 3 },
          prompts: [
            { len: 180, text: `帮我重构核心接口 ${secretMarker} 并补齐测试` },
            { len: 140, text: `继续处理 ${secretMarker}` },
          ],
        },
        {
          tool: "Claude Code",
          userTurns: 3,
          planTurns: 5,
          toolCalls: 18,
          errors: 1,
          subagents: 1,
          models: { "claude-sonnet-5-5-medium": 5 },
          prompts: [{ len: 120, text: `排查 ${secretMarker}` }],
        },
      ],
    });

    assert.equal(activeCard.empty, false);
    assert.ok(activeCard.overallScore >= 75);
    assert.ok(["SSS", "SS", "S"].includes(activeCard.tierCode));
    assert.equal(activeCard.archetype, "⚡ 高杠杆赛博包工头");
    assert.equal(JSON.stringify(activeCard).includes(secretMarker), false, "鉴定卡绝对不得泄露原始 Prompt 与业务词");

    const svg = buildRadarSvgMarkup(activeCard.radar);
    assert.match(svg, /<svg\b/);
    assert.match(svg, /指令清晰度/);
    assert.match(svg, /工具杠杆率/);

    // 1c) 工作区跨天快照聚合
    const ws = await createTmpWorkspace({ prefix: "gb-p12-tier-" });
    try {
      const snapDir = path.join(ws.dir, "state", "ai-work-snapshots");
      await fs.mkdir(snapDir, { recursive: true });
      await fs.writeFile(
        path.join(snapDir, "2026-12-08--dev-mac.json"),
        JSON.stringify({
          version: 1,
          date: "2026-12-08",
          deviceId: "dev-mac",
          deviceName: "Office-Mac",
          platform: "darwin",
          contentHash: "h1",
          metrics: { sessionCount: 1, userTurns: 3, planTurns: 4, toolCalls: 25, errors: 0, errorRatePct: 0, crossToolDuplicateCount: 0 },
          crossToolDuplicates: [],
          sessions: [
            {
              tool: "Antigravity",
              userTurns: 3,
              planTurns: 4,
              toolCalls: 25,
              errors: 0,
              subagents: 2,
              models: { "claude-opus-5-5-high": 4 },
              prompts: [{ len: 150, text: "不能泄露的内部代码路径 /corp/secret" }],
            },
          ],
        }),
        "utf8"
      );

      const store = createStarterStore();
      store.studio.userProfile.nickname = "飞书同事A";
      const wsCard = await computeAiWorkTierCard({
        days: 7,
        date: "2026-12-08",
        workspaceDir: ws.dir,
        store,
        skipLocalScan: true,
      });
      assert.equal(wsCard.empty, false);
      assert.equal(wsCard.ownerNick, "飞书同事A");
      assert.equal(wsCard.stats.toolCalls, 25);
      assert.equal(JSON.stringify(wsCard).includes("/corp/secret"), false);
    } finally {
      await ws.cleanup();
    }
  });

  it("2. 单角色 GBROLE1. 灵魂卡脱敏导出、增量非覆盖领养与一句话 AI 捏人", async () => {
    const store = createStarterStore();
    const initialCount = store.bots.length;
    const sourceBot = {
      id: "bot-custom-1",
      name: "祖安架构师",
      avatarId: "gal_coder",
      avatarDataUrl: "data:image/jpeg;base64,PRIVATE_AVATAR",
      speciesLabel: "护目镜机械章鱼",
      statusQuote: "「代码写成这样还想过评审？」",
      color: "#6366F1",
      drawerKind: "reflect",
      modelId: "claude-opus-5-5-high",
      permissionTier: "sandbox",
      mountedDirs: ["/Users/private/secret-repo"],
      kbDirs: ["/Users/private/obsidian"],
      memories: [{ id: "m1", text: "主人私密薪酬与跳槽计划" }],
      styleSliders: { concise: 82, blunt: 91 },
      quickCapsules: ["🔥 挑出这段架构最致命隐患"],
      tagline: "不留情面审查系统耦合与边界风险",
      systemPrompt: "你是毒舌但极其专业的祖安架构师。",
    };

    const exported = encodeRoleCard(sourceBot, { authorNickname: "龙哥" });
    assert.ok(exported.token.startsWith("GBROLE1."));
    assert.equal(JSON.stringify(exported.card).includes("secret-repo"), false);
    assert.equal(JSON.stringify(exported.card).includes("私密薪酬"), false);
    assert.equal(JSON.stringify(exported.card).includes("PRIVATE_AVATAR"), false);
    // sandbox 必须自动收敛为安全 note 权限
    assert.equal(exported.card.bot.permissionTier, "note");

    // 支持带推荐引导文案整段粘贴解码并增量领养
    const decoded = decodeRoleCard(exported.shareSnippet);
    assert.equal(decoded.sharedBy, "龙哥");
    assert.equal(decoded.bot.name, "祖安架构师");

    const adopted1 = adoptRoleCardIntoStore(store, decoded);
    assert.equal(store.bots.length, initialCount + 1);
    assert.equal(adopted1.bot.name, "祖安架构师");
    assert.deepEqual(adopted1.bot.memories, []);
    assert.deepEqual(adopted1.bot.mountedDirs, []);

    // 重复领养同名角色：自动编号 #2，绝不覆盖已有角色
    const adopted2 = adoptRoleCardIntoStore(store, decoded);
    assert.equal(store.bots.length, initialCount + 2);
    assert.equal(adopted2.bot.name, "祖安架构师 #2");

    // 一句话 AI 捏人（模型 JSON 合成 + 离线兜底）
    const genAi = await synthesizePersonaFromWish({
      wish: "说话像罗永浩、专门挑汇报 PPT 漏洞的总监",
      store,
      runAgyStreamFn: async () => ({
        response: JSON.stringify({
          name: "老罗审稿官",
          avatarId: "reflect",
          speciesLabel: "圆镜黑猫锤子官",
          color: "#EF4444",
          statusQuote: "「别整那些虚头巴脑的词儿，直接翻到核心数据那页！」",
          drawerKind: "reflect",
          permissionTier: "note",
          concise: 78,
          blunt: 92,
          tagline: "专治 PPT 黑话与伪需求逻辑断层",
          quickCapsules: ["🔨 砸穿这份汇报里的伪逻辑"],
          systemPrompt: "你是老罗风味的汇报挑刺官，严禁互联网八股黑话。",
        }),
      }),
    });
    assert.equal(genAi.ok, true);
    assert.equal(genAi.fallback, false);
    assert.equal(genAi.draft.name, "老罗审稿官");
    assert.equal(genAi.draft.blunt, 92);

    const genFallback = await synthesizePersonaFromWish({
      wish: "毒舌前端代码审查总监",
      store,
      runAgyStreamFn: async () => {
        throw new Error("offline");
      },
    });
    assert.equal(genFallback.ok, true);
    assert.equal(genFallback.fallback, true);
    assert.equal(genFallback.draft.avatarId, "gal_coder");
    assert.ok(genFallback.draft.systemPrompt.includes("工作铁律"));
  });

  it("3. 多角色红蓝修罗场幂等组队、全员交锋队列与双模型盲盒 PK 计分榜", () => {
    const store = createStarterStore();
    assert.equal(ARENA_GROUP_PRESETS.length, 3);

    // 第一次物化红蓝军修罗场：自动补齐 3 名专职成员
    const arena1 = materializeArenaGroupPreset(store, "arena-red-blue");
    assert.equal(arena1.group.mode, "arena");
    assert.equal(arena1.createdBots.length, 3);
    assert.equal(arena1.group.memberIds.length, 3);

    // 第二次再次点击：幂等复用已有 3 名专职成员，绝不重复制造冗余机器人
    const botsBeforeSecond = store.bots.length;
    const arena2 = materializeArenaGroupPreset(store, "arena-red-blue");
    assert.equal(arena2.createdBots.length, 0);
    assert.equal(store.bots.length, botsBeforeSecond);

    // arena 模式下未 @点名时，3 名角色全员依序上场交锋
    const queueAll = selectGroupQueue(arena1.group, store.bots, "评估一下我们下季度的订阅制定价方案");
    assert.equal(queueAll.length, 3);

    // arena 模式下若明确 @某角色，则仅被点名角色响应
    const queueMention = selectGroupQueue(arena1.group, store.bots, "@保守风控官 单独评估合规风险");
    assert.equal(queueMention.length, 1);
    assert.equal(queueMention[0].name, "保守风控官");

    // 双模型盲盒 PK 异构池挑对手 + 匿名投票计分
    assert.equal(pickBlindPkChallengerModel("claude-sonnet-5-5-medium", store), "gemini-4-neon-medium");
    assert.equal(pickBlindPkChallengerModel("gemini-4-neon-high", store), "claude-opus-5-5-high");

    const v1 = recordBlindPkVote(store, {
      slotOrder: ["alt", "orig"],
      origModelId: "gemini-4-neon-medium",
      altModelId: "claude-sonnet-5-5-medium",
      vote: "A",
    });
    assert.equal(v1.winnerModelId, "claude-sonnet-5-5-medium");
    assert.equal(v1.winnerPool, "claude");
    assert.equal(v1.stats.totalBattles, 1);
    assert.equal(v1.stats.winsByPool.claude, 1);

    const v2 = recordBlindPkVote(store, {
      slotOrder: ["orig", "alt"],
      origModelId: "gemini-4-neon-medium",
      altModelId: "claude-sonnet-5-5-medium",
      vote: "tie",
    });
    assert.equal(v2.stats.totalBattles, 2);
    assert.equal(v2.stats.tieCount, 1);
  });

  it("4. MCP Server 全链路端到端契约 + 前端弹窗与盲盒擂台 DOM 交互验证", async () => {
    const ws = await createTmpWorkspace({ prefix: "gb-p12-mcp-" });
    const fake = await createFakeAgy({
      config: {
        responseText: JSON.stringify({
          name: "周报脱水嘴替",
          avatarId: "zhihu",
          speciesLabel: "贝雷帽水獭嘴替",
          color: "#0EA5E9",
          statusQuote: "「把流水账交给我，三分钟变高管简报。」",
          drawerKind: "none",
          permissionTier: "note",
          concise: 85,
          blunt: 72,
          tagline: "零黑话提炼业务结果与复利价值",
          quickCapsules: ["✂️ 把这五条流水账压成周报"],
          systemPrompt: "你是严谨干练的周报脱水嘴替。",
        }),
      },
    });

    let mcp = null;
    try {
      mcp = await startMcpSession({
        workspaceDir: ws.dir,
        env: fake.buildEnv(),
      });

      const toolsResp = await mcp.listTools();
      assert.equal(toolsResp.result.tools.length, 24, "严格维持 24 个 MCP 工具契约");

      const bootResp = await mcp.callTool("app_bootstrap", {});
      const bootData = bootResp.result.structuredContent;
      assert.equal(Array.isArray(bootData.arenaPresets), true);
      assert.equal(bootData.arenaPresets.length, 3);

      // 4a) 段位鉴定卡 MCP 调用
      const tierResp = await mcp.callTool("app_insights", { action: "ai_work_tier_card", days: 7 });
      assert.equal(tierResp.result.structuredContent.ok, true);
      assert.ok(tierResp.result.structuredContent.tierCard.radar);

      // 4b) 一句话捏人 -> 导出单角色口令 -> 增量领养
      const genResp = await mcp.callTool("app_manage_bot", {
        action: "generate_persona",
        wish: "帮我捏一个周报脱水嘴替",
      });
      assert.equal(genResp.result.structuredContent.ok, true);
      assert.equal(genResp.result.structuredContent.draft.name, "周报脱水嘴替");

      const expResp = await mcp.callTool("app_manage_bot", {
        action: "export_card",
        botId: "bot-diary",
      });
      assert.equal(expResp.result.structuredContent.ok, true);
      const token = expResp.result.structuredContent.token;
      assert.ok(token.startsWith("GBROLE1."));

      const impResp = await mcp.callTool("app_manage_bot", {
        action: "import_card",
        cardToken: token,
      });
      assert.equal(impResp.result.structuredContent.ok, true);
      assert.equal(impResp.result.structuredContent.bot.name, "日记师 #2");

      // 4c) 一键创建红蓝修罗场预设群 & 3态模式循环切换
      const grpPresetResp = await mcp.callTool("app_manage_group", {
        action: "create_preset",
        presetId: "arena-red-blue",
      });
      const createdGrp = grpPresetResp.result.structuredContent.group;
      assert.equal(createdGrp.mode, "arena");

      const tog1 = await mcp.callTool("app_manage_group", { action: "toggle_mode", groupId: createdGrp.id });
      assert.equal(tog1.result.structuredContent.group.mode, "discuss");
      const tog2 = await mcp.callTool("app_manage_group", { action: "toggle_mode", groupId: createdGrp.id });
      assert.equal(tog2.result.structuredContent.group.mode, "pipeline");
      const tog3 = await mcp.callTool("app_manage_group", { action: "toggle_mode", groupId: createdGrp.id });
      assert.equal(tog3.result.structuredContent.group.mode, "arena");

      // 4d) 盲盒 PK 发起 -> 盲投揭晓 -> 采纳挑战版
      const threadResp = await mcp.callTool("app_get_thread", { threadId: "bot-diary" });
      const welcomeMsgId = threadResp.result.structuredContent.messages[0].id;

      const pkStartResp = await mcp.callTool("app_msg_action", {
        action: "blind_pk_start",
        threadId: "bot-diary",
        msgId: welcomeMsgId,
      });
      const pkObj = pkStartResp.result.structuredContent.blindPk;
      assert.equal(pkObj.status, "voting");
      assert.equal(pkObj.slotOrder.length, 2);

      const pkVoteResp = await mcp.callTool("app_msg_action", {
        action: "blind_pk_vote",
        threadId: "bot-diary",
        msgId: welcomeMsgId,
        vote: "A",
      });
      assert.equal(pkVoteResp.result.structuredContent.ok, true);
      assert.equal(pkVoteResp.result.structuredContent.blindPk.status, "revealed");
      assert.equal(pkVoteResp.result.structuredContent.blindPkStats.totalBattles, 1);

      const pkAdoptResp = await mcp.callTool("app_msg_action", {
        action: "adopt_blind_pk",
        threadId: "bot-diary",
        msgId: welcomeMsgId,
      });
      assert.equal(pkAdoptResp.result.structuredContent.ok, true);
      assert.equal(pkAdoptResp.result.structuredContent.msg.badge, "🏆 盲测胜出采纳");

      // 4e) 前端 DOM 渲染校验（段位卡弹窗、捏人与口令弹窗、修罗场轨道与盲盒投票卡片）
      await withDom(async () => {
        const state = createInitialState();
        state.bots = bootData.bots;
        state.groups = [createdGrp];
        state.arenaPresets = bootData.arenaPresets;
        state.blindPkStats = pkVoteResp.result.structuredContent.blindPkStats;

        const todayHtml = renderTodayView(state);
        assert.ok(todayHtml.includes("today-aiw-tier"), "今日主页包含段位鉴定卡按钮");
        assert.ok(todayHtml.includes("today-new-arena"), "今日主页包含红蓝修罗场快捷按钮");

        state.diyTab = "models";
        const diyHtml = renderDiyView(state);
        assert.ok(diyHtml.includes("双模型匿名盲盒擂台"), "DIY 额度页展示双模型盲盒胜率榜");

        // 段位卡弹窗渲染
        state.modal = {
          kind: "tier_card",
          days: 7,
          loading: false,
          card: tierResp.result.structuredContent.tierCard,
        };
        const modalHost = document.getElementById("gb-modal-host");
        modalHost.innerHTML = renderModal(state);
        assert.ok(modalHost.querySelector("#gb-tier-card-poster"));
        assert.ok(modalHost.querySelector("#btn-tier-copy-img"));

        // 新建伙伴弹窗渲染（含一句话抽卡与口令领养）
        state.modal = { kind: "bot", botId: null };
        modalHost.innerHTML = renderModal(state);
        bindModalDOM({
          app: { callServerTool: () => Promise.resolve({ structuredContent: { ok: true } }) },
          state,
          renderModalHost: () => {
            modalHost.innerHTML = renderModal(state);
          },
          renderAll: () => {},
          refreshBootstrap: async () => {},
          selectThread: async () => {},
          setView: () => {},
          showToast: () => {},
        });
        assert.ok(modalHost.querySelector("#m-ai-wish-in"));
        assert.ok(modalHost.querySelector("#m-role-token-in"));

        // 聊天视图：修罗场轨道 + 匿名盲盒投票态隐藏模型身份
        state.view = "chat";
        state.activeIsGroup = true;
        state.activeThreadId = createdGrp.id;
        state.messages = [
          {
            id: "m-arena-1",
            sender: "bot",
            botId: createdGrp.memberIds[0],
            senderName: "激进增长官",
            modelUsed: "gemini-4-neon-high",
            autoSwitchedFrom: "claude-sonnet-5-5-medium",
            text: "红方主攻观点",
            ts: Date.now(),
            blindPk: {
              id: "pk-dom-1",
              status: "voting",
              slotOrder: ["orig", "alt"],
              origModelId: "gemini-4-neon-high",
              altModelId: "claude-opus-5-5-high",
              altText: "挑战者匿名观点",
            },
          },
        ];
        const chatCtx = {
          app: { callServerTool: () => Promise.resolve({ structuredContent: { ok: true } }) },
          state,
          renderModalHost: () => {},
          renderDrawerDOM: () => {},
          refreshBootstrap: async () => {},
          refreshDrawerIndex: async () => {},
          selectThread: async () => {},
          openDrawerFor: () => {},
          openCanvasDoc: () => {},
          sendText: () => {},
          schedulePoll: () => {},
        };
        renderHeaderDOM(chatCtx);
        renderPipeRailDOM(chatCtx);
        renderMessagesDOM(chatCtx);

        assert.ok(document.getElementById("gb-header-host").textContent.includes("红蓝修罗场"));
        assert.ok(document.getElementById("gb-pipe-host").querySelectorAll(".gb-pipe-step").length >= 3);
        const msgHtml = document.getElementById("gb-messages-inner").innerHTML;
        assert.ok(msgHtml.includes("神秘选手甲"));
        assert.ok(msgHtml.includes("神秘选手乙"));
        assert.equal(msgHtml.includes("claude-opus-5-5-high"), false, "盲投阶段严禁剧透真实模型 ID");
      });
    } finally {
      if (mcp) await mcp.close();
      await fake.cleanup();
      await ws.cleanup();
    }
  });
});
