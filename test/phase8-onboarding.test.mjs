import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";

import { computeWordsVsActions } from "../src/decision-store.mjs";
import { generatePeriodDigest } from "../src/digest-store.mjs";
import { bindDrawerDOM, renderDrawerInner } from "../src/drawer.js";
import {
  getDrawerIndex,
  getPrivateDiaryRelPaths,
  isPrivateDiaryRef,
  readDrawerDoc,
  searchReferenceSnippets,
  searchWorkspaceDocs,
  setDiaryPrivate,
} from "../src/drawer-store.mjs";
import { buildTodayBriefCard, dispatchFeishuMessage } from "../src/feishu-bridge.mjs";
import { resetAgyCaches, runAgyStream } from "../src/lib/agy.mjs";
import { closeAllIndexDbs, searchAll, syncWorkspaceIndex, upsertKbEntriesReadOnly } from "../src/lib/index-db.mjs";
import { computeKbRootHash } from "../src/lib/kb-security.mjs";
import { importMarkdownFolderReadOnly, isSystemDangerousRoot } from "../src/lib/markdown-import.mjs";
import {
  checkDailyBudgetLimit,
  getEffectiveModelCatalog,
  recordModelUsage,
  resolveBackgroundModel,
  summarizeQuotaBreakdown,
  syncBudgetPauseState,
} from "../src/lib/quota.mjs";
import { installRolePack, ROLE_PACKS } from "../src/lib/role-packs.mjs";
import {
  createRoutineScheduler,
  getRoutinePrompt,
  shouldAutoTriggerRoutine,
} from "../src/lib/routine-scheduler.mjs";
import { createStarterStore, createStoreManager } from "../src/lib/store-manager.mjs";
import { setConfiguredTimezone } from "../src/lib/time.mjs";
import { TOOL_SCHEMAS, validateToolArgs } from "../src/lib/tool-schema.mjs";
import { TOOLS_MANIFEST } from "../src/lib/tools-manifest.mjs";
import {
  calibrateAtlasItem,
  computeMonthlyInsights,
  detectMonthlyRecurringBlockers,
  formatAtlasForPrompt,
  generateAtlasProposal,
  generateMonthlyNarrative,
  getOnThisDayMemories,
  loadPersonaAtlas,
  retrieveBotStyleAndKb,
  saveOnboardingInterviewToAtlas,
  verifyEvidence,
} from "../src/persona-store.mjs";
import { generateCatchupDigest, runBotDmTurn, runMasterOrchestratorTurn } from "../src/runner.mjs";
import { renderModal } from "../src/modals.js";
import { bindGlobalShortcuts, mountShell, renderOnboardingHost } from "../src/ui/shell.js";
import { renderSidebarHtml } from "../src/ui/sidebar.js";
import { createInitialState } from "../src/ui/state.js";
import { bindCalendarView, renderCalendarView } from "../src/view-calendar.js";
import { bindDiyView, renderDiyView } from "../src/view-diy.js";
import { createFakeAgy } from "./helpers/fake-agy.mjs";
import { createTmpWorkspace } from "./helpers/tmp-workspace.mjs";

const ROOT_DIR = path.resolve(import.meta.dirname, "..");

function createTestDom() {
  return new JSDOM(
    `<!DOCTYPE html><html lang="zh-CN"><body>
      <div id="app"></div>
      <div id="gb-toast" class="gb-toast" role="status" aria-live="polite" aria-atomic="true"></div>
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

async function withEnv(envOverrides, fn) {
  const prev = {};
  for (const k of Object.keys(envOverrides)) {
    prev[k] = process.env[k];
    if (envOverrides[k] === undefined || envOverrides[k] === null) delete process.env[k];
    else process.env[k] = envOverrides[k];
  }
  resetAgyCaches();
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(envOverrides)) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
    resetAgyCaches();
    setConfiguredTimezone("");
    closeAllIndexDbs();
  }
}

async function createAuditedFakeAgy(baseDir, opts = {}) {
  const fake = await createFakeAgy({ dir: baseDir, ...opts });
  const auditFile = path.join(baseDir, "argv-audit.jsonl");
  const spyScriptPath = path.join(baseDir, "spy-agy.mjs");
  const spyCode = `import fs from "node:fs";
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(auditFile)}, JSON.stringify({ ts: Date.now(), args }) + "\\n", "utf-8");
const res = spawnSync(process.execPath, [${JSON.stringify(fake.scriptPath)}, ...args], {
  env: process.env,
  stdio: "inherit",
});
process.exit(res.status ?? 0);
`;
  await fs.writeFile(spyScriptPath, spyCode, "utf-8");
  const spyPosix = path.join(baseDir, "spy-agy");
  const spyCmd = path.join(baseDir, "spy-agy.cmd");
  await fs.writeFile(spyPosix, `#!/usr/bin/env sh\nexec "${process.execPath}" "${spyScriptPath}" "$@"\n`, "utf-8");
  await fs.chmod(spyPosix, 0o755).catch(() => {});
  await fs.writeFile(spyCmd, `@echo off\r\n"${process.execPath}" "${spyScriptPath}" %*\r\n`, "utf-8");
  const spyBin = process.platform === "win32" ? spyCmd : spyPosix;

  async function readAudit() {
    const raw = await fs.readFile(auditFile, "utf-8").catch(() => "");
    return raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  }

  return {
    ...fake,
    binPath: spyBin,
    auditFile,
    readAudit,
  };
}

