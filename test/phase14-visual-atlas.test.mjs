import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";

import { createDecisionRecord } from "../src/decision-store.mjs";
import { validateToolArgs } from "../src/lib/tool-schema.mjs";
import {
  buildAtlasVisualCockpit,
  calibrateAtlasItem,
  formatAtlasForPrompt,
  loadPersonaAtlas,
  updateAtlasTendencies,
} from "../src/persona-store.mjs";
import { bindAtlasView, renderAtlasView } from "../src/view-atlas.js";
import { createTmpWorkspace } from "./helpers/tmp-workspace.mjs";

describe("Phase 14 — 极简双擎画像舱（4轴协作脾气拔河尺 + 30天心力星团 + 胶囊墙 + 工位名片态）", () => {
  it("1. 4轴倾向校准落盘、Prompt 编译注入、25% 偏离锚点克制编码与 private:true 零泄漏星团聚合", async () => {
    assert.equal(
      validateToolArgs("app_persona", { action: "set_tendencies", tendencies: { granularity: -60 } }).ok,
      true
    );
    assert.equal(validateToolArgs("app_persona", { action: "set_tendencies" }).ok, false);
    assert.equal(validateToolArgs("app_persona", { action: "reset_tendencies" }).ok, true);

    const ws = await createTmpWorkspace({ prefix: "gb-p14-atlas-" });
    try {
      const store = {
        studio: { userProfile: { nickname: "Robin" } },
        sections: [{ id: "sec-work", name: "内容创作" }],
        bots: [
          {
            id: "bot-topic",
            name: "选题师",
            drawerKind: "topic",
            sectionId: "sec-work",
            styleSliders: { concise: 80, blunt: 78 },
            memories: ["用户强调不要客套铺垫，直接给第一性原理核心结论"],
          },
          {
            id: "bot-diary",
            name: "日记师",
            drawerKind: "diary",
            styleSliders: { concise: 60, blunt: 50 },
            memories: [],
          },
        ],
      };

      // 空画像且未手动拨滑块时，严禁向 Prompt 注入任何虚假内容
      const initAtlas = await loadPersonaAtlas(store, { workspaceDir: ws.dir });
      assert.equal(formatAtlasForPrompt(initAtlas, store.bots[0]), "");

      // 用户手动拖动滑块后，即使尚无文字词条，也应立即编译进全局 Prompt
      const tunedAtlas = await updateAtlasTendencies(store, {
        tendencies: { granularity: -72, reasoning: -65, stance: 45 },
        workspaceDir: ws.dir,
      });
      const promptBlock = formatAtlasForPrompt(tunedAtlas, store.bots[0]);
      assert.match(promptBlock, /\[全局配合默契\]/);
      assert.match(promptBlock, /结论先行/);
      assert.match(promptBlock, /第一性原理/);
      assert.match(promptBlock, /支持型执行搭档/);

      // 准备公开日记（含标签）与私密日记（含绝密标签，绝不可进星团！）
      const diaryDir = path.join(ws.dir, "diaries", "entries");
      await fs.mkdir(diaryDir, { recursive: true });
      await fs.writeFile(
        path.join(diaryDir, "2026-12-08.md"),
        "---\ndate: 2026-12-08\nprivate: false\ntags: [产品交互打磨]\n---\n# 公开思考\n打磨双擎画像视觉体验。",
        "utf8"
      );
      await fs.writeFile(
        path.join(diaryDir, "2026-12-09.md"),
        "---\ndate: 2026-12-09\nprivate: true\ntags: [绝密薪资谈判]\n---\n# 私密日记\n绝对不能出现在星团里。",
        "utf8"
      );

      // 创建一条 5 天前立下但近期零关联行动的承诺 -> 应识别为待点亮虚线暗星
      await createDecisionRecord(
        {
          kind: "commitment",
          title: "录制法语口语打卡视频",
          confidencePct: 80,
          createdAt: "2026-12-01",
          reviewAt: "2026-12-20",
        },
        { workspaceDir: ws.dir }
      );

      const nowMs = Date.parse("2026-12-09T12:00:00Z");
      const threads = {
        "bot-topic": Array.from({ length: 6 }, (_, i) => ({
          id: `u-${i}`,
          sender: "user",
          text: "直接给第一性原理逻辑结论，不要附和我，挑出方案漏洞",
          ts: nowMs - i * 3600_000,
        })),
      };

      const cockpit = await buildAtlasVisualCockpit({
        store,
        atlas: tunedAtlas,
        threads,
        workspaceDir: ws.dir,
        nowMs,
      });

      // 私密日记标签绝不可泄漏进星团与关键词云
      const starLabels = cockpit.focusNebula.stars.map((s) => s.label);
      assert.ok(starLabels.some((l) => l.includes("产品交互打磨") || l.includes("选题")));
      assert.equal(
        starLabels.some((l) => l.includes("绝密薪资谈判")),
        false,
        "private: true 私密日记标签严禁进入心力星团"
      );
      const kwWords = (cockpit.thinkingKeywords || []).map((k) => k.word);
      assert.equal(
        kwWords.some((w) => w.includes("绝密") || w.includes("薪资")),
        false,
        "private: true 私密日记词汇严禁泄漏进高频思维关键词云"
      );

      // v6.5 全景画像新字段完备性验证：KPI、六维雷达、粗占比百分比、24h 脑力钟、搭子榜、表达 DNA、30天热力图、洞察墙
      assert.equal(cockpit.radarAxes.length, 6);
      assert.ok(cockpit.radarSummary.overallScore >= 40 && cockpit.radarSummary.overallScore <= 96);
      assert.equal(cockpit.brainClock.hours24.length, 24);
      assert.equal(cockpit.brainClock.weekdayBuckets.length, 7);
      assert.equal(cockpit.heatmap30d.days.length, 30);
      assert.ok(cockpit.partnerRanking.length >= 1 && cockpit.partnerRanking[0].name === "选题师");
      assert.ok(cockpit.expressionDna.totalCount >= 6);
      assert.ok(Array.isArray(cockpit.behavioralInsights) && cockpit.behavioralInsights.length >= 3);
      assert.equal(
        cockpit.tendencyAxes.every((a) => a.leftPct + a.rightPct === 100),
        true,
        "四轴倾向占比左右相加必须严格等于 100%"
      );

      // 悬空承诺应成为待点亮暗星
      assert.equal(cockpit.focusNebula.dormantStars.length, 1);
      assert.match(cockpit.focusNebula.dormantStars[0].detail, /录制法语口语/);

      // stance 用户设在 +45（顺向搭梯），但真实对话强烈偏挑刺（observed < 0），差值 >= 25 -> 浮现偏离锚点！
      const stanceAx = cockpit.tendencyAxes.find((a) => a.id === "stance");
      assert.equal(stanceAx.effectiveVal, 45);
      assert.ok(stanceAx.observedVal < 0);
      assert.equal(stanceAx.hasDriftAnchor, true, "实测与自设偏离超 25 点时应显示单枚偏离提示锚点");

      // granularity 用户设在 -72，实测同样偏左（差值小）-> 不显示多余锚点，保持滑轨干净
      const resetAtlas = await updateAtlasTendencies(store, { reset: true, workspaceDir: ws.dir });
      assert.equal(resetAtlas.tendencies, undefined);

      // 验证新增公开词条可进入脱敏协作说明书
      const withBelief = await calibrateAtlasItem(store, {
        action: "add",
        section: "values",
        title: "面向非开发者禁堆黑话",
        detail: "用通俗人话配合图文呈现",
        privateOnly: false,
        workspaceDir: ws.dir,
      });
      const cockpit2 = await buildAtlasVisualCockpit({
        store,
        atlas: withBelief,
        threads,
        workspaceDir: ws.dir,
        nowMs,
      });
      assert.match(cockpit2.shareManualText, /面向非开发者禁堆黑话/);
    } finally {
      await ws.cleanup();
    }
  });

  it("2. 前端双擎交互、胶囊原地抽屉下钻、60天新陈代谢折叠与工位名片脱敏态", async () => {
    const dom = new JSDOM(`<!DOCTYPE html><html><body><div id="gb-stage-scroll"></div></body></html>`);
    const prevWin = globalThis.window;
    const prevDoc = globalThis.document;
    globalThis.window = dom.window;
    globalThis.document = dom.window.document;

    try {
      const host = document.getElementById("gb-stage-scroll");
      const oldTraits = Array.from({ length: 14 }, (_, idx) => ({
        id: `tr-${idx}`,
        title: `信条词条-${idx}`,
        detail: `详细展开说明-${idx}`,
        status: "confirmed",
        privateOnly: idx === 0,
        updatedAt: "2026-01-10", // 超过 60 天
        evidence: [{ date: "2026-01-10", source: "日记", quote: "原话", verified: true }],
      }));

      const state = {
        view: "atlas",
        atlas: {
          version: 1,
          updatedAt: "2026-12-09",
          headline: "死磕产品细节的第一性构建者",
          sections: {
            traits: oldTraits,
            values: [],
            taste: [],
            evolution: [],
            patterns: [
              {
                id: "pat-1",
                title: "大步发散导致返工",
                detail: "未锁死小步边界时切入编码",
                status: "confirmed",
                count: 4,
                evidence: [{ date: "2026-12-07", source: "反思师", quote: "返工记录", verified: true }],
              },
            ],
          },
          deletedItems: [],
          pendingProposal: null,
        },
        atlasVisualCockpit: {
          archetype: { badge: "⚡ 锋芒求真派", title: "快刀证伪的破局匠人", subtitle: "测试副标题" },
          hasUserTendencies: false,
          kpis: {
            totalSessions: 42,
            hostSessionCount: 30,
            gbThreadCount: 12,
            totalUserTurns: 240,
            totalUserChars: 18500,
            avgCharsPerTurn: 77,
            peakHourLabel: "16:00",
            peakPeriodLabel: "午后",
            secondaryPeakLabel: "23:00 夜间二峰",
            topPartnerName: "选题师",
            topPartnerMsgs: 124,
          },
          radarAxes: [
            { id: "logic", label: "第一性逻辑", score: 91, reason: "测试" },
            { id: "concise", label: "凝练直给", score: 83, reason: "测试" },
            { id: "iteration", label: "快刀迭代", score: 86, reason: "测试" },
            { id: "aesthetic", label: "视觉审美", score: 84, reason: "测试" },
            { id: "leverage", label: "工具杠杆", score: 89, reason: "测试" },
            { id: "consistency", label: "深耕连续", score: 78, reason: "测试" },
          ],
          radarSummary: { overallScore: 85, strongAxisLabel: "第一性逻辑", growthAxisLabel: "深耕连续" },
          tendencyAxes: [
            {
              id: "granularity",
              title: "表达颗粒度",
              leftLabel: "🗡️ 直奔结论",
              rightLabel: "语境铺垫 🌊",
              color: "#F97316",
              effectiveVal: -50,
              observedVal: -50,
              leftPct: 75,
              rightPct: 25,
              dominantSide: "left",
              dominantPct: 75,
              hasDriftAnchor: false,
              evidenceReason: "实测偏直奔结论",
            },
          ],
          brainClock: {
            timezone: "Asia/Shanghai",
            timezoneLabel: "北京时间",
            hours24: [4, 2, 0, 0, 0, 0, 0, 0, 0, 2, 8, 12, 6, 20, 18, 10, 28, 14, 6, 2, 4, 10, 14, 16],
            totalSamples: 176,
            peakHour: 16,
            rhythmBadge: "午后 + 深夜双峰型",
            rhythmDesc: "16:00 达到全天主峰",
            weekdayBuckets: [
              { dayIndex: 0, label: "周一", count: 30, pct: 20, barPct: 75 },
              { dayIndex: 1, label: "周二", count: 40, pct: 27, barPct: 100 },
            ],
            peakWeekdayLabel: "周二",
          },
          partnerRanking: [
            { id: "b1", name: "选题师", color: "#F97316", totalMsgs: 124, userTurns: 25, sharePct: 60, barPct: 100, isPersonal: false },
            { id: "b2", name: "日记师", color: "#EC4899", totalMsgs: 82, userTurns: 20, sharePct: 40, barPct: 66, isPersonal: true },
          ],
          expressionDna: { shortCount: 70, midCount: 20, longCount: 10, totalCount: 100, shortPct: 70, midPct: 20, longPct: 10, avgChars: 77, questionRatioPct: 32, styleTag: "高节奏短指令指挥官" },
          heatmap30d: {
            days: [{ date: "2026-12-09", md: "12-09", weekday: "周三", count: 12, level: 4, hasDiary: true }],
            activeDays: 22,
            currentStreak: 6,
            longestStreak: 11,
          },
          modelAndToolMix: {
            tools: [{ name: "Antigravity", sessions: 30, userTurns: 200, toolCalls: 4200, pct: 71, color: "#F97316" }],
            models: [{ pool: "claude", label: "Claude 系列", calls: 3000, pct: 75, color: "#8B5CF6" }],
            totalToolCalls: 4200,
            totalModelCalls: 4000,
          },
          thinkingKeywords: [{ word: "第一性原理", count: 24, tier: 4, color: "#F97316" }],
          behavioralInsights: [
            { id: "ins-1", icon: "⏰", category: "脑力节律", title: "午后 + 深夜双峰型", detail: "16:00 专注主峰", metric: "16:00 巅峰", isPersonal: false },
          ],
          focusNebula: {
            totalSamples: 20,
            stars: [
              { id: "s-pub", label: "产品工程打磨", sharePct: 65, cx: 146, cy: 104, r: 36, color: "#F97316", isPersonal: false, detail: "公开主线 65%" },
              { id: "s-priv", label: "日常思考随笔", sharePct: 35, cx: 248, cy: 84, r: 26, color: "#F59E0B", isPersonal: true, detail: "个人随笔 35%" },
            ],
            dormantStars: [
              { id: "d-1", label: "法语打卡…", sharePct: 0, cx: 330, cy: 56, r: 18, color: "#94A3B8", isPersonal: true, dormant: true, detail: "待点亮法语打卡" },
            ],
          },
          shareManualText: "🪪【协作说明书】",
        },
      };

      const rpcCalls = [];
      const app = {
        callServerTool: async ({ name, arguments: a }) => {
          rpcCalls.push({ name, args: a });
          return { structuredContent: { ok: true, atlas: state.atlas, visualCockpit: state.atlasVisualCockpit } };
        },
      };

      const renderMain = () => {
        host.innerHTML = renderAtlasView(state);
        bindAtlasView({
          app,
          state,
          renderMain,
          openDrawerFor: () => {},
          selectThread: () => {},
          refreshBootstrap: async () => {},
          showToast: () => {},
        });
      };

      renderMain();

      // (a) 默认全景数据展示：4-KPI、六维雷达、粗占比条、30天热力图、词云、数据洞察墙、立体人物志摘要卡片与 60 天新陈代谢折叠
      assert.ok(host.querySelector("#atlas-kpi-strip"), "顶部应渲染 4-KPI 个人数字名片条");
      assert.ok(host.querySelector("#atlas-engine-radar svg"), "应渲染六维思考与协作雷达 SVG");
      assert.ok(host.querySelector("#atlas-heatmap-card"), "底部应渲染 30 天心流热力图与跨工具生态卡");
      assert.ok(host.querySelector("#atlas-keyword-cloud"), "底部应渲染高频思维关键词云");
      assert.ok(host.querySelector("#atlas-insights-digest"), "底部应渲染数据素描洞察墙");
      assert.ok(host.querySelector("#atlas-tog-stale"), "超过 12 条且超 60 天的旧词条应自动折叠");
      assert.equal(host.textContent.includes("信条词条-13"), false);
      assert.equal(host.textContent.includes("详细展开说明-1"), true, "底部人物志卡片应直观展示精炼摘要");
      assert.equal(Boolean(host.querySelector('[data-at-edit="tr-1"]')), false, "未点击卡片前不平铺编辑校准操作栏");

      // (b) 点击人物志卡片 tr-1 -> 原地展开原文实证与校准操作抽屉；再点收起
      host.querySelector('[data-cap-tog="tr-1"]').click();
      assert.equal(Boolean(host.querySelector('[data-at-edit="tr-1"]')), true, "点击卡片后应展开实证与校准操作抽屉");
      host.querySelector('[data-cap-tog="tr-1"]').click();
      assert.equal(Boolean(host.querySelector('[data-at-edit="tr-1"]')), false, "再次点击卡片应收起操作抽屉");

      // (c) 浏览态默认渲染清晰百分比占比条；点击「校准调教 AI」后切入可拖拽滑块并触发 set_tendencies 实时落盘
      assert.ok(host.querySelector('[data-ratio-row="granularity"]'), "默认浏览态应渲染粗占比分布条");
      assert.equal(host.querySelector('[data-tendency-axis="granularity"]'), null, "默认浏览态不直接裸露设置滑块");
      host.querySelector("#atlas-tog-tune").click();
      const rangeEl = host.querySelector('[data-tendency-axis="granularity"]');
      assert.ok(rangeEl, "开启调教模式后应出现可拖拽滑块");
      rangeEl.value = "-80";
      rangeEl.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      rangeEl.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(rpcCalls[0]?.args?.action, "set_tendencies");
      assert.equal(rpcCalls[0]?.args?.tendencies?.granularity, -80);

      // (d) 顶栏折叠管理抽屉一键展开「手动添一条 / 回收站」
      assert.equal(host.querySelector("#atlas-manage-bar"), null);
      host.querySelector("#atlas-tog-manage").click();
      assert.ok(host.querySelector("#atlas-manage-bar"), "点击管理按钮应展开低频操作工具条");

      // (e) 开启「🪪 工位名片态」：自动隐去私密星团、待点亮暗星、私密搭子、仅个人卡片与个人卡点细节
      assert.equal(host.textContent.includes("日常思考随笔"), true);
      assert.equal(host.textContent.includes("大步发散导致返工"), true);
      host.querySelector("#atlas-tog-desk-card").click();
      assert.equal(state.atlasDeskCardMode, true);
      assert.equal(host.textContent.includes("日常思考随笔"), false, "工位名片态应隐去个人私密星团");
      assert.equal(host.textContent.includes("法语打卡"), false, "工位名片态应隐去待点亮暗星");
      assert.equal(host.textContent.includes("信条词条-0"), false, "工位名片态应隐去 privateOnly 词条");
      assert.equal(host.textContent.includes("大步发散导致返工"), false, "工位名片态应隐去个人卡点细节");
      assert.equal(host.textContent.includes("产品工程打磨"), true, "公开主线星团继续正常展示");

      // (f) 窄栏顶部分页切换器
      host.querySelector('[data-cockpit-tab="nebula"]').click();
      assert.equal(state.atlasCockpitTab, "nebula");
      assert.equal(host.querySelector("#atlas-engine-sliders").classList.contains("is-narrow-hidden"), true);
      assert.equal(host.querySelector("#atlas-engine-clock").classList.contains("is-narrow-hidden"), false);
    } finally {
      if (prevWin === undefined) delete globalThis.window;
      else globalThis.window = prevWin;
      if (prevDoc === undefined) delete globalThis.document;
      else globalThis.document = prevDoc;
    }
  });
});
