import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import * as Lark from "@larksuiteoapi/node-sdk";
import { addTopicCard, getBeijingDate, getBeijingNow, listMdFiles, loadTopicCards, WORKSPACE_DIR } from "./drawer-store.mjs";
import { syncToNas } from "./nas-sync.mjs";
import { runBotDmTurn, runMasterOrchestratorTurn } from "./runner.mjs";

export const DEFAULT_FEISHU_CONFIG = {
  enabled: false,
  appId: "",
  autoPushBriefs: true,
  defaultChatId: "",
  activeBotId: "",
  lastError: "",
};

const DAEMON_LABEL = "com.geminibot.feishu-daemon";
const PLIST_PATH = path.join(os.homedir(), "Library/LaunchAgents", `${DAEMON_LABEL}.plist`);
const DAEMON_BIN =
  process.env.GEMINIBOT_DAEMON_BIN ||
  path.join(os.homedir(), ".gemini/config/plugins/geminibot/bin/feishu-daemon.mjs");
const DAEMON_STATUS_PATH = path.join(WORKSPACE_DIR, "state/.daemon-status.json");

const bridge = {
  state: "disconnected",
  appId: "",
  restClient: null,
  wsClient: null,
  lastMessageAt: null,
  lastError: "",
  seenMsgIds: [],
};

function isPidAlive(pid) {
  if (!pid || Number.isNaN(Number(pid))) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

export function getDaemonStatus() {
  const installed = fsSync.existsSync(PLIST_PATH);
  let statusObj = null;
  try {
    statusObj = JSON.parse(fsSync.readFileSync(DAEMON_STATUS_PATH, "utf-8"));
  } catch {}
  const running = Boolean(statusObj?.pid && isPidAlive(statusObj.pid) && Date.now() - Number(statusObj.ts || 0) < 90_000);
  return {
    installed,
    running,
    pid: running ? statusObj.pid : null,
    updatedAt: statusObj?.updatedAt || null,
    feishuState: running ? statusObj?.feishuState || "disconnected" : "disconnected",
    lastMessageAt: statusObj?.lastMessageAt || null,
    lastError: statusObj?.lastError || "",
  };
}

export async function writeDaemonHeartbeat({ feishuState, lastError = "" } = {}) {
  const { date, hhmm } = getBeijingNow();
  await fs.mkdir(path.dirname(DAEMON_STATUS_PATH), { recursive: true });
  const payload = {
    pid: process.pid,
    ts: Date.now(),
    updatedAt: `${date} ${hhmm}`,
    feishuState: feishuState || bridge.state,
    lastMessageAt: bridge.lastMessageAt,
    lastError: lastError || bridge.lastError || "",
  };
  const tmp = `${DAEMON_STATUS_PATH}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(payload, null, 2), "utf-8");
  await fs.rename(tmp, DAEMON_STATUS_PATH);
}

export async function installFeishuDaemon() {
  if (process.platform !== "darwin") {
    return {
      installed: false,
      running: false,
      unsupported: true,
      message: "开机常驻 LaunchAgent 仅支持 macOS；Linux / Windows 请用 pm2 或后台进程运行 bin/feishu-daemon.mjs。",
    };
  }
  const uid = process.getuid();
  await fs.mkdir(path.dirname(PLIST_PATH), { recursive: true });
  const nodeBin = process.execPath;
  const pathEnv = [
    path.dirname(process.execPath),
    path.join(os.homedir(), ".local/bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ].join(":");
  const logOut = path.join(os.tmpdir(), "geminibot-feishu-daemon.out.log");
  const logErr = path.join(os.tmpdir(), "geminibot-feishu-daemon.err.log");
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${DAEMON_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${nodeBin}</string>
    <string>${DAEMON_BIN}</string>
  </array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>WorkingDirectory</key><string>${WORKSPACE_DIR}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${pathEnv}</string>
    <key>GEMINIBOT_WORKSPACE</key><string>${WORKSPACE_DIR}</string>
  </dict>
  <key>StandardOutPath</key><string>${logOut}</string>
  <key>StandardErrorPath</key><string>${logErr}</string>
</dict>
</plist>
`;
  await fs.writeFile(PLIST_PATH, plist, "utf-8");
  try { execFileSync("/bin/launchctl", ["bootout", `gui/${uid}`, PLIST_PATH], { stdio: "ignore" }); } catch {}
  execFileSync("/bin/launchctl", ["bootstrap", `gui/${uid}`, PLIST_PATH], { stdio: "pipe" });
  await new Promise((r) => setTimeout(r, 900));
  return getDaemonStatus();
}

export async function uninstallFeishuDaemon() {
  if (process.platform !== "darwin") return getDaemonStatus();
  const uid = process.getuid();
  try { execFileSync("/bin/launchctl", ["bootout", `gui/${uid}`, PLIST_PATH], { stdio: "ignore" }); } catch {}
  await fs.unlink(PLIST_PATH).catch(() => {});
  await fs.unlink(DAEMON_STATUS_PATH).catch(() => {});
  return getDaemonStatus();
}

export function getFeishuStatus(cfg = {}, { ignoreDaemon = false } = {}) {
  const daemon = getDaemonStatus();
  if (!ignoreDaemon && daemon.running) {
    return {
      connected: daemon.feishuState === "connected",
      state: daemon.feishuState || "connecting",
      appId: cfg?.appId || "",
      defaultChatId: cfg?.defaultChatId || "",
      activeBotId: cfg?.activeBotId || "",
      autoPushBriefs: cfg?.autoPushBriefs !== false,
      lastMessageAt: daemon.lastMessageAt || bridge.lastMessageAt,
      lastError: daemon.lastError || "",
      managedByDaemon: true,
      daemon,
    };
  }
  return {
    connected: bridge.state === "connected",
    state: bridge.state,
    appId: cfg?.appId || bridge.appId || "",
    defaultChatId: cfg?.defaultChatId || "",
    activeBotId: cfg?.activeBotId || "",
    autoPushBriefs: cfg?.autoPushBriefs !== false,
    lastMessageAt: bridge.lastMessageAt,
    lastError: bridge.lastError || cfg?.lastError || "",
    managedByDaemon: false,
    daemon,
  };
}

export async function testFeishuConnection({ appId, appSecret } = {}) {
  const id = String(appId || "").trim();
  const secret = String(appSecret || "").trim();
  if (!id || !secret) return { ok: false, message: "请先填写飞书应用的 App ID 与 App Secret" };

  try {
    const res = await fetch("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app_id: id, app_secret: secret }),
      signal: AbortSignal.timeout(10_000),
    });
    const j = await res.json();
    if (j.code === 0 && j.tenant_access_token) {
      return { ok: true, message: "飞书应用凭据有效（tenant_access_token 获取成功）" };
    }
    return { ok: false, message: `飞书校验失败（${j.code}）：${j.msg || "请检查 App ID / App Secret"}` };
  } catch (e) {
    return { ok: false, message: `请求飞书开放平台失败：${e.message}` };
  }
}

