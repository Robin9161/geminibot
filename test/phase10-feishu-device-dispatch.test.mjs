import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

import {
  buildDevicesControlCard,
  buildOfflineDeviceChoiceCard,
  createFeishuEventHandlers,
  dispatchFeishuMessage,
  handleFeishuCardAction,
  handleFeishuMenuEvent,
  parseFeishuMentions,
  sendFeishuMessage,
} from "../src/feishu-bridge.mjs";
import {
  acquireRemoteJobLock,
  publishDeviceHeartbeat,
  releaseRemoteJobLock,
} from "../src/lib/cluster-lease.mjs";
import { createClusterRuntime } from "../src/lib/cluster-runtime.mjs";
import { reconcileDaemonWriterLease, resolveDaemonFeishuHostAllowed } from "../src/lib/daemon-controller.mjs";
import { loadOrCreateDeviceIdentity, updateDeviceIdentity } from "../src/lib/device-identity.mjs";
import {
  claimNextInboxTask,
  completeRunningTask,
  drainDispatchOutbox,
  enqueueDeviceTask,
  enqueuePendingOfflineTask,
  getPendingOfflineTask,
  promoteQueuedOfflineTasks,
  recoverStaleRunningTasks,
  renewRunningTaskLease,
  updatePendingOfflineTaskStatus,
  writeDispatchOutbox,
} from "../src/lib/device-dispatch.mjs";
import {
  applyLocalDeviceOverlay,
  extractLocalFieldsFromStore,
  loadLocalDeviceState,
  sanitizeStoreForSync,
} from "../src/lib/local-device-store.mjs";
import { createMountDirBackend } from "../src/lib/webdav-client.mjs";
import { renderSidebarDOM, renderSidebarHtml } from "../src/ui/sidebar.js";
import { createInitialState } from "../src/ui/state.js";
import { bindDiyView, loadDiyTabData, renderDiyView } from "../src/view-diy.js";
import { createFakeAgy } from "./helpers/fake-agy.mjs";
import { createTmpWorkspace } from "./helpers/tmp-workspace.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

