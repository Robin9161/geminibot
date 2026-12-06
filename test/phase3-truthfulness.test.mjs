import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";

import { renderDrawerInner } from "../src/drawer.js";
import {
  addArtifact,
  addTopicCard,
  appendTimelineEntry,
  applyStructuredTags,
  extractMagazineMeta,
  getBeijingDate,
  getCalendarMonthData,
  listMdFiles,
  loadTopicCards,
  normalizeValidDateStr,
  parseDiaryFrontmatter,
  readDrawerDoc,
  saveDrawerDoc,
  serializeDiaryFrontmatter,
  setDiaryMood,
  splitDiarySections,
} from "../src/drawer-store.mjs";
import { validateToolArgs } from "../src/lib/tool-schema.mjs";
import {
  applyAtlasProposal,
  calibrateAtlasItem,
  computeMonthlyInsights,
  formatAtlasForPrompt,
  generateAtlasProposal,
  generateMonthlyNarrative,
  loadPersonaAtlas,
  markAtlasAutoProposeDate,
  savePersonaAtlas,
  verifyEvidence,
} from "../src/persona-store.mjs";
import { generateCatchupDigest } from "../src/runner.mjs";
import { bindAtlasView, renderAtlasView } from "../src/view-atlas.js";
import { renderCalendarView } from "../src/view-calendar.js";
import { renderTodayView } from "../src/view-today.js";
import { createFakeAgy } from "./helpers/fake-agy.mjs";
import { createTmpWorkspace } from "./helpers/tmp-workspace.mjs";

const ROOT_DIR = path.resolve(import.meta.dirname, "..");

