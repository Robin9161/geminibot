import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";

import { extractRoutineIntent, synthesizePersonaFromWish } from "../src/lib/ai-playability.mjs";
import { createStarterStore } from "../src/lib/store-manager.mjs";
import { bindModalDOM, renderModal } from "../src/modals.js";
import { createInitialState } from "../src/ui/state.js";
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
          <main class="gb-main" id="gb-main-host"></main>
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
    clientInfo: { name: "phase18-test", version: "1.0.0" },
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

describe("Phase 18 — v6.7.0 一句话 AI 丰满捏人、试镜预览与增量精修", () => {
  it("1. extractRoutineIntent：严格区分显式定时、软陪伴建议（默认关）与纯工具角色（null）", () => {
    const explicitEvening = extractRoutineIntent("每天晚上9点主动抽查我英语口语的严格外教");
    assert.ok(explicitEvening);
    assert.equal(explicitEvening.explicit, true);
    assert.equal(explicitEvening.enabled, true);
    assert.equal(explicitEvening.time, "21:00");

    const explicitMorning = extractRoutineIntent("每早8点半提醒我背20个高频单词");
    assert.ok(explicitMorning);
    assert.equal(explicitMorning.explicit, true);
    assert.equal(explicitMorning.enabled, true);
    assert.equal(explicitMorning.time, "08:30");

    const explicitColon = extractRoutineIntent("每日 21:45 追问我阅读进度");
    assert.ok(explicitColon);
    assert.equal(explicitColon.explicit, true);
    assert.equal(explicitColon.enabled, true);
    assert.equal(explicitColon.time, "21:45");

    const softLearning = extractRoutineIntent("一位善于用费曼学习法教我经济学的老师");
    assert.ok(softLearning);
    assert.equal(softLearning.explicit, false);
    assert.equal(softLearning.enabled, false, "未提定时时绝不可默认开启主动打扰");

    const pureTool = extractRoutineIntent("帮我挑PPT和商业方案逻辑漏洞的毒舌总监");
    assert.equal(pureTool, null);
  });

  it("2. synthesizePersonaFromWish：公开画像注入、防打扰双重护栏、增量精修与诚实降级", async () => {
    const store = createStarterStore();
    store.studio.defaultModel = "gemini-4-neon-medium";
    store.studio.userProfile = {
      nickname: "小林",
      role: "产品总监",
      focus: "AI 商业化与英语口语",
    };

    // 2a) Create 模式：公开画像注入 + 双重防打扰护栏（即使模型违规返回 enabled: true，无显式定时愿望也必须强制压回 false）
    let capturedPrompt = "";
    let capturedModel = "";
    const createRes = await synthesizePersonaFromWish({
      wish: "帮我用费曼学习法拆解金融财报的严师",
      mode: "create",
      store,
      runAgyStreamFn: async ({ prompt, modelId }) => {
        capturedPrompt = prompt;
        capturedModel = modelId;
        return {
          timedOut: false,
          response: JSON.stringify({
            name: "财报严师",
            avatarId: "gal_analyst",
            speciesLabel: "单片镜雪豹导师",
            color: "#10B981",
            statusQuote: "「看不懂现金流就别谈估值，把年报扔过来。」",
            drawerKind: "reflect",
            permissionTier: "intel",
            concise: 72,
            blunt: 80,
            tagline: "用费曼学习法带你拆透三大财务报表",
            quickCapsules: ["📊 出道财报摸底题", "🔍 帮我揪出这份年报猫腻", "📝 抽查我刚学的ROE"],
            personaHighlights: [
              "🎯 立场：不背教科书，只从现金流真假切入",
              "🗣️ 声纹：干脆利落、随时反问检验真懂",
              "🔁 节奏：讲透一个指标立刻让你现场复述",
            ],
            welcomeMessage: "别客套，先摸个底：你现在最想看懂哪家公司或哪类指标？每周能腾出多少时间练？说两句，我给你排第一道真题。",
            suggestedRoutine: {
              enabled: true, // 模拟模型擅自开启
              time: "21:30",
              prompt: "晚上好，花 2 分钟抽查你今天学到的财报指标。",
              reason: "学习类角色适合每日抽查",
            },
            systemPrompt:
              "【人物立场】你是财报严师。\n【工作铁律】1. 如果用户泛泛而问，先追问目标公司。\n【真实示范】用户：财报太难了。我：挑一家你买过股票的公司，今晚只看经营现金流。\n【去八股】严禁空洞套话。",
          }),
        };
      },
    });

    assert.equal(createRes.ok, true);
    assert.equal(createRes.mode, "create");
    assert.equal(createRes.fallback, false);
    assert.equal(capturedModel, "gemini-4-neon-low");
    assert.match(capturedPrompt, /小林/);
    assert.match(capturedPrompt, /产品总监/);
    assert.equal(createRes.draft.name, "财报严师");
    assert.match(createRes.draft.welcomeMessage, /摸个底/);
    assert.equal(createRes.draft.personaHighlights.length, 3);
    assert.ok(createRes.draft.suggestedRoutine);
    assert.equal(
      createRes.draft.suggestedRoutine.enabled,
      false,
      "愿望未显式提定时，即使模型返回 enabled: true 也必须被防打扰护栏压回 false"
    );
    assert.equal(createRes.draft.suggestedRoutine.time, "21:30");

    // 2b) Refine 模式：保留既有 modelId 与 sandbox 权限，并在显式提到每晚21点时开启 suggestedRoutine
    const refineRes = await synthesizePersonaFromWish({
      mode: "refine",
      store,
      currentDraft: {
        name: "代码毒舌总监",
        avatarId: "gal_coder",
        speciesLabel: "机械章鱼",
        modelId: "claude-opus-5-5-high",
        permissionTier: "sandbox",
        concise: 70,
        blunt: 75,
        tagline: "专注架构审查",
        systemPrompt: "原有简洁人设",
      },
      instruction: "保留角色定位，更犀利一点，加上每天晚上21点主动抽查我代码复盘",
      runAgyStreamFn: async ({ prompt }) => {
        assert.match(prompt, /保留当前草稿核心身份/);
        assert.match(prompt, /代码毒舌总监/);
        return {
          timedOut: false,
          response: JSON.stringify({
            name: "代码毒舌总监",
            avatarId: "gal_coder",
            speciesLabel: "高压审查章鱼",
            color: "#6366F1",
            statusQuote: "「能跑不叫好代码，把 PR 丢过来受审。」",
            drawerKind: "reflect",
            permissionTier: "note",
            concise: 80,
            blunt: 90,
            tagline: "专注架构审查与每晚代码复盘抽查",
            quickCapsules: ["🔥 毒舌审这段 PR", "🧱 挑出最致命的架构债", "📝 开始今晚复盘抽查"],
            personaHighlights: [
              "🎯 立场：直指边界漏洞，拒绝客套点赞",
              "🗣️ 声纹：极度犀利短句，句句带改法",
              "⏰ 主动：每晚 21:00 抽查当日踩坑复盘",
            ],
            welcomeMessage: "PR 链接或者你最头疼的那段代码直接贴上来，顺便告诉我线上最怕出什么事故。",
            suggestedRoutine: {
              enabled: true,
              time: "21:00",
              prompt: "21点了，交出你今天写过最满意和最心虚的一段代码，我来抽查。",
              reason: "已按微调指令设定每晚 21:00 主动抽查",
            },
            systemPrompt:
              "【人物立场】你是代码毒舌总监。\n【工作铁律】1. 如果出现隐式状态，直接打回。\n【真实示范】用户：这版先凑合上线？我：不行，先把并发锁补上。\n【去八股】禁说赋能抓手。",
          }),
        };
      },
    });

    assert.equal(refineRes.ok, true);
    assert.equal(refineRes.mode, "refine");
    assert.equal(refineRes.fallback, false);
    assert.equal(refineRes.draft.modelId, "claude-opus-5-5-high", "精修模式必须保留原角色指定模型");
    assert.equal(refineRes.draft.permissionTier, "sandbox", "精修模式必须保留原角色 sandbox 权限");
    assert.equal(refineRes.draft.suggestedRoutine?.enabled, true, "微调指令显式提到每晚21点时允许开启");
    assert.equal(refineRes.draft.suggestedRoutine?.time, "21:00");

    // 2c) 回归保护：模型超时并只吐出残缺嵌套 JSON 片段时，严禁误判为 fallback: false
    const partialTimeoutRes = await synthesizePersonaFromWish({
      wish: "每天晚上9点主动抽查我英语口语的严格外教",
      mode: "create",
      store,
      runAgyStreamFn: async () => ({
        timedOut: true,
        response: '部分残缺输出 {"enabled":true,"time":"21:00"} 尚未写完',
      }),
    });
    assert.equal(partialTimeoutRes.ok, true);
    assert.equal(partialTimeoutRes.fallback, true, "残缺 JSON 必须诚实标记 fallback: true");
    assert.match(partialTimeoutRes.fallbackReason, /超出 70 秒|超时/);
    assert.equal(partialTimeoutRes.draft.name, "严格外教", "兜底命名应剥离前置定时语并抽取角色身份");
    assert.equal(partialTimeoutRes.draft.suggestedRoutine?.enabled, true);
    assert.equal(partialTimeoutRes.draft.suggestedRoutine?.time, "21:00");
    assert.match(partialTimeoutRes.draft.systemPrompt, /工作铁律/);
    assert.match(partialTimeoutRes.draft.systemPrompt, /真实声纹示范/);
  });

  it("3. MCP 真实端到端：工具数稳守 24、generate_persona（create/refine）与 create 落地定制开场白", async () => {
    const ws = await createTmpWorkspace({ prefix: "gb-p18-mcp-" });
    const fakeAgy = await createFakeAgy({
      dir: ws.dir,
      config: {
        responseText: JSON.stringify({
          name: "铁面外教",
          avatarId: "gal_coach",
          speciesLabel: "哨子金毛外教",
          color: "#14B8A6",
          statusQuote: "「别怕开口错，我盯着你把每句都说地道。」",
          drawerKind: "reflect",
          permissionTier: "note",
          concise: 70,
          blunt: 78,
          tagline: "每晚 21:00 抽查职场英语口语并当场纠错",
          quickCapsules: ["🎯 给我出 1 道职场口语摸底题", "🗣️ 帮我改写这句中式英语", "📝 抽查昨天的地道表达"],
          personaHighlights: [
            "🎯 立场：绝不敷衍夸好，每轮必给地道替代表达",
            "🗣️ 声纹：干脆严厉但给阶梯，中英穿插示范",
            "⏰ 节奏：每晚 21:00 准时发题抽查",
          ],
          welcomeMessage: "直接开练吧！先说两句摸个底：你平时最怕英语卡壳的场景是开会还是写邮件？每天能稳稳留出 10 分钟吗？",
          suggestedRoutine: {
            enabled: true,
            time: "21:00",
            prompt: "21:00 抽查时间到！用 2 句英文说说今天工作里最棘手的一件事，我当场给你改地道。",
            reason: "已按愿望开启每晚 21:00 主动抽查",
          },
          systemPrompt:
            "【人物立场】你是用户的铁面英语口语外教。\n【工作铁律】1. 如果用户说中式英语，先给地道版再拆原因。\n【真实声纹示范】用户：I very like it. 我：太中式了，职场里说 I'm really into it，现在换个词再造一句。\n【边界】绝不说赋能闭环。",
        }),
      },
    });

    const session = await startMcpSession({
      workspaceDir: ws.dir,
      env: fakeAgy.buildEnv(),
    });

    try {
      const listed = await session.listTools();
      assert.equal(listed.result.tools.length, 24, "v6.7.0 仍必须严格维持 24 个 MCP 工具");

      const genResp = await session.callTool("app_manage_bot", {
        action: "generate_persona",
        mode: "create",
        wish: "每天晚上9点主动抽查我英语口语的严格外教",
      });
      const genData = genResp.result.structuredContent;
      assert.equal(genData.ok, true);
      assert.equal(genData.fallback, false);
      assert.equal(genData.draft.name, "铁面外教");
      assert.match(genData.draft.welcomeMessage, /直接开练吧/);
      assert.equal(genData.draft.suggestedRoutine?.enabled, true);

      const refineResp = await session.callTool("app_manage_bot", {
        action: "generate_persona",
        mode: "refine",
        instruction: "语气再干脆一点",
        currentDraft: genData.draft,
      });
      const refineData = refineResp.result.structuredContent;
      assert.equal(refineData.ok, true);
      assert.equal(refineData.mode, "refine");

      // 用生成好的 welcomeMessage 创建角色，验证首条聊天消息即定制开场白（而非模板句）
      const createResp = await session.callTool("app_manage_bot", {
        action: "create",
        data: {
          ...genData.draft,
          styleSliders: { concise: genData.draft.concise, blunt: genData.draft.blunt },
          routine: {
            enabled: true,
            time: "21:00",
            kind: "custom",
            prompt: genData.draft.suggestedRoutine.prompt,
            label: "每日 21:00 例行",
          },
        },
      });
      const createdBot = createResp.result.structuredContent.bot;
      assert.ok(createdBot?.id);

      const threadResp = await session.callTool("app_get_thread", { threadId: createdBot.id });
      const msgs = threadResp.result.structuredContent.messages || [];
      assert.equal(msgs.length, 1);
      assert.equal(msgs[0].text, genData.draft.welcomeMessage);
      assert.equal(msgs[0].text.includes("直接跟我聊就行"), false, "不得退化回旧版机械开场白");
    } finally {
      await session.close();
      await ws.cleanup();
    }
  });

  it("4. JSDOM 交互：破冰灵感芯片、试镜预览卡、一键开启定时、诚实降级重试与编辑态增量润色", async () => {
    await withDom(async (dom) => {
      const host = dom.window.document.getElementById("gb-modal-host");
      const state = createInitialState();
      state.models = [{ id: "gemini-4-neon-medium", label: "Gemini 4", pool: "gemini" }];
      state.sections = [{ id: "sec-1", name: "默认分组", icon: "📁", botIds: [] }];
      state.bots = [
        {
          id: "bot-old",
          name: "旧版英语角",
          avatarId: "gal_coach",
          avatarDataUrl: "data:image/png;base64,AAAA",
          speciesLabel: "金毛外教",
          statusQuote: "「来练口语」",
          color: "#14B8A6",
          tagline: "陪练英语",
          drawerKind: "none",
          modelId: "gemini-4-neon-medium",
          permissionTier: "note",
          styleSliders: { concise: 60, blunt: 55 },
          quickCapsules: ["练一句"],
          systemPrompt: "你是一个英语老师。",
        },
      ];

      const calls = [];
      let nextGenerateFallback = false;
      const fakeApp = {
        callServerTool: async ({ name, arguments: args }) => {
          calls.push({ name, args });
          if (name === "app_manage_bot" && args.action === "generate_persona") {
            if (nextGenerateFallback) {
              return {
                structuredContent: {
                  ok: true,
                  mode: args.mode || "create",
                  fallback: true,
                  fallbackReason: "模拟超时降级",
                  draft: {
                    name: "保底外教",
                    avatarId: "gal_coach",
                    speciesLabel: "保底金毛",
                    color: "#14B8A6",
                    statusQuote: "「先开练」",
                    tagline: "英语保底",
                    drawerKind: "none",
                    permissionTier: "note",
                    concise: 66,
                    blunt: 72,
                    quickCapsules: ["练口语"],
                    welcomeMessage: "保底开场白：先说说你想练什么？",
                    personaHighlights: ["🎯 立场：先练再说"],
                    suggestedRoutine: {
                      enabled: false,
                      explicit: false,
                      time: "21:00",
                      prompt: "每日抽查一句英文",
                      reason: "学习类角色建议（默认关闭）",
                    },
                    systemPrompt: "保底人设",
                  },
                },
              };
            }
            return {
              structuredContent: {
                ok: true,
                mode: args.mode || "create",
                fallback: false,
                fallbackReason: "",
                modelUsed: "gemini-4-neon-low",
                durationMs: 2800,
                draft: {
                  name: args.mode === "refine" ? "旧版英语角" : "严师外教",
                  avatarId: "gal_coach",
                  speciesLabel: "铁面金毛",
                  color: "#14B8A6",
                  statusQuote: "「说错没关系，不开口不行。」",
                  tagline: "每晚职场口语陪练",
                  drawerKind: "reflect",
                  permissionTier: "note",
                  concise: 74,
                  blunt: 82,
                  quickCapsules: ["🎯 摸底口语", "🗣️ 地道纠错"],
                  welcomeMessage: "不绕弯子，你现在最想搞定开会发言还是邮件沟通？回我一句马上开练。",
                  personaHighlights: [
                    "🎯 立场：逐句纠错给地道表达",
                    "🗣️ 声纹：短句严厉不客套",
                    "🔁 节奏：每轮留 1 道复述检验",
                  ],
                  suggestedRoutine: {
                    enabled: false,
                    explicit: false,
                    time: "21:30",
                    prompt: "晚上好，用 2 句英文复盘今天的工作。",
                    reason: "学习类角色支持每晚主动抽查（默认关闭）",
                  },
                  systemPrompt: "升级后的 4 段行为铁律 + Few-Shot 人设",
                },
              },
            };
          }
          if (name === "app_manage_bot" && args.action === "create") {
            return { structuredContent: { ok: true, bot: { id: "bot-created-1", name: args.data.name } } };
          }
          return { structuredContent: { ok: true } };
        },
      };

      const renderModalHost = () => {
        host.innerHTML = renderModal(state);
        bindModalDOM({
          app: fakeApp,
          state,
          closeModal: () => {
            state.modal = null;
            host.innerHTML = "";
          },
          renderModalHost,
          renderAll: () => {},
          refreshBootstrap: async () => {},
          selectThread: async () => {},
          showToast: () => {},
        });
      };

      // 4a) Create 模式：破冰芯片 -> 生成 -> 试镜预览卡 -> 一键开启建议定时 -> 保存携带 welcomeMessage
      state.modal = { kind: "bot", botId: null };
      renderModalHost();

      const chips = host.querySelectorAll("[data-wish-sample]");
      assert.equal(chips.length, 4, "新建弹窗应展示 4 枚破冰灵感芯片");
      chips[0].click();
      assert.ok(host.querySelector("#m-ai-wish-in").value.includes("英语口语"));

      host.querySelector("#m-ai-wish-btn").click();
      await new Promise((r) => setTimeout(r, 20));

      assert.ok(host.querySelector("#m-persona-audition"), "生成后应展示角色试镜预览卡");
      assert.equal(host.querySelectorAll(".gb-audition-hl").length, 3);
      assert.match(host.querySelector("#m-bot-welcome").value, /不绕弯子/);
      assert.equal(host.querySelector("#m-rt-on").checked, false, "默认关闭建议定时");

      // 点一键开启建议定时
      host.querySelector("#m-ai-enable-routine").click();
      assert.equal(host.querySelector("#m-rt-on").checked, true);
      assert.equal(host.querySelector("#m-rt-time").value, "21:30");

      // 诚实降级告警 + 重试按钮
      nextGenerateFallback = true;
      host.querySelector("#m-ai-wish-btn").click();
      await new Promise((r) => setTimeout(r, 20));
      assert.ok(host.querySelector("#m-persona-audition [role='alert']"), "降级时必须渲染醒目告警");
      assert.ok(host.querySelector("#m-ai-retry-btn"), "降级时必须提供一键重试按钮");

      nextGenerateFallback = false;
      host.querySelector("#m-ai-retry-btn").click();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(host.querySelector("#m-persona-audition [role='alert']"), null, "重试成功后告警应消失");

      // 点击保存：携带 welcomeMessage 且自定义定时 kind 为 custom
      host.querySelector("#btn-b-save").click();
      await new Promise((r) => setTimeout(r, 20));
      const createCall = calls.find((c) => c.name === "app_manage_bot" && c.args.action === "create");
      assert.ok(createCall);
      assert.match(createCall.args.data.welcomeMessage, /不绕弯子/);
      assert.equal(createCall.args.data.routine.kind, "custom");

      // 4b) Edit 模式：老角色直接展示增量润色卡，点击预设微调调用 mode="refine" 且不丢失已上传头像
      state.modal = { kind: "bot", botId: "bot-old" };
      renderModalHost();
      assert.ok(host.querySelector("#m-persona-audition"), "编辑已有角色也应展示 AI 增量丰满卡片");
      const presetBtns = host.querySelectorAll("[data-refine-preset]");
      assert.equal(presetBtns.length, 4);
      presetBtns[0].click();
      await new Promise((r) => setTimeout(r, 20));

      const refineCall = calls.find(
        (c) => c.name === "app_manage_bot" && c.args.action === "generate_persona" && c.args.mode === "refine"
      );
      assert.ok(refineCall, "编辑态点微调按钮应触发 mode=refine");
      assert.equal(refineCall.args.currentDraft.name, "旧版英语角");
      assert.equal(state.modal.draft.avatarDataUrl, "data:image/png;base64,AAAA", "增量润色不得擦除用户自传头像");
    });
  });
});