export function stopFeishuBridge() {
  try {
    bridge.wsClient?.close?.();
  } catch {}
  bridge.wsClient = null;
  bridge.restClient = null;
  bridge.state = "disconnected";
}

function recordSeen(msgId) {
  if (!msgId) return false;
  if (bridge.seenMsgIds.includes(msgId)) return true;
  bridge.seenMsgIds.push(msgId);
  if (bridge.seenMsgIds.length > 400) bridge.seenMsgIds.shift();
  return false;
}

function extractPostText(contentObj) {
  const lines = [];
  if (contentObj?.title) lines.push(contentObj.title);
  const body = contentObj?.content || contentObj?.zh_cn?.content || contentObj?.en_us?.content || [];
  for (const para of body) {
    if (!Array.isArray(para)) continue;
    const parts = para
      .map((node) => node?.text || (node?.href ? `${node.text || "链接"}(${node.href})` : ""))
      .filter(Boolean);
    if (parts.length) lines.push(parts.join(" "));
  }
  return lines.join("\n").trim();
}

async function readStreamToBuffer(res) {
  if (!res) return null;
  if (Buffer.isBuffer(res)) return res;
  if (typeof res.getReadableStream === "function") {
    const stream = res.getReadableStream();
    const chunks = [];
    for await (const ch of stream) chunks.push(ch);
    return Buffer.concat(chunks);
  }
  if (typeof res[Symbol.asyncIterator] === "function") {
    const chunks = [];
    for await (const ch of res) chunks.push(ch);
    return Buffer.concat(chunks);
  }
  if (res.data && Buffer.isBuffer(res.data)) return res.data;
  return null;
}

const ROLE_ICON = {
  选题师: "💡",
  日记师: "📔",
  反思师: "🪞",
  视频师: "🎬",
  写作助手: "✍️",
  发布助手: "📣",
};

function getActiveBots(store) {
  return (store?.bots || []).filter((b) => !b.archived);
}

function cardBtn(content, value, type = "default") {
  return {
    tag: "button",
    text: { tag: "plain_text", content: String(content).slice(0, 32) },
    type,
    value,
  };
}

function findBotForMenuKey(store, key) {
  const bots = getActiveBots(store);
  const rules = {
    switch_topic: (b) => b.name.includes("选题"),
    switch_diary: (b) => b.name.includes("日记"),
    switch_reflect: (b) => b.name.includes("反思"),
    switch_video: (b) => b.name.includes("视频"),
    switch_writer: (b) => b.name.includes("写作") || b.name.includes("长文"),
    switch_publish: (b) => b.name.includes("发布"),
  };
  const fn = rules[key];
  if (!fn) return null;
  return bots.find(fn) || null;
}