async function startMcpSession({ workspaceDir, secretsFile, env = {}, timeoutMs = 15_000 }) {
  const proc = spawn(process.execPath, [path.join(ROOT_DIR, "src", "server-src.mjs")], {
    env: {
      ...process.env,
      GEMINIBOT_WORKSPACE: workspaceDir,
      GEMINIBOT_SECRETS_FILE: secretsFile,
      GEMINIBOT_APP_HTML: path.join(ROOT_DIR, "README.md"),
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
    clientInfo: { name: "phase8-test", version: "1.0.0" },
  });
  sendRaw({ jsonrpc: "2.0", method: "notifications/initialized" });

  return {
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

describe("Phase 8 · 额度透明、首次引导、角色包与隐私排除改造", () => {
  it("1. 额度透视与预算熔断：30 天滚动明细、后台强制低档、预算触顶暂停与次日恢复", async () => {
    const ws = await createTmpWorkspace({ prefix: "gb-p8-quota-" });
    const fake = await createAuditedFakeAgy(path.join(ws.dir, "_fake"));
    try {
      const store = createStarterStore();

      // 1a. resolveBackgroundModel 强制拒绝 -high/-xhigh/-medium，仅放行 -low 或自定义 tier:"low"
      assert.equal(resolveBackgroundModel(store, "gemini-4-neon-high"), "gemini-4-neon-low");
      assert.equal(resolveBackgroundModel(store, "claude-opus-5-5-high"), "gemini-4-neon-low");
      assert.equal(resolveBackgroundModel(store, "gemini-4-neon-xhigh"), "gemini-4-neon-low");
      assert.equal(resolveBackgroundModel(store, "gemini-4-neon-medium"), "gemini-4-neon-low");
      assert.equal(resolveBackgroundModel(store, "claude-sonnet-5-5-low"), "claude-sonnet-5-5-low");
      store.studio.modelRouting.backgroundModel = "gemini-4-carbon-low";
      assert.equal(resolveBackgroundModel(store, "gemini-4-neon-high"), "gemini-4-carbon-low");
      store.studio.modelRouting.backgroundModel = "gemini-4-neon-low";

      // 1b. recordModelUsage 保留 Phase 4 兼容字段 + byTask + 仅保留最近 30 天 dailyUsage
      const botDiary = store.bots.find((b) => b.id === "bot-diary");
      const botReflect = store.bots.find((b) => b.id === "bot-reflect");
      for (let i = 0; i < 35; i++) {
        const dt = new Date(Date.UTC(2026, 10, 1 + i)).toISOString().slice(0, 10); // 2026-11-01 .. 2026-12-05
        recordModelUsage({
          store,
          bot: botDiary,
          modelId: "claude-sonnet-5-5-medium",
          taskType: "chat",
          nowDate: dt,
        });
      }
      recordModelUsage({
        store,
        bot: botReflect,
        modelId: "gemini-4-neon-low",
        taskType: "routine",
        nowDate: "2026-12-05",
      });
      recordModelUsage({
        store,
        bot: { id: "_system", name: "多级摘要" },
        modelId: "gemini-4-neon-low",
        taskType: "digest",
        nowDate: "2026-12-05",
      });

      const dayKeys = Object.keys(store.studio.modelRouting.dailyUsage).sort();
      assert.equal(dayKeys.length, 30, "dailyUsage 严格只保留最近 30 天");
      assert.equal(dayKeys[0], "2026-11-06");
      assert.equal(dayKeys[29], "2026-12-05");
      assert.equal(store.studio.modelRouting.usageStats["bot-diary"].calls, 35);
      assert.equal(store.studio.modelRouting.usageStats["bot-diary"].claudeCalls, 35);
      assert.equal(store.studio.modelRouting.usageStats["bot-diary"].byTask.chat, 35);

      const bd = summarizeQuotaBreakdown(store, { days: 14, today: "2026-12-05" });
      assert.equal(bd.trend.length, 14);
      assert.equal(bd.todayUsage.totalCalls, 3);
      assert.equal(bd.todayUsage.backgroundCalls, 2);
      assert.equal(bd.totals.byTask.routine, 1);
      assert.equal(bd.totals.byTask.digest, 1);

      // 1c. 达到 dailyBackgroundCap=2 后自动暂停后台例行与自动摘要，次日自动恢复
      store.studio.modelRouting.dailyBackgroundCap = 2;
      store.studio.modelRouting.dailyBudgetCap = 10;
      const limitBlocked = checkDailyBudgetLimit(store, { isBackground: true, today: "2026-12-05" });
      assert.equal(limitBlocked.allowed, false);
      assert.equal(limitBlocked.scope, "background");
      assert.equal(limitBlocked.usedToday, 2);
      assert.equal(limitBlocked.cap, 2);

      // 例行调度自动暂停并写 pausedByBudget: true；推进至次日 2026-12-06 后自动恢复
      setConfiguredTimezone("UTC");
      let fakeNowMs = Date.parse("2026-12-05T10:30:00Z");
      const rtBot = {
        id: "bot-rt-budget",
        name: "反思例行",
        modelId: "claude-opus-5-5-high",
        drawerKind: "reflect",
        routine: { enabled: true, time: "10:00", kind: "evening_greeting", lastRunDate: "" },
      };
      store.bots.push(rtBot);
      const rtModelUsed = [];

      const scheduler = createRoutineScheduler({
        getStore: () => store,
        getThreads: () => ({ [rtBot.id]: [] }),
        persistStore: async () => {},
        persistThread: async () => {},
        activeJobs: new Map(),
        getViewingThreadId: () => null,
        getWorkspaceDirFn: () => ws.dir,
        nowFn: () => fakeNowMs,
        startupNow: { date: "2026-12-05", hhmm: "09:00" },
        runBotDmTurnFn: async ({ modelOverride }) => {
          rtModelUsed.push(modelOverride);
          recordModelUsage({ store, bot: rtBot, modelId: modelOverride, taskType: "routine", isBackground: true, nowDate: "2026-12-06" });
          return true;
        },
      });

      const day1Tasks = scheduler.tickAutoRoutines();
      assert.equal(day1Tasks.length, 0, "触达后台每日上限后不得启动例行任务");
      assert.equal(store.studio.modelRouting.pausedByBudget, true);
      assert.ok(store.studio.modelRouting.budgetPauseReason);

      const trigRes = await scheduler.triggerRoutine(rtBot, { auto: true });
      assert.equal(trigRes.ok, false);
      assert.equal(trigRes.skipped, true);
      assert.equal(trigRes.reason, "BUDGET_LIMIT_REACHED");

      // 自动提案在超限当天也被暂停
      const pausedAtlas = await generateAtlasProposal({
        store,
        isAuto: true,
        today: "2026-12-05",
        workspaceDir: ws.dir,
        runAgyStream: async () => {
          throw new Error("超出预算时不该调用模型");
        },
      });
      assert.equal(pausedAtlas.ok, false);
      assert.equal(pausedAtlas.reason, "BUDGET_LIMIT_REACHED");

      // 次日日期变更，自动清除 pausedByBudget 并恢复例行触发（且强制使用低档模型）
      fakeNowMs = Date.parse("2026-12-06T10:30:00Z");
      const day2Tasks = scheduler.tickAutoRoutines();
      assert.equal(day2Tasks.length, 1);
      await Promise.all(day2Tasks);
      assert.equal(store.studio.modelRouting.pausedByBudget, false);
      assert.equal(rtModelUsed[0], "gemini-4-neon-low", "后台例行即使 bot 原配 Opus High 也必须强制降至低档");

      // 1d. 验证 runBotDmTurn 在 isRoutine=true 时真实传递给 fake-agy 的 --model 也是低档模型
      await withEnv({ GEMINIBOT_WORKSPACE: ws.dir, AGY_BIN: fake.binPath }, async () => {
        const highBot = {
          id: "bot-high-dm",
          name: "高配角色",
          drawerKind: "none",
          modelId: "claude-opus-5-5-high",
          tagline: "测试",
          systemPrompt: "测试",
        };
        const dmStore = { ...createStarterStore(), bots: [highBot] };
        await runBotDmTurn({
          store: dmStore,
          threads: { "bot-high-dm": [] },
          persistStore: async () => {},
          activeJobs: new Map(),
          getViewingThreadId: () => null,
          botId: "bot-high-dm",
          userText: "例行问候测试",
          isRoutine: true,
        });
        const calls = await fake.readAudit();
        const routineCall = calls.at(-1);
        const modelFlagIdx = routineCall.args.indexOf("--model");
        assert.notEqual(modelFlagIdx, -1);
        assert.equal(routineCall.args[modelFlagIdx + 1], "gemini-4-neon-low");
      });

      // 1e. customModels 合并与 DIY 面板渲染「角色 × 任务类型 × 14 天趋势」
      store.studio.customModels = [{ id: "gemini-4-custom-fast", label: "Custom Fast", pool: "gemini", tier: "low" }];
      assert.ok(getEffectiveModelCatalog(store).some((m) => m.id === "gemini-4-custom-fast"));
      await withDom(async () => {
        const dState = createInitialState();
        dState.diyTab = "models";
        dState.studio = store.studio;
        dState.bots = store.bots;
        dState.models = getEffectiveModelCatalog(store);
        dState.quotaUsage = {
          ok: true,
          mode: "local_counter",
          quotaKnown: false,
          note: "本地计数",
          breakdown: summarizeQuotaBreakdown(store, { days: 14, today: "2026-12-05" }),
        };
        dState.quotaUsage.breakdown.budget.pausedByBudget = true;
        dState.quotaUsage.breakdown.budget.pausedReason = "已达后台预算上限测试";
        const html = renderDiyView(dState);
        assert.match(html, /角色 × 任务类型 × 近 14 天趋势透视/);
        assert.match(html, /预算熔断已生效/);
        assert.match(html, /Custom Fast/);
        assert.match(html, /gb-trend-bars/);
      });
    } finally {
      await fake.cleanup();
      await ws.cleanup();
    }
  });

  it("2. 新安装仅 2 核心角色且无创作者绑定；老用户存量 store.json 原样保留；5 套角色包幂等安装", async () => {
    const ws = await createTmpWorkspace({ prefix: "gb-p8-packs-" });
    try {
      // 2a. 新安装 createStarterStore 仅包含 bot-diary + bot-reflect，无 groups，无 creator 强绑定
      const starter = createStarterStore();
      assert.deepEqual(starter.bots.map((b) => b.id), ["bot-diary", "bot-reflect"]);
      assert.deepEqual(starter.groups, []);
      assert.equal(starter.studio.userProfile.role, "个人成长与思考用户");
      assert.equal(starter.studio.activeIndustryPack, null);
      assert.equal(starter.studio.modules.records.name, "记录与日记");
      assert.equal(starter.studio.modules.board.name, "卡片看板");
      assert.equal(starter.studio.modules.briefs.name, "简报");
      assert.equal(starter.studio.modules.reflect.name, "复盘");
      assert.equal(starter.studio.briefFocus, "");
      assert.equal(starter.studio.onboardingCompleted, false);
      assert.equal(starter.studio.onboardingDismissed, false);

      // 2b. 老用户存量 store.json 加载时不改写任何已有角色/模块/设定
      const legacyStore = {
        version: 6,
        storageMode: "v6_jsonl",
        studio: {
          userProfile: { nickname: "老用户", role: "资深作者", currentFocus: "长篇连载", globalRules: "保持犀利" },
          activeIndustryPack: "creator",
          modules: {
            records: { icon: "📓", name: "我的老手记" },
            board: { icon: "🗂️", name: "专属看板" },
            briefs: { icon: "📰", name: "老简报" },
            reflect: { icon: "🧭", name: "老复盘" },
          },
        },
        sections: [{ id: "sec-custom", name: "自定义组", icon: "⚡", collapsed: false, botIds: ["bot-custom"] }],
        bots: [
          {
            id: "bot-custom",
            name: "专属老伙伴",
            avatarId: "gal_coder",
            color: "#111111",
            tagline: "绝不可被覆盖",
            systemPrompt: "用户自定义 Prompt",
          },
        ],
        groups: [{ id: "grp-legacy", name: "老协作群", memberIds: ["bot-custom"], pauseAfterBotIds: [] }],
      };
      await fs.mkdir(path.join(ws.dir, "state"), { recursive: true });
      await fs.writeFile(path.join(ws.dir, "state", "store.json"), JSON.stringify(legacyStore, null, 2), "utf-8");

      const mgr = createStoreManager({ getWorkspaceDirFn: () => ws.dir });
      await mgr.loadStore();
      const loaded = mgr.getStore();
      assert.deepEqual(loaded.bots.map((b) => b.id), ["bot-custom"]);
      assert.equal(loaded.bots[0].tagline, "绝不可被覆盖");
      assert.equal(loaded.studio.userProfile.role, "资深作者");
      assert.equal(loaded.studio.modules.records.name, "我的老手记");
      assert.equal(loaded.groups.length, 1);

      // 2c. 5 套角色包完整定义与一键幂等安装（绝不覆盖同名/同 ID 定制角色）
      assert.deepEqual(
        ROLE_PACKS.map((p) => p.id),
        ["creator", "student", "job_seeker", "founder", "health"]
      );

      const s2 = createStarterStore();
      // 用户预先定制了一个同名“选题师”，测试幂等跳过与防覆盖
      const customizedTagline = "用户手写的专属选题师设定";
      s2.bots.push({ id: "bot-user-topic", name: "选题师", tagline: customizedTagline });
      const rCreator1 = installRolePack(s2, "creator");
      assert.equal(rCreator1.ok, true);
      assert.deepEqual(rCreator1.addedBots.map((b) => b.id), ["bot-writer"]);
      assert.ok(rCreator1.skippedExisting.some((x) => x.name === "选题师"));
      assert.equal(s2.bots.find((b) => b.name === "选题师").tagline, customizedTagline);

      // 干净工作区安装 creator 应装回 bot-topic + bot-writer + group-creator-studio，重复安装 0 新增
      const sClean = createStarterStore();
      const r1 = installRolePack(sClean, "creator");
      assert.equal(r1.ok, true);
      assert.deepEqual(r1.addedBots.map((b) => b.id), ["bot-topic", "bot-writer"]);
      assert.deepEqual(r1.addedGroups.map((g) => g.id), ["group-creator-studio"]);

      const r1Dup = installRolePack(sClean, "creator");
      assert.equal(r1Dup.ok, true);
      assert.equal(r1Dup.addedBots.length, 0);
      assert.equal(r1Dup.addedGroups.length, 0);
      assert.ok(r1Dup.skippedExisting.length >= 3);

      for (const pid of ["student", "job_seeker", "founder", "health"]) {
        const res = installRolePack(sClean, pid);
        assert.equal(res.ok, true);
        assert.equal(res.addedBots.length, 2, `${pid} 应包含 2 个角色`);
      }
    } finally {
      await ws.cleanup();
    }
  });

  it("3. 彻底清除早报硬编码与作者个人文案；按用户 briefFocus 动态生成早报指令", async () => {
    const ws = await createTmpWorkspace({ prefix: "gb-p8-brief-" });
    try {
      // 3a. 静态检查 src/ 下彻底不存在残留作者个人/硬件早报硬编码
      const scanFiles = [
        "src/lib/routine-scheduler.mjs",
        "src/lib/store-manager.mjs",
        "src/runner.mjs",
        "src/server-src.mjs",
        "src/view-today.js",
        "src/modals.js",
      ];
      for (const rel of scanFiles) {
        const txt = await fs.readFile(path.join(ROOT_DIR, rel), "utf-8");
        assert.equal(/AI 工具大模型与数码硬件|对比今年桌面端 AI 工具|潮玩新伙伴/.test(txt), false, `${rel} 不得残留个人/硬件硬编码`);
      }

      // 3b. 无 briefFocus 且无自定义 prompt 时，morning_brief 返回 null 并拒绝自动/手动触发
      const morningBot = {
        id: "bot-topic",
        name: "选题师",
        routine: { enabled: true, time: "08:00", kind: "morning_brief", prompt: "", lastRunDate: "" },
      };
      const storeEmptyFocus = { studio: { briefFocus: "" }, bots: [morningBot] };
      assert.equal(getRoutinePrompt(morningBot, storeEmptyFocus.studio), null);
      assert.equal(
        shouldAutoTriggerRoutine(morningBot, {
          date: "2026-12-05",
          hhmm: "09:00",
          startupDate: "2026-12-05",
          startupHhmm: "07:00",
          studio: storeEmptyFocus.studio,
        }),
        false
      );

      let dmCalls = 0;
      const sched = createRoutineScheduler({
        getStore: () => storeEmptyFocus,
        getThreads: () => ({}),
        persistStore: async () => {},
        persistThread: async () => {},
        activeJobs: new Map(),
        getViewingThreadId: () => null,
        getWorkspaceDirFn: () => ws.dir,
        runBotDmTurnFn: async () => {
          dmCalls++;
          return true;
        },
      });
      const skipRes = await sched.triggerRoutine(morningBot, { auto: false });
      assert.equal(skipRes.ok, false);
      assert.equal(skipRes.skipped, true);
      assert.equal(skipRes.reason, "NO_BRIEF_FOCUS_CONFIGURED");
      assert.equal(dmCalls, 0);

      // 3c. 配置自定义 briefFocus 后，Prompt 严格围绕用户输入领域生成，且不出现数码硬件硬编码
      storeEmptyFocus.studio.briefFocus = "宏观经济与产品设计";
      const focusPrompt = getRoutinePrompt(morningBot, storeEmptyFocus.studio);
      assert.ok(focusPrompt);
      assert.match(focusPrompt, /宏观经济与产品设计/);
      assert.equal(/AI 工具大模型|数码硬件/.test(focusPrompt), false);
    } finally {
      await ws.cleanup();
    }
  });

  it("4. 4 步可跳过首次引导 (JSDOM)、3 题访谈 suggested 隔离、只读 Markdown/Obsidian 导入（零修改与安全拦截）", async () => {
    const ws = await createTmpWorkspace({ prefix: "gb-p8-onb-" });
    const vaultDir = path.join(ws.dir, "ObsidianVault");
    const outsideDir = path.join(ws.dir, "OutsideSecret");
    try {
      // 4a. 构造测试 Vault，含正常嵌套 .md/.txt、.obsidian、.git、node_modules、超大文件与越权 junction
      await fs.mkdir(path.join(vaultDir, "Notes", "2026"), { recursive: true });
      await fs.mkdir(path.join(vaultDir, ".obsidian"), { recursive: true });
      await fs.mkdir(path.join(vaultDir, ".git"), { recursive: true });
      await fs.mkdir(path.join(vaultDir, "node_modules", "pkg"), { recursive: true });
      await fs.mkdir(outsideDir, { recursive: true });

      const md1 = path.join(vaultDir, "README.md");
      const md2 = path.join(vaultDir, "Notes", "2026", "design.md");
      const txt1 = path.join(vaultDir, "Notes", "idea.txt");
      const obsCfg = path.join(vaultDir, ".obsidian", "workspace.json");
      const gitCfg = path.join(vaultDir, ".git", "config");
      const nmReadme = path.join(vaultDir, "node_modules", "pkg", "readme.md");
      const bigFile = path.join(vaultDir, "huge.md");
      const secretFile = path.join(outsideDir, "secret.md");

      await fs.writeFile(md1, "# 根目录笔记\n这里记录产品思考方法。\n", "utf-8");
      await fs.writeFile(md2, "# 深层笔记\n关于极简设计原则的摘录。\n", "utf-8");
      await fs.writeFile(txt1, "纯文本备忘要点。\n", "utf-8");
      await fs.writeFile(obsCfg, '{"secretPlugin":"ignore-me"}', "utf-8");
      await fs.writeFile(gitCfg, "[core]\nbare = false\n", "utf-8");
      await fs.writeFile(nmReadme, "# node_modules should be skipped\n", "utf-8");
      await fs.writeFile(bigFile, "# 大文件\n" + "a".repeat(520 * 1024), "utf-8");
      await fs.writeFile(secretFile, "# OUTSIDE_VAULT_SECRET\n绝不允许索引越权目录！\n", "utf-8");

      const linkDir = path.join(vaultDir, "escape-link");
      await fs.symlink(outsideDir, linkDir, process.platform === "win32" ? "junction" : "dir");

      // 记录导入前所有源文件 mtimeMs 与 sha256 快照
      const trackedFiles = [md1, md2, txt1, obsCfg, gitCfg, nmReadme, bigFile];
      const beforeSnapshots = await Promise.all(
        trackedFiles.map(async (fp) => {
          const st = await fs.stat(fp);
          const buf = await fs.readFile(fp);
          return { fp, mtimeMs: st.mtimeMs, sha256: crypto.createHash("sha256").update(buf).digest("hex") };
        })
      );

      // 测试安全拦截：禁止 symlink 根目录与系统危险根 & 不存在目录
      const badMissing = await importMarkdownFolderReadOnly({ sourceDir: path.join(ws.dir, "missing"), workspaceDir: ws.dir });
      assert.equal(badMissing.ok, false);
      const badSymlinkRoot = await importMarkdownFolderReadOnly({ sourceDir: linkDir, workspaceDir: ws.dir });
      assert.equal(badSymlinkRoot.ok, false);
      assert.equal(badSymlinkRoot.error, "SOURCE_DIR_SYMLINK_FORBIDDEN");
      const badRoot = await importMarkdownFolderReadOnly({
        sourceDir: path.parse(ws.dir).root,
        workspaceDir: ws.dir,
      });
      assert.equal(badRoot.ok, false);
      assert.equal(badRoot.error, "DANGEROUS_SYSTEM_ROOT");

      // 执行只读导入
      const impStore = createStarterStore();
      const impRes = await importMarkdownFolderReadOnly({
        sourceDir: vaultDir,
        store: impStore,
        workspaceDir: ws.dir,
      });
      assert.equal(impRes.ok, true);
      assert.equal(impRes.indexedFiles, 3, "只应索引 md1, md2, txt1 3 份有效文件");
      assert.equal(impRes.registeredKbDir, true);
      assert.ok(impRes.skipReasons.hiddenOrIgnored >= 3);
      assert.ok(impRes.skipReasons.symlinkEscapes + impRes.skipReasons.symlinks >= 1);
      assert.equal(impRes.skipReasons.tooLarge, 1);

      // 断言源目录下文件零修改
      for (const snap of beforeSnapshots) {
        const st = await fs.stat(snap.fp);
        const buf = await fs.readFile(snap.fp);
        const hash = crypto.createHash("sha256").update(buf).digest("hex");
        assert.equal(st.mtimeMs, snap.mtimeMs, `源文件路径 ${snap.fp} 的 mtime 不得变动`);
        assert.equal(hash, snap.sha256, `源文件路径 ${snap.fp} 的哈希不得变动`);
      }

      // 验证越权 secret 未入 index-db，正常深层笔记已入检索
      const botDiary = impStore.bots.find((b) => b.id === "bot-diary");
      const kbRes = await searchAll({ query: "极简设计", kinds: ["kb"], kbDirs: botDiary.kbDirs, workspaceDir: ws.dir });
      assert.equal(kbRes.total, 1);
      const escapeRes = await searchAll({ query: "OUTSIDE_VAULT_SECRET", kinds: ["kb"], kbDirs: botDiary.kbDirs, workspaceDir: ws.dir });
      assert.equal(escapeRes.total, 0);

      // 4b. onboarding_interview 写入 status: "suggested" 且未确认前不进 Prompt
      const interviewAns = [
        { question: "当前最重要关注", answer: "ONBOARDING_FOCUS_XYZ_TOKEN", section: "traits" },
        { question: "高频卡点场景", answer: "晚上容易刷手机拖延", section: "patterns" },
        { question: "偏好沟通风格", answer: "直接给三条清晰步骤", section: "taste" },
      ];
      const ivRes = await saveOnboardingInterviewToAtlas(impStore, { answers: interviewAns, workspaceDir: ws.dir });
      assert.equal(ivRes.ok, true);
      assert.equal(ivRes.createdCount, 3);
      assert.ok(ivRes.items.every((x) => x.status === "suggested"));

      let atlas = await loadPersonaAtlas(impStore, { workspaceDir: ws.dir });
      const promptBeforeConfirm = formatAtlasForPrompt(atlas, true);
      assert.equal(
        promptBeforeConfirm.includes("ONBOARDING_FOCUS_XYZ_TOKEN"),
        false,
        "suggested 条目在用户手动确认前绝不可注入 Prompt"
      );

      const firstItem = ivRes.items[0];
      atlas = await calibrateAtlasItem(impStore, {
        action: "confirm",
        section: firstItem.section,
        itemId: firstItem.id,
        workspaceDir: ws.dir,
      });
      const promptAfterConfirm = formatAtlasForPrompt(atlas, true);
      assert.equal(promptAfterConfirm.includes("ONBOARDING_FOCUS_XYZ_TOKEN"), true);

      // 4c. JSDOM 测试 4 步可跳过首次引导向导（每步切换 + 跳过 + DIY 重新打开 + 隐私说明页）
      await withDom(async () => {
        mountShell();
        const uiState = createInitialState();
        uiState.studio = createStarterStore().studio;
        uiState.bots = createStarterStore().bots;
        uiState.rolePacks = ROLE_PACKS;
        uiState.health = {
          checks: [
            { id: "cli", label: "CLI", ok: true, detail: "就绪 (fake-agy)" },
            { id: "quota", label: "配额", ok: true, detail: "正常" },
          ],
        };

        const toolCalls = [];
        const mockApp = {
          callServerTool: async ({ name, arguments: args }) => {
            toolCalls.push({ name, args });
            if (name === "app_studio_config" && args.action === "update_studio") {
              Object.assign(uiState.studio, args.data || {});
              return { structuredContent: { ok: true, studio: uiState.studio } };
            }
            if (name === "app_persona" && args.action === "onboarding_interview") {
              return { structuredContent: { ok: true, createdCount: (args.answers || []).length } };
            }
            if (name === "app_bootstrap") {
              return { structuredContent: { ok: true, studio: uiState.studio, bots: uiState.bots, groups: [], sections: [] } };
            }
            return { structuredContent: { ok: true } };
          },
        };

        const rerender = () => {
          renderOnboardingHost({ app: mockApp, state: uiState, renderAll: rerender, refreshBootstrap: async () => {} });
        };

        // 第 1 步 -> 第 2 步 -> 第 3 步 -> 第 4 步
        rerender();
        assert.ok(document.querySelector("#gb-onb-mask"));
        assert.ok(document.querySelector("#onb-skip-btn"), "第 1 步必须有明显跳过按钮");
        document.querySelector("#onb-next-btn").click();
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(uiState.onboardingStep, 2);
        assert.ok(document.querySelector("#onb-brief-focus"));
        assert.ok(document.querySelector("#onb-skip-btn"), "第 2 步必须有明显跳过按钮");

        document.querySelector("#onb-brief-focus").value = "生物医药研究";
        document.querySelector("#onb-next-btn").click();
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(uiState.onboardingStep, 3);
        assert.ok(document.querySelector("#onb-q1"));
        assert.ok(document.querySelector("#onb-skip-btn"), "第 3 步必须有明显跳过按钮");

        document.querySelector("#onb-q1").value = "保持专注";
        document.querySelector("#onb-next-btn").click();
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(uiState.onboardingStep, 4);
        assert.ok(document.querySelector(".onb-pack-chk"));
        assert.ok(document.querySelector("#onb-md-dir"));
        assert.ok(document.querySelector("#onb-skip-btn"), "第 4 步必须有明显跳过按钮");

        // 点击「跳过引导」立即关闭并持久化 onboardingDismissed: true
        document.querySelector("#onb-skip-btn").click();
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(uiState.studio.onboardingDismissed, true);
        assert.equal(document.querySelector("#gb-onb-mask"), null);
        assert.ok(toolCalls.some((c) => c.name === "app_studio_config" && c.args.data?.onboardingDismissed === true));

        // DIY 界面提供「重新打开新手引导」按钮与「隐私与数据边界」页签
        uiState.view = "diy";
        uiState.diyTab = "privacy";
        const host = document.getElementById("gb-main-host");
        host.innerHTML = `<div class="gb-stage-scroll" id="gb-stage-scroll">${renderDiyView(uiState)}</div>`;
        const scrollEl = document.getElementById("gb-stage-scroll");
        assert.match(scrollEl.innerHTML, /重新打开新手引导/);
        assert.match(scrollEl.innerHTML, /仅存本机工作区与系统密钥区/);
        assert.match(scrollEl.innerHTML, /agy<\/code> CLI 的上下文范围/);
        assert.match(scrollEl.innerHTML, /6 位单次配对码/);
        assert.match(scrollEl.innerHTML, /--delete/);

        bindDiyView({ app: mockApp, state: uiState, renderAll: rerender, renderMain: () => {}, refreshBootstrap: async () => {} });
        document.querySelector("#diy-reopen-onboarding").click();
        assert.equal(uiState.onboardingForceOpen, true);
        assert.ok(document.querySelector("#gb-onb-mask"));
      });
    } finally {
      closeAllIndexDbs();
      await ws.cleanup();
    }
  });

  it("5. private: true 零泄漏专项测试：全链路模型/摘要/提案/洞察/检索排除 + 抽屉/日历仅本地可见与一键开关", async () => {
    const ws = await createTmpWorkspace({ prefix: "gb-p8-priv-" });
    const fake = await createAuditedFakeAgy(path.join(ws.dir, "_fake"));
    const SECRET_TOKEN = "SECRET_PRIV_ZERO_LEAK_TOKEN_98765";
    const PUBLIC_TOKEN = "PUBLIC_DIARY_SAFE_TOKEN_11111";

    try {
      await withEnv({ GEMINIBOT_WORKSPACE: ws.dir, AGY_BIN: fake.binPath }, async () => {
        await fs.mkdir(path.join(ws.dir, "diaries", "entries"), { recursive: true });
        await fs.mkdir(path.join(ws.dir, "state"), { recursive: true });

        // 写入普通公开日记 2026-12-04 & 敏感私密日记 2026-12-03（先写入普通再通过 setDiaryPrivate 切换）
        await fs.writeFile(
          path.join(ws.dir, "diaries", "entries", "2026-12-04.md"),
          `---\ndate: 2026-12-04\ntags: [日常复盘]\nmood: 4\nprivate: false\n---\n# 2026-12-04 公开日记\n\n今天记录了 ${PUBLIC_TOKEN} 推进计划，容易因为拖延卡住。\n`,
          "utf-8"
        );
        await fs.writeFile(
          path.join(ws.dir, "diaries", "entries", "2026-12-03.md"),
          `---\ndate: 2026-12-03\ntags: [私密心事, 拖延]\nmood: 2\nprivate: false\n---\n# 2026-12-03 极其私密日记 ${SECRET_TOKEN}\n\n这里写下绝对隐私的秘密 ${SECRET_TOKEN}，多次因为深夜情绪低落与拖延卡住。\n`,
          "utf-8"
        );

        // 也写入多天私密日记制造 >=3 次“拖延”以验证 detectMonthlyRecurringBlockers 绝不计入私密日记
        for (const dStr of ["2026-12-01", "2026-12-02"]) {
          await fs.writeFile(
            path.join(ws.dir, "diaries", "entries", `${dStr}.md`),
            `---\ndate: ${dStr}\ntags: [私密情绪]\nmood: 2\nprivate: true\n---\n# ${dStr} 私密 ${SECRET_TOKEN}\n\n这里也有 ${SECRET_TOKEN} 与严重拖延卡点。\n`,
            "utf-8"
          );
        }

        // 测试 setDiaryPrivate 原子切换 2026-12-03 为 private: true
        const privRes = await setDiaryPrivate({ date: "2026-12-03", isPrivate: true }, { workspaceDir: ws.dir });
        assert.equal(privRes.ok, true);
        assert.equal(privRes.private, true);
        const rawPrivFile = await fs.readFile(path.join(ws.dir, "diaries", "entries", "2026-12-03.md"), "utf-8");
        assert.match(rawPrivFile, /private:\s*true/);

        // 写入同时包含私密与公开 relPath 的时间线，验证时间线过滤
        await fs.writeFile(
          path.join(ws.dir, "state", "timeline.json"),
          JSON.stringify([
            {
              id: "tl-priv",
              date: "2026-12-03",
              domain: "records",
              roleName: "日记师",
              relPath: "diaries/entries/2026-12-03.md",
              headline: `私密标题 ${SECRET_TOKEN}`,
              bullets: [SECRET_TOKEN],
              unread: true,
            },
            {
              id: "tl-pub",
              date: "2026-12-04",
              domain: "records",
              roleName: "日记师",
              relPath: "diaries/entries/2026-12-04.md",
              headline: `公开标题 ${PUBLIC_TOKEN}`,
              bullets: [PUBLIC_TOKEN],
              unread: true,
            },
          ]),
          "utf-8"
        );

        const store = createStarterStore();
        const capturedPrompts = [];
        const auditedRunAgy = async (opts) => {
          capturedPrompts.push(String(opts?.prompt || ""));
          if (String(opts?.prompt || "").includes("个人传记观察者")) {
            return await runAgyStream({
              ...opts,
              env: {
                ...process.env,
                FAKE_AGY_RESPONSE: JSON.stringify({
                  headline: "公开画像测试",
                  summary: "仅基于公开记录",
                  changes: [
                    {
                      id: "prop-pub-1",
                      section: "traits",
                      op: "add",
                      title: "坚持公开复盘",
                      detail: "从公开记录观察到推进规划",
                      evidence: [
                        {
                          date: "2026-12-04",
                          source: "日记",
                          relPath: "diaries/entries/2026-12-04.md",
                          quote: PUBLIC_TOKEN,
                        },
                      ],
                    },
                  ],
                }),
              },
            });
          }
          if (String(opts?.prompt || "").includes("跨日补课精华卡")) {
            return await runAgyStream({
              ...opts,
              env: {
                ...process.env,
                FAKE_AGY_RESPONSE: JSON.stringify({
                  trends: [{ title: "公开进度推进", source: "2026-12-04", actionTitle: "整理公开计划" }],
                  pulse: "基于公开记录的节奏总结",
                  keywords: ["计划", "复盘"],
                }),
              },
            });
          }
          return await runAgyStream({ ...opts, env: { ...process.env, FAKE_AGY_RESPONSE: "# 周期汇总\n仅涵盖公开记录。\n" } });
        };

        // 5a. generateAtlasProposal
        const propRes = await generateAtlasProposal({
          store,
          threads: {},
          runAgyStream: auditedRunAgy,
          workspaceDir: ws.dir,
        });
        assert.equal(propRes.ok, true);

        // 5b. generatePeriodDigest
        const dgRes = await generatePeriodDigest({
          level: "monthly",
          period: "2026-12",
          store,
          runAgyStreamFn: auditedRunAgy,
          workspaceDir: ws.dir,
        });
        assert.equal(dgRes.ok, true);
        assert.equal(dgRes.sources.includes("diaries/entries/2026-12-03.md"), false);
        assert.equal(dgRes.sources.includes("diaries/entries/2026-12-04.md"), true);

        // 5c. generateMonthlyNarrative（即便入参 insights 未传 excludePrivate 也必须净化）
        const rawInsights = await computeMonthlyInsights({ yearMonth: "2026-12", store, workspaceDir: ws.dir });
        const narrRes = await generateMonthlyNarrative({
          insights: rawInsights,
          store,
          runAgyStream: auditedRunAgy,
          workspaceDir: ws.dir,
        });
        assert.equal(narrRes.ok, true);

        // 5d. generateCatchupDigest
        const timelineItems = JSON.parse(await fs.readFile(path.join(ws.dir, "state", "timeline.json"), "utf-8"));
        const catchupRes = await generateCatchupDigest({
          items: timelineItems,
          store,
          runAgyStreamFn: auditedRunAgy,
          workspaceDir: ws.dir,
        });
        assert.equal(catchupRes.ok, true);

        // 5e. detectMonthlyRecurringBlockers（3 篇私密日记含“私密心事/拖延”，仅 1 篇公开日记，不得检出 3 次卡点）
        const blockerRes = await detectMonthlyRecurringBlockers({
          store,
          threads: {},
          yearMonth: "2026-12",
          minCount: 3,
          workspaceDir: ws.dir,
          proposeToAtlas: false,
        });
        assert.equal(JSON.stringify(blockerRes).includes(SECRET_TOKEN), false);
        assert.equal(blockerRes.patterns.length, 0, "私密日记绝不可凑数触发重复卡点检测");

        // 5f. getOnThisDayMemories（1 个月前窗口精确覆盖 2026-12-03 私密与 2026-12-04 公开，仅命中公开日记）
        const mems = await getOnThisDayMemories({ baseDate: "2027-01-03", workspaceDir: ws.dir });
        assert.equal(JSON.stringify(mems).includes(SECRET_TOKEN), false);
        assert.equal(mems.some((m) => m.relPath === "diaries/entries/2026-12-03.md"), false);
        assert.equal(mems.some((m) => m.relPath === "diaries/entries/2026-12-04.md"), true);

        // 5g. computeWordsVsActions
        const wva = await computeWordsVsActions({ workspaceDir: ws.dir, today: "2026-12-05" });
        assert.equal(JSON.stringify(wva).includes(SECRET_TOKEN), false);

        // 5h. searchReferenceSnippets & searchAll(excludePrivate: true) & retrieveBotStyleAndKb & runBotDmTurn
        await syncWorkspaceIndex({ workspaceDir: ws.dir });
        const refHits = await searchReferenceSnippets(SECRET_TOKEN, { workspaceDir: ws.dir });
        assert.equal(refHits.length, 0, "searchReferenceSnippets 绝不能命中私密日记");

        const privExcludedFts = await searchAll({ query: SECRET_TOKEN, excludePrivate: true, workspaceDir: ws.dir });
        assert.equal(privExcludedFts.total, 0);

        const kbOut = await retrieveBotStyleAndKb(store.bots[0], SECRET_TOKEN, { workspaceDir: ws.dir });
        assert.equal(kbOut.includes(SECRET_TOKEN), false);

        await runBotDmTurn({
          store,
          threads: { "bot-diary": [] },
          persistStore: async () => {},
          activeJobs: new Map(),
          getViewingThreadId: () => null,
          botId: "bot-diary",
          userText: "帮我回顾近期公开内容",
          refs: [
            { kind: "记录", relPath: "diaries/entries/2026-12-03.md", label: SECRET_TOKEN, fullText: SECRET_TOKEN },
            { kind: "记录", relPath: "diaries/entries/2026-12-04.md", label: PUBLIC_TOKEN, fullText: PUBLIC_TOKEN },
          ],
        });

        // 5i. 飞书今日简报卡片 buildTodayBriefCard 绝不包含私密日记
        const feishuCard = await buildTodayBriefCard(store, {});
        assert.equal(JSON.stringify(feishuCard).includes(SECRET_TOKEN), false);

        // 5j. 审计所有传给 agy 与 fake-agy argv 的 Prompt：唯一暗号 token 零出现！
        assert.ok(capturedPrompts.length >= 4, "应实际执行了提案、摘要、叙事与补课 4 类模型调用");
        for (const p of capturedPrompts) {
          assert.equal(p.includes(SECRET_TOKEN), false, "传给 agy 的 Prompt 绝不可出现私密暗号");
        }
        const argvRecords = await fake.readAudit();
        assert.ok(argvRecords.length >= 4);
        for (const rec of argvRecords) {
          const joinedArgs = rec.args.join(" ");
          assert.equal(joinedArgs.includes(SECRET_TOKEN), false, "传入 CLI argv 的真实参数绝不可出现私密暗号");
        }

        // 5k. 用户抽屉显式 read / list / search 仍带 private: true 可见，且 UI 显著标注 🔒 私密
        const idx = await getDrawerIndex({ workspaceDir: ws.dir });
        const privEntry = idx.diaries.find((d) => d.relPath === "diaries/entries/2026-12-03.md");
        assert.ok(privEntry);
        assert.equal(privEntry.private, true);

        const readPriv = await readDrawerDoc("diaries/entries/2026-12-03.md");
        assert.equal(readPriv.private, true);
        assert.ok(readPriv.text.includes(SECRET_TOKEN));

        const userSearch = await searchWorkspaceDocs(SECRET_TOKEN, { workspaceDir: ws.dir });
        assert.equal(userSearch.length, 3);
        assert.ok(userSearch.every((h) => h.private === true));

        await withDom(async () => {
          const dState = createInitialState();
          dState.drawerOpen = true;
          dState.drawerTab = "records";
          dState.drawerIndex = idx;
          dState.drawerRelPath = privEntry.relPath;
          dState.drawerText = readPriv.text;
          dState.drawerParsedDiary = readPriv.parsedDiary;
          const drawerHtml = renderDrawerInner(dState, null);
          assert.match(drawerHtml, /🔒 私密/);
          assert.match(drawerHtml, /btn-drawer-toggle-private/);

          // 测试抽屉一键切换按钮调用 set_diary_private
          const appHost = document.createElement("div");
          appHost.innerHTML = `<div id="gb-drawer-host"><aside class="gb-drawer">${drawerHtml}</aside></div>`;
          document.body.appendChild(appHost);
          const sentActions = [];
          bindDrawerDOM({
            app: {
              callServerTool: async ({ name, arguments: args }) => {
                sentActions.push({ name, args });
                return { structuredContent: { ok: true, private: args.private } };
              },
            },
            state: dState,
            activeBot: null,
            renderDrawerDOM: () => {},
            renderModalHost: () => {},
            openConfirm: () => {},
            refreshBootstrap: async () => {},
            openCanvasDoc: () => {},
            selectThread: () => {},
            sendText: () => {},
          });
          document.querySelector("#btn-drawer-toggle-private").click();
          await new Promise((r) => setTimeout(r, 10));
          assert.ok(
            sentActions.some((c) => c.name === "app_drawer" && c.args.action === "set_diary_private" && c.args.private === false)
          );

          // 测试日历单日卡片也展示 🔒 私密与切换按钮
          dState.calData = {
            yearMonth: "2026-12",
            availableMonths: ["2026-12"],
            days: { "2026-12-03": [] },
            diaryMetaByDate: {
              "2026-12-03": { relPath: privEntry.relPath, date: "2026-12-03", title: "私密", mood: 2, private: true },
            },
            totalCount: 0,
            unreadStats: { count: 0, daysCount: 0 },
          };
          dState.selectedCalDate = "2026-12-03";
          const calHtml = renderCalendarView(dState);
          assert.match(calHtml, /🔒 私密/);
          assert.match(calHtml, /btn-cal-toggle-private/);
          document.getElementById("app").innerHTML = `<div id="gb-stage-scroll">${calHtml}</div>`;
          bindCalendarView({
            app: {
              callServerTool: async ({ name, arguments: args }) => {
                sentActions.push({ name, args });
                return { structuredContent: { ok: true } };
              },
            },
            state: dState,
            renderMain: () => {},
            selectThread: () => {},
            openDrawerFor: () => {},
            refreshBootstrap: async () => {},
          });
          document.querySelector("#btn-cal-toggle-private").click();
          await new Promise((r) => setTimeout(r, 10));
          assert.ok(
            sentActions.some((c) => c.name === "app_drawer" && c.args.action === "set_diary_private" && c.args.relPath === privEntry.relPath)
          );
        });
      });
    } finally {
      await fake.cleanup();
      await ws.cleanup();
    }
  });

  it("6. 24 工具 Schema 一致性与全量端到端 MCP stdio 闭环验证", async () => {
    // 6a. 24 工具总数与新动作正反例校验
    assert.equal(TOOLS_MANIFEST.length, 24);
    assert.equal(Object.keys(TOOL_SCHEMAS).length, 24);
    assert.equal(validateToolArgs("app_drawer", { action: "set_diary_private", date: "2026-12-05", private: true }).ok, true);
    assert.equal(validateToolArgs("app_drawer", { action: "set_diary_private", date: "2026-12-05" }).ok, false);
    assert.equal(validateToolArgs("app_studio_config", { action: "install_role_pack", packId: "creator" }).ok, true);
    assert.equal(validateToolArgs("app_studio_config", { action: "install_role_pack" }).ok, false);
    assert.equal(validateToolArgs("app_studio_config", { action: "import_markdown", sourceDir: "/tmp/vault" }).ok, true);
    assert.equal(validateToolArgs("app_studio_config", { action: "import_markdown" }).ok, false);
    assert.equal(validateToolArgs("app_persona", { action: "onboarding_interview", answers: { q1: "专注推进" } }).ok, true);
    assert.equal(validateToolArgs("app_persona", { action: "onboarding_interview" }).ok, false);

    // 6b. 隔离 MCP stdio 全量闭环
    const ws = await createTmpWorkspace({ prefix: "gb-p8-e2e-" });
    const fake = await createFakeAgy({ dir: path.join(ws.dir, "_fake") });
    const vault = path.join(ws.dir, "vault-e2e");
    await fs.mkdir(vault, { recursive: true });
    await fs.writeFile(path.join(vault, "obsidian-note.md"), "# Obsidian 导入\n只读测试文本\n", "utf-8");

    let mcp = null;
    try {
      mcp = await startMcpSession({
        workspaceDir: ws.dir,
        secretsFile: path.join(ws.dir, "_secrets.json"),
        env: { AGY_BIN: fake.binPath },
      });

      const boot = (await mcp.callTool("app_bootstrap", {})).result.structuredContent;
      assert.deepEqual(boot.bots.map((b) => b.id), ["bot-diary", "bot-reflect"]);
      assert.deepEqual(boot.groups, []);
      assert.equal(boot.rolePacks.length, 5);
      assert.equal(boot.studio.onboardingCompleted, false);

      // 安装 creator 角色包并验证幂等重复安装
      const inst1 = (await mcp.callTool("app_studio_config", { action: "install_role_pack", packId: "creator" })).result.structuredContent;
      assert.equal(inst1.ok, true);
      assert.deepEqual(inst1.addedBots.map((b) => b.id), ["bot-topic", "bot-writer"]);
      assert.deepEqual(inst1.addedGroups.map((g) => g.id), ["group-creator-studio"]);

      const inst2 = (await mcp.callTool("app_studio_config", { action: "install_role_pack", packId: "creator" })).result.structuredContent;
      assert.equal(inst2.ok, true);
      assert.equal(inst2.addedBots.length, 0);

      // 无 briefFocus 时触发 morning_brief 返回 NO_BRIEF_FOCUS_CONFIGURED
      await mcp.callTool("app_manage_bot", {
        action: "update_routine",
        botId: "bot-topic",
        data: { routine: { enabled: true, time: "08:00", kind: "morning_brief", prompt: "" } },
      });
      const rtSkip = (await mcp.callTool("app_routine_center", { action: "run_now", botId: "bot-topic" })).result.structuredContent;
      assert.equal(rtSkip.ok, false);
      assert.equal(rtSkip.skipped, true);
      assert.equal(rtSkip.reason, "NO_BRIEF_FOCUS_CONFIGURED");

      // 首次引导访谈 -> suggested 条目
      const ivOut = (
        await mcp.callTool("app_persona", {
          action: "onboarding_interview",
          answers: { focus: "MCP 闭环测试", friction: "碎片打断", style: "直给关键行动" },
        })
      ).result.structuredContent;
      assert.equal(ivOut.ok, true);
      assert.equal(ivOut.createdCount, 3);

      // 只读 Markdown 导入
      const mdImp = (
        await mcp.callTool("app_studio_config", { action: "import_markdown", sourceDir: vault })
      ).result.structuredContent;
      assert.equal(mdImp.ok, true);
      assert.equal(mdImp.indexedFiles, 1);

      // 写入一篇日记并切换 private: true -> ref_search 屏蔽，search & read 可见
      await mcp.callTool("app_drawer", {
        action: "save",
        relPath: "diaries/entries/2026-12-05.md",
        content: "---\ndate: 2026-12-05\ntags: [隐私]\n---\n# 2026-12-05\n\nMCP_SECRET_DIARY_999\n",
      });
      const setPriv = (
        await mcp.callTool("app_drawer", { action: "set_diary_private", date: "2026-12-05", private: true })
      ).result.structuredContent;
      assert.equal(setPriv.ok, true);
      assert.equal(setPriv.private, true);

      const refSearchRes = (await mcp.callTool("app_drawer", { action: "ref_search", query: "MCP_SECRET_DIARY_999" })).result.structuredContent;
      assert.equal(refSearchRes.refs.length, 0);

      const userSearchRes = (await mcp.callTool("app_drawer", { action: "search", query: "MCP_SECRET_DIARY_999" })).result.structuredContent;
      assert.equal(userSearchRes.results.length, 1);
      assert.equal(userSearchRes.results[0].private, true);

      // 更新 briefFocus / 自定义模型 / 每日上限并查 get_usage breakdown
      const updRes = (
        await mcp.callTool("app_studio_config", {
          action: "update_studio",
          data: {
            briefFocus: "软件工程实践",
            onboardingCompleted: true,
            customModels: [{ id: "gemini-4-e2e-low", label: "E2E Low", pool: "gemini", tier: "low" }],
            modelRouting: { dailyBudgetCap: 50, dailyBackgroundCap: 15 },
          },
        })
      ).result.structuredContent;
      assert.equal(updRes.ok, true);
      assert.equal(updRes.studio.briefFocus, "软件工程实践");
      assert.ok(updRes.models.some((m) => m.id === "gemini-4-e2e-low"));

      const usageRes = (await mcp.callTool("app_studio_config", { action: "get_usage" })).result.structuredContent;
      assert.equal(usageRes.budget.dailyBudgetCap, 50);
      assert.equal(usageRes.budget.dailyBackgroundCap, 15);
      assert.equal(usageRes.breakdown.trend.length, 14);
    } finally {
      await mcp?.close();
      closeAllIndexDbs();
      await fake.cleanup();
      await ws.cleanup();
    }
  });

  it("7. Reviewer Major 1–7 与 Minor 1–9 专项安全与回归验证", async () => {
    const ws = await createTmpWorkspace({ prefix: "gb-p8-rev-" });
    const fake = await createAuditedFakeAgy(path.join(ws.dir, "_fake"));
    const SECRET = "SECRET_REV_LEAK_TOKEN_777";
    const PUBLIC = "PUBLIC_REV_SAFE_TOKEN_222";

    try {
      await withEnv({ GEMINIBOT_WORKSPACE: ws.dir, AGY_BIN: fake.binPath }, async () => {
        await fs.mkdir(path.join(ws.dir, "diaries", "entries", "2026-sub"), { recursive: true });
        await fs.mkdir(path.join(ws.dir, "state"), { recursive: true });

        // 写公开日记与两篇私密日记（含子目录私密日记以验证 Minor 2）
        await fs.writeFile(
          path.join(ws.dir, "diaries", "entries", "2026-11-30.md"),
          `---\ndate: 2026-11-30\ntags: [公开]\n---\n# 公开测试日记\n\n公开正文 ${PUBLIC}\n`,
          "utf-8"
        );
        await fs.writeFile(
          path.join(ws.dir, "diaries", "entries", "2026-12-01.md"),
          `---\ndate: 2026-12-01\ntags: [私密标签, ${SECRET}]\nprivate: false\n---\n# ${SECRET} 标题\n\n秘密细节 ${SECRET}\n`,
          "utf-8"
        );
        await fs.writeFile(
          path.join(ws.dir, "diaries", "entries", "2026-sub", "2026-12-02-nested.md"),
          `---\ndate: 2026-12-02\ntags: [嵌套私密]\nprivate: true\n---\n# 嵌套秘密\n\n${SECRET}_NESTED\n`,
          "utf-8"
        );

        // 先模拟日记师对话生成 threads["bot-diary"]，随后后置把 2026-12-01.md 设为 private: true
        const threads = {
          "bot-diary": [
            {
              id: "u-pub",
              sender: "user",
              text: `记录公开内容 ${PUBLIC}`,
              ts: Date.parse("2026-11-30T10:00:00Z"),
            },
            {
              id: "b-pub",
              sender: "bot",
              senderName: "日记师",
              text: `已整理公开日记 ${PUBLIC}`,
              ts: Date.parse("2026-11-30T10:01:00Z"),
              cards: [{ kind: "diary", relPath: "diaries/entries/2026-11-30.md", label: "公开" }],
            },
            {
              id: "u-priv",
              sender: "user",
              text: `秘密事件 ${SECRET}`,
              ts: Date.parse("2026-12-01T10:00:00Z"),
            },
            {
              id: "b-priv",
              sender: "bot",
              senderName: "日记师",
              text: `已记录秘密 ${SECRET}`,
              ts: Date.parse("2026-12-01T10:01:00Z"),
              cards: [{ kind: "diary", relPath: "diaries/entries/2026-12-01.md", label: "私密" }],
            },
          ],
        };
        await setDiaryPrivate({ relPath: "diaries/entries/2026-12-01.md", isPrivate: true }, { workspaceDir: ws.dir });

        // Minor 2: getPrivateDiaryRelPaths 递归扫出子目录里的私密日记
        const privSet = await getPrivateDiaryRelPaths(ws.dir);
        assert.equal(privSet.has("diaries/entries/2026-12-01.md"), true);
        assert.equal(privSet.has("diaries/entries/2026-sub/2026-12-02-nested.md"), true);

        // Major 1 + Minor 7: buildTodayBriefCard & runMasterOrchestratorTurn 不得从 threads 泄漏私密日记，且记录 other 低档用量
        const store = createStarterStore();
        const card = await buildTodayBriefCard(store, threads, { workspaceDir: ws.dir });
        const cardMd = card.elements.find((e) => e.tag === "markdown")?.content || "";
        assert.equal(cardMd.includes(SECRET), false, "飞书简报卡绝不可泄漏后置私密日记的 thread 回复");
        assert.equal(cardMd.includes(PUBLIC), true, "飞书简报卡应回退到最近公开消息");

        const capturedMaster = [];
        const masterOut = await runMasterOrchestratorTurn({
          store,
          threads,
          userText: "帮我看看今天概况",
          workspaceDir: ws.dir,
          runAgyStreamFn: async (opts) => {
            capturedMaster.push(opts);
            return { response: JSON.stringify({ mode: "reply", reply: "主控已完成概览" }) };
          },
        });
        assert.equal(masterOut.mode, "reply");
        assert.equal(masterOut.modelUsed, resolveBackgroundModel(store));
        assert.equal(capturedMaster[0].prompt.includes(SECRET), false, "主控 rolesSummary 绝不可泄漏私密日记回复");
        assert.equal(capturedMaster[0].prompt.includes(PUBLIC), true);
        assert.equal(store.studio.modelRouting.usageStats["feishu-master"]?.byTask?.other, 1);

        // 当 bot-diary 全为私密对话时也绝不泄漏任何私密正文
        const onlyPrivThreads = {
          "bot-diary": threads["bot-diary"].slice(2),
        };
        const cardOnlyPriv = await buildTodayBriefCard(store, onlyPrivThreads, { workspaceDir: ws.dir });
        const cardOnlyPrivMd = cardOnlyPriv.elements.find((e) => e.tag === "markdown")?.content || "";
        assert.equal(cardOnlyPrivMd.includes(SECRET), false);

        // Minor 1: runBotDmTurn 规范化相对路径/反斜杠引用过滤
        await runBotDmTurn({
          store,
          threads: { "bot-diary": [] },
          persistStore: async () => {},
          activeJobs: new Map(),
          getViewingThreadId: () => "bot-diary",
          botId: "bot-diary",
          userText: "结合参考聊两句",
          refs: [
            { kind: "diary", relPath: "./diaries\\entries\\2026-12-01.md", label: "秘密", fullText: SECRET },
            { kind: "diary", relPath: "diaries/entries/2026-11-30.md", label: "公开", fullText: PUBLIC },
          ],
          onReplyComplete: null,
        });
        const dmAudit = await fake.readAudit();
        assert.ok(dmAudit.length >= 1, "runBotDmTurn 应调用 fake-agy");
        const lastDmArgs = dmAudit[dmAudit.length - 1].args.join(" ");
        assert.equal(lastDmArgs.includes(SECRET), false, "规范化后的 ./ 与反斜杠私密路径引用绝不可注入 Prompt");
        assert.equal(lastDmArgs.includes(PUBLIC), true, "公开引用应正常进入 Prompt");

        const dmCaptured = [];
        const emptyDigest = await generateCatchupDigest({
          items: [{ id: "1", relPath: ".\\diaries\\entries\\2026-12-01.md", unread: true, headline: SECRET }],
          store,
          workspaceDir: ws.dir,
          runAgyStreamFn: async (opts) => {
            dmCaptured.push(opts);
            return { response: "{}" };
          },
        });
        assert.equal(emptyDigest.empty, true);
        assert.equal(dmCaptured.length, 0);

        // Minor 3: verifyEvidence 拒收私密日记引用
        const evPriv = await verifyEvidence(
          { date: "2026-12-01", source: "日记", relPath: "diaries/entries/2026-12-01.md", quote: SECRET },
          { workspaceDir: ws.dir }
        );
        assert.equal(evPriv.verified, false);
        assert.match(evPriv.verifyReason, /私密日记/);

        // Minor 4: generateMonthlyNarrative 在缺少 yearMonth 时也剔除源自私密日记的 highlights 与 keywords
        const narrCaptured = [];
        await generateMonthlyNarrative({
          store,
          workspaceDir: ws.dir,
          insights: {
            totalRecords: 10,
            diaryCount: 5,
            highlights: [
              { date: "2026-12-01", relPath: "diaries/entries/2026-12-01.md", roleName: "日记师", headline: `${SECRET} 标题` },
              { date: "2026-11-30", relPath: "diaries/entries/2026-11-30.md", roleName: "日记师", headline: `公开亮点 ${PUBLIC}` },
            ],
            keywords: [
              { word: SECRET, count: 4 },
              { word: PUBLIC, count: 2 },
            ],
          },
          runAgyStream: async (opts) => {
            narrCaptured.push(String(opts?.prompt || ""));
            return { response: "公开月度总结" };
          },
        });
        assert.equal(narrCaptured.length, 1);
        assert.equal(narrCaptured[0].includes(SECRET), false, "无 yearMonth 时 narrative 也绝不可泄漏私密关键词或高亮");
        assert.equal(narrCaptured[0].includes(PUBLIC), true);

        // Major 3 + Minor 5: collectKbEntries 强制 512KB 上限 + 跳过 symlink 根目录 + 跳过 node_modules
        const kbRoot = path.join(ws.dir, "kb-safe");
        const kbTarget = path.join(ws.dir, "kb-outside");
        const kbSymlink = path.join(ws.dir, "kb-symlink");
        await fs.mkdir(path.join(kbRoot, "node_modules"), { recursive: true });
        await fs.mkdir(kbTarget, { recursive: true });
        await fs.writeFile(path.join(kbRoot, "small.md"), "# 小文档\nKB_SAFE_INDEXED_NOTE\n", "utf-8");
        await fs.writeFile(path.join(kbRoot, "huge.md"), `# 超大文档\nKB_HUGE_IGNORED\n${"x".repeat(600 * 1024)}`, "utf-8");
        await fs.writeFile(path.join(kbRoot, "node_modules", "dep.md"), "# 依赖文档\nKB_NODE_MODULES_IGNORED\n", "utf-8");
        await fs.writeFile(path.join(kbTarget, "outside.md"), "# 外链目录\nKB_SYMLINK_ROOT_IGNORED\n", "utf-8");
        try {
          await fs.symlink(kbTarget, kbSymlink, process.platform === "win32" ? "junction" : "dir");
        } catch {}

        await syncWorkspaceIndex({ workspaceDir: ws.dir, kbDirs: [kbRoot, kbSymlink] });
        const safeKbHits = await searchAll({ query: "KB_SAFE_INDEXED_NOTE", kinds: ["kb"], kbDirs: [kbRoot, kbSymlink], workspaceDir: ws.dir });
        const hugeKbHits = await searchAll({ query: "KB_HUGE_IGNORED", kinds: ["kb"], kbDirs: [kbRoot, kbSymlink], workspaceDir: ws.dir });
        const symRootHits = await searchAll({ query: "KB_SYMLINK_ROOT_IGNORED", kinds: ["kb"], kbDirs: [kbRoot, kbSymlink], workspaceDir: ws.dir });
        assert.equal(safeKbHits.total, 1);
        assert.equal(hugeKbHits.total, 0, "collectKbEntries 必须拦截超过 512KB 的单文件");
        assert.equal(symRootHits.total, 0, "collectKbEntries 必须拦截符号链接/Junction 根目录");

        // Minor 5: retrieveBotStyleAndKb 走 walkFallback 时跳过 node_modules
        const styleBlock = await retrieveBotStyleAndKb(
          { id: "bot-kb-test", kbDirs: [kbRoot] },
          "KB_NODE_MODULES_IGNORED KB_SAFE_INDEXED_NOTE",
          { workspaceDir: ws.dir }
        );
        assert.equal(styleBlock.includes("KB_NODE_MODULES_IGNORED"), false, "node_modules 内文档绝不可进入上下文");

        // Major 4: isSystemDangerousRoot 在 macOS (darwin) 上大小写不敏感拦截 /System 与 /Library
        assert.equal(isSystemDangerousRoot("/System", "darwin"), true);
        assert.equal(isSystemDangerousRoot("/system/Library", "darwin"), true);
        assert.equal(isSystemDangerousRoot("/Library/Preferences", "darwin"), true);
        assert.equal(isSystemDangerousRoot("/Users/alice/Obsidian", "darwin"), false);

        // Minor 6: importMarkdownFolderReadOnly 对不存在的显式 botId 报错 BOT_NOT_FOUND
        const badBotImp = await importMarkdownFolderReadOnly({
          sourceDir: kbRoot,
          botId: "bot-non-existent-id",
          store,
          workspaceDir: ws.dir,
        });
        assert.equal(badBotImp.ok, false);
        assert.equal(badBotImp.error, "BOT_NOT_FOUND");

        // Major 6: syncBudgetPauseState 手动 isBackground: false 绝不清除当日已触发的后台熔断标记
        const pauseStore = createStarterStore();
        pauseStore.studio.modelRouting.dailyBudgetCap = 20;
        pauseStore.studio.modelRouting.dailyBackgroundCap = 2;
        const today = "2026-12-06";
        recordModelUsage({ store: pauseStore, bot: { id: "bot-diary", name: "日记师" }, modelId: "gemini-4-neon-low", taskType: "routine", isBackground: true, nowDate: today });
        recordModelUsage({ store: pauseStore, bot: { id: "bot-diary", name: "日记师" }, modelId: "gemini-4-neon-low", taskType: "routine", isBackground: true, nowDate: today });
        const bgSync = syncBudgetPauseState(pauseStore, { today, isBackground: true });
        assert.equal(bgSync.paused, true);
        assert.equal(pauseStore.studio.modelRouting.pausedByBudget, true);

        const manualSync = syncBudgetPauseState(pauseStore, { today, isBackground: false });
        assert.equal(manualSync.paused, true, "同日手动调用 syncBudgetPauseState(isBackground: false) 不得误清除后台熔断");
        assert.equal(pauseStore.studio.modelRouting.pausedByBudget, true);

        const nextDaySync = syncBudgetPauseState(pauseStore, { today: "2026-12-07", isBackground: false });
        assert.equal(nextDaySync.paused, false, "次日日期变更应自然恢复");
        assert.equal(pauseStore.studio.modelRouting.pausedByBudget, false);
      });

      // Major 2 & Major 5 MCP 实测：catchup_digest 先过滤私密再截断 + 全私密返回空态；update_studio 严校注入与内部字段
      await fs.writeFile(
        path.join(ws.dir, "state", "timeline.json"),
        JSON.stringify([
          ...Array.from({ length: 22 }, (_, i) => ({
            id: `tl-priv-${i}`,
            date: "2026-12-01",
            domain: "records",
            roleName: "日记师",
            relPath: "diaries/entries/2026-12-01.md",
            headline: `私密时间线 ${SECRET} #${i}`,
            bullets: [SECRET],
            unread: true,
          })),
          {
            id: "tl-pub-tail-1",
            date: "2026-11-30",
            domain: "records",
            roleName: "日记师",
            relPath: "diaries/entries/2026-11-30.md",
            headline: `第23条公开记录 ${PUBLIC}`,
            bullets: [PUBLIC],
            unread: true,
          },
        ]),
        "utf-8"
      );

      let mcp = null;
      try {
        mcp = await startMcpSession({
          workspaceDir: ws.dir,
          secretsFile: path.join(ws.dir, "_secrets.json"),
          env: {
            AGY_BIN: fake.binPath,
            FAKE_AGY_RESPONSE: JSON.stringify({
              trends: [{ title: "公开补课总结", source: "2026-11-30", actionTitle: "整理公开条目" }],
              pulse: "稳定推进",
              keywords: ["公开"],
            }),
          },
        });

        // 22 条私密排在前面，第 23 条为公开：必须先剔除私密再截断，绝不误报空态
        const mixedCatchup = (await mcp.callTool("app_calendar", { action: "catchup_digest" })).result.structuredContent;
        assert.equal(mixedCatchup.ok, true);
        assert.equal(mixedCatchup.empty || false, false);
        assert.equal(mixedCatchup.unreadCount, 1);
        assert.deepEqual(mixedCatchup.digest.coveredIds, ["tl-pub-tail-1"]);

        // 全私密条目（即使传 explicit items）返回 top-level empty: true
        const allPrivCatchup = (
          await mcp.callTool("app_calendar", {
            action: "catchup_digest",
            items: [{ id: "tl-priv-only", date: "2026-12-01", relPath: "diaries/entries/2026-12-01.md", unread: true, headline: SECRET }],
          })
        ).result.structuredContent;
        assert.equal(allPrivCatchup.ok, true);
        assert.equal(allPrivCatchup.empty, true);
        assert.equal(allPrivCatchup.unreadCount, 0);
        assert.equal(allPrivCatchup.digest, null);

        // Major 5: update_studio 校验原型污染 / 非法 ID / 非法预算数值 / 内部只读字段不可被覆盖 / backgroundModel 强制低档
        const protoPayload = JSON.parse('{"customModels":[{"id":"ok-id","__proto__":{"polluted":true}}]}');
        const badProtoRes = (await mcp.callTool("app_studio_config", { action: "update_studio", data: protoPayload })).result.structuredContent;
        assert.equal(badProtoRes.ok, false);
        assert.equal(badProtoRes.error, "INVALID_CUSTOM_MODEL_ITEM");

        const badIdRes = (
          await mcp.callTool("app_studio_config", { action: "update_studio", data: { customModels: [{ id: "../evil id!" }] } })
        ).result.structuredContent;
        assert.equal(badIdRes.ok, false);
        assert.equal(badIdRes.error, "INVALID_MODEL_ID");

        const routingProtect = (
          await mcp.callTool("app_studio_config", {
            action: "update_studio",
            data: {
              modelRouting: {
                dailyBudgetCap: "abc",
                dailyBackgroundCap: "Infinity",
                backgroundModel: "claude-opus-4-6-xhigh",
                pausedByBudget: true,
                dailyUsage: { "2099-01-01": { totalCalls: 999 } },
                usageStats: { evilBot: { total: 999 } },
              },
            },
          })
        ).result.structuredContent;
        assert.equal(routingProtect.ok, true);
        assert.equal(routingProtect.studio.modelRouting.dailyBudgetCap, null);
        assert.equal(routingProtect.studio.modelRouting.dailyBackgroundCap, null);
        assert.equal(routingProtect.studio.modelRouting.backgroundModel, "gemini-4-neon-low");
        assert.equal(Boolean(routingProtect.studio.modelRouting.pausedByBudget), false);
        assert.equal(Boolean(routingProtect.studio.modelRouting.dailyUsage?.["2099-01-01"]), false);
        assert.equal(Boolean(routingProtect.studio.modelRouting.usageStats?.evilBot), false);
      } finally {
        await mcp?.close();
      }

      // Major 7 + Minor 8 + Minor 9: Onboarding Escape/Tab 焦点陷阱 & 焦点归还 + 动态模型池徽章 + 侧栏默认标题“个人工作台”
      await withDom(async (dom) => {
        mountShell();
        const opener = document.createElement("button");
        opener.id = "test-opener-btn";
        opener.textContent = "打开引导";
        document.body.appendChild(opener);
        opener.focus();
        assert.equal(document.activeElement, opener);

        const uiState = createInitialState();
        uiState.studio = createStarterStore().studio;
        uiState.bots = createStarterStore().bots;
        uiState.rolePacks = ROLE_PACKS;
        uiState.models = [
          { id: "gemini-4-neon-medium", label: "Gemini 4 Neon", pool: "gemini" },
          { id: "claude-sonnet-5-5-medium", label: "Claude 5.5", pool: "claude" },
          { id: "gpt-4o-mini", label: "GPT-4o Mini", pool: "gpt" },
          { id: "deepseek-r1", label: "DeepSeek R1", pool: "other" },
        ];

        // Minor 9: 侧栏在无预设与无角色包时展示“个人工作台”
        const sbHtml = renderSidebarHtml(uiState);
        assert.match(sbHtml, /个人工作台/);
        assert.equal(sbHtml.includes("内容创作"), false);

        // Minor 8: modals 下拉正确显示 Gemini / Claude / GPT / Custom 徽章
        uiState.modal = { kind: "bot", botId: null };
        const modHtml = renderModal(uiState);
        assert.match(modHtml, /GPT-4o Mini · GPT/);
        assert.match(modHtml, /DeepSeek R1 · Custom/);
        uiState.modal = null;

        // Major 7: 4 步引导弹窗 Tab 循环与 Escape 跳过及焦点归还
        const rerender = () => {
          renderOnboardingHost({ app: null, state: uiState, renderAll: rerender, refreshBootstrap: async () => {} });
        };
        bindGlobalShortcuts({ state: uiState, renderAll: rerender, renderModalHost: () => {}, renderDrawerDOM: () => {}, renderHeaderDOM: () => {}, renderSidebarDOM: () => {} });
        rerender();

        const dlg = document.querySelector("#gb-onb-mask .gb-modal");
        assert.ok(dlg);
        assert.equal(dlg.contains(document.activeElement), true, "引导打开后焦点应进入弹窗内部");

        const focusables = [...dlg.querySelectorAll("button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled])")];
        assert.ok(focusables.length >= 2);
        focusables[focusables.length - 1].focus();
        dlg.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
        assert.equal(document.activeElement, focusables[0], "末项 Tab 应循环回到首个可聚焦控件");

        focusables[0].focus();
        dlg.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
        assert.equal(document.activeElement, focusables[focusables.length - 1], "首项 Shift+Tab 应回绕到末尾控件");

        // 全局 Escape 优先级最高，直接跳过引导并把焦点归还给 opener
        document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        assert.equal(uiState.studio.onboardingDismissed, true);
        assert.equal(document.querySelector("#gb-onb-mask"), null);
        assert.equal(document.activeElement, opener, "关闭引导后必须把焦点归还给触发元素");

        // Major 2 前端联动：view-calendar 点击总结前过滤 private 日记条，且返回 empty 时不渲染批量标已读按钮
        const calHost = document.getElementById("gb-main-host");
        uiState.view = "calendar";
        uiState.calMonth = "2026-12";
        uiState.calData = {
          yearMonth: "2026-12",
          availableMonths: ["2026-12"],
          diaryMetaByDate: {
            "2026-12-01": { relPath: "diaries/entries/2026-12-01.md", private: true },
          },
          days: {
            "2026-12-01": [{ id: "cal-priv-1", date: "2026-12-01", relPath: "diaries/entries/2026-12-01.md", unread: true, kind: "diary" }],
          },
          unreadStats: { count: 1 },
        };
        const calCalls = [];
        const calApp = {
          callServerTool: async ({ name, arguments: args }) => {
            calCalls.push({ name, args });
            return {
              structuredContent: {
                ok: true,
                empty: true,
                unreadCount: 0,
                digest: null,
                message: "当前没有可公开汇总的未读条目",
              },
            };
          },
        };
        const renderCal = () => {
          calHost.innerHTML = `<div class="gb-stage-scroll" id="gb-stage-scroll">${renderCalendarView(uiState)}</div>`;
          bindCalendarView({ app: calApp, state: uiState, renderMain: renderCal, renderSidebarDOM: () => {}, selectThread: () => {}, showToast: () => {} });
        };
        renderCal();
        calHost.querySelector("#cal-gen-digest").click();
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(calCalls.length, 1);
        assert.equal(Boolean(calCalls[0].args.items?.length), false, "私密未读日记不得作为 explicit items 传给 catchup_digest");
        assert.equal(uiState.calDigest?.empty, true);
        assert.equal(calHost.querySelector("#cal-digest-mark-read"), null, "全私密空态不得渲染批量标已读按钮");
      });
    } finally {
      closeAllIndexDbs();
      await fake.cleanup();
      await ws.cleanup();
    }
  });

  it("8. Re-Reviewer Major 1–2 与 Minor 1–5 专项回归验证", async () => {
    const ws = await createTmpWorkspace({ prefix: "gb-p8-re2-" });
    const fake = await createAuditedFakeAgy(path.join(ws.dir, "_fake"));
    const SECRET_NESTED = "SECRET_NESTED_SUBDIR_888";
    const SECRET_HIST = "SECRET_THREAD_PAIR_HIST_555";

    try {
      await withEnv({ GEMINIBOT_WORKSPACE: ws.dir, AGY_BIN: fake.binPath }, async () => {
        await fs.mkdir(path.join(ws.dir, "diaries", "entries", "2026", "sub"), { recursive: true });
        await fs.mkdir(path.join(ws.dir, "state"), { recursive: true });

        await fs.writeFile(
          path.join(ws.dir, "diaries", "entries", "2026-12-01.md"),
          `---\ndate: 2026-12-01\ntags: [私密]\nprivate: true\n---\n# 2026-12-01\n\n${SECRET_HIST}\n`,
          "utf-8"
        );
        await fs.writeFile(
          path.join(ws.dir, "diaries", "entries", "2026", "sub", "2026-12-02.md"),
          `---\ndate: 2026-12-02\ntags: [深层私密]\nprivate: true\n---\n# 深层秘密\n\n${SECRET_NESTED}\n`,
          "utf-8"
        );
        await fs.writeFile(
          path.join(ws.dir, "diaries", "entries", "2026-12-04.md"),
          `---\ndate: 2026-12-04\ntags: [公开]\nprivate: false\n---\n# 公开复盘\n\nPUBLIC_RE2_ITEM\n`,
          "utf-8"
        );

        // 写入含子目录私密日记 relPath 的时间线
        await fs.writeFile(
          path.join(ws.dir, "state", "timeline.json"),
          JSON.stringify([
            {
              id: "tl-nested-priv",
              date: "2026-12-02",
              domain: "records",
              roleName: "日记师",
              relPath: "diaries/entries/2026/sub/2026-12-02.md",
              headline: `嵌套秘密事件 ${SECRET_NESTED}`,
              bullets: [SECRET_NESTED],
              unread: true,
            },
            {
              id: "tl-pub-ok",
              date: "2026-12-04",
              domain: "records",
              roleName: "日记师",
              relPath: "diaries/entries/2026-12-04.md",
              headline: "公开常规记录 PUBLIC_RE2_ITEM",
              bullets: ["PUBLIC_RE2_ITEM"],
              unread: true,
            },
          ]),
          "utf-8"
        );

        // Minor 1: isPrivateDiaryRef 兼容 diary: 与 diary:file: 前缀并折叠冗余 // 与 /./
        const privSet = await getPrivateDiaryRelPaths(ws.dir);
        assert.equal(isPrivateDiaryRef({ id: "diary:diaries/entries/2026-12-01.md" }, privSet), true);
        assert.equal(isPrivateDiaryRef({ id: "diary:file:diaries/entries/2026-12-01.md" }, privSet), true);
        assert.equal(isPrivateDiaryRef("diaries//entries/./2026-12-01.md", privSet), true);
        assert.equal(isPrivateDiaryRef("diaries//entries/./2026/sub/2026-12-02.md", privSet), true);

        // Minor 2: generateAtlasProposal 与 computeMonthlyInsights 使用递归私密集合过滤子目录 timeline
        const insights = await computeMonthlyInsights({ yearMonth: "2026-12", excludePrivate: true, workspaceDir: ws.dir });
        assert.equal(insights.highlights.some((h) => String(h.headline || "").includes(SECRET_NESTED)), false);
        assert.equal(insights.diaryCount, 1);

        const store = createStarterStore();
        const propPrompts = [];
        await generateAtlasProposal({
          store,
          workspaceDir: ws.dir,
          runAgyStream: async (opts) => {
            propPrompts.push(String(opts?.prompt || ""));
            return { response: JSON.stringify({ headline: "公开画像", summary: "ok", changes: [] }) };
          },
        });
        assert.equal(propPrompts.length, 1);
        assert.equal(propPrompts[0].includes(SECRET_NESTED), false, "generateAtlasProposal 绝不可纳入子目录私密时间线");
        assert.equal(propPrompts[0].includes("PUBLIC_RE2_ITEM"), true);

        // Minor 3: runBotDmTurn 在 isRoutine / isGuest 时过滤历史私密日记对；runMasterOrchestratorTurn 成对过滤 feishu-master
        const routineThreads = {
          "bot-diary": [
            { id: "r-u1", sender: "user", text: "ROUTINE_PUBLIC_USER_HIST", ts: Date.parse("2026-12-04T09:00:00Z") },
            {
              id: "r-b1",
              sender: "bot",
              senderName: "日记师",
              text: "ROUTINE_PUBLIC_BOT_HIST",
              ts: Date.parse("2026-12-04T09:01:00Z"),
              cards: [{ kind: "diary", relPath: "diaries/entries/2026-12-04.md" }],
            },
            { id: "r-u2", sender: "user", text: `ROUTINE_PRIV_USER_${SECRET_HIST}`, ts: Date.parse("2026-12-01T09:00:00Z") },
            {
              id: "r-b2",
              sender: "bot",
              senderName: "日记师",
              text: `ROUTINE_PRIV_BOT_${SECRET_HIST}`,
              ts: Date.parse("2026-12-01T09:01:00Z"),
              cards: [{ kind: "diary", relPath: "diaries/entries/2026-12-01.md" }],
            },
          ],
        };
        await runBotDmTurn({
          store,
          threads: routineThreads,
          persistStore: async () => {},
          activeJobs: new Map(),
          getViewingThreadId: () => "bot-diary",
          botId: "bot-diary",
          userText: "例行复盘总结",
          isRoutine: true,
        });
        const rtAudit = await fake.readAudit();
        const rtPrompt = rtAudit[rtAudit.length - 1].args.join(" ");
        assert.equal(rtPrompt.includes(SECRET_HIST), false, "例行任务 history 绝不可携带私密日记问答对");
        assert.equal(rtPrompt.includes("ROUTINE_PUBLIC_BOT_HIST"), true);

        const masterPrompts = [];
        await runMasterOrchestratorTurn({
          store,
          threads: {
            "feishu-master": [
              { id: "m-u1", sender: "user", text: `MASTER_PAIR_USER_${SECRET_HIST}`, ts: Date.parse("2026-12-01T10:00:00Z") },
              {
                id: "m-b1",
                sender: "bot",
                text: `MASTER_PAIR_BOT_${SECRET_HIST}`,
                ts: Date.parse("2026-12-01T10:01:00Z"),
                cards: [{ kind: "diary", relPath: "diaries/entries/2026-12-01.md" }],
              },
              { id: "m-u2", sender: "user", text: "MASTER_SAFE_MSG", ts: Date.parse("2026-12-04T10:00:00Z") },
            ],
          },
          userText: "今天安排如何",
          workspaceDir: ws.dir,
          runAgyStreamFn: async (opts) => {
            masterPrompts.push(String(opts?.prompt || ""));
            return { response: JSON.stringify({ mode: "reply", reply: "已汇总" }) };
          },
        });
        assert.equal(masterPrompts[0].includes(SECRET_HIST), false, "feishu-master 历史必须成对剔除关联 user 与 bot 私密回合");
        assert.equal(masterPrompts[0].includes("MASTER_SAFE_MSG"), true);

        // Minor 4 (Feishu): mode === "reply" 记账后立即调用 persistStore
        let feishuPersisted = 0;
        const feishuReplies = [];
        await withEnv({ FAKE_AGY_RESPONSE: JSON.stringify({ mode: "reply", reply: "飞书主控已直回" }) }, async () => {
          await dispatchFeishuMessage({
            store,
            threads: {},
            persistStore: async () => {
              feishuPersisted += 1;
            },
            persistThread: async () => {},
            activeJobs: new Map(),
            getViewingThreadId: () => "feishu-master",
            text: "帮我看看今天总体情况",
            replyFn: async (r) => feishuReplies.push(r),
          });
        });
        assert.equal(feishuReplies.length, 1);
        assert.equal(feishuPersisted >= 1, true, "飞书主控直回记账后必须调用 persistStore 落盘");

        // Major 1: macOS (darwin) 下 searchAll kbRoot 大小写一致（混合大小写 kbDir 命中不丢弃）
        const darwinRootMixed = "/Users/Alice/MixedVault";
        const darwinHash = computeKbRootHash(darwinRootMixed, "darwin");
        await upsertKbEntriesReadOnly({
          workspaceDir: ws.dir,
          realRoot: darwinRootMixed,
          rootHash: darwinHash,
          entries: [
            {
              docId: `kb:${darwinHash}:case-note.md`,
              kind: "kb",
              group: "知识库",
              relPath: "case-note.md",
              absPath: `${darwinRootMixed}/case-note.md`,
              fileName: "case-note.md",
              kbDir: darwinRootMixed,
              kbHash: darwinHash,
              mtimeMs: Date.now(),
              sizeBytes: 42,
              raw: "# Darwin Case\nDARWIN_MIXED_CASE_KB_HIT_OK\n",
            },
          ],
        });
        const darwinHits = await searchAll({
          query: "DARWIN_MIXED_CASE_KB_HIT_OK",
          kinds: ["kb"],
          kbDirs: ["/users/alice/mixedvault"],
          workspaceDir: ws.dir,
          platform: "darwin",
        });
        assert.equal(darwinHits.total, 1, "darwin 下混合大小写 kbDir 元数据必须精准命中");
      });

      // Major 2 + Minor 4 (catchup_digest BUDGET_LIMIT_REACHED persistStore) MCP 实测
      let mcp = null;
      try {
        mcp = await startMcpSession({
          workspaceDir: ws.dir,
          secretsFile: path.join(ws.dir, "_secrets.json"),
          env: {
            AGY_BIN: fake.binPath,
            FAKE_AGY_RESPONSE: JSON.stringify({
              trends: [{ title: "公开进度", source: "2026-12-04", actionTitle: "继续" }],
              pulse: "稳定",
              keywords: ["公开"],
            }),
          },
        });

        // 2a. defaultModel 注入非法模型 ID 被拒
        const badDef = (
          await mcp.callTool("app_studio_config", { action: "update_studio", data: { defaultModel: "bad model id\n--inject" } })
        ).result.structuredContent;
        assert.equal(badDef.ok, false);
        assert.equal(badDef.error, "INVALID_MODEL_ID");

        // 2b. backgroundModel 注入非法控制符即使带 -low 后缀也必须被拦截收敛
        const badBg = (
          await mcp.callTool("app_studio_config", { action: "update_studio", data: { modelRouting: { backgroundModel: "evil --inject\n-low" } } })
        ).result.structuredContent;
        assert.equal(badBg.ok, true);
        assert.equal(badBg.studio.modelRouting.backgroundModel, "gemini-4-neon-low");

        // 2c. 同批传入 customModels([{ id: "my-fast-model", tier: "low" }]) + backgroundModel: "my-fast-model" 必须成功生效
        const customBgOk = (
          await mcp.callTool("app_studio_config", {
            action: "update_studio",
            data: {
              customModels: [{ id: "my-fast-model", label: "My Fast", tier: "low" }],
              modelRouting: { backgroundModel: "my-fast-model" },
            },
          })
        ).result.structuredContent;
        assert.equal(customBgOk.ok, true);
        assert.equal(customBgOk.studio.modelRouting.backgroundModel, "my-fast-model");

        // Minor 4: catchup_digest 在 BUDGET_LIMIT_REACHED 时也会落盘熔断标志 pausedByBudget: true
        await mcp.callTool("app_studio_config", {
          action: "update_studio",
          data: { modelRouting: { dailyBudgetCap: 1, dailyBackgroundCap: 1 } },
        });
        // 先跑一次合法 catchup_digest 耗尽唯一 1 次额度，再触发第二次触顶
        const firstDig = (await mcp.callTool("app_calendar", { action: "catchup_digest" })).result.structuredContent;
        assert.equal(firstDig.ok, true);
        const secondDig = (await mcp.callTool("app_calendar", { action: "catchup_digest" })).result.structuredContent;
        assert.equal(secondDig.ok, false);

        const usageAfterCap = (await mcp.callTool("app_studio_config", { action: "get_usage" })).result.structuredContent;
        assert.equal(usageAfterCap.budget.pausedByBudget, true);
        const persistedRaw = JSON.parse(await fs.readFile(path.join(ws.dir, "state", "store.json"), "utf-8"));
        assert.equal(persistedRaw.studio.modelRouting.pausedByBudget, true, "BUDGET_LIMIT_REACHED 后必须立即 persistStore 落盘熔断状态");
      } finally {
        await mcp?.close();
      }

      // Minor 5: 引导弹窗打开期间拦截 Cmd/Ctrl+K，防止底层误弹命令面板
      await withDom(async (dom) => {
        mountShell();
        const uiState = createInitialState();
        uiState.studio = createStarterStore().studio;
        uiState.bots = createStarterStore().bots;
        let modalRendered = 0;
        const rerender = () => {
          renderOnboardingHost({ app: null, state: uiState, renderAll: rerender, refreshBootstrap: async () => {} });
        };
        bindGlobalShortcuts({
          state: uiState,
          renderAll: rerender,
          renderModalHost: () => {
            modalRendered += 1;
          },
          renderDrawerDOM: () => {},
          renderHeaderDOM: () => {},
          renderSidebarDOM: () => {},
        });
        rerender();
        assert.ok(document.querySelector("#gb-onb-mask"));
        document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
        assert.equal(uiState.modal, null, "引导打开时 Ctrl/Cmd+K 绝不可打开命令面板");
        assert.equal(modalRendered, 0);
      });
    } finally {
      closeAllIndexDbs();
      await fake.cleanup();
      await ws.cleanup();
    }
  });
});