async function withDeviceEnv(files, fn) {
  const keys = ["GEMINIBOT_DEVICE_FILE", "GEMINIBOT_LOCAL_DEVICE_FILE", "GEMINIBOT_SECRETS_FILE", "GEMINIBOT_WORKSPACE"];
  const prev = {};
  for (const k of keys) {
    prev[k] = Object.hasOwn(process.env, k) ? process.env[k] : undefined;
  }
  if (files.deviceFile) process.env.GEMINIBOT_DEVICE_FILE = files.deviceFile;
  if (files.localDeviceFile) process.env.GEMINIBOT_LOCAL_DEVICE_FILE = files.localDeviceFile;
  if (files.secretsFile) process.env.GEMINIBOT_SECRETS_FILE = files.secretsFile;
  if (files.workspaceDir) process.env.GEMINIBOT_WORKSPACE = files.workspaceDir;
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

function createTestDom() {
  return new JSDOM(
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
    if (out && typeof out.then === "function") return out.finally(restore);
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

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
        reject(new Error(`MCP request timeout: ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  const initResp = await request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "phase10-test", version: "1.0.0" },
  });
  sendRaw({ jsonrpc: "2.0", method: "notifications/initialized" });

  return {
    initResp,
    listTools: () => request("tools/list", {}),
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
        }, 3000);
        proc.once("exit", () => {
          clearTimeout(killer);
          resolve();
        });
      });
    },
  };
}

describe("Phase 10 · Batch 2 飞书单机器人 @设备 派单、多设备协同与 UI 端到端", () => {
  it("1. parseFeishuMentions 支持 @device / @alias（大小写不敏感）/ @device @bot / @bot @device / 仅 @bot 与未命中场景", () => {
    const devices = [
      { deviceId: "dev-win", name: "家里Win", aliases: ["Win", "台式机"], online: true },
      { deviceId: "dev-mac", name: "MacBook", aliases: ["Mac", "Air"], online: true },
      { deviceId: "dev-revoked", name: "旧电脑", aliases: ["OldPC"], revoked: true },
    ];
    const bots = [
      { id: "bot-topic", name: "选题官" },
      { id: "bot-copy", name: "文案编辑" },
    ];

    // 1a. @device
    const r1 = parseFeishuMentions("@MacBook 帮我查一下本地视频工程", { devices, bots });
    assert.equal(r1.targetDevice?.deviceId, "dev-mac");
    assert.equal(r1.targetBot, null);
    assert.equal(r1.bodyText, "帮我查一下本地视频工程");

    // 1b. @alias（大小写不敏感）+ 被吊销设备不可命中
    const r2 = parseFeishuMentions("@win 查看运行状态", { devices, bots });
    assert.equal(r2.targetDevice?.deviceId, "dev-win");
    assert.equal(r2.bodyText, "查看运行状态");

    const rRev = parseFeishuMentions("@OldPC 测试", { devices, bots });
    assert.equal(rRev.targetDevice, null);
    assert.equal(rRev.bodyText, "@OldPC 测试");

    // 1c. @device @bot
    const r3 = parseFeishuMentions("@mac @选题官 给我三个选题方向", { devices, bots });
    assert.equal(r3.targetDevice?.deviceId, "dev-mac");
    assert.equal(r3.targetBot?.id, "bot-topic");
    assert.equal(r3.bodyText, "给我三个选题方向");

    // 1d. @bot @device
    const r4 = parseFeishuMentions("@文案编辑 @家里Win 润色第 2 段", { devices, bots });
    assert.equal(r4.targetBot?.id, "bot-copy");
    assert.equal(r4.targetDevice?.deviceId, "dev-win");
    assert.equal(r4.bodyText, "润色第 2 段");

    // 1e. 仅 @bot
    const r5 = parseFeishuMentions("@选题官 整理本周选题", { devices, bots });
    assert.equal(r5.targetDevice, null);
    assert.equal(r5.targetBot?.id, "bot-topic");
    assert.equal(r5.bodyText, "整理本周选题");

    // 1f. 未命中
    const r6 = parseFeishuMentions("@不存在设备 请回复", { devices, bots });
    assert.equal(r6.targetDevice, null);
    assert.equal(r6.targetBot, null);
    assert.equal(r6.bodyText, "@不存在设备 请回复");

    // 1g. 短设备别名不劫持长角色名 + @Bot 大小写不敏感（Major #5 & Minor #1）
    const devicesPref = [
      ...devices,
      { deviceId: "dev-ai", name: "工作站", aliases: ["AI"], online: true },
    ];
    const botsPref = [...bots, { id: "bot-ai", name: "AI助手" }];
    const r7 = parseFeishuMentions("@AI助手 帮我总结会议", { devices: devicesPref, bots: botsPref });
    assert.equal(r7.targetDevice, null);
    assert.equal(r7.targetBot?.id, "bot-ai");
    assert.equal(r7.bodyText, "帮我总结会议");

    const r8 = parseFeishuMentions("@ai助手 请核对", { devices: devicesPref, bots: botsPref });
    assert.equal(r8.targetDevice, null);
    assert.equal(r8.targetBot?.id, "bot-ai");
    assert.equal(r8.bodyText, "请核对");
  });

  it("2. 在线 @device 派单闭环：inbox 领单 -> 直发 REST（含 uuid 去重与 📍 落款）与无凭据 worker -> outbox -> 主控代发", async () => {
    const nasRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gb-p10-online-nas-"));
    const backend = createMountDirBackend(nasRoot);
    const createdCalls = [];
    const mockClientFactory = () => ({
      im: {
        v1: {
          message: {
            create: async (req) => {
              createdCalls.push(req);
              return { code: 0, data: { message_id: `msg-${createdCalls.length}` } };
            },
          },
        },
      },
    });

    try {
      // 2a. 写入在线目标设备派单并原子认领 -> 直发 REST 验证 uuid 与 📍 落款
      const enq = await enqueueDeviceTask(backend, {
        targetDeviceId: "dev-mac",
        targetDeviceName: "MacBook",
        botId: "bot-topic",
        botName: "选题官",
        prompt: "总结项目目录",
        chatId: "oc_chat_1",
      });
      assert.equal(enq.ok, true);

      const claimed = await claimNextInboxTask(backend, "dev-mac");
      assert.equal(claimed.claimed, true);
      assert.equal(claimed.task.taskId, enq.taskId);

      // 二次认领应为空（不可重复领同一任务）
      const secondClaim = await claimNextInboxTask(backend, "dev-mac");
      assert.equal(secondClaim.claimed, false);

      const sendRes = await sendFeishuMessage({
        chatId: claimed.task.chatId,
        appId: "cli_test",
        appSecret: "sec_test",
        uuid: claimed.task.taskId,
        roleName: "MacBook · 选题官",
        text: "已在 MacBook 完成目录检查。",
        sourceDeviceMeta: { deviceName: "MacBook", modelId: "gemini-3-flash" },
        clientFactory: mockClientFactory,
      });
      assert.equal(sendRes.ok, true);
      assert.equal(sendRes.idempotentUuid, enq.taskId);
      assert.equal(createdCalls.length, 1);
      assert.equal(createdCalls[0].data.uuid, enq.taskId.slice(0, 50));
      const directCard = JSON.parse(createdCalls[0].data.content);
      assert.equal(
        directCard.elements.some(
          (el) => el.tag === "note" && el.elements?.[0]?.content === "📍 MacBook · gemini-3-flash"
        ),
        true
      );
      await completeRunningTask(backend, { taskId: claimed.task.taskId });

      // 2b. 无飞书凭据 worker 写入 dispatch outbox -> 主控 drainDispatchOutbox 代发回传并删除 outbox 文件
      const outboxWrite = await writeDispatchOutbox(backend, {
        taskId: "dsp-worker-001",
        chatId: "oc_chat_1",
        roleName: "WorkerPC",
        text: "无凭据节点执行结果已同步。",
        deviceId: "dev-worker",
        deviceName: "WorkerPC",
        modelId: "gemini-3-low",
      });
      assert.equal(outboxWrite.ok, true);

      const drained = await drainDispatchOutbox(backend, async (rec) => {
        const res = await sendFeishuMessage({
          chatId: rec.chatId,
          appId: "cli_test",
          appSecret: "sec_test",
          uuid: rec.taskId,
          roleName: rec.roleName,
          text: rec.text,
          sourceDeviceMeta: { deviceName: rec.deviceName, modelId: rec.modelId },
          clientFactory: mockClientFactory,
        });
        return res.ok === true;
      });
      assert.equal(drained.delivered, 1);
      assert.equal(drained.failed, 0);
      assert.equal(createdCalls.length, 2);
      assert.equal(createdCalls[1].data.uuid, "dsp-worker-001");
      const outboxCard = JSON.parse(createdCalls[1].data.content);
      assert.equal(
        outboxCard.elements.some(
          (el) => el.tag === "note" && el.elements?.[0]?.content === "📍 WorkerPC · gemini-3-low"
        ),
        true
      );

      // outbox 文件已被清理，再次 drain 应不再重复投递
      const drainedAgain = await drainDispatchOutbox(backend, async () => true);
      assert.equal(drainedAgain.delivered, 0);

      // 2c. 过期僵尸任务有限次重入队 + 超限写超时告警（Blocking #3）
      let fakeClock = 1_700_000_000_000;
      const staleEnq = await enqueueDeviceTask(
        backend,
        {
          taskId: "dsp-stale-001",
          targetDeviceId: "dev-stale",
          targetDeviceName: "StaleMac",
          prompt: "执行耗时同步",
          chatId: "oc_chat_1",
        },
        { nowFn: () => fakeClock }
      );
      assert.equal(staleEnq.ok, true);
      const staleClaim = await claimNextInboxTask(backend, "dev-stale", {
        leaseTtlMs: 30_000,
        nowFn: () => fakeClock,
      });
      assert.equal(staleClaim.claimed, true);
      const renewed = await renewRunningTaskLease(backend, {
        taskId: staleClaim.task.taskId,
        leaseTtlMs: 30_000,
        nowFn: () => fakeClock + 20_000,
      });
      assert.equal(renewed, true);

      // 未过续期上限时不得回收
      const notExpired = await recoverStaleRunningTasks(backend, { nowFn: () => fakeClock + 40_000 });
      assert.equal(notExpired.recovered.length, 0);

      // 过期后第 1 次重入队 (retryCount = 1 <= 2)
      const rec1 = await recoverStaleRunningTasks(backend, { maxRetries: 2, nowFn: () => fakeClock + 60_000 });
      assert.equal(rec1.recovered.includes("dsp-stale-001"), true);
      const reClaim1 = await claimNextInboxTask(backend, "dev-stale", {
        leaseTtlMs: 10_000,
        nowFn: () => fakeClock + 61_000,
      });
      assert.equal(reClaim1.task.retryCount, 1);

      // 直接推进至超出 maxRetries (设 maxRetries=0 模拟连续超限 -> outbox 告警)
      const recTimeout = await recoverStaleRunningTasks(backend, { maxRetries: 0, nowFn: () => fakeClock + 90_000 });
      assert.equal(recTimeout.timedOut.includes("dsp-stale-001"), true);
      const timeoutOutbox = await drainDispatchOutbox(
        backend,
        async (rec) => {
          assert.equal(rec.title, "跨设备任务执行超时");
          return true;
        },
        { nowFn: () => fakeClock + 90_000 }
      );
      assert.equal(timeoutOutbox.delivered, 1);

      // 2d. clusterRuntime.pollDispatchOnce 支持纯卡片回复 + 忙碌排队后的 deliverLaterFn 异步延迟回传（Blocking #3）
      const cardDeliveries = [];
      const wsDisp = await createTmpWorkspace({ prefix: "gb-p10-disp-rt-" });
      const cfgDisp = await fs.mkdtemp(path.join(os.tmpdir(), "gb-p10-dispcfg-"));
      try {
        await withDeviceEnv(
          {
            workspaceDir: wsDisp.dir,
            deviceFile: path.join(cfgDisp, "device.json"),
            localDeviceFile: path.join(cfgDisp, "local-device.json"),
            secretsFile: path.join(cfgDisp, "secrets.json"),
          },
          async () => {
            const devDisp = await updateDeviceIdentity({ name: "DispNode" }, {});
            let lateDeliver = null;
            const rtDisp = createClusterRuntime({
              getStore: () => ({
                studio: {
                  nasBackup: { enabled: true, mode: "mount", syncMode: "bidirectional", mountPath: nasRoot },
                  feishu: { enabled: true, appId: "cli_test", defaultChatId: "oc_chat_1" },
                },
              }),
              getSecrets: () => ({ feishuAppSecret: "sec_test" }),
              reloadSecretsFn: async () => ({ feishuAppSecret: "sec_test" }),
              getWorkspaceDirFn: () => wsDisp.dir,
              persistStoreFn: async () => {},
              sendFeishuMessageFn: async (msg) => {
                cardDeliveries.push(msg);
                return { ok: true };
              },
              onExecuteDispatchTaskFn: async (task, { deliverLaterFn }) => {
                if (task.taskId === "dsp-card-only") {
                  return {
                    card: { header: { title: { tag: "plain_text", content: "状态卡" } }, elements: [] },
                    replyText: "",
                    roleName: "状态助手",
                  };
                }
                lateDeliver = deliverLaterFn;
                return { silent: true };
              },
              nowFn: () => fakeClock,
            });
            await enqueueDeviceTask(
              backend,
              { taskId: "dsp-card-only", targetDeviceId: devDisp.deviceId, prompt: "/状态", chatId: "oc_chat_1" },
              { nowFn: () => fakeClock }
            );
            await rtDisp.pollDispatchOnce();
            assert.equal(cardDeliveries.length, 1);
            assert.equal(cardDeliveries[0].card?.header?.title?.content, "状态卡");

            await enqueueDeviceTask(
              backend,
              { taskId: "dsp-late-queue", targetDeviceId: devDisp.deviceId, prompt: "排队问题", chatId: "oc_chat_1" },
              { nowFn: () => fakeClock }
            );
            await rtDisp.pollDispatchOnce();
            assert.equal(cardDeliveries.length, 1);
            assert.equal(typeof lateDeliver, "function");
            await lateDeliver({ replyText: "排队任务稍后完成！", roleName: "选题官", modelId: "gemini-3-flash" });
            assert.equal(cardDeliveries.length, 2);
            assert.equal(cardDeliveries[1].text, "排队任务稍后完成！");
            assert.equal(cardDeliveries[1].uuid, "dsp-late-queue");
          }
        );
      } finally {
        await wsDisp.cleanup();
        await fs.rm(cfgDisp, { recursive: true, force: true }).catch(() => {});
      }
    } finally {
      await fs.rm(nasRoot, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("3. 离线 @device 双按钮选择卡：入队等上线升格执行 & 立即主控代办 CAS 防双击与 📍 代办落款", async () => {
    const nasRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gb-p10-offline-nas-"));
    const backend = createMountDirBackend(nasRoot);
    let nowMs = 1_700_000_000_000;
    const nowFn = () => nowMs;
    const fakeWs = await createTmpWorkspace({ prefix: "gb-p10-off-" });

    try {
      const store = {
        studio: {
          userProfile: { nickname: "Robin" },
          nasBackup: { enabled: true, mode: "mount", syncMode: "bidirectional", mountPath: nasRoot },
          feishu: {
            enabled: true,
            appId: "cli_app",
            ownerOpenIds: ["ou_owner"],
            defaultChatId: "oc_owner_chat",
            allowGroupChat: false,
            activeBotId: "",
          },
        },
        bots: [{ id: "bot-topic", name: "选题官", role: "选题", enabled: true }],
        groups: [],
        sections: [],
      };
      const threads = { "bot-topic": [] };

      const rtHost = createClusterRuntime({
        getStore: () => store,
        getThreads: () => threads,
        getSecrets: () => ({ feishuAppSecret: "sec_host" }),
        reloadSecretsFn: async () => ({ feishuAppSecret: "sec_host" }),
        getWorkspaceDirFn: () => fakeWs.dir,
        persistStoreFn: async () => {},
        nowFn,
      });

      // 初始化主控设备身份为 家里Win，并在 NAS 上登记一台离线的 MacBook（lastSeenMs 为 120s 前）
      await updateDeviceIdentity({ name: "家里Win", aliases: ["Win"] }, {});
      await publishDeviceHeartbeat(
        backend,
        {
          deviceIdentity: { deviceId: "dev-off-mac", name: "离线Mac", aliases: ["Mac"] },
          feishuRole: "standby",
          holdingFeishuHost: false,
          syncMode: "bidirectional",
          nowFn: () => nowMs - 120_000,
        },
        { nowFn: () => nowMs - 120_000 }
      );
      await rtHost.tickHeartbeatAndLease();

      // 3a. 派单给离线设备 -> 回复二选一选择卡
      const dispatchReplies = [];
      await dispatchFeishuMessage({
        store,
        threads,
        persistStore: async () => {},
        persistThread: async () => {},
        activeJobs: new Map(),
        getViewingThreadId: () => null,
        chatId: "oc_owner_chat",
        senderOpenId: "ou_owner",
        messageId: "om_1",
        text: "@离线Mac 帮我分析本地项目",
        clusterRuntime: rtHost,
        secrets: { feishuAppSecret: "sec_host" },
        replyFn: async (opts) => {
          dispatchReplies.push(opts);
        },
      });
      assert.equal(dispatchReplies.length, 1);
      assert.ok(dispatchReplies[0].card);
      assert.ok(String(dispatchReplies[0].card.header?.title?.content).includes("离线Mac 当前离线"));
      const actionVals = dispatchReplies[0].card.elements.find((e) => e.tag === "action")?.actions || [];
      const queueBtn = actionVals.find((a) => a.value?.action === "offline_dispatch_queue");
      const hostBtn = actionVals.find((a) => a.value?.action === "offline_dispatch_host");
      assert.ok(queueBtn?.value?.taskId);
      assert.ok(hostBtn?.value?.taskId);

      // 3b. 点击「入队等上线执行」-> pending 状态变为 queued -> 上线 promoteQueuedOfflineTasks -> 可被认领
      const cardSent = [];
      const queueAct = await handleFeishuCardAction({
        val: queueBtn.value,
        chatId: "oc_owner_chat",
        openId: "ou_owner",
        chatType: "p2p",
        store,
        threads,
        persistStore: async () => {},
        clusterRuntime: rtHost,
        secrets: { feishuAppSecret: "sec_host" },
        sendReplyFn: async (opts) => {
          cardSent.push(opts);
          return { ok: true };
        },
      });
      assert.equal(queueAct.toast?.type, "success");
      const pendingAfterQueue = await getPendingOfflineTask(backend, "dev-off-mac", queueBtn.value.taskId);
      assert.equal(pendingAfterQueue?.task?.status, "queued");

      // 3b-2. 已入队（status=queued）的离线任务不允许再点击「主控代办」重复抢占（Major #1）
      const blockedQueuedHost = await handleFeishuCardAction({
        val: hostBtn.value,
        chatId: "oc_owner_chat",
        openId: "ou_owner",
        chatType: "p2p",
        store,
        threads,
        persistStore: async () => {},
        clusterRuntime: rtHost,
        secrets: { feishuAppSecret: "sec_host" },
        sendReplyFn: async () => ({ ok: true }),
      });
      assert.equal(blockedQueuedHost.toast?.type, "warning");

      const prom = await promoteQueuedOfflineTasks(backend, "dev-off-mac", { nowFn });
      assert.equal(prom.promoted.length, 1);
      const macClaim = await claimNextInboxTask(backend, "dev-off-mac", { nowFn });
      assert.equal(macClaim.claimed, true);
      assert.equal(macClaim.task.promotedFromOffline, true);
      assert.equal(macClaim.task.prompt, "帮我分析本地项目");
      await completeRunningTask(backend, { taskId: macClaim.task.taskId });

      // 3c. 再写一条离线待确认任务，测试并发 Promise.all 连点 CAS 防双击 + 📍 主控（代办 ...）落款（Major #1）
      const offHostTask = await enqueuePendingOfflineTask(
        backend,
        {
          targetDeviceId: "dev-off-mac",
          targetDeviceName: "离线Mac",
          botName: "",
          prompt: "/状态",
          chatId: "oc_owner_chat",
        },
        { nowFn }
      );
      assert.equal(offHostTask.ok, true);

      const hostExecReplies = [];
      const [clickResA, clickResB] = await Promise.all([
        handleFeishuCardAction({
          val: { action: "offline_dispatch_host", taskId: offHostTask.taskId, targetDeviceId: "dev-off-mac" },
          chatId: "oc_owner_chat",
          openId: "ou_owner",
          chatType: "p2p",
          store,
          threads,
          persistStore: async () => {},
          clusterRuntime: rtHost,
          secrets: { feishuAppSecret: "sec_host" },
          sendReplyFn: async (opts) => {
            hostExecReplies.push(opts);
            return { ok: true };
          },
        }),
        handleFeishuCardAction({
          val: { action: "offline_dispatch_host", taskId: offHostTask.taskId, targetDeviceId: "dev-off-mac" },
          chatId: "oc_owner_chat",
          openId: "ou_owner",
          chatType: "p2p",
          store,
          threads,
          persistStore: async () => {},
          clusterRuntime: rtHost,
          secrets: { feishuAppSecret: "sec_host" },
          sendReplyFn: async (opts) => {
            hostExecReplies.push(opts);
            return { ok: true };
          },
        }),
      ]);
      const toastTypes = [clickResA.toast?.type, clickResB.toast?.type].sort();
      assert.deepEqual(toastTypes, ["success", "warning"]);

      for (let i = 0; i < 40 && hostExecReplies.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(hostExecReplies.length, 1);
      assert.equal(hostExecReplies[0].sourceDeviceMeta?.deviceName, "家里Win（代办 离线Mac）");

      // 3c-2. 失租后 handleFeishuCardAction 与 handleFeishuMenuEvent 均拒执（Major #4）
      const lostHostRuntime = {
        isBidirectionalActive: () => true,
        isHoldingFeishuHost: () => false,
      };
      const lostCardRes = await handleFeishuCardAction({
        val: { action: "studio_status" },
        chatId: "oc_owner_chat",
        openId: "ou_owner",
        chatType: "p2p",
        store,
        threads,
        persistStore: async () => {},
        clusterRuntime: lostHostRuntime,
        secrets: { feishuAppSecret: "sec_host" },
        sendReplyFn: async () => ({ ok: true }),
      });
      assert.equal(lostCardRes.toast?.type, "warning");
      const lostMenuRes = await handleFeishuMenuEvent({
        eventKey: "studio_status",
        chatId: "oc_owner_chat",
        openId: "ou_owner",
        store,
        threads,
        persistStore: async () => {},
        clusterRuntime: lostHostRuntime,
        secrets: { feishuAppSecret: "sec_host" },
        sendReplyFn: async () => ({ ok: true }),
      });
      assert.equal(lostMenuRes.error, "NOT_FEISHU_HOST");

      // 3d. 测试 buildDevicesControlCard & buildOfflineDeviceChoiceCard 纯渲染字段
      const devCard = buildDevicesControlCard({
        devices: [
          { deviceId: "dev-1", name: "家里Win", online: true, holdingFeishuHost: true, aliases: ["Win"] },
          { deviceId: "dev-off-mac", name: "离线Mac", online: false, pendingOfflineCount: 1 },
        ],
        selfDeviceId: "dev-1",
        pendingOfflineCount: 1,
      });
      assert.ok(devCard.elements[0].content.includes("**家里Win**（本机） · 👑 飞书主控"));
      assert.ok(devCard.elements[0].content.includes("待机队列 1"));
      const offCard = buildOfflineDeviceChoiceCard({
        targetDevice: { deviceId: "dev-off-mac", name: "离线Mac" },
        hostDeviceName: "家里Win",
        taskId: "t-xyz",
        botName: "选题官",
        promptPreview: "整理内容",
      });
      assert.ok(offCard.elements[0].content.includes("指定角色：**选题官**"));
    } finally {
      await fakeWs.cleanup();
      await fs.rm(nasRoot, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("4. cluster-runtime 生命周期：90s 离线接管通知、失租停桥 onLoseFeishuHost、同机互斥与无凭据禁止夺权", async () => {
    const nasRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gb-p10-rt-nas-"));
    const wsA = await createTmpWorkspace({ prefix: "gb-p10-rta-", setEnv: false });
    const wsB = await createTmpWorkspace({ prefix: "gb-p10-rtb-", setEnv: false });
    const wsC = await createTmpWorkspace({ prefix: "gb-p10-rtc-", setEnv: false });
    const cfgA = await fs.mkdtemp(path.join(os.tmpdir(), "gb-p10-cfga-"));
    const cfgB = await fs.mkdtemp(path.join(os.tmpdir(), "gb-p10-cfgb-"));
    const cfgC = await fs.mkdtemp(path.join(os.tmpdir(), "gb-p10-cfgc-"));

    const filesA = {
      workspaceDir: wsA.dir,
      deviceFile: path.join(cfgA, "device.json"),
      localDeviceFile: path.join(cfgA, "local-device.json"),
      secretsFile: path.join(cfgA, "secrets.json"),
    };
    const filesB = {
      workspaceDir: wsB.dir,
      deviceFile: path.join(cfgB, "device.json"),
      localDeviceFile: path.join(cfgB, "local-device.json"),
      secretsFile: path.join(cfgB, "secrets.json"),
    };
    const filesC = {
      workspaceDir: wsC.dir,
      deviceFile: path.join(cfgC, "device.json"),
      localDeviceFile: path.join(cfgC, "local-device.json"),
      secretsFile: path.join(cfgC, "secrets.json"),
    };

    try {
      let nowMs = 1_700_000_000_000;
      const nowFn = () => nowMs;
      const pushNotices = [];
      let stopBridgeCalls = 0;
      let canRunA = true;

      const makeStore = () => ({
        studio: {
          nasBackup: { enabled: true, mode: "mount", syncMode: "bidirectional", mountPath: nasRoot },
          feishu: { enabled: true, appId: "cli_cluster", defaultChatId: "oc_cluster" },
        },
        bots: [],
        groups: [],
        sections: [],
      });

      await withDeviceEnv(filesA, async () => {
        await loadOrCreateDeviceIdentity();
        await updateDeviceIdentity({ name: "MainWin", aliases: ["Win"] }, {});
      });
      await withDeviceEnv(filesB, async () => {
        await loadOrCreateDeviceIdentity();
        await updateDeviceIdentity({ name: "StandbyMac", aliases: ["Mac"] }, {});
      });
      await withDeviceEnv(filesC, async () => {
        await loadOrCreateDeviceIdentity();
        await updateDeviceIdentity({ name: "NoCredWorker", aliases: ["NoCred"] }, {});
      });

      const storeA = makeStore();
      const storeB = makeStore();
      const storeC = makeStore();

      const rtA = createClusterRuntime({
        getStore: () => storeA,
        getSecrets: () => ({ feishuAppSecret: "sec_cluster" }),
        reloadSecretsFn: async () => ({ feishuAppSecret: "sec_cluster" }),
        getWorkspaceDirFn: () => wsA.dir,
        persistStoreFn: async () => {},
        canRunClusterTasksFn: () => canRunA,
        nowFn,
      });

      const rtB = createClusterRuntime({
        getStore: () => storeB,
        getSecrets: () => ({ feishuAppSecret: "sec_cluster" }),
        reloadSecretsFn: async () => ({ feishuAppSecret: "sec_cluster" }),
        getWorkspaceDirFn: () => wsB.dir,
        persistStoreFn: async () => {},
        pushToFeishuFn: async (opts) => {
          pushNotices.push(opts);
          return { ok: true };
        },
        onLoseFeishuHost: () => {
          stopBridgeCalls++;
        },
        nowFn,
      });

      const rtC = createClusterRuntime({
        getStore: () => storeC,
        getSecrets: () => ({}),
        reloadSecretsFn: async () => ({}),
        getWorkspaceDirFn: () => wsC.dir,
        persistStoreFn: async () => {},
        nowFn,
      });

      // 4a. 设备 A（primary）成为初始主控，且 local-device.json 保留 holdingFeishuHost=true（Blocking #1）；B 设为 standby 且不得抢主
      const aHb1 = await withDeviceEnv(filesA, () => rtA.tickHeartbeatAndLease());
      assert.equal(aHb1.holdingFeishuHost, true);
      const localAAfterHb = await withDeviceEnv(filesA, () => loadLocalDeviceState(wsA.dir));
      assert.equal(localAAfterHb.feishuLocal.holdingFeishuHost, true);

      await withDeviceEnv(filesB, () => rtB.setDeviceFeishuRole({ feishuRole: "standby" }));
      const bHb1 = await withDeviceEnv(filesB, () => rtB.tickHeartbeatAndLease());
      assert.equal(bHb1.holdingFeishuHost, false);

      // 4b. 设备 C 先设为 standby 且无飞书密钥：手动接管拒绝且不得污染 local-device.json 角色（Major #3）
      await withDeviceEnv(filesC, () => rtC.setDeviceFeishuRole({ feishuRole: "standby" }));
      const cTakeover = await withDeviceEnv(filesC, () => rtC.takeoverFeishuHost());
      assert.equal(cTakeover.ok, false);
      assert.equal(cTakeover.error, "MISSING_FEISHU_CREDENTIALS");
      const localC = await withDeviceEnv(filesC, () => loadLocalDeviceState(wsC.dir));
      assert.equal(localC.feishuLocal.role, "standby");

      // 4c. 推进时钟 95 秒（>90s 主控离线），设备 C（无密钥）先跑也不得夺权；设备 B（有密钥备援）自动接管并下发切换通知
      nowMs += 95_000;
      const cHb = await withDeviceEnv(filesC, () => rtC.tickHeartbeatAndLease());
      assert.equal(cHb.holdingFeishuHost, false);

      const bHb2 = await withDeviceEnv(filesB, () => rtB.tickHeartbeatAndLease());
      assert.equal(bHb2.holdingFeishuHost, true);
      assert.equal(pushNotices.length, 1);
      assert.equal(pushNotices[0].title, "飞书主控设备已切换");
      assert.ok(pushNotices[0].markdown.includes("MainWin"));
      assert.ok(pushNotices[0].markdown.includes("StandbyMac"));

      // 4d. 原首选主控 A 重新上线抢回主控 -> B 下次心跳检测到失租并触发 onLoseFeishuHost 停桥
      nowMs += 2000;
      const aReclaim = await withDeviceEnv(filesA, () => rtA.tickHeartbeatAndLease());
      assert.equal(aReclaim.holdingFeishuHost, true);
      const bLose = await withDeviceEnv(filesB, () => rtB.tickHeartbeatAndLease());
      assert.equal(bLose.holdingFeishuHost, false);
      assert.equal(stopBridgeCalls, 1);

      // 4d-2. 远程指定 StandbyMac(devB) 为首选主控（Major #3），无需修改 B 本机配置文件即可由 B 接管且 A 让渡失租
      const devBIdentity = await withDeviceEnv(filesB, () => loadOrCreateDeviceIdentity());
      const assignRes = await withDeviceEnv(filesA, () =>
        rtA.setDeviceFeishuRole({ targetDeviceId: devBIdentity.deviceId, feishuRole: "primary" })
      );
      assert.equal(assignRes.ok, true);
      const bTakesPrimary = await withDeviceEnv(filesB, () => rtB.tickHeartbeatAndLease());
      assert.equal(bTakesPrimary.holdingFeishuHost, true);
      const aYields = await withDeviceEnv(filesA, () => rtA.tickHeartbeatAndLease());
      assert.equal(aYields.holdingFeishuHost, false);
      await withDeviceEnv(filesB, () => rtB.stop());
      const localBAfterStop = await withDeviceEnv(filesB, () => loadLocalDeviceState(wsB.dir));
      assert.equal(localBAfterStop.feishuLocal.holdingFeishuHost, false);

      // 4d-2b. 禁止将远端 worker 节点（无飞书凭据）设为首选主控（Minor #1）
      const devCIdentity = await withDeviceEnv(filesC, () => loadOrCreateDeviceIdentity());
      const assignWorkerRes = await withDeviceEnv(filesA, () =>
        rtA.setDeviceFeishuRole({ targetDeviceId: devCIdentity.deviceId, feishuRole: "primary" })
      );
      assert.equal(assignWorkerRes.ok, false);
      assert.equal(assignWorkerRes.error, "TARGET_DEVICE_WORKER_OR_INVALID");

      // 4d-2c. 同机 server+daemon 共存下 daemon 的 WS 鉴权放行与 server 离线后 daemon 自动取得写租约（Blocking #1 + Minor #2）
      const samePcStore = {
        studio: {
          nasBackup: { enabled: true, mode: "mount", syncMode: "bidirectional", mountPath: nasRoot },
          feishu: { enabled: true, appId: "cli_samepc", ownerOpenIds: ["ou_owner"], defaultChatId: "oc_samepc" },
        },
        bots: [{ id: "bot-d", name: "日记师", enabled: true }],
      };
      // 模拟同机 server 已将 holdingFeishuHost=true 写入 local-device.json，而 daemon 的 clusterRuntime.isHoldingFeishuHost() 为 false
      await withDeviceEnv(filesA, () => rtA.tickHeartbeatAndLease());
      const daemonCheckSamePc = () =>
        resolveDaemonFeishuHostAllowed({
          workspaceDir: wsA.dir,
          isBidirectional: true,
          serverOnline: true,
          isClusterHoldingHostFn: () => false,
          loadLocalDeviceStateFn: () => withDeviceEnv(filesA, () => loadLocalDeviceState(wsA.dir)),
        });
      let wsIncomingDelivered = 0;
      const wsHandlers = createFeishuEventHandlers({
        store: samePcStore,
        clusterRuntime: { isBidirectionalActive: () => true, isHoldingFeishuHost: () => false },
        isHostAuthorizedFn: daemonCheckSamePc,
        onIncomingMessage: async () => {
          wsIncomingDelivered++;
        },
        sendReplyFn: async () => ({ ok: true }),
      });
      await wsHandlers["im.message.receive_v1"]({
        sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
        message: { message_id: "m_samepc_1", chat_id: "oc_samepc", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text: "hello" }) },
      });
      assert.equal(wsIncomingDelivered, 1, "同机 server 持有租约时，daemon WS 不得因自身 isHoldingFeishuHost=false 误断");

      // 若 server 退租/失租后（local-device.json holdingFeishuHost=false），同机 daemon WS 应立即拒收并停止处理
      await withDeviceEnv(filesA, () => rtA.stop());
      await wsHandlers["im.message.receive_v1"]({
        sender: { sender_type: "user", sender_id: { open_id: "ou_owner" } },
        message: { message_id: "m_samepc_2", chat_id: "oc_samepc", chat_type: "p2p", message_type: "text", content: JSON.stringify({ text: "hello2" }) },
      });
      assert.equal(wsIncomingDelivered, 1);

      // server 离线后 daemon 初始未持租 -> reconcileDaemonWriterLease 主动接手写租约
      const acqStep = await reconcileDaemonWriterLease({
        workspaceDir: wsA.dir,
        recoveryMode: false,
        serverOnline: false,
        holdingWriterLease: false,
        acquireFn: async () => ({ ok: true }),
        renewFn: async () => ({ ok: true }),
        releaseFn: async () => {},
      });
      assert.equal(acqStep.holdingWriterLease, true);
      assert.equal(acqStep.action, "acquired");
      const relStep = await reconcileDaemonWriterLease({
        workspaceDir: wsA.dir,
        recoveryMode: false,
        serverOnline: true,
        holdingWriterLease: true,
        acquireFn: async () => ({ ok: true }),
        renewFn: async () => ({ ok: true }),
        releaseFn: async () => {},
      });
      assert.equal(relStep.holdingWriterLease, false);
      assert.equal(relStep.action, "released");

      // 4d-3. daemon 双向局部叠加与剥离往返：kbDirs / mountedDirs / agySessionId / holdingFeishuHost 不丢失（Blocking #2）
      const memStore = {
        version: 6,
        studio: { nasBackup: { enabled: true, syncMode: "bidirectional" }, feishu: { enabled: true } },
        bots: [{ id: "bot-1", name: "测试官", kbDirs: ["D:\\Notes"], mountedDirs: ["D:\\Docs"], agySessionId: "conv-99" }],
        groups: [],
        sections: [],
      };
      const extractedLocal = extractLocalFieldsFromStore(memStore, { feishuLocal: { holdingFeishuHost: true } });
      const sanitizedDisk = sanitizeStoreForSync(memStore, { stripMachineOnly: true });
      assert.equal(sanitizedDisk.bots[0].kbDirs, undefined);
      assert.equal(sanitizedDisk.bots[0].agySessionId, undefined);
      const rehydrated = applyLocalDeviceOverlay(structuredClone(sanitizedDisk), extractedLocal);
      assert.deepEqual(rehydrated.bots[0].kbDirs, ["D:\\Notes"]);
      assert.deepEqual(rehydrated.bots[0].mountedDirs, ["D:\\Docs"]);
      assert.equal(rehydrated.bots[0].agySessionId, "conv-99");
      assert.equal(extractedLocal.feishuLocal.holdingFeishuHost, true);

      // 4e. 同机进程互斥（canRunClusterTasksFn = false 时，如 daemon 在 server 在线期间必须退避）
      canRunA = false;
      const skippedHb = await withDeviceEnv(filesA, () => rtA.tickHeartbeatAndLease());
      assert.equal(skippedHb.skipped, true);
      assert.equal(skippedHb.reason, "NOT_ACTIVE_PROCESS");
      const skippedPoll = await withDeviceEnv(filesA, () => rtA.pollDispatchOnce());
      assert.equal(skippedPoll.worked, false);
      await withDeviceEnv(filesA, () => rtA.stop());
    } finally {
      await wsA.cleanup();
      await wsB.cleanup();
      await wsC.cleanup();
      await fs.rm(cfgA, { recursive: true, force: true }).catch(() => {});
      await fs.rm(cfgB, { recursive: true, force: true }).catch(() => {});
      await fs.rm(cfgC, { recursive: true, force: true }).catch(() => {});
      await fs.rm(nasRoot, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("5. 24 工具隔离 MCP stdio 闭环：app_devices 全动作 + 冲突查询解决 + app_chat_send 跨设备并发锁与强行接管", async () => {
    const nasRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gb-p10-mcp-nas-"));
    const ws1 = await createTmpWorkspace({ prefix: "gb-p10-mcp1-" });
    const cfg1 = await fs.mkdtemp(path.join(os.tmpdir(), "gb-p10-mcp1cfg-"));
    const ws2 = await createTmpWorkspace({ prefix: "gb-p10-mcp2-", setEnv: false });
    const cfg2 = await fs.mkdtemp(path.join(os.tmpdir(), "gb-p10-mcp2cfg-"));
    const fakeAgy = await createFakeAgy({ mode: "stream_json", responseText: "已强行接管并完成回复" });

    let mcp1 = null;
    let mcp2 = null;
    try {
      mcp1 = await startMcpSession({
        workspaceDir: ws1.dir,
        env: fakeAgy.buildEnv({
          GEMINIBOT_DEVICE_FILE: path.join(cfg1, "device.json"),
          GEMINIBOT_LOCAL_DEVICE_FILE: path.join(cfg1, "local-device.json"),
          GEMINIBOT_SECRETS_FILE: path.join(cfg1, "secrets.json"),
        }),
      });
      assert.equal(mcp1.initResp.result.serverInfo.version, "6.5.1");
      const listRes = await mcp1.listTools();
      assert.equal(listRes.result.tools.length, 24);
      assert.equal(
        listRes.result.tools.some((t) => t.name === "app_devices"),
        true
      );

      // 配置 NAS 双向同步并同步一次
      const saveNas = (
        await mcp1.callTool("app_nas_backup", {
          action: "save",
          data: {
            enabled: true,
            mode: "mount",
            syncMode: "bidirectional",
            mountPath: nasRoot,
            webdavPass: "nas-secret-pw",
          },
        })
      ).result.structuredContent;
      assert.equal(saveNas.ok, true);

      const syncRes = (await mcp1.callTool("app_nas_backup", { action: "sync_now" })).result.structuredContent;
      assert.equal(syncRes.ok, true);

      // app_devices: list / rename / set_feishu_role / export_pairing_bundle
      const renameRes = (
        await mcp1.callTool("app_devices", {
          action: "rename",
          name: "DeskWin",
          aliases: ["Win", "台式机"],
        })
      ).result.structuredContent;
      assert.equal(renameRes.ok, true);
      assert.equal(renameRes.deviceIdentity.name, "DeskWin");

      const roleRes = (
        await mcp1.callTool("app_devices", {
          action: "set_feishu_role",
          feishuRole: "primary",
        })
      ).result.structuredContent;
      assert.equal(roleRes.ok, true);

      const expRes = (
        await mcp1.callTool("app_devices", {
          action: "export_pairing_bundle",
          passphrase: "pair-pass-610",
        })
      ).result.structuredContent;
      assert.equal(expRes.ok, true);
      assert.ok(String(expRes.bundle).startsWith("GBPAIR1."));

      // 在第二台隔离设备上导入配对包 + 列出 + 吊销测试
      mcp2 = await startMcpSession({
        workspaceDir: ws2.dir,
        env: fakeAgy.buildEnv({
          GEMINIBOT_DEVICE_FILE: path.join(cfg2, "device.json"),
          GEMINIBOT_LOCAL_DEVICE_FILE: path.join(cfg2, "local-device.json"),
          GEMINIBOT_SECRETS_FILE: path.join(cfg2, "secrets.json"),
        }),
      });
      const impRes = (
        await mcp2.callTool("app_devices", {
          action: "import_pairing_bundle",
          bundle: expRes.bundle,
          passphrase: "pair-pass-610",
        })
      ).result.structuredContent;
      assert.equal(impRes.ok, true);

      const dev2List = (await mcp2.callTool("app_devices", { action: "list" })).result.structuredContent;
      const dev2Id = dev2List.selfDeviceId;
      assert.ok(dev2Id);

      // 将 mcp2 设为挂载同 nasRoot 的设备，让 mcp1 查到后将其吊销
      await mcp2.callTool("app_nas_backup", {
        action: "save",
        data: { enabled: true, mode: "mount", syncMode: "bidirectional", mountPath: nasRoot },
      });
      await mcp2.callTool("app_devices", { action: "rename", name: "TravelMac", aliases: ["Mac"] });
      await mcp2.callTool("app_nas_backup", { action: "sync_now" });

      const dev1List = (await mcp1.callTool("app_devices", { action: "list" })).result.structuredContent;
      assert.equal(
        dev1List.devices.some((d) => d.deviceId === dev2Id && d.name === "TravelMac"),
        true
      );
      const revRes = (await mcp1.callTool("app_devices", { action: "revoke", targetDeviceId: dev2Id })).result
        .structuredContent;
      assert.equal(revRes.ok, true);

      // 冲突查询与解决
      await fs.mkdir(path.join(ws1.dir, "diaries"), { recursive: true });
      await fs.writeFile(path.join(ws1.dir, "diaries", "note.md"), "远端主版本\n", "utf-8");
      await fs.writeFile(path.join(ws1.dir, "diaries", "note.conflict-MacBook-1700000000000.md"), "本地冲突副本\n", "utf-8");

      const conflictsRes = (await mcp1.callTool("app_nas_backup", { action: "list_conflicts" })).result.structuredContent;
      assert.equal(conflictsRes.ok, true);
      assert.equal(conflictsRes.conflicts.length, 1);
      assert.equal(conflictsRes.conflicts[0].conflictRelPath, "diaries/note.conflict-MacBook-1700000000000.md");

      const resolveRes = (
        await mcp1.callTool("app_nas_backup", {
          action: "resolve_conflict",
          conflictRelPath: "diaries/note.conflict-MacBook-1700000000000.md",
          resolution: "keep_remote",
        })
      ).result.structuredContent;
      assert.equal(resolveRes.ok, true);
      assert.equal(
        fsSync.existsSync(path.join(ws1.dir, "diaries", "note.conflict-MacBook-1700000000000.md")),
        false
      );

      // app_chat_send 跨设备并发锁：远端锁存在 -> 返回 REMOTE_DEVICE_BUSY -> forceOverride: true 成功强行接管
      const backend = createMountDirBackend(nasRoot);
      await acquireRemoteJobLock(backend, {
        threadId: "bot-topic",
        deviceId: dev2Id,
        deviceName: "TravelMac",
        botName: "选题官",
      });
      const busySend = (
        await mcp1.callTool("app_chat_send", {
          threadId: "bot-topic",
          text: "试试并发锁",
        })
      ).result.structuredContent;
      assert.equal(busySend.ok, false);
      assert.equal(busySend.error, "REMOTE_DEVICE_BUSY");
      assert.equal(busySend.busyDevice.deviceName, "TravelMac");

      const forcedSend = (
        await mcp1.callTool("app_chat_send", {
          threadId: "bot-topic",
          text: "强行接管继续执行",
          forceOverride: true,
        })
      ).result.structuredContent;
      assert.equal(forcedSend.ok, true);
      assert.equal(forcedSend.userMsg.deviceName, "DeskWin");
      await releaseRemoteJobLock(backend, { threadId: "bot-topic", deviceId: dev2Id });
    } finally {
      if (mcp1) await mcp1.close().catch(() => {});
      if (mcp2) await mcp2.close().catch(() => {});
      await fakeAgy.cleanup();
      await ws1.cleanup();
      await ws2.cleanup();
      await fs.rm(cfg1, { recursive: true, force: true }).catch(() => {});
      await fs.rm(cfg2, { recursive: true, force: true }).catch(() => {});
      await fs.rm(nasRoot, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("6. JSDOM 前端冒烟：侧边栏集群同步徽章跳转、DIY NAS/多设备面板、冲突三按钮、配对包与按设备分桶配额", async () => {
    const dom = createTestDom();
    await withDom(dom, async () => {
      const toolCalls = [];
      let switchedView = "";
      const state = createInitialState();
      state.view = "diy";
      state.diyTab = "nas";
      state.clusterSummary = {
        bidirectionalActive: true,
        onlineDevices: 2,
        conflictsCount: 1,
        holdingFeishuHost: true,
        clusterMismatch: { localClusterId: "cl-local", remoteClusterId: "cl-remote" },
      };
      state.studio = {
        theme: "paper",
        userProfile: { nickname: "Robin" },
        nasBackup: {
          enabled: true,
          mode: "mount",
          syncMode: "bidirectional",
          mountPath: "Z:\\TestNas",
          lazyAttachmentThresholdBytes: 1048576,
          schedule: "manual",
          lastSyncAt: "2026-12-06T12:00:00Z",
          lastStatus: "已同步",
        },
        feishu: { enabled: true, appId: "cli_123" },
        routing: { autoFallback: true, geminiThreshold: 20, fallbackModel: "claude-sonnet" },
        budget: { dailyBudgetCap: 50, dailyBackgroundCap: 15 },
      };
      state.models = [
        { id: "gemini-3-flash", label: "Gemini 3 Flash", pool: "gemini" },
        { id: "claude-sonnet", label: "Claude Sonnet", pool: "claude" },
      ];
      state.quotaUsage = {
        ok: true,
        mode: "local_counter",
        breakdown: {
          todayUsage: {
            totalCalls: 8,
            backgroundCalls: 1,
            byDevice: {
              d1: { deviceId: "d1", deviceName: "家里Win", calls: 5, backgroundCalls: 1 },
              d2: { deviceId: "d2", deviceName: "MacBook", calls: 3, backgroundCalls: 0 },
            },
          },
          totals: { calls: 42 },
        },
      };
      const seedConflicts = [
        {
          conflictRelPath: "diaries/2026-12-06.conflict-Mac-123.md",
          originalRelPath: "diaries/2026-12-06.md",
        },
      ];
      const seedDevicesData = {
        deviceIdentity: { deviceId: "d1", name: "家里Win", aliases: ["Win", "台式机"] },
        feishuRole: "primary",
        holdingFeishuHost: true,
        lease: { hostDeviceId: "d1", primaryDeviceId: "d1" },
        devices: [
          { deviceId: "d1", name: "家里Win", online: true, isSelf: true, isPrimaryHost: true, holdingFeishuHost: true, platform: "win32", feishuRole: "primary", aliases: ["Win"] },
          { deviceId: "d2", name: "MacBook", online: true, isSelf: false, isPrimaryHost: false, platform: "darwin", feishuRole: "standby", aliases: ["Mac"] },
        ],
      };

      // 初始化为空状态（不预先填入 devicesData 与 syncConflicts），验证点侧边栏药丸跳入时自动加载（Major #6）
      state.devicesData = null;
      state.syncConflicts = [];

      const mockApp = {
        callServerTool: ({ name, arguments: args }) => {
          toolCalls.push({ name, args });
          if (name === "app_devices" && args.action === "export_pairing_bundle") {
            return Promise.resolve({ structuredContent: { ok: true, bundle: "GBPAIR1.mockBundlePayload" } });
          }
          if (name === "app_devices" && args.action === "list") {
            return Promise.resolve({ structuredContent: { ok: true, ...seedDevicesData } });
          }
          if (name === "app_nas_backup" && args.action === "status") {
            return Promise.resolve({
              structuredContent: {
                ok: true,
                conflicts: seedConflicts,
                config: state.studio.nasBackup,
                clusterStatus: state.clusterSummary,
              },
            });
          }
          return Promise.resolve({ structuredContent: { ok: true, deviceIdentity: seedDevicesData.deviceIdentity } });
        },
      };

      const scrollEl = document.getElementById("gb-stage-scroll");
      const remountDiy = () => {
        scrollEl.innerHTML = renderDiyView(state);
        bindDiyView({
          app: mockApp,
          state,
          renderAll: remountDiy,
          renderMain: remountDiy,
          renderModalHost: () => {},
          openConfirm: (opts) => opts.onConfirm?.(),
          refreshBootstrap: async () => {},
          selectThread: async () => {},
          openBotArchiveCard: () => {},
          showToast: () => {},
          renderSidebarDOM: () => {},
        });
      };

      // 6a. 侧边栏同步徽章与点击跳转并自动触发 loadDiyTabData("nas")
      const sbHtml = renderSidebarHtml(state);
      assert.ok(sbHtml.includes("2 台在线 · 冲突 1"));
      assert.ok(sbHtml.includes("👑 主控"));
      renderSidebarDOM({
        app: mockApp,
        state,
        setView: (v) => {
          switchedView = v;
          if (v === "diy") {
            void loadDiyTabData({ app: mockApp, state, renderMain: remountDiy, tab: state.diyTab });
          }
        },
        selectThread: () => {},
        refreshBootstrap: async () => {},
        renderAll: () => {},
        renderModalHost: () => {},
      });
      state.diyTab = "models";
      document.getElementById("btn-sb-cluster").click();
      assert.equal(state.diyTab, "nas");
      assert.equal(switchedView, "diy");
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(toolCalls.some((c) => c.name === "app_nas_backup" && c.args.action === "status"), true);
      assert.equal(toolCalls.some((c) => c.name === "app_devices" && c.args.action === "list"), true);
      assert.ok(document.getElementById("nas-sync-mode"));
      assert.ok(document.getElementById("nas-lazy-thresh"));
      assert.ok(document.getElementById("nas-force-join"));
      assert.ok(document.querySelector('[data-resolve-conflict="diaries/2026-12-06.conflict-Mac-123.md"][data-res-mode="keep_remote"]'));
      assert.ok(document.querySelector('[data-revoke-dev="d2"]'));

      // 触发冲突解决按钮 & 设备改名 & 配对包导出
      document
        .querySelector('[data-resolve-conflict="diaries/2026-12-06.conflict-Mac-123.md"][data-res-mode="keep_local"]')
        .click();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(
        toolCalls.some(
          (c) =>
            c.name === "app_nas_backup" &&
            c.args.action === "resolve_conflict" &&
            c.args.resolution === "keep_local"
        ),
        true
      );

      document.getElementById("dev-name").value = "Win主机";
      document.getElementById("dev-aliases").value = "Win, 主力";
      document.getElementById("dev-rename-save").click();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(
        toolCalls.some(
          (c) =>
            c.name === "app_devices" &&
            c.args.action === "rename" &&
            c.args.name === "Win主机" &&
            c.args.aliases?.includes("主力")
        ),
        true
      );

      document.getElementById("pair-exp-pass").value = "secret610";
      document.getElementById("dev-pair-export").click();
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(
        toolCalls.some(
          (c) => c.name === "app_devices" && c.args.action === "export_pairing_bundle" && c.args.passphrase === "secret610"
        ),
        true
      );
      assert.equal(state.exportedPairingBundle, "GBPAIR1.mockBundlePayload");

      // 6c. 切换 DIY -> models 面板校验今日按设备分桶配额统计
      state.diyTab = "models";
      remountDiy();
      const modelsText = scrollEl.textContent || "";
      assert.ok(modelsText.includes("今日按设备分桶"));
      assert.ok(modelsText.includes("家里Win · 5 次（后台 1）"));
      assert.ok(modelsText.includes("MacBook · 3 次（后台 0）"));
    });
  });
});