export function buildControlPanelCard(store, { notice = "" } = {}) {
  const activeBots = getActiveBots(store);
  const activeBotId = store?.studio?.feishu?.activeBotId || "";
  const lockedBot = activeBotId ? activeBots.find((b) => b.id === activeBotId) : null;
  const modeLabel = lockedBot
    ? `🔒 当前已切换到「**${lockedBot.name}**」`
    : "🎛️ 当前处于「**主控**」模式（日常问题由主控直接答复，专职需求自动分派）";

  const nasCfg = store?.studio?.nasBackup || {};
  const nasLine = nasCfg.enabled
    ? `☁️ NAS 备份：上次同步 ${nasCfg.lastSyncAt || "待执行"}`
    : "☁️ NAS 备份：未开启";

  const mdLines = [];
  if (notice) mdLines.push(`> ${notice}\n`);
  mdLines.push(modeLabel);
  mdLines.push(`👥 在线伙伴：${activeBots.length} 位 · ${nasLine}`);
  mdLines.push("💡 点击下方按钮**切换角色 / 快捷操作**，或直接输入 `@角色名 内容` 单次指定。");

  const roleActions = [
    cardBtn("🎛️ 主控", { action: "switch_bot", botId: "", inPlace: true }, !lockedBot ? "primary" : "default"),
    ...activeBots.slice(0, 8).map((b) =>
      cardBtn(
        `${ROLE_ICON[b.name] || "🤖"} ${b.name}`,
        { action: "switch_bot", botId: b.id, inPlace: true },
        lockedBot?.id === b.id ? "primary" : "default"
      )
    ),
  ];

  const utilActions = [
    cardBtn("📋 今日简报", { action: "today_brief" }, "default"),
    cardBtn("📌 最近选题", { action: "recent_topics" }, "default"),
    cardBtn("☁️ 立即备份 NAS", { action: "nas_sync_now" }, "default"),
    cardBtn("📊 运行状态", { action: "studio_status" }, "default"),
  ];

  return {
    config: { wide_screen_mode: true },
    header: {
      template: "blue",
      title: { tag: "plain_text", content: "🎛️ GeminiBot 主控台" },
    },
    elements: [
      { tag: "markdown", content: mdLines.join("\n") },
      { tag: "hr" },
      { tag: "action", actions: roleActions },
      { tag: "action", actions: utilActions },
    ],
  };
}

async function buildTodayBriefCard(store, threads = {}) {
  const today = getBeijingDate();
  const [diaries, reports, topics] = await Promise.all([
    listMdFiles("diaries/entries", true).catch(() => []),
    listMdFiles("topics/daily", true).catch(() => []),
    loadTopicCards().catch(() => []),
  ]);
  const todayDiary = diaries.find((d) => d.date === today) || diaries[0];
  const latestReport = reports.find((r) => r.date === today) || reports[0];
  const todoTopics = (topics || []).filter((c) => !["done", "published"].includes(c.status)).slice(0, 4);

  const lines = [`**📅 ${today} 工作室简报**`];
  if (latestReport) {
    lines.push(`\n**📰 最新早报**（${latestReport.date} · ${latestReport.title}）：\n${latestReport.preview || "见工作台早报详情"}`);
  }
  if (todayDiary) {
    lines.push(`\n**📔 最近日记**（${todayDiary.date} · ${todayDiary.title}）：\n${todayDiary.preview || "已记录"}`);
  }
  if (todoTopics.length) {
    lines.push("\n**📌 待拍选题（Top 4）**：");
    todoTopics.forEach((t, i) => lines.push(`${i + 1}. [${t.category || "选题"}] ${t.title}`));
  }
  const activeBots = getActiveBots(store);
  const recentReplies = activeBots
    .map((b) => {
      const m = (threads[b.id] || []).slice(-1)[0];
      return m?.text ? `- **${b.name}**：${String(m.text).replace(/\s+/g, " ").slice(0, 48)}` : "";
    })
    .filter(Boolean)
    .slice(0, 3);
  if (recentReplies.length) {
    lines.push("\n**💬 近期对话动态**：\n" + recentReplies.join("\n"));
  }

  return {
    config: { wide_screen_mode: true },
    header: { template: "blue", title: { tag: "plain_text", content: `📋 今日简报 · ${today}` } },
    elements: [
      { tag: "markdown", content: lines.join("\n").slice(0, 3600) },
      {
        tag: "action",
        actions: [
          cardBtn("🎛️ 打开主控台", { action: "open_panel" }, "primary"),
          cardBtn("☁️ 立即备份 NAS", { action: "nas_sync_now" }, "default"),
        ],
      },
    ],
  };
}

async function buildRecentTopicsCard() {
  const topics = await loadTopicCards().catch(() => []);
  const pending = (topics || []).filter((c) => !["done", "published"].includes(c.status)).slice(0, 6);
  const lines = pending.length
    ? pending.map((t, i) => `${i + 1}. **${t.title}**（${t.category || "未分类"}）${t.note ? `\n   _${t.note.slice(0, 70)}_` : ""}`)
    : ["当前看板暂无待拍选题，可以在飞书发想法让我记下来。"];
  return {
    config: { wide_screen_mode: true },
    header: { template: "orange", title: { tag: "plain_text", content: "📌 近期待拍选题看板" } },
    elements: [
      { tag: "markdown", content: lines.join("\n\n").slice(0, 3600) },
      { tag: "action", actions: [cardBtn("🎛️ 打开主控台", { action: "open_panel" }, "default")] },
    ],
  };
}