async function startMcpSession({ workspaceDir, env = {}, timeoutMs = 15_000 }) {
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
        reject(new Error(`MCP timeout on ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  async function init() {
    const res = await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "phase3-test", version: "1.0.0" },
    });
    sendRaw({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
    return res;
  }

  async function callTool(name, args = {}) {
    return request("tools/call", { name, arguments: args });
  }

  async function close() {
    for (const { timer } of pending.values()) clearTimeout(timer);
    pending.clear();
    try {
      proc.stdin.end();
    } catch {}
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try {
          proc.kill();
        } catch {}
        resolve();
      }, 1500);
      proc.once("close", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  await init();
  return { callTool, close };
}

async function withWorkspace(fn) {
  const ws = await createTmpWorkspace();
  const prevWs = process.env.GEMINIBOT_WORKSPACE;
  process.env.GEMINIBOT_WORKSPACE = ws.dir;
  try {
    return await fn(ws);
  } finally {
    if (prevWs === undefined) delete process.env.GEMINIBOT_WORKSPACE;
    else process.env.GEMINIBOT_WORKSPACE = prevWs;
    await ws.cleanup();
  }
}

describe("Phase 3 · 自我认知内容真实性", () => {
  it("1. 新工作区初始画像全空、onboardingPending=true、无预置假选题", async () => {
    await withWorkspace(async () => {
      const store = {
        studio: { userProfile: { nickname: "测试主人", globalRules: "不要预置", currentFocus: "聚焦" } },
        bots: [
          { id: "b-diary", name: "日记师", drawerKind: "diary" },
          { id: "b-reflect", name: "反思师", drawerKind: "reflect" },
          { id: "b-topic", name: "选题师", drawerKind: "topic" },
        ],
      };

      const atlas = await loadPersonaAtlas(store);
      assert.equal(atlas.headline, "");
      assert.equal(atlas.onboardingPending, true);
      assert.deepEqual(atlas.sections, { traits: [], values: [], taste: [], evolution: [], patterns: [] });
      assert.deepEqual(atlas.deletedItems, []);
      assert.equal(atlas.pendingProposal, null);

      const promptAtlas = formatAtlasForPrompt(atlas, store.bots[0]);
      assert.equal(promptAtlas, "");

      const topics = await loadTopicCards();
      assert.deepEqual(topics, []);
    });
  });

  it("2. formatAtlasForPrompt 严格仅注入 confirmed/corrected 且未软删除条目", () => {
    const atlas = {
      headline: "这是总体素描",
      sections: {
        traits: [
          { id: "1", title: "可信特质A", status: "confirmed", privateOnly: false, userNote: "备注1" },
          { id: "2", title: "建议特质B", status: "suggested", privateOnly: false },
          { id: "3", title: "旧活跃特质C", status: "active", privateOnly: false },
          { id: "4", title: "过去特质D", status: "archived_past", privateOnly: false },
          { id: "5", title: "已软删特质E", status: "confirmed", deletedAt: "2026-12-01", privateOnly: false },
        ],
        values: [
          { id: "6", title: "校准原则F", status: "corrected", privateOnly: false },
          { id: "7", title: "私密原则G", status: "confirmed", privateOnly: true },
        ],
        taste: [{ id: "8", title: "未确认审美H", status: "suggested", privateOnly: false }],
        evolution: [{ id: "9", title: "旧演进I", status: "active", privateOnly: false }],
      },
    };

    const topicPrompt = formatAtlasForPrompt(atlas, { drawerKind: "topic" });
    assert.match(topicPrompt, /可信特质A（主人校准：备注1）/);
    assert.match(topicPrompt, /校准原则F/);
    assert.doesNotMatch(topicPrompt, /建议特质B/);
    assert.doesNotMatch(topicPrompt, /旧活跃特质C/);
    assert.doesNotMatch(topicPrompt, /过去特质D/);
    assert.doesNotMatch(topicPrompt, /已软删特质E/);
    assert.doesNotMatch(topicPrompt, /私密原则G/);
    assert.doesNotMatch(topicPrompt, /未确认审美H/);
    assert.doesNotMatch(topicPrompt, /旧演进I/);

    const reflectPrompt = formatAtlasForPrompt(atlas, { drawerKind: "reflect" });
    assert.match(reflectPrompt, /私密原则G/);

    // 全部都是不可信状态时，即使 headline 非空也不注入
    const untrustedOnly = {
      headline: "空洞概括",
      sections: {
        traits: [{ id: "1", title: "假特质", status: "suggested" }],
        values: [{ id: "2", title: "假原则", status: "active" }],
        taste: [{ id: "3", title: "过去品味", status: "archived_past" }],
        evolution: [{ id: "4", title: "已删演进", status: "confirmed", deletedAt: "2026-12-01" }],
      },
    };
    assert.equal(formatAtlasForPrompt(untrustedOnly, { drawerKind: "diary" }), "");
  });

  it("3. 模型失败或非法 JSON 时，三大生成接口均返回 ok:false, degraded:true 且绝不产生假模板（含真实 MCP + fake-agy）", async () => {
    await withWorkspace(async (ws) => {
      const existingProp = {
        generatedAt: "2026-12-01",
        headline: "已有",
        summary: "保留已有",
        changes: [{ id: "keep-1", section: "traits", title: "保留项", detail: "d", evidence: [] }],
      };
      await savePersonaAtlas({
        version: 1,
        updatedAt: "2026-12-01",
        headline: "",
        onboardingPending: true,
        sections: { traits: [], values: [], taste: [], evolution: [] },
        deletedItems: [],
        pendingProposal: existingProp,
      });

      const store = { studio: { userProfile: {} }, bots: [] };

      // 3a. generateAtlasProposal 抛出错误
      const failRes1 = await generateAtlasProposal({
        store,
        runAgyStream: async () => {
          throw new Error("MODEL_DOWN");
        },
      });
      assert.equal(failRes1.ok, false);
      assert.equal(failRes1.degraded, true);
      assert.match(failRes1.error, /MODEL_DOWN/);
      assert.equal(failRes1.atlas.pendingProposal.changes[0].id, "keep-1");
      assert.doesNotMatch(JSON.stringify(failRes1), /潮玩/);

      // 3b. generateAtlasProposal 返回非法 JSON
      const failRes2 = await generateAtlasProposal({
        store,
        runAgyStream: async () => ({ response: "这里不是合法JSON输出" }),
      });
      assert.equal(failRes2.ok, false);
      assert.equal(failRes2.degraded, true);
      assert.equal((await loadPersonaAtlas(store)).pendingProposal.changes[0].id, "keep-1");
      assert.doesNotMatch(JSON.stringify(failRes2), /潮玩/);

      // 3c. generateMonthlyNarrative 失败与空回复
      const ins = await computeMonthlyInsights({ yearMonth: "2026-12", store });
      const narFail = await generateMonthlyNarrative({
        insights: ins,
        runAgyStream: async () => {
          throw new Error("NAR_ERROR");
        },
      });
      assert.equal(narFail.ok, false);
      assert.equal(narFail.degraded, true);
      assert.equal(narFail.narrative, null);

      const narEmpty = await generateMonthlyNarrative({
        insights: ins,
        runAgyStream: async () => ({ response: "   " }),
      });
      assert.equal(narEmpty.ok, false);
      assert.equal(narEmpty.degraded, true);
      assert.equal(narEmpty.narrative, null);

      // 3d. generateCatchupDigest 空数组返回 empty，非空数组失败返回 degraded
      const digEmpty = await generateCatchupDigest({ items: [], rangeLabel: "空区间" });
      assert.equal(digEmpty.ok, true);
      assert.equal(digEmpty.empty, true);

      const digFail = await generateCatchupDigest({
        items: [{ date: "2026-12-05", roleName: "日记师", domain: "records", headline: "测试记录" }],
        rangeLabel: "12月",
        runAgyStreamFn: async () => ({ response: "{not-json" }),
      });
      assert.equal(digFail.ok, false);
      assert.equal(digFail.degraded, true);
      assert.equal(digFail.trends, undefined);

      // 3e. 端到端 MCP Server + fake-agy error 模式
      const fake = await createFakeAgy({ config: { mode: "error", exitCode: 1 } });
      const mcp = await startMcpSession({
        workspaceDir: ws.dir,
        env: fake.buildEnv({ AGY_BIN: fake.scriptPath }),
      });
      try {
        const mcpProp = (await mcp.callTool("app_persona", { action: "propose" })).result.structuredContent;
        assert.equal(mcpProp.ok, false);
        assert.equal(mcpProp.degraded, true);
        assert.doesNotMatch(JSON.stringify(mcpProp), /潮玩/);

        const mcpNar = (await mcp.callTool("app_insights", { action: "narrative", yearMonth: "2026-12" })).result.structuredContent;
        assert.equal(mcpNar.ok, false);
        assert.equal(mcpNar.degraded, true);
        assert.equal(mcpNar.narrative, null);

        const mcpDig = (
          await mcp.callTool("app_calendar", {
            action: "catchup_digest",
            items: [{ date: "2026-12-05", roleName: "日记师", domain: "records", headline: "测试记录", unread: true }],
          })
        ).result.structuredContent;
        assert.equal(mcpDig.ok, false);
        assert.equal(mcpDig.degraded, true);
        assert.equal(mcpDig.digest, null);
      } finally {
        await mcp.close();
        await fake.cleanup();
      }
    });
  });

  it("4. verifyEvidence 核验真实原文、拦截篡改引文/缺失或越权路径，并标记 unverified 提案", async () => {
    await withWorkspace(async (ws) => {
      const diaryRel = "diaries/entries/2026-12-05.md";
      const diaryAbs = path.join(ws.dir, diaryRel);
      await fs.mkdir(path.dirname(diaryAbs), { recursive: true });
      await fs.writeFile(
        diaryAbs,
        `---
date: 2026-12-05
tags: ["产品思考"]
mood: 4
private: false
sources: []
---

# 2026-12-05（周六）

## 日记师整理版
今天和团队梳理了最小可行闭环，先用真实样本验证核心路径，再逐步补齐外围能力。

## 你的原话记录
> 我觉得“先做出最小可用版本”比空想一万遍更有安全感，真实数据跑起来之后自然就能知道到底哪里卡住了。
`,
        "utf-8"
      );

      // 真实原文（含标点空格归一化 & 长引文前40字匹配）
      const okEv1 = await verifyEvidence({
        date: "2026-12-05",
        source: "日记师",
        relPath: diaryRel,
        quote: "我觉得先做出最小可用版本比空想一万遍更有安全感 真实数据跑起来之后自然就能知道到底哪里卡住了（追加备注）",
      });
      assert.equal(okEv1.verified, true);

      // 篡改引文
      const badQuoteEv = await verifyEvidence({
        date: "2026-12-05",
        source: "日记师",
        relPath: diaryRel,
        quote: "我最喜欢在周末熬夜拼装潮玩模型",
      });
      assert.equal(badQuoteEv.verified, false);

      // 引文过短（归一化不足4字）
      const shortEv = await verifyEvidence({
        relPath: diaryRel,
        quote: "今天！",
      });
      assert.equal(shortEv.verified, false);

      // 文件不存在
      const missingFileEv = await verifyEvidence({
        relPath: "diaries/entries/2099-01-01.md",
        quote: "不存在的文件内容",
      });
      assert.equal(missingFileEv.verified, false);

      // 缺失 relPath
      const noPathEv = await verifyEvidence({
        quote: "我觉得先做出最小可用版本",
      });
      assert.equal(noPathEv.verified, false);

      // 越权路径：.. 穿越、state 目录、绝对路径
      for (const dangerous of ["../outside.md", "state/store.json", "/etc/passwd", "C:\\Windows\\win.ini", "diaries/.hidden.md"]) {
        const badPathEv = await verifyEvidence({
          relPath: dangerous,
          quote: "我觉得先做出最小可用版本",
        });
        assert.equal(badPathEv.verified, false, `必须拦截危险路径: ${dangerous}`);
      }

      // generateAtlasProposal 携带 relPath 到 prompt 并准确设置 ch.unverified
      let capturedPrompt = "";
      const propRes = await generateAtlasProposal({
        store: { studio: { userProfile: {} }, bots: [] },
        runAgyStream: async ({ prompt }) => {
          capturedPrompt = prompt;
          return {
            response: JSON.stringify({
              headline: "重实证与小步快跑",
              summary: "近况整理",
              changes: [
                {
                  id: "ch-real",
                  section: "values",
                  op: "add",
                  title: "先做出最小可用版本",
                  detail: "重实证验证",
                  evidence: [
                    {
                      date: "2026-12-05",
                      source: "日记",
                      relPath: diaryRel,
                      quote: "先做出最小可用版本比空想一万遍更有安全感",
                    },
                  ],
                },
                {
                  id: "ch-fake",
                  section: "traits",
                  op: "add",
                  title: "假推测特质",
                  detail: "无真实依据",
                  evidence: [
                    {
                      date: "2026-12-05",
                      source: "日记",
                      relPath: diaryRel,
                      quote: "完全捏造的一句话",
                    },
                  ],
                },
                {
                  id: "ch-noev",
                  section: "taste",
                  op: "add",
                  title: "无证据条目",
                  detail: "无证据",
                  evidence: [],
                },
              ],
            }),
          };
        },
      });

      assert.match(capturedPrompt, /diaries\/entries\/2026-12-05\.md/);
      assert.equal(propRes.ok, true);
      const changes = propRes.atlas.pendingProposal.changes;
      assert.equal(changes.find((c) => c.id === "ch-real").unverified, false);
      assert.equal(changes.find((c) => c.id === "ch-real").evidence[0].verified, true);
      assert.equal(changes.find((c) => c.id === "ch-fake").unverified, true);
      assert.equal(changes.find((c) => c.id === "ch-fake").evidence[0].verified, false);
      assert.equal(changes.find((c) => c.id === "ch-noev").unverified, true);

      // 4b. applyAtlasProposal 采纳后落地条目完整保留 evidence 及 verified 字段
      const appliedAtlas = await applyAtlasProposal(
        { studio: { userProfile: {} }, bots: [] },
        { acceptIds: ["ch-real"], rejectIds: ["ch-fake", "ch-noev"] }
      );
      const adopted = appliedAtlas.sections.values[0];
      assert.equal(adopted.title, "先做出最小可用版本");
      assert.equal(adopted.evidence.length, 1);
      assert.equal(adopted.evidence[0].relPath, diaryRel);
      assert.equal(adopted.evidence[0].verified, true);

      // 4c. 模型返回 changes: [] 时不写入阻塞性的空 pendingProposal，周日失败不标 lastAutoProposeDate，成功才锁内标记
      const emptyPropRes = await generateAtlasProposal({
        store: { studio: { userProfile: {} }, bots: [] },
        runAgyStream: async () => ({
          response: JSON.stringify({ headline: "暂无变化", summary: "平稳", changes: [] }),
        }),
      });
      assert.equal(emptyPropRes.ok, true);
      assert.equal(emptyPropRes.empty, true);
      assert.equal((await loadPersonaAtlas({ studio: {}, bots: [] })).pendingProposal, null);

      const failSunday = await generateAtlasProposal({
        store: { studio: {}, bots: [] },
        runAgyStream: async () => {
          throw new Error("SUNDAY_FAIL");
        },
      });
      assert.equal(failSunday.ok, false);
      assert.equal((await loadPersonaAtlas({ studio: {}, bots: [] })).lastAutoProposeDate, undefined);

      const markedAtlas = await markAtlasAutoProposeDate({ studio: {}, bots: [] }, "2026-12-06");
      assert.equal(markedAtlas.lastAutoProposeDate, "2026-12-06");
    });
  });

  it("5. 画像修订历史 revisions[]、软删除 deletedItems[]、restore_deleted 与超 30 天自动清理", async () => {
    await withWorkspace(async () => {
      const store = { studio: { userProfile: {} }, bots: [] };
      const afterAdd = await calibrateAtlasItem(store, {
        action: "add",
        section: "values",
        title: "初始标题V1",
        detail: "初始说明V1",
      });
      const itemId = afterAdd.sections.values[0].id;
      assert.equal(afterAdd.onboardingPending, false);

      // 连续两次 correct，验证 revisions[] 保留历史版本
      await calibrateAtlasItem(store, {
        action: "correct",
        section: "values",
        itemId,
        title: "修改标题V2",
        detail: "修改说明V2",
        userNote: "补充V2",
      });
      const afterV3 = await calibrateAtlasItem(store, {
        action: "correct",
        section: "values",
        itemId,
        title: "修改标题V3",
        detail: "修改说明V3",
        userNote: "补充V3",
      });
      const editedItem = afterV3.sections.values[0];
      assert.equal(editedItem.status, "corrected");
      assert.equal(editedItem.title, "修改标题V3");
      assert.equal(editedItem.revisions.length, 2);
      assert.equal(editedItem.revisions[0].title, "初始标题V1");
      assert.equal(editedItem.revisions[0].status, "confirmed");
      assert.equal(editedItem.revisions[1].title, "修改标题V2");
      assert.equal(editedItem.revisions[1].userNote, "补充V2");
      assert.equal(editedItem.revisions[1].status, "corrected");
      assert.ok(editedItem.revisions[1].editedAt);

      // 软删除 -> 进入 deletedItems[]
      const afterDel = await calibrateAtlasItem(store, {
        action: "delete",
        section: "values",
        itemId,
      });
      assert.equal(afterDel.sections.values.length, 0);
      assert.equal(afterDel.deletedItems.length, 1);
      assert.equal(afterDel.deletedItems[0].id, itemId);
      assert.equal(afterDel.deletedItems[0].section, "values");
      assert.ok(afterDel.deletedItems[0].deletedAt);
      assert.ok(afterDel.deletedItems[0].deletedTs);

      // restore_deleted 恢复回原 section，且保留修订历史
      const afterRestore = await calibrateAtlasItem(store, {
        action: "restore_deleted",
        section: "traits", // 即使前端误传了别的 section，也应按 deletedItems 记录的原 section 还原
        itemId,
      });
      assert.equal(afterRestore.deletedItems.length, 0);
      assert.equal(afterRestore.sections.values.length, 1);
      assert.equal(afterRestore.sections.values[0].title, "修改标题V3");
      assert.equal(afterRestore.sections.values[0].revisions.length, 2);
      assert.equal(afterRestore.sections.values[0].deletedAt, undefined);

      // 自动清理超过 30 天的 deletedItems
      const nowMs = Date.now();
      const atlasWithOld = await loadPersonaAtlas(store);
      atlasWithOld.deletedItems = [
        { id: "old-31d", title: "过期31天", section: "traits", deletedAt: "2026-10-01", deletedTs: nowMs - 31 * 86_400_000 },
        { id: "recent-5d", title: "保留5天", section: "traits", deletedAt: "2026-12-01", deletedTs: nowMs - 5 * 86_400_000 },
      ];
      await savePersonaAtlas(atlasWithOld);

      const afterPrune = await loadPersonaAtlas(store, { nowMs });
      assert.equal(afterPrune.deletedItems.length, 1);
      assert.equal(afterPrune.deletedItems[0].id, "recent-5d");

      // Zod schema 校验：restore_deleted 和 set_diary_mood
      assert.equal(validateToolArgs("app_persona", { action: "restore_deleted", itemId: "pa-1" }).ok, true);
      assert.equal(validateToolArgs("app_persona", { action: "restore_deleted" }).ok, false);
      assert.equal(validateToolArgs("app_drawer", { action: "set_diary_mood", date: "2026-12-05", mood: 4 }).ok, true);
      assert.equal(validateToolArgs("app_drawer", { action: "set_diary_mood", relPath: "diaries/entries/2026-12-05.md", mood: null }).ok, true);
      assert.equal(validateToolArgs("app_drawer", { action: "set_diary_mood", date: "2026-12-05", mood: 6 }).ok, false);
      assert.equal(validateToolArgs("app_drawer", { action: "set_diary_mood", mood: 3 }).ok, false);
    });
  });

  it("6. 日记 Frontmatter、splitDiarySections 多段双栏、日期严格校验、只读汇编与任意年份抽取", async () => {
    await withWorkspace(async (ws) => {
      // 6a. 日期严格校验 normalizeValidDateStr（含 ../evil 越权字符串回退并记录 warn 日志）
      const fb = "2026-12-05";
      assert.equal(normalizeValidDateStr("2026/12/05", fb), "2026-12-05");
      assert.equal(normalizeValidDateStr("2027-02-28", fb), "2027-02-28");
      assert.equal(normalizeValidDateStr("2026-02-30", fb), fb);
      assert.equal(normalizeValidDateStr("", fb), fb);
      assert.equal(normalizeValidDateStr("20261205", fb), fb);
      assert.equal(normalizeValidDateStr("bad/date", fb), fb);
      assert.equal(normalizeValidDateStr("../evil", fb), fb);

      const today = getBeijingDate();
      const logFile = path.join(ws.stateDir, "logs", `geminibot-${today}.log`);
      assert.equal(fsSync.existsSync(logFile), true);
      const logContent = await fs.readFile(logFile, "utf-8");
      assert.match(logContent, /\.\.\/evil/);

      // 6a-2. serializeDiaryFrontmatter / parseDiaryFrontmatter / applyStructuredTags 处理含冒号、引号、换行的 tags/sources
      const specialMeta = {
        date: "2026-12-05",
        tags: ["工作:效率", '带"引号"标签', "多行\n标签"],
        mood: 3,
        private: true,
        sources: ["来源:日记", '原文"引用"', "附注\n换行"],
      };
      const serializedYaml = serializeDiaryFrontmatter(specialMeta);
      const parsedSpecial = parseDiaryFrontmatter(`${serializedYaml}\n\n# 标题\n正文`);
      assert.equal(parsedSpecial.hasFrontmatter, true);
      assert.equal(parsedSpecial.frontmatter.date, "2026-12-05");
      assert.equal(parsedSpecial.frontmatter.mood, 3);
      assert.equal(parsedSpecial.frontmatter.private, true);
      assert.deepEqual(parsedSpecial.frontmatter.tags, specialMeta.tags);
      assert.deepEqual(parsedSpecial.frontmatter.sources, specialMeta.sources);

      await applyStructuredTags(
        '<geminibot-diary date="2026-12-04" tags="主题:架构,复盘">\n带冒号标签测试\n</geminibot-diary>',
        "原话测试",
        { drawerKind: "diary", botId: "b-diary", botName: "日记师", sources: ['引用: "A"', "换行\n来源"] }
      );
      const colonDiaryRaw = await fs.readFile(path.join(ws.dir, "diaries/entries/2026-12-04.md"), "utf-8");
      const colonFm = parseDiaryFrontmatter(colonDiaryRaw);
      assert.deepEqual(colonFm.frontmatter.tags, ["主题:架构", "复盘"]);
      assert.deepEqual(colonFm.frontmatter.sources, ['引用: "A"', "换行\n来源"]);

      // 6b. 非法 date 标签绝不写出 2026-02-30.md 或 bad-date.md
      await applyStructuredTags(
        '<geminibot-diary date="2026-02-30" tags="校验,第一段">\n第一段整理内容\n</geminibot-diary>',
        "第一段原话发言",
        { drawerKind: "diary", botId: "b-diary", botName: "日记师" }
      );
      assert.equal(fsSync.existsSync(path.join(ws.dir, "diaries/entries/2026-02-30.md")), false);
      const todayDiaryRel = `diaries/entries/${today}.md`;
      const todayDiaryAbs = path.join(ws.dir, todayDiaryRel);
      assert.equal(fsSync.existsSync(todayDiaryAbs), true);

      // 6c. <geminibot-daily> 非法 date 同样回退有效日期
      await applyStructuredTags(
        '<geminibot-daily date="bad/date">\n# 早报正文\n</geminibot-daily>',
        "生成早报",
        { drawerKind: "topic", botId: "b-topic", botName: "选题师" }
      );
      assert.equal(fsSync.existsSync(path.join(ws.dir, `topics/daily/热点日报-${today}.md`)), true);

      // 6d. 读取 frontmatter，设置 mood=5 后再追加补充记录，确认 frontmatter 保留 mood 且合并 tags
      const firstRaw = await fs.readFile(todayDiaryAbs, "utf-8");
      const fm1 = parseDiaryFrontmatter(firstRaw);
      assert.equal(fm1.hasFrontmatter, true);
      assert.equal(fm1.frontmatter.date, today);
      assert.deepEqual(fm1.frontmatter.tags, ["校验", "第一段"]);
      assert.equal(fm1.frontmatter.mood, null);

      await setDiaryMood({ relPath: todayDiaryRel, mood: 5 });

      await applyStructuredTags(
        `<geminibot-diary date="${today}" tags="第二段,校验">\n第二段整理内容\n</geminibot-diary>`,
        "第二段原话发言",
        { drawerKind: "diary", botId: "b-diary", botName: "日记师" }
      );

      const secondRaw = await fs.readFile(todayDiaryAbs, "utf-8");
      const fm2 = parseDiaryFrontmatter(secondRaw);
      assert.equal(fm2.frontmatter.mood, 5, "追加补充记录后原 mood 自评不得丢失");
      assert.deepEqual(fm2.frontmatter.tags.sort(), ["第一段", "第二段", "校验"].sort());

      // 6e. splitDiarySections 逐块切分：整理版与原话绝不串段
      const parsed = splitDiarySections(secondRaw);
      assert.match(parsed.polished, /第一段整理内容/);
      assert.match(parsed.polished, /第二段整理内容/);
      assert.doesNotMatch(parsed.polished, /第一段原话发言/);
      assert.doesNotMatch(parsed.polished, /第二段原话发言/);
      assert.match(parsed.verbatim, /第一段原话发言/);
      assert.match(parsed.verbatim, /第二段原话发言/);
      assert.doesNotMatch(parsed.verbatim, /第一段整理内容/);
      assert.doesNotMatch(parsed.verbatim, /第二段整理内容/);
      assert.equal(parsed.mood, 5);

      // 6f. 兼容无 frontmatter 且无 --- 的补充记录旧日记
      const legacyNoFm = `# 2026-11-10（周二）
**标签**：\`旧标签\`

## 日记师整理版
旧整理1

## 你的原话记录
> 旧原话1

### 补充记录（\`补标\`）

## 日记师整理版
旧整理2

## 你的原话记录
> 旧原话2
`;
      const legacyParsed = splitDiarySections(legacyNoFm);
      assert.equal(legacyParsed.title, "2026-11-10（周二）");
      assert.deepEqual(legacyParsed.tags, ["旧标签", "补标"]);
      assert.match(legacyParsed.polished, /旧整理1/);
      assert.match(legacyParsed.polished, /旧整理2/);
      assert.doesNotMatch(legacyParsed.polished, /旧原话/);
      assert.match(legacyParsed.verbatim, /旧原话1/);
      assert.match(legacyParsed.verbatim, /旧原话2/);
      assert.doesNotMatch(legacyParsed.verbatim, /旧整理2/);

      // 6f-2. 正文内部含 --- 水平线前后半段完整保留，且仅含原话块时不串入 polished
      const hrInsideDiary = `# 2026-11-11
## 日记师整理版
整理前半段

---

整理后半段

## 你的原话记录
> 原话前半段

---

> 原话后半段
`;
      const hrParsed = splitDiarySections(hrInsideDiary);
      assert.match(hrParsed.polished, /整理前半段/);
      assert.match(hrParsed.polished, /整理后半段/);
      assert.doesNotMatch(hrParsed.polished, /原话/);
      assert.match(hrParsed.verbatim, /原话前半段/);
      assert.match(hrParsed.verbatim, /原话后半段/);
      assert.doesNotMatch(hrParsed.verbatim, /整理后半段/);

      const verbatimOnlyDiary = `# 2026-11-12
## 你的原话记录
> 仅记录这一句原话，没有整理版
`;
      const verbatimOnlyParsed = splitDiarySections(verbatimOnlyDiary);
      assert.equal(verbatimOnlyParsed.polished, "");
      assert.match(verbatimOnlyParsed.verbatim, /仅记录这一句原话/);

      // 6f-3. setDiaryMood 对无 frontmatter 旧日记打 1-5 分后，原文与双栏完整无损
      const legacyEntryRel = "diaries/entries/2026-10-08.md";
      await fs.mkdir(path.join(ws.dir, "diaries/entries"), { recursive: true });
      await fs.writeFile(path.join(ws.dir, legacyEntryRel), legacyNoFm, "utf-8");
      const legacyMoodRes = await setDiaryMood({ relPath: legacyEntryRel, mood: 4 });
      assert.equal(legacyMoodRes.mood, 4);
      const legacyAfterMoodRaw = await fs.readFile(path.join(ws.dir, legacyEntryRel), "utf-8");
      const legacyAfterParsed = splitDiarySections(legacyAfterMoodRaw);
      assert.equal(legacyAfterParsed.mood, 4);
      assert.deepEqual(legacyAfterParsed.tags, ["旧标签", "补标"]);
      assert.match(legacyAfterParsed.polished, /旧整理1/);
      assert.match(legacyAfterParsed.polished, /旧整理2/);
      assert.match(legacyAfterParsed.verbatim, /旧原话1/);
      assert.match(legacyAfterParsed.verbatim, /旧原话2/);

      // 6g. 日记总汇编.md 按需只读生成且禁止覆写（不再双写）
      assert.equal(fsSync.existsSync(path.join(ws.dir, "diaries/日记总汇编.md")), false);
      const compDoc1 = await readDrawerDoc("diaries/日记总汇编.md");
      assert.equal(compDoc1.readOnly, true);
      assert.match(compDoc1.text, /第一段整理内容/);
      assert.match(compDoc1.text, /第二段整理内容/);

      await fs.writeFile(path.join(ws.dir, "diaries/entries/2027-01-15.md"), "# 2027-01-15\n跨年新日记正文", "utf-8");
      const compDoc2 = await readDrawerDoc("diaries/日记总汇编.md");
      assert.match(compDoc2.text, /跨年新日记正文/);
      await assert.rejects(() => saveDrawerDoc("diaries/日记总汇编.md", "禁止覆写"), /只读/);

      // listMdFiles 剥离 frontmatter 提取真实标题与干净 preview
      const listed = await listMdFiles("diaries/entries", true);
      const todayItem = listed.find((d) => d.relPath === todayDiaryRel);
      assert.ok(todayItem);
      assert.equal(todayItem.mood, 5);
      assert.doesNotMatch(todayItem.preview, /^date:/);

      // 6h. extractMagazineMeta 匹配 2027-01-15 等任意年份
      const longBody = `# 2027-01-15 长文观察\n\n## 核心看点一二三\n\n` + "这是深度分析内容段落。".repeat(220);
      const mag = extractMagazineMeta(longBody);
      assert.ok(mag);
      assert.match(mag.title, /^2027-01-15 · /);
    });
  });

  it("7. computeMonthlyInsights：真实 1-5 情绪自评（无68分假点）、Intl.Segmenter 关键词（排除 briefs）、当月非种子漏斗", async () => {
    await withWorkspace(async (ws) => {
      const todayStr = getBeijingDate();
      const ym = todayStr.slice(0, 7);
      const [yNum, mNum] = ym.split("-").map(Number);
      const prevYm = new Date(Date.UTC(yNum, mNum - 2, 15)).toISOString().slice(0, 7);
      const d01 = `${ym}-01`;
      const d02 = `${ym}-02`;
      const d03 = `${ym}-03`;
      const d04 = `${ym}-04`;
      const d05 = `${ym}-05`;
      const prevD18 = `${prevYm}-18`;
      const prevD20 = `${prevYm}-20`;

      // 准备当月两篇日记：01 已评分，03 无自评 (null)，且 05 仅有 timeline 无日记
      await fs.mkdir(path.join(ws.dir, "diaries/entries"), { recursive: true });
      await fs.writeFile(
        path.join(ws.dir, `diaries/entries/${d01}.md`),
        `---
date: ${d01}
tags: ["咖啡馆", "工作流"]
mood: 2
private: false
sources: []
---

# ${d01}
## 日记师整理版
今天有点累，但梳理了咖啡馆工作流。
`,
        "utf-8"
      );
      await fs.writeFile(
        path.join(ws.dir, `diaries/entries/${d03}.md`),
        `---
date: ${d03}
tags: ["复盘"]
mood: null
private: false
sources: []
---

# ${d03}
## 日记师整理版
暂未评分的复盘日记。
`,
        "utf-8"
      );

      // 通过 setDiaryMood 将 d01 改为 4 分
      await setDiaryMood({ date: d01, mood: 4 });

      // 时间线：records 域含语义词，briefs 域含强噪音词绝不应出现在关键词中
      await appendTimelineEntry({
        date: d01,
        domain: "records",
        roleName: "日记师",
        headline: "今天去咖啡馆调试摄影器材和工作流",
        bullets: ["专注摄影器材参数对比"],
      });
      await appendTimelineEntry({
        date: d05,
        domain: "records",
        roleName: "日记师",
        headline: "散步思考周末计划",
      });
      await appendTimelineEntry({
        date: d05,
        domain: "briefs",
        roleName: "选题师",
        headline: "外星人降落火星新闻热搜头条",
        bullets: ["火星新闻头条曝光"],
      });

      // 准备选题与成品：含当月合法选题、上月选题、旧种子选题、isSeed 选题
      await addTopicCard({ title: "当月真实选题", category: "内容", status: "drafting" });
      // 手动写入混杂 state/topics.json 模拟历史数据与跨月数据
      const topicsPath = path.join(ws.stateDir, "topics.json");
      await fs.writeFile(
        topicsPath,
        JSON.stringify({
          schema: "geminibot.topics",
          version: 2,
          items: [
            { id: "tp-1", title: "如何搭建专属的 AI 协同工作流？", status: "todo", createdAt: d01 },
            { id: "tp-seed-custom", title: "自定义种子", isSeed: true, status: "todo", createdAt: d02 },
            { id: "tp-prev", title: "上月旧选题", status: "todo", createdAt: prevD20 },
            { id: "tp-cur-1", title: "当月真实选题A", status: "drafting", createdAt: d02 },
            { id: "tp-cur-2", title: "当月真实选题B", status: "published", createdAt: d04 },
          ],
        }),
        "utf-8"
      );

      await addArtifact({ title: "当月成品", content: "正文" });
      const artPath = path.join(ws.stateDir, "artifacts.json");
      const artData = JSON.parse(await fs.readFile(artPath, "utf-8"));
      artData.items.push({ id: "art-prev", title: "上月成品", createdAt: prevD18, content: "旧" });
      await fs.writeFile(artPath, JSON.stringify(artData), "utf-8");

      const ins = await computeMonthlyInsights({ yearMonth: ym, store: { bots: [] } });

      // 验证情绪曲线：d01 为 4 分，d03 与 d05 均为 null / hasMood:false（绝不出现 68 分）
      const p1 = ins.moodCurve.find((p) => p.fullDate === d01);
      const p3 = ins.moodCurve.find((p) => p.fullDate === d03);
      const p5 = ins.moodCurve.find((p) => p.fullDate === d05);
      assert.equal(p1.score, 4);
      assert.equal(p1.hasMood, true);
      assert.equal(p3.score, null);
      assert.equal(p3.hasMood, false);
      assert.equal(p5.score, null);
      assert.equal(p5.hasMood, false);
      assert.equal(ins.moodCurve.some((p) => p.score === 68), false);

      // 验证关键词：包含真实中文分词（如 摄影/器材/咖啡馆/工作流/复盘），排除 briefs 噪音词（外星人/火星）
      const kwWords = ins.keywords.map((k) => k.word);
      assert.ok(kwWords.includes("咖啡馆"));
      assert.ok(kwWords.includes("工作流"));
      assert.equal(kwWords.some((w) => /火星|外星人|新闻/.test(w)), false, `不应混入 briefs 关键词: ${kwWords.join(",")}`);

      // 验证漏斗：仅统计当月 ym 且排除 tp-1 种子与 isSeed 选题，成品仅统计当月的 1 份
      assert.equal(ins.funnel.todo, 0);
      assert.equal(ins.funnel.drafting, 1);
      assert.equal(ins.funnel.published, 1);
      assert.equal(ins.funnel.artifacts, 1);

      // 日历月份接口返回 diaryMetaByDate
      const calMonth = await getCalendarMonthData({ yearMonth: ym });
      assert.equal(calMonth.diaryMetaByDate[d01].mood, 4);
      assert.equal(calMonth.diaryMetaByDate[d03].mood, null);
    });
  });

  it("8. 前端视图渲染：空态/错误重试/未核实默认折叠/修订历史/回收站/情绪断线SVG/只读抽屉隐藏编辑", async () => {
    // 8a. Atlas 空态 + 错误重试 + 未核实默认折叠 + 修订历史 + 回收站
    const emptyAtlasHtml = renderAtlasView({
      atlas: {
        version: 1,
        updatedAt: "2026-12-05",
        headline: "",
        onboardingPending: true,
        sections: { traits: [], values: [], taste: [], evolution: [] },
        deletedItems: [],
        pendingProposal: null,
      },
      atlasError: "模型服务超时",
    });
    assert.match(emptyAtlasHtml, /尚未建立个人画像/);
    assert.match(emptyAtlasHtml, /atlas-propose-retry/);
    assert.match(emptyAtlasHtml, /模型服务超时/);

    const proposalAtlasState = {
      atlasShowUnverified: false,
      atlasShowTrash: true,
      atlasRevOpenMap: { "item-1": true },
      atlas: {
        version: 1,
        updatedAt: "2026-12-05",
        headline: "当前真实概览",
        onboardingPending: false,
        sections: {
          traits: [
            {
              id: "item-1",
              title: "当前标题",
              detail: "当前详情",
              status: "corrected",
              revisions: [{ title: "旧版本标题", detail: "旧版本详情", status: "confirmed", editedAt: "2026-12-04T10:00:00Z" }],
              evidence: [{ date: "2026-12-05", source: "日记", relPath: "diaries/entries/2026-12-05.md", quote: "引文", verified: true }],
            },
          ],
          values: [],
          taste: [],
          evolution: [],
        },
        deletedItems: [
          { id: "del-1", title: "被误删条目", detail: "恢复用", section: "values", deletedAt: "2026-12-05", deletedTs: Date.now() },
        ],
        pendingProposal: {
          generatedAt: "2026-12-05",
          summary: "整理摘要",
          changes: [
            {
              id: "p-ok",
              section: "traits",
              title: "已核实建议标题",
              detail: "d",
              unverified: false,
              evidence: [{ date: "2026-12-05", source: "日记", relPath: "diaries/entries/2026-12-05.md", quote: "原话", verified: true }],
            },
            {
              id: "p-bad",
              section: "traits",
              title: "未核实假建议标题",
              detail: "d",
              unverified: true,
              evidence: [{ date: "2026-12-05", source: "日记", quote: "编造引文", verified: false, verifyReason: "缺少引用文件路径" }],
            },
          ],
        },
      },
    };
    const collapsedHtml = renderAtlasView(proposalAtlasState);
    assert.match(collapsedHtml, /已核实建议标题/);
    assert.match(collapsedHtml, /证据未核实/);
    assert.doesNotMatch(collapsedHtml, /未核实假建议标题/, "未核实建议默认应折叠隐藏详情");
    assert.match(collapsedHtml, /旧版本标题/, "展开修订历史应可见旧快照");
    assert.match(collapsedHtml, /data-at-restore="del-1"/, "回收站应提供一键恢复按钮");

    proposalAtlasState.atlasShowUnverified = true;
    const expandedHtml = renderAtlasView(proposalAtlasState);
    assert.match(expandedHtml, /未核实假建议标题/);

    // 8b. Calendar 情绪断线 SVG 与降级重试按钮
    const calDomHtml = renderCalendarView({
      calSubView: "insights",
      calFilter: "all",
      calMonth: "2026-12",
      selectedCalDate: "2026-12-01",
      calData: {
        yearMonth: "2026-12",
        availableMonths: ["2026-12"],
        days: {},
        diaryMetaByDate: { "2026-12-01": { relPath: "diaries/entries/2026-12-01.md", mood: 4 } },
        unreadStats: { count: 0, daysCount: 0 },
      },
      insightsData: {
        yearMonth: "2026-12",
        totalRecords: 3,
        diaryCount: 2,
        briefCount: 0,
        artifactCount: 0,
        moodCurve: [
          { date: "12-01", fullDate: "2026-12-01", score: 4, hasMood: true, count: 1, label: "好" },
          { date: "12-02", fullDate: "2026-12-02", score: null, hasMood: false, count: 1, label: "无评分" },
          { date: "12-03", fullDate: "2026-12-03", score: 5, hasMood: true, count: 1, label: "棒" },
        ],
        funnel: { todo: 0, drafting: 0, ready: 0, published: 0, artifacts: 0 },
        keywords: [],
        roleStats: [],
      },
      insightsNarrError: "月度总结服务不可用",
    });
    assert.match(calDomHtml, /无自评数据/);
    assert.match(calDomHtml, /ins-narr-retry/);
    assert.doesNotMatch(calDomHtml, /活力 68/);

    const calDigestErrHtml = renderCalendarView({
      calSubView: "calendar",
      calFilter: "all",
      calMonth: "2026-12",
      selectedCalDate: "2026-12-01",
      calData: {
        yearMonth: "2026-12",
        availableMonths: ["2026-12"],
        days: {},
        diaryMetaByDate: { "2026-12-01": { relPath: "diaries/entries/2026-12-01.md", mood: 4 } },
        unreadStats: { count: 0, daysCount: 0 },
      },
      calDigestError: "跨天总结超时",
    });
    assert.match(calDigestErrHtml, /cal-digest-retry/);
    assert.match(calDigestErrHtml, /data-cal-mood="4"/);

    // 8c. Drawer 只读汇编视图隐藏编辑按钮，单篇日记显示 1-5 自评按钮
    const prevWin = globalThis.window;
    const jsdomEnv = new JSDOM("<!doctype html><html><body></body></html>");
    globalThis.window = jsdomEnv.window;
    try {
      const roDrawerHtml = renderDrawerInner({
        drawerOpen: true,
        drawerTab: "records",
        drawerRelPath: "diaries/日记总汇编.md",
        drawerReadOnly: true,
        drawerText: "# 日记总汇编",
        drawerSearchHits: null,
        drawerQuery: "",
        drawerIndex: { diaries: [], dailyReports: [], topicCards: [], artifacts: [] },
      });
      const domRo = new JSDOM(roDrawerHtml);
      assert.equal(domRo.window.document.querySelector('[data-dmode="edit"]'), null);

      const rwDrawerHtml = renderDrawerInner({
        drawerOpen: true,
        drawerTab: "records",
        drawerRelPath: "diaries/entries/2026-12-05.md",
        drawerReadOnly: false,
        drawerText: "# 2026-12-05",
        drawerParsedDiary: { title: "2026-12-05", tags: [], mood: 3, polished: "整理", verbatim: "原话" },
        drawerSearchHits: null,
        drawerQuery: "",
        drawerIndex: { diaries: [{ relPath: "diaries/entries/2026-12-05.md", date: "2026-12-05" }], dailyReports: [], topicCards: [], artifacts: [] },
      });
      const domRw = new JSDOM(rwDrawerHtml);
      assert.ok(domRw.window.document.querySelector('[data-dmode="edit"]'));
      assert.equal(domRw.window.document.querySelectorAll("[data-drawer-mood]").length, 5);

      // 8d. Atlas 加载失败渲染 #atlas-load-retry 且绑定 loadAtlasData（绝不触发 propose）；写操作 ok:false 拦截成功提示
      const loadFailHtml = renderAtlasView({ atlas: null, atlasError: "读取失败" });
      assert.match(loadFailHtml, /atlas-load-retry/);
      assert.doesNotMatch(loadFailHtml, /atlas-propose-retry/);

      const prevDoc = globalThis.document;
      const domAtlas = new JSDOM('<!doctype html><html><body><div id="gb-stage-scroll"></div></body></html>');
      globalThis.document = domAtlas.window.document;
      try {
        const scrollEl = domAtlas.window.document.getElementById("gb-stage-scroll");
        scrollEl.innerHTML = loadFailHtml;
        const calledActions = [];
        const toasts = [];
        const atlasState = { atlas: null, atlasError: "读取失败" };
        bindAtlasView({
          app: {
            callServerTool: async ({ arguments: a }) => {
              calledActions.push(a.action);
              return { structuredContent: { ok: true, atlas: { version: 1, sections: { traits: [], values: [], taste: [], evolution: [] }, deletedItems: [] } } };
            },
          },
          state: atlasState,
          renderMain: () => {},
          openDrawerFor: () => {},
          showToast: (m) => toasts.push(m),
        });
        scrollEl.querySelector("#atlas-load-retry").click();
        await new Promise((r) => setTimeout(r, 15));
        assert.deepEqual(calledActions, ["get"]);

        // 写操作失败（ok: false）不得关闭添加框或弹成功 toast
        const addState = {
          atlasAddMode: true,
          atlas: { version: 1, updatedAt: "2026-12-05", headline: "", sections: { traits: [], values: [], taste: [], evolution: [] }, deletedItems: [] },
        };
        scrollEl.innerHTML = renderAtlasView(addState);
        scrollEl.querySelector("#atlas-new-title").value = "测试标题";
        bindAtlasView({
          app: {
            callServerTool: async () => ({
              isError: true,
              structuredContent: { ok: false, error: "RECOVERY_MODE_READONLY", message: "只读保护" },
            }),
          },
          state: addState,
          renderMain: () => {},
          openDrawerFor: () => {},
          showToast: (m) => toasts.push(m),
        });
        scrollEl.querySelector("#atlas-new-save").click();
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(addState.atlasAddMode, true);
        assert.ok(toasts.some((t) => /只读保护/.test(t)));
        assert.equal(toasts.some((t) => /已添加到我的画像/.test(t)), false);
      } finally {
        if (prevDoc === undefined) delete globalThis.document;
        else globalThis.document = prevDoc;
      }

      // 8e. Today 视图快捷情绪自评按钮与防御转义
      const todayHtml = renderTodayView({
        bots: [],
        groups: [],
        counts: { diaries: '<script>1</script>' },
        studio: {},
        activeJobs: {},
        drawerIndex: {
          diaries: [{ relPath: "diaries/entries/2026-12-05.md", title: "今日日记", preview: "正文", mood: "<img src=x>" }],
          dailyReports: [],
          topicCards: [],
        },
      });
      assert.doesNotMatch(todayHtml, /<script>1<\/script>/);
      assert.doesNotMatch(todayHtml, /<img src=x>/);
      assert.match(todayHtml, /data-today-mood="5"/);
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
    }
  });

  it("9. MCP 端到端闭环：set_diary_mood、只读汇编拒绝写入、软删除与 restore_deleted 及 propose 真实核验", async () => {
    await withWorkspace(async (ws) => {
      const diaryRel = "diaries/entries/2026-12-05.md";
      await fs.mkdir(path.join(ws.dir, "diaries/entries"), { recursive: true });
      await fs.writeFile(
        path.join(ws.dir, diaryRel),
        `---
date: 2026-12-05
tags: ["端到端"]
mood: null
private: false
sources: []
---

# 2026-12-05
## 日记师整理版
今天跑通了完整的数据真实性闭环测试。

## 你的原话记录
> 终于把每一个假兜底和错乱双栏都清理干净了。
`,
        "utf-8"
      );

      const fake = await createFakeAgy({
        config: {
          mode: "stream_json",
          responseText: JSON.stringify({
            headline: "追求真实可信的记录",
            summary: "来自真实日记证据",
            changes: [
              {
                id: "prop-e2e-ok",
                section: "values",
                op: "add",
                title: "拒绝假兜底与伪数据",
                detail: "坚持以原文证据为依据",
                evidence: [
                  {
                    date: "2026-12-05",
                    source: "日记",
                    relPath: diaryRel,
                    quote: "终于把每一个假兜底和错乱双栏都清理干净了",
                  },
                ],
              },
            ],
          }),
        },
      });

      const mcp = await startMcpSession({
        workspaceDir: ws.dir,
        env: fake.buildEnv({ AGY_BIN: fake.scriptPath }),
      });

      try {
        // 9a. set_diary_mood 写入与清除
        const moodRes = (
          await mcp.callTool("app_drawer", { action: "set_diary_mood", relPath: diaryRel, mood: 5 })
        ).result.structuredContent;
        assert.equal(moodRes.ok, true);
        assert.equal(moodRes.mood, 5);

        const docAfterMood = (
          await mcp.callTool("app_drawer", { action: "read", relPath: diaryRel })
        ).result.structuredContent;
        assert.equal(docAfterMood.parsedDiary.mood, 5);

        // 9b. 读取日记总汇编只读视图，并拒绝 save 覆写
        const compRead = (
          await mcp.callTool("app_drawer", { action: "read", relPath: "diaries/日记总汇编.md" })
        ).result.structuredContent;
        assert.equal(compRead.readOnly, true);
        assert.match(compRead.text, /今天跑通了完整的数据真实性闭环测试/);

        const compSave = await mcp.callTool("app_drawer", {
          action: "save",
          relPath: "diaries/日记总汇编.md",
          content: "尝试覆写",
        });
        assert.equal(compSave.result.structuredContent.ok, false);
        assert.equal(compSave.result.structuredContent.error, "READ_ONLY");

        // 9c. app_persona propose -> apply -> correct -> delete -> restore_deleted
        const propOut = (await mcp.callTool("app_persona", { action: "propose" })).result.structuredContent;
        assert.equal(propOut.ok, true);
        assert.equal(propOut.atlas.pendingProposal.changes[0].unverified, false);
        assert.equal(propOut.atlas.pendingProposal.changes[0].evidence[0].verified, true);

        const applied = (
          await mcp.callTool("app_persona", { action: "apply", acceptIds: ["prop-e2e-ok"], rejectIds: [] })
        ).result.structuredContent;
        const addedId = applied.atlas.sections.values[0].id;

        const corrected = (
          await mcp.callTool("app_persona", {
            action: "correct",
            section: "values",
            itemId: addedId,
            title: "校准后的原则",
            userNote: "来自端到端测试",
          })
        ).result.structuredContent;
        assert.equal(corrected.atlas.sections.values[0].revisions.length, 1);

        const deleted = (
          await mcp.callTool("app_persona", { action: "delete", section: "values", itemId: addedId })
        ).result.structuredContent;
        assert.equal(deleted.atlas.sections.values.length, 0);
        assert.equal(deleted.atlas.deletedItems.length, 1);

        const restored = (
          await mcp.callTool("app_persona", { action: "restore_deleted", section: "values", itemId: addedId })
        ).result.structuredContent;
        assert.equal(restored.atlas.deletedItems.length, 0);
        assert.equal(restored.atlas.sections.values.length, 1);
        assert.equal(restored.atlas.sections.values[0].title, "校准后的原则");
      } finally {
        await mcp.close();
        await fake.cleanup();
      }
    });
  });
});
