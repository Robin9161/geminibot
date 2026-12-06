import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { checkAndPushDecisionReminders, createDecisionRecord } from "../src/decision-store.mjs";
import { closeIndexDb } from "../src/lib/index-db.mjs";
import {
  acquireOrRenewFeishuHostLease,
  acquireRemoteJobLock,
  completeDailyRun,
  getRemoteJobLock,
  listClusterDevices,
  publishDeviceHeartbeat,
  releaseFeishuHostLease,
  releaseRemoteJobLock,
  revokeClusterDevice,
  setClusterPrimaryFeishuHost,
  tryClaimDailyRun,
} from "../src/lib/cluster-lease.mjs";
import {
  checkDailyBudgetLimit,
  loadClusterDailyUsage,
  recordDeviceDailyUsage,
  resolveEffectiveDailyRow,
  summarizeQuotaBreakdown,
  syncBudgetPauseState,
} from "../src/lib/quota.mjs";
import { createRoutineScheduler } from "../src/lib/routine-scheduler.mjs";
import { setConfiguredTimezone } from "../src/lib/time.mjs";
import { createMountDirBackend } from "../src/lib/webdav-client.mjs";
import { createTmpWorkspace } from "./helpers/tmp-workspace.mjs";

describe("Phase 10C · 跨设备主控租约、按日幂等防重与全设备合并额度", () => {
  it("1. 唯一飞书主控租约：90s 超时双备援原子抢占、主控恢复回切与设备吊销", async () => {
    const nasDir = await fs.mkdtemp(path.join(os.tmpdir(), "gb-lease-nas-"));
    try {
      const be = createMountDirBackend(nasDir);
      let now = 1_796_500_000_000;

      const winDev = { deviceId: "dev-win", name: "家里Win", aliases: ["Win"], platform: "win32" };
      const macDev = { deviceId: "dev-mac", name: "MacBook", aliases: ["Mac"], platform: "darwin" };
      const labDev = { deviceId: "dev-lab", name: "备用机", aliases: [], platform: "linux" };

      await publishDeviceHeartbeat(be, { deviceIdentity: winDev, feishuRole: "primary", nowFn: () => now });
      await publishDeviceHeartbeat(be, { deviceIdentity: macDev, feishuRole: "standby", nowFn: () => now });

      // Win 取得唯一飞书主控租约
      const lWin = await acquireOrRenewFeishuHostLease(be, {
        deviceId: winDev.deviceId,
        deviceName: winDev.name,
        role: "primary",
        nowFn: () => now,
      });
      assert.equal(lWin.holding, true);
      assert.equal(lWin.lease.epoch, 1);

      // 主控在线期间，Mac 不允许抢占
      const lMacTry = await acquireOrRenewFeishuHostLease(be, {
        deviceId: macDev.deviceId,
        deviceName: macDev.name,
        role: "standby",
        allowFailoverTakeover: true,
        nowFn: () => now + 30_000,
      });
      assert.equal(lMacTry.holding, false);
      assert.equal(lMacTry.reason, "HELD_BY_OTHER_HOST");

      // 超过 90s TTL（Win 掉线/关机），两台备援机并发尝试抢占，严格仅 1 台胜出
      const [rMac, rLab] = await Promise.all([
        acquireOrRenewFeishuHostLease(be, {
          deviceId: macDev.deviceId,
          deviceName: macDev.name,
          role: "standby",
          allowFailoverTakeover: true,
          nowFn: () => now + 95_000,
        }),
        acquireOrRenewFeishuHostLease(be, {
          deviceId: labDev.deviceId,
          deviceName: labDev.name,
          role: "standby",
          allowFailoverTakeover: true,
          nowFn: () => now + 95_000,
        }),
      ]);
      const winners = [rMac, rLab].filter((r) => r.holding);
      assert.equal(winners.length, 1);
      assert.equal(winners[0].lease.epoch, 2);

      // Win 恢复在线并按首选主控身份回切
      const reclaim = await acquireOrRenewFeishuHostLease(be, {
        deviceId: winDev.deviceId,
        deviceName: winDev.name,
        role: "primary",
        reclaimIfPrimary: true,
        nowFn: () => now + 110_000,
      });
      assert.equal(reclaim.holding, true);
      assert.equal(reclaim.lease.hostDeviceId, winDev.deviceId);
      assert.equal(reclaim.lease.epoch, 3);

      // 吊销备用机
      await revokeClusterDevice(be, labDev.deviceId, { revokedBy: winDev.deviceId, nowFn: () => now + 115_000 });
      const activeDevs = await listClusterDevices(be, { nowFn: () => now + 115_000 });
      assert.equal(activeDevs.some((d) => d.deviceId === labDev.deviceId), false);

      // 释放主控租约
      const rel = await releaseFeishuHostLease(be, { deviceId: winDev.deviceId, nowFn: () => now + 120_000 });
      assert.equal(rel.released, true);

      // 活跃会话锁生命周期
      await acquireRemoteJobLock(be, {
        threadId: "bot-reflect",
        deviceId: winDev.deviceId,
        deviceName: winDev.name,
        botName: "反思师",
        nowFn: () => now,
      });
      const busyLock = await getRemoteJobLock(be, "bot-reflect", { myDeviceId: macDev.deviceId, nowFn: () => now + 1000 });
      assert.equal(busyLock?.deviceName, "家里Win");
      assert.equal(await getRemoteJobLock(be, "bot-reflect", { myDeviceId: winDev.deviceId, nowFn: () => now + 1000 }), null);
      await releaseRemoteJobLock(be, { threadId: "bot-reflect", deviceId: winDev.deviceId });
      assert.equal(await getRemoteJobLock(be, "bot-reflect", { myDeviceId: macDev.deviceId, nowFn: () => now + 2000 }), null);
    } finally {
      await fs.rm(nasDir, { recursive: true, force: true });
    }
  });

  it("2. 例行调度与决策到期提醒跨设备按日幂等（Win 执行后 Mac 同天绝不重跑）", async () => {
    const nasDir = await fs.mkdtemp(path.join(os.tmpdir(), "gb-runs-nas-"));
    const wsWin = await createTmpWorkspace();
    const wsMac = await fs.mkdtemp(path.join(os.tmpdir(), "gb-runs-mac-"));
    setConfiguredTimezone("Asia/Shanghai");
    try {
      const be = createMountDirBackend(nasDir);
      const today = "2026-12-06";
      let runCount = 0;

      const makeBot = () => ({
        id: "bot-topic",
        name: "选题师",
        drawerKind: "topic",
        modelId: "gemini-4-neon-low",
        routine: { enabled: true, kind: "morning_brief", time: "08:00", lastRunDate: "" },
      });

      const storeWin = {
        studio: { briefFocus: "AI进展", feishu: { enabled: true, autoPushBriefs: true }, modelRouting: {} },
        bots: [makeBot()],
      };
      const storeMac = {
        studio: { briefFocus: "AI进展", feishu: { enabled: true, autoPushBriefs: true }, modelRouting: {} },
        bots: [makeBot()],
      };

      const fixedNowMs = Date.parse("2026-12-06T09:00:00+08:00");
      const schedWin = createRoutineScheduler({
        getStore: () => storeWin,
        getThreads: () => ({}),
        persistStore: async () => {},
        persistThread: async () => {},
        activeJobs: new Map(),
        getViewingThreadId: () => null,
        getWorkspaceDirFn: () => wsWin.dir,
        nowFn: () => fixedNowMs,
        startupNow: { date: today, hhmm: "07:00" },
        claimClusterRunFn: ({ kind, key, date }) =>
          tryClaimDailyRun(be, { kind, key, date, deviceId: "dev-win", nowFn: () => fixedNowMs }),
        completeClusterRunFn: ({ kind, key, date, status, error }) =>
          completeDailyRun(be, { kind, key, date, deviceId: "dev-win", status, error, nowFn: () => fixedNowMs }),
        runBotDmTurnFn: async () => {
          runCount++;
          return { id: "r1", text: "今日早报正文" };
        },
      });

      const schedMac = createRoutineScheduler({
        getStore: () => storeMac,
        getThreads: () => ({}),
        persistStore: async () => {},
        persistThread: async () => {},
        activeJobs: new Map(),
        getViewingThreadId: () => null,
        getWorkspaceDirFn: () => wsMac,
        nowFn: () => fixedNowMs + 5000,
        startupNow: { date: today, hhmm: "07:00" },
        claimClusterRunFn: ({ kind, key, date }) =>
          tryClaimDailyRun(be, { kind, key, date, deviceId: "dev-mac", nowFn: () => fixedNowMs + 5000 }),
        completeClusterRunFn: ({ kind, key, date, status, error }) =>
          completeDailyRun(be, { kind, key, date, deviceId: "dev-mac", status, error, nowFn: () => fixedNowMs + 5000 }),
        runBotDmTurnFn: async () => {
          runCount++;
          return { id: "r2", text: "不应触发的重复早报" };
        },
      });

      const winTasks = schedWin.tickAutoRoutines();
      await Promise.all(winTasks);
      assert.equal(runCount, 1);

      const macTasks = schedMac.tickAutoRoutines();
      const macResults = await Promise.all(macTasks);
      assert.equal(runCount, 1, "Mac 不得重复执行今日早报");
      assert.equal(macResults[0]?.reason, "ALREADY_DONE");

      // 决策到期飞书提醒跨机幂等（两个独立本地 workspace 共用同一 NAS 幂等锁）
      for (const dir of [wsWin.dir, wsMac]) {
        await createDecisionRecord(
          { kind: "commitment", title: "本周交周报", confidencePct: 85, reviewAt: today },
          { workspaceDir: dir }
        );
      }
      let pushedTimes = 0;
      const pushFn = async () => {
        pushedTimes++;
        return { ok: true };
      };
      await checkAndPushDecisionReminders({
        store: storeWin,
        workspaceDir: wsWin.dir,
        today,
        pushToFeishuFn: pushFn,
        claimClusterRunFn: ({ kind, key, date }) => tryClaimDailyRun(be, { kind, key, date, deviceId: "dev-win" }),
        completeClusterRunFn: ({ kind, key, date, status, error }) =>
          completeDailyRun(be, { kind, key, date, deviceId: "dev-win", status, error }),
      });
      await checkAndPushDecisionReminders({
        store: storeMac,
        workspaceDir: wsMac,
        today,
        pushToFeishuFn: pushFn,
        claimClusterRunFn: ({ kind, key, date }) => tryClaimDailyRun(be, { kind, key, date, deviceId: "dev-mac" }),
        completeClusterRunFn: ({ kind, key, date, status, error }) =>
          completeDailyRun(be, { kind, key, date, deviceId: "dev-mac", status, error }),
      });
      assert.equal(pushedTimes, 1);
    } finally {
      setConfiguredTimezone("");
      closeIndexDb(wsMac);
      await fs.rm(nasDir, { recursive: true, force: true });
      await fs.rm(wsMac, { recursive: true, force: true });
      await wsWin.cleanup();
    }
  });

  it("3. 多设备分桶每日额度汇总与全账号预算熔断", async () => {
    const ws = await createTmpWorkspace();
    try {
      const today = "2026-12-06";
      for (let i = 0; i < 8; i++) {
        await recordDeviceDailyUsage({
          workspaceDir: ws.dir,
          deviceId: "dev-win",
          deviceName: "家里Win",
          botId: "bot-diary",
          modelId: "gemini-4-neon-low",
          taskType: "chat",
          nowDate: today,
        });
      }
      for (let i = 0; i < 7; i++) {
        await recordDeviceDailyUsage({
          workspaceDir: ws.dir,
          deviceId: "dev-mac",
          deviceName: "MacBook",
          botId: "bot-reflect",
          modelId: "claude-sonnet-5-5-medium",
          taskType: "routine",
          nowDate: today,
        });
      }

      const clusterUsage = await loadClusterDailyUsage({ workspaceDir: ws.dir, days: 14, today });
      assert.equal(clusterUsage[today].totalCalls, 15);
      assert.equal(clusterUsage[today].backgroundCalls, 7);
      assert.equal(clusterUsage[today].byDevice["dev-win"].calls, 8);
      assert.equal(clusterUsage[today].byDevice["dev-mac"].calls, 7);

      const store = {
        studio: { modelRouting: { dailyBudgetCap: 15, dailyBackgroundCap: 10, usageStats: {}, dailyUsage: {} } },
        bots: [
          { id: "bot-diary", name: "日记师" },
          { id: "bot-reflect", name: "反思师" },
        ],
      };

      const check = checkDailyBudgetLimit(store, { isBackground: false, today, clusterDailyUsage: clusterUsage });
      assert.equal(check.allowed, false);
      assert.equal(check.usedToday, 15);

      const pauseSync = syncBudgetPauseState(store, { today, isBackground: true, clusterDailyUsage: clusterUsage });
      assert.equal(pauseSync.paused, true);

      const breakdown = summarizeQuotaBreakdown(store, { days: 7, today, clusterDailyUsage: clusterUsage });
      assert.equal(breakdown.todayUsage.totalCalls, 15);
      assert.equal(breakdown.todayUsage.byDevice["dev-win"].calls, 8);
      assert.equal(breakdown.todayUsage.byDevice["dev-mac"].calls, 7);
    } finally {
      await ws.cleanup();
    }
  });

  it("4. setClusterPrimaryFeishuHost 预先指定主控后可平滑接管、同日升版额度保留及 tickAutoRoutines 预算熔断", async () => {
    const nasDir = await fs.mkdtemp(path.join(os.tmpdir(), "gb-preprimary-"));
    const ws = await createTmpWorkspace();
    try {
      const be = createMountDirBackend(nasDir);
      let now = 1_796_700_000_000;

      // 在无租约时预先设置首选主控为 dev-win
      const pre = await setClusterPrimaryFeishuHost(be, {
        primaryDeviceId: "dev-win",
        primaryDeviceName: "家里Win",
        nowFn: () => now,
      });
      assert.equal(pre.ok, true);
      assert.equal(pre.lease.primaryDeviceId, "dev-win");

      // standby Mac 先上线接管（不应因 hostDeviceId=="" 而遭遇 If-None-Match 412 死循环）
      const macAcquire = await acquireOrRenewFeishuHostLease(be, {
        deviceId: "dev-mac",
        deviceName: "MacBook",
        role: "standby",
        allowFailoverTakeover: true,
        nowFn: () => now + 1000,
      });
      assert.equal(macAcquire.holding, true);
      assert.equal(macAcquire.lease.primaryDeviceId, "dev-win");

      // Win 随后上线凭借 primaryDeviceId 平滑回切
      const winReclaim = await acquireOrRenewFeishuHostLease(be, {
        deviceId: "dev-win",
        deviceName: "家里Win",
        role: "primary",
        reclaimIfPrimary: true,
        nowFn: () => now + 2000,
      });
      assert.equal(winReclaim.holding, true);
      assert.equal(winReclaim.lease.hostDeviceId, "dev-win");

      // 同日升版额度过渡：单机已有 12 次计数 + 随后双设备新分桶合计 5 次 -> 仍取更高水位不漏算
      const eff = resolveEffectiveDailyRow(
        {
          dailyUsage: {
            "2026-12-06": { totalCalls: 12, backgroundCalls: 4 },
          },
        },
        "2026-12-06",
        {
          "2026-12-06": {
            totalCalls: 5,
            backgroundCalls: 1,
            byDevice: { "dev-win": { calls: 3, backgroundCalls: 1 }, "dev-mac": { calls: 2, backgroundCalls: 0 } },
          },
        }
      );
      assert.equal(eff.totalCalls, 12);
      assert.equal(eff.backgroundCalls, 4);

      // tickAutoRoutines 遵循全账号 clusterDailyUsage 上限触发并保持 pausedByBudget
      setConfiguredTimezone("Asia/Shanghai");
      const today = "2026-12-06";
      for (let i = 0; i < 5; i++) {
        await recordDeviceDailyUsage({
          workspaceDir: ws.dir,
          deviceId: "dev-mac",
          deviceName: "MacBook",
          botId: "bot-topic",
          modelId: "gemini-4-neon-low",
          taskType: "routine",
          nowDate: today,
        });
      }
      const fixedNow = Date.parse("2026-12-06T09:00:00+08:00");
      const store = {
        studio: {
          briefFocus: "AI",
          modelRouting: { dailyBudgetCap: 20, dailyBackgroundCap: 5, pausedByBudget: false, usageStats: {}, dailyUsage: {} },
        },
        bots: [
          {
            id: "bot-topic",
            name: "选题师",
            drawerKind: "topic",
            modelId: "gemini-4-neon-low",
            routine: { enabled: true, kind: "morning_brief", time: "08:00", lastRunDate: "" },
          },
        ],
      };
      let ran = 0;
      const sched = createRoutineScheduler({
        getStore: () => store,
        getThreads: () => ({}),
        persistStore: async () => {},
        persistThread: async () => {},
        activeJobs: new Map(),
        getViewingThreadId: () => null,
        getWorkspaceDirFn: () => ws.dir,
        nowFn: () => fixedNow,
        startupNow: { date: today, hhmm: "07:00" },
        getClusterDailyUsageFn: () => loadClusterDailyUsage({ workspaceDir: ws.dir, days: 7, today }),
        runBotDmTurnFn: async () => {
          ran++;
          return { id: "r", text: "x" };
        },
      });
      await sched.refreshClusterDailyUsage();
      const tasks = sched.tickAutoRoutines();
      assert.equal(tasks.length, 0);
      assert.equal(ran, 0);
      assert.equal(store.studio.modelRouting.pausedByBudget, true);
      // 再次 tick 不会误清空 pausedByBudget
      sched.tickAutoRoutines();
      assert.equal(store.studio.modelRouting.pausedByBudget, true);
    } finally {
      setConfiguredTimezone("");
      await fs.rm(nasDir, { recursive: true, force: true });
      await ws.cleanup();
    }
  });
});