function buildStudioStatusCard(store) {
  const daemon = getDaemonStatus();
  const activeBots = getActiveBots(store);
  const activeBotId = store?.studio?.feishu?.activeBotId || "";
  const locked = activeBotId ? activeBots.find((b) => b.id === activeBotId) : null;
  const nasCfg = store?.studio?.nasBackup || {};
  const lines = [
    `- **飞书长连接**：${daemon.running ? `后台守护运行中 (PID ${daemon.pid} · ${daemon.feishuState})` : `工作台桥接 (${bridge.state})`}`,
    `- **对话模式**：${locked ? `🔒 已切换「${locked.name}」` : "🎛️ 主控自动调度"}`,
    `- **在岗角色**：${activeBots.map((b) => b.name).join("、")}`,
    `- **NAS 备份**：${nasCfg.enabled ? `${nasCfg.mountPath || nasCfg.webdavUrl}（上次：${nasCfg.lastSyncAt || "未同步"} · ${nasCfg.lastStatus || "就绪"}）` : "未开启"}`,
  ];
  return {
    config: { wide_screen_mode: true },
    header: { template: "blue", title: { tag: "plain_text", content: "📊 GeminiBot 运行状态" } },
    elements: [
      { tag: "markdown", content: lines.join("\n") },
      {
        tag: "action",
        actions: [
          cardBtn("🎛️ 控制台", { action: "open_panel" }, "primary"),
          cardBtn("☁️ 立即备份 NAS", { action: "nas_sync_now" }, "default"),
        ],
      },
    ],
  };
}

export async function sendFeishuMessage({
  chatId = "",
  openId = "",
  title = "",
  text = "",
  roleName = "GeminiBot",
  appId = "",
  appSecret = "",
  card = null,
  headerTemplate = "orange",
  footerActions = [],
}) {
  const client =
    bridge.restClient ||
    (appId && appSecret ? new Lark.Client({ appId, appSecret, domain: Lark.Domain.Feishu }) : null);
  const receiveId = chatId || openId;
  const receiveType = chatId ? "chat_id" : "open_id";
  if (!client || !receiveId) return { ok: false, message: "飞书长连接尚未绑定会话" };

  let payload;
  if (card) {
    payload = { msg_type: "interactive", content: JSON.stringify(card) };
  } else {
    const clean = String(text || "").trim().slice(0, 3600);
    const hasFooter = Array.isArray(footerActions) && footerActions.length > 0;
    const useCard = Boolean(title) || hasFooter || clean.length > 180 || /[#*`]/.test(clean);

    const elements = [{ tag: "markdown", content: clean }];
    if (title) {
      elements.push({
        tag: "action",
        actions: [
          cardBtn("📌 收入本地选题看板", { action: "pin_topic", title: title.slice(0, 50), note: clean.slice(0, 140) }, "primary"),
        ],
      });
    }
    if (hasFooter) {
      elements.push({
        tag: "action",
        actions: footerActions.map((a) => cardBtn(a.label, a.value, a.type || "default")),
      });
    }

    payload = useCard
      ? {
          msg_type: "interactive",
          content: JSON.stringify({
            config: { wide_screen_mode: true },
            header: {
              template: headerTemplate || "orange",
              title: { tag: "plain_text", content: `${roleName}${title ? ` · ${title}` : ""}`.slice(0, 60) },
            },
            elements,
          }),
        }
      : {
          msg_type: "text",
          content: JSON.stringify({ text: `【${roleName}】\n${clean}` }),
        };
  }

  try {
    await client.im.v1.message.create({
      params: { receive_id_type: receiveType },
      data: { receive_id: receiveId, ...payload },
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, message: e.message };
  }
}

export async function pushToFeishu({ store, appSecret = "", title = "", markdown = "", roleName = "GeminiBot", card = null }) {
  const cfg = store?.studio?.feishu || {};
  const secret = appSecret || cfg.appSecret || "";
  if (!cfg.enabled || !cfg.defaultChatId) return { ok: false, skipped: true };
  if (bridge.state !== "connected" && !(cfg.appId && secret)) return { ok: false, skipped: true };
  return sendFeishuMessage({
    chatId: cfg.defaultChatId,
    title,
    text: markdown,
    roleName,
    appId: cfg.appId,
    appSecret: secret,
    card,
  });
}

async function runNasSyncAndNotify({ chatId = "", openId = "", store, persistStore, loadSecretsFn, secrets = {} }) {
  const cfg = store?.studio?.nasBackup;
  const target = { chatId: chatId || store?.studio?.feishu?.defaultChatId || "", openId };
  if (!cfg?.enabled) {
    await sendFeishuMessage({
      ...target,
      roleName: "☁️ 绿联 NAS 备份",
      headerTemplate: "red",
      text: "绿联 NAS 镜像同步尚未开启，请先在工作台设置同步路径。",
      footerActions: [{ label: "🎛️ 打开主控台", value: { action: "open_panel" } }],
    });
    return { ok: false, message: "NAS backup disabled" };
  }
  try {
    const latestSecrets = (await loadSecretsFn?.().catch(() => null)) || secrets || {};
    const res = await syncToNas({
      ...cfg,
      webdavPass: latestSecrets.nasWebdavPass || cfg.webdavPass || "",
    });
    cfg.lastSyncAt = res.syncedAt;
    cfg.lastStatus = res.message;
    cfg.lastFilesSynced = res.filesSynced;
    cfg.lastError = "";
    await persistStore?.();
    await sendFeishuMessage({
      ...target,
      roleName: "☁️ 绿联 NAS 镜像备份",
      headerTemplate: "green",
      text: `**✅ 镜像同步完成**\n- 时间：${res.syncedAt}\n- 目录：\`${cfg.mountPath || cfg.webdavRemoteDir}\`\n- 结果：${res.message}\n\n（绿联云客户端将在后台自动增量传回你家 NAS）`,
      footerActions: [{ label: "🎛️ 打开主控台", value: { action: "open_panel" } }],
    });
    return res;
  } catch (e) {
    cfg.lastError = e.message;
    await persistStore?.();
    await sendFeishuMessage({
      ...target,
      roleName: "☁️ 绿联 NAS 镜像备份",
      headerTemplate: "red",
      text: `❌ 镜像同步失败：${e.message}`,
      footerActions: [{ label: "🎛️ 打开主控台", value: { action: "open_panel" } }],
    });
    return { ok: false, message: e.message };
  }
}

async function switchFeishuBot({ store, persistStore, botId = "" }) {
  store.studio ||= {};
  store.studio.feishu ||= { ...DEFAULT_FEISHU_CONFIG };
  const activeBots = getActiveBots(store);
  const bot = botId ? activeBots.find((b) => b.id === botId) : null;
  store.studio.feishu.activeBotId = bot ? bot.id : "";
  await persistStore?.();
  return bot;
}

export async function handleFeishuCardAction({ val, chatId = "", openId = "", store, threads = {}, persistStore, loadSecretsFn, secrets = {} }) {
  if (!val || typeof val !== "object") return { toast: { type: "info", content: "已收到操作" } };
  const targetChat = chatId || store?.studio?.feishu?.defaultChatId || "";

  if (val.action === "pin_topic" && val.title) {
    await addTopicCard({ title: val.title, category: "飞书早报收入", note: val.note || "" });
    return { toast: { type: "success", content: "📌 已收入本地选题看板！" } };
  }

  if (val.action === "switch_bot") {
    const bot = await switchFeishuBot({ store, persistStore, botId: val.botId || "" });
    const notice = bot
      ? `🔒 已锁定与「${bot.name}」连续对话，接下来你发的消息都会直接交给 ${bot.name}。`
      : "🎛️ 已切回「主控」模式。";
    if (val.inPlace) {
      return {
        toast: { type: "success", content: bot ? `已切换至 ${bot.name}` : "已切回主控" },
        card: { type: "raw", data: buildControlPanelCard(store, { notice }) },
      };
    }
    await sendFeishuMessage({
      chatId: targetChat,
      openId,
      roleName: bot ? `🔒 已切换 · ${bot.name}` : "🎛️ GeminiBot 主控",
      headerTemplate: bot ? "orange" : "blue",
      text: notice,
      footerActions: [
        { label: "🎛️ 打开主控台", value: { action: "open_panel" }, type: "primary" },
        ...(bot ? [{ label: "🔓 切回主控", value: { action: "switch_bot", botId: "" } }] : []),
      ],
    });
    return { toast: { type: "success", content: bot ? `已切换至 ${bot.name}` : "已切回主控" } };
  }

  if (val.action === "open_panel") {
    await sendFeishuMessage({ chatId: targetChat, openId, card: buildControlPanelCard(store) });
    return { toast: { type: "info", content: "已打开主控台" } };
  }

  if (val.action === "today_brief") {
    const card = await buildTodayBriefCard(store, threads);
    await sendFeishuMessage({ chatId: targetChat, openId, card });
    return { toast: { type: "success", content: "📋 今日简报已送达" } };
  }

  if (val.action === "recent_topics") {
    const card = await buildRecentTopicsCard();
    await sendFeishuMessage({ chatId: targetChat, openId, card });
    return { toast: { type: "success", content: "📌 近期选题已送达" } };
  }

  if (val.action === "studio_status") {
    await sendFeishuMessage({ chatId: targetChat, openId, card: buildStudioStatusCard(store) });
    return { toast: { type: "success", content: "📊 状态卡片已送达" } };
  }

  if (val.action === "nas_sync_now") {
    void runNasSyncAndNotify({ chatId: targetChat, openId, store, persistStore, loadSecretsFn, secrets });
    return { toast: { type: "info", content: "☁️ 正在镜像同步到 NAS 目录，完成后通知你…" } };
  }

  return { toast: { type: "info", content: "已收到操作" } };
}

export async function handleFeishuMenuEvent({ eventKey = "", chatId = "", openId = "", store, threads = {}, persistStore, loadSecretsFn, secrets = {} }) {
  const targetChat = chatId || store?.studio?.feishu?.defaultChatId || "";
  if (eventKey === "open_panel") {
    await sendFeishuMessage({ chatId: targetChat, openId, card: buildControlPanelCard(store) });
    return;
  }
  if (eventKey === "mode_master") {
    await switchFeishuBot({ store, persistStore, botId: "" });
    await sendFeishuMessage({
      chatId: targetChat,
      openId,
      card: buildControlPanelCard(store, { notice: "✅ 已切回【主控】模式，发什么消息都会先由主控接手，必要时自动转给对应角色。" }),
    });
    return;
  }
  if (eventKey === "switch_more") {
    await sendFeishuMessage({
      chatId: targetChat,
      openId,
      card: buildControlPanelCard(store, { notice: "👇 点击下方任意按钮即可锁定角色连续深聊：" }),
    });
    return;
  }
  if (eventKey.startsWith("switch_")) {
    const bot = findBotForMenuKey(store, eventKey);
    if (bot) {
      await switchFeishuBot({ store, persistStore, botId: bot.id });
      await sendFeishuMessage({
        chatId: targetChat,
        openId,
        roleName: `🔒 已切换 · ${bot.name}`,
        headerTemplate: "orange",
        text: `已进入与 **${bot.name}** 的连续对话模式（直接发文字/图片/语音都会由它接住）。`,
        footerActions: [
          { label: "🎛️ 切回主控", value: { action: "switch_bot", botId: "" }, type: "primary" },
          { label: "🎭 切换其他角色", value: { action: "open_panel" } },
        ],
      });
      return;
    }
    await sendFeishuMessage({ chatId: targetChat, openId, card: buildControlPanelCard(store) });
    return;
  }
  if (eventKey === "today_brief") {
    await sendFeishuMessage({ chatId: targetChat, openId, card: await buildTodayBriefCard(store, threads) });
    return;
  }
  if (eventKey === "nas_sync_now") {
    await runNasSyncAndNotify({ chatId: targetChat, openId, store, persistStore, loadSecretsFn, secrets });
    return;
  }
  if (eventKey === "studio_status") {
    await sendFeishuMessage({ chatId: targetChat, openId, card: buildStudioStatusCard(store) });
  }
}

export async function dispatchFeishuMessage({
  store,
  threads,
  persistStore,
  persistThread,
  activeJobs,
  getViewingThreadId,
  chatId = "",
  text,
  attachments = [],
  loadSecretsFn,
  secrets = {},
  replyFn,
}) {
  const activeBots = getActiveBots(store);
  const clean = String(text || "").trim();
  const targetChat = chatId || store?.studio?.feishu?.defaultChatId || "";

  // 1. Slash commands
  if (/^\/?(?:菜单|menu|help|控制台|panel)$/i.test(clean)) {
    await replyFn?.({ card: buildControlPanelCard(store) });
    return;
  }
  if (/^\/?(?:主控|auto|master|回到主控|切回主控)$/i.test(clean)) {
    await switchFeishuBot({ store, persistStore, botId: "" });
    await replyFn?.({ card: buildControlPanelCard(store, { notice: "✅ 已切回【主控】模式。" }) });
    return;
  }
  if (/^\/?(?:简报|今日简报|brief)$/i.test(clean)) {
    await replyFn?.({ card: await buildTodayBriefCard(store, threads) });
    return;
  }
  if (/^\/?(?:状态|status)$/i.test(clean)) {
    await replyFn?.({ card: buildStudioStatusCard(store) });
    return;
  }
  if (/^\/?(?:备份|nas|sync|立即备份)$/i.test(clean)) {
    await runNasSyncAndNotify({ chatId: targetChat, store, persistStore, loadSecretsFn, secrets });
    return;
  }
  const switchCmd = clean.match(/^\/(?:切换|use)\s+(.+)$/i);
  if (switchCmd) {
    const q = switchCmd[1].trim();
    const matched = activeBots.find((b) => b.name === q || b.name.includes(q));
    if (!matched) {
      await replyFn?.({ card: buildControlPanelCard(store, { notice: `未找到角色「${q}」，请直接从下方点选：` }) });
      return;
    }
    await switchFeishuBot({ store, persistStore, botId: matched.id });
    await replyFn?.({
      roleName: `🔒 已切换 · ${matched.name}`,
      headerTemplate: "orange",
      text: `已锁定与 **${matched.name}** 对话，直接发消息即可。`,
      footerActions: [
        { label: "🎛️ 切回主控", value: { action: "switch_bot", botId: "" }, type: "primary" },
        { label: "🎛️ 主控台", value: { action: "open_panel" } },
      ],
    });
    return;
  }

  // Helper to send a message to a specific bot thread
  const runTargetBot = async (targetBot, promptText, { headerLabel, footerActions, badge = "📱 飞书送达" }) => {
    const uMsg = {
      id: `fs-${Date.now()}-${crypto.randomUUID().slice(0, 5)}`,
      sender: "user",
      senderName: store.studio?.userProfile?.nickname || "你",
      badge,
      text: promptText,
      ...(attachments.length ? { attachments } : {}),
      ts: Date.now(),
    };
    threads[targetBot.id] ||= [];
    threads[targetBot.id].push(uMsg);
    targetBot.updatedAt = uMsg.ts;
    targetBot.lastPreview = `📱 ${promptText.slice(0, 44)}`;
    await persistThread?.(targetBot.id);
    await persistStore?.();

    await runBotDmTurn({
      store,
      threads,
      persistStore,
      persistThreadFn: persistThread,
      activeJobs,
      getViewingThreadId,
      botId: targetBot.id,
      userText: promptText,
      effort: "low",
      attachments,
      onReplyComplete: async (replyMsg, speaker) => {
        await replyFn?.({
          title: "",
          text: replyMsg.text,
          roleName: headerLabel || `${ROLE_ICON[speaker.name] || "🤖"} ${speaker.name}`,
          headerTemplate: "orange",
          footerActions,
        });
      },
    });
  };

  // 2. Explicit @角色名
  const atMatch = clean.match(/^@([^\s@，。！？,.:;]+)\s*([\s\S]*)/);
  if (atMatch) {
    const atBot = activeBots.find((b) => b.name === atMatch[1] || b.name.includes(atMatch[1]));
    if (atBot) {
      const bodyText = (atMatch[2] || "").trim();
      if (!bodyText) {
        await switchFeishuBot({ store, persistStore, botId: atBot.id });
        await replyFn?.({
          roleName: `🔒 已切换 · ${atBot.name}`,
          headerTemplate: "orange",
          text: `已锁定与 **${atBot.name}** 对话，直接发消息即可。`,
          footerActions: [
            { label: "🎛️ 切回主控", value: { action: "switch_bot", botId: "" }, type: "primary" },
            { label: "🎛️ 主控台", value: { action: "open_panel" } },
          ],
        });
        return;
      }
      await runTargetBot(atBot, bodyText, {
        footerActions: [
          { label: `🔒 锁定${atBot.name}`, value: { action: "switch_bot", botId: atBot.id } },
          { label: "🎛️ 主控台", value: { action: "open_panel" } },
        ],
      });
      return;
    }
  }

  // 3. Locked bot mode
  const lockedId = store?.studio?.feishu?.activeBotId;
  if (lockedId) {
    const lockedBot = activeBots.find((b) => b.id === lockedId);
    if (lockedBot) {
      await runTargetBot(lockedBot, clean, {
        footerActions: [
          { label: "🎛️ 切回主控", value: { action: "switch_bot", botId: "" }, type: "primary" },
          { label: "🎭 切换角色", value: { action: "open_panel" } },
        ],
      });
      return;
    }
    if (store?.studio?.feishu) store.studio.feishu.activeBotId = "";
  }

  // 4. Default Master Orchestrator mode
  const masterResult = await runMasterOrchestratorTurn({ store, threads, userText: clean, attachments });
  if (masterResult.mode === "delegate") {
    const delegatedBot = activeBots.find((b) => b.id === masterResult.botId);
    if (delegatedBot) {
      await runTargetBot(delegatedBot, clean, {
        headerLabel: `🎛️ 主控 → ${delegatedBot.name}${masterResult.reason ? ` · ${masterResult.reason}` : ""}`,
        badge: "🎛️ 主控分派",
        footerActions: [
          { label: `🔒 锁定${delegatedBot.name}`, value: { action: "switch_bot", botId: delegatedBot.id }, type: "primary" },
          { label: "🎛️ 打开主控台", value: { action: "open_panel" } },
        ],
      });
      return;
    }
  }

  const nowTs = Date.now();
  threads["feishu-master"] ||= [];
  threads["feishu-master"].push(
    {
      id: `fm-u-${nowTs}`,
      sender: "user",
      senderName: store.studio?.userProfile?.nickname || "你",
      badge: "📱 飞书送达",
      text: clean,
      ts: nowTs,
    },
    {
      id: `fm-b-${nowTs + 1}`,
      sender: "bot",
      senderName: "主控",
      text: masterResult.reply,
      ts: nowTs + 1,
    }
  );
  if (threads["feishu-master"].length > 80) {
    threads["feishu-master"] = threads["feishu-master"].slice(-80);
  }
  await persistThread?.("feishu-master");

  const quickSwitchBots = ["选题师", "日记师", "反思师"]
    .map((n) => activeBots.find((b) => b.name === n))
    .filter(Boolean);
  await replyFn?.({
    roleName: "🎛️ GeminiBot 主控",
    headerTemplate: "blue",
    text: masterResult.reply,
    footerActions: [
      ...quickSwitchBots.map((b) => ({
        label: `${ROLE_ICON[b.name] || "🤖"} ${b.name}`,
        value: { action: "switch_bot", botId: b.id },
      })),
      { label: "🎛️ 主控台", value: { action: "open_panel" }, type: "primary" },
    ],
  });
}

export async function startFeishuBridge({
  store,
  appSecret = "",
  persistStore,
  saveAttachmentFn,
  onIncomingMessage,
  onCardAction,
  onBotMenu,
}) {
  stopFeishuBridge();
  const cfg = store?.studio?.feishu || {};
  const appId = String(cfg.appId || "").trim();
  const secret = String(appSecret || cfg.appSecret || "").trim();
  if (!cfg.enabled || !appId || !secret) {
    bridge.state = "disconnected";
    bridge.lastError = "";
    return getFeishuStatus(cfg, { ignoreDaemon: true });
  }

  bridge.state = "connecting";
  bridge.appId = appId;
  bridge.lastError = "";

  try {
    const restClient = new Lark.Client({ appId, appSecret: secret, domain: Lark.Domain.Feishu });
    const wsClient = new Lark.WSClient({
      appId,
      appSecret: secret,
      domain: Lark.Domain.Feishu,
      loggerLevel: Lark.LoggerLevel.error,
    });
    bridge.restClient = restClient;
    bridge.wsClient = wsClient;

    const eventDispatcher = new Lark.EventDispatcher({}).register({
      "im.message.receive_v1": async (data) => {
        try {
          if (data?.sender?.sender_type === "app") return;
          const msg = data?.message;
          if (!msg?.message_id || recordSeen(msg.message_id)) return;

          const chatId = msg.chat_id;
          const { date, hhmm } = getBeijingNow();
          bridge.lastMessageAt = `${date} ${hhmm}`;

          if (chatId && store.studio?.feishu && store.studio.feishu.defaultChatId !== chatId) {
            store.studio.feishu.defaultChatId = chatId;
            await persistStore?.();
          }

          let parsedContent = {};
          try {
            parsedContent = JSON.parse(msg.content || "{}");
          } catch {}

          let text = "";
          const attachments = [];
          if (msg.message_type === "text") {
            text = String(parsedContent.text || "").replace(/@_user_\d+/g, "").trim();
          } else if (msg.message_type === "post") {
            text = extractPostText(parsedContent);
          } else if (msg.message_type === "image" && parsedContent.image_key && saveAttachmentFn) {
            try {
              const res = await restClient.im.v1.messageResource.get({
                path: { message_id: msg.message_id, file_key: parsedContent.image_key },
                params: { type: "image" },
              });
              const buf = await readStreamToBuffer(res);
              if (buf?.length) {
                attachments.push(await saveAttachmentFn({ name: `feishu-${Date.now()}.png`, mime: "image/png", base64: buf.toString("base64") }));
                text = "这是我从飞书发来的一张图片，请帮我看一下并整理归档。";
              }
            } catch {}
          } else if (msg.message_type === "audio" && parsedContent.file_key && saveAttachmentFn) {
            try {
              const res = await restClient.im.v1.messageResource.get({
                path: { message_id: msg.message_id, file_key: parsedContent.file_key },
                params: { type: "file" },
              });
              const buf = await readStreamToBuffer(res);
              if (buf?.length) {
                attachments.push(await saveAttachmentFn({ name: `feishu-voice-${Date.now()}.opus`, mime: "audio/opus", base64: buf.toString("base64") }));
                text = "这是我从飞书发来的一段语音条消息，请识别语音内容或帮我整理成日记碎片。";
              }
            } catch {}
          } else if (msg.message_type === "file" && parsedContent.file_key && saveAttachmentFn) {
            try {
              const res = await restClient.im.v1.messageResource.get({
                path: { message_id: msg.message_id, file_key: parsedContent.file_key },
                params: { type: "file" },
              });
              const buf = await readStreamToBuffer(res);
              if (buf?.length) {
                const fname = parsedContent.file_name || `feishu-file-${Date.now()}.bin`;
                attachments.push(await saveAttachmentFn({ name: fname, mime: "application/octet-stream", base64: buf.toString("base64") }));
                text = `这是我从飞书传来的文件《${fname}》，请帮我阅读并总结要点。`;
              }
            } catch {}
          }

          if (!text && !attachments.length) return;
          await onIncomingMessage?.({
            chatId,
            messageId: msg.message_id,
            text,
            attachments,
            replyFn: async (opts) => sendFeishuMessage({ chatId, ...opts }),
          });
        } catch (err) {
          bridge.lastError = err.message;
        }
      },
      "card.action.trigger": async (data) => {
        try {
          const val = data?.action?.value;
          const cardChatId = data?.context?.open_chat_id || data?.open_chat_id || store?.studio?.feishu?.defaultChatId || "";
          const cardOpenId = data?.operator?.open_id || "";
          if (onCardAction) return await onCardAction({ val, chatId: cardChatId, openId: cardOpenId });
          if (val && typeof val === "object" && val.action === "pin_topic" && val.title) {
            await addTopicCard({ title: val.title, category: "飞书早报收入", note: val.note || "" });
            return { toast: { type: "success", content: "📌 已收入本地选题看板！" } };
          }
        } catch (e) {
          bridge.lastError = e.message;
        }
        return { toast: { type: "info", content: "操作已收到" } };
      },
      "application.bot.menu_v6": async (data) => {
        try {
          const eventKey = data?.event_key || "";
          const openId = data?.operator?.operator_id?.open_id || "";
          const chatId = store?.studio?.feishu?.defaultChatId || "";
          if (eventKey && onBotMenu) {
            await onBotMenu({ eventKey, chatId, openId });
          }
        } catch (e) {
          bridge.lastError = e.message;
        }
      },
    });

    await wsClient.start({ eventDispatcher });
    bridge.state = "connected";
    bridge.lastError = "";
  } catch (e) {
    bridge.state = "error";
    bridge.lastError = e.message;
    if (store?.studio?.feishu) store.studio.feishu.lastError = e.message;
  }

  return getFeishuStatus(store?.studio?.feishu, { ignoreDaemon: true });
}
