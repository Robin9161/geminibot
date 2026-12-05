<div align="center">
  <img src="assets/logo.svg" alt="GeminiBot Studio Logo" width="84" height="84" />
  <h1>GeminiBot</h1>
  <p><strong>本地优先的多角色 AI 助手 · 支持 Antigravity、飞书远程对话与 NAS 自动备份</strong></p>
  <p>
    <img src="https://img.shields.io/badge/version-v5.1.0-E87D3E?style=flat-square" alt="Version v5.1.0" />
    <img src="https://img.shields.io/badge/Node.js-20%2B-10B981?style=flat-square" alt="Node.js 20+" />
    <img src="https://img.shields.io/badge/MCP_Apps-Ext--Apps-6366F1?style=flat-square" alt="MCP Apps" />
    <img src="https://img.shields.io/badge/Feishu-WebSocket-3B82F6?style=flat-square" alt="Feishu WebSocket" />
    <img src="https://img.shields.io/badge/License-MIT-9CA3AF?style=flat-square" alt="MIT License" />
  </p>
</div>

> 把“单窗口聊天”拆成几个分工明确的小助手：日记、选题、复盘、写稿各自负责一块，所有记录直接存成你本地硬盘上的纯 Markdown 文件，不用绑死在云端，密钥也不会传到网盘里。

---

## 📸 界面预览

### 1. 今日主页 & 随手记
> 打开就能看到问候、未读提示、「随手记」快速输入框、我的伙伴卡片，以及每日简报 / 日记与笔记 / 选题看板概览。

![今日主页](docs/screenshots/01-studio-today.png)

### 2. 分角色对话 & 右侧资料栏
> 支持单条切换或并排对比不同模型回答；右侧直接翻看日报、双栏日记（整理版 + 口语原话）和选题看板，点一下就能推进到画布继续改稿。

![分角色对话与右侧资料栏](docs/screenshots/02-chat-drawer.png)

### 3. 阅历：按天翻看与月度总结
> 几天没打开也能很快跟上节奏：日历格子按天标出各角色记录，支持按类型筛选，也能一键把近几天的重点总结出来。

![阅历页面](docs/screenshots/03-calendar-atlas.png)

### 4. DIY 设置：模型、连飞书与 NAS 备份
> 在「DIY」里可以换皮肤、改模块名字、填个人资料、设模型额度切换规则，以及配置飞书长连接和 NAS 备份。

![DIY 设置与连飞书](docs/screenshots/04-diy-bridge.png)

---

## ✨ 主要功能

- **🎭 4 个开箱即用的角色 + 群聊接力**
  - 默认自带 **日记师**（保留口语原话 + 整理重点双栏存档）、**选题师**（查动态、拆角度、写进看板）、**反思师**（就事论事拆卡点，不灌鸡汤）、**写作助手**（拉大纲、写正文和口播稿），也可以从预设列表新建 **全栈程序员 / 投研 / 产品** 等角色。
  - **记忆分角色保存**：每个伙伴的写作习惯和规则分开记，互不串味。
  - **群聊协作**：支持在群里 `@` 多个角色接力，或者设置按顺序依次发言。
- **📅 阅历：按天回看 & 跨天总结**
  - 日记、简报、复盘和看板变化按北京时间自动归入日历，支持按类别筛选、查看单日全部记录，也能一键总结最近几天没看的内容。
- **🪞 我的画像（可手动修正的个人特点）**
  - 根据平时的日记、复盘和对话整理出性格习惯、做事原则、审美偏好和近期变化；每条都有出处，不准的可以直接修改或删掉，还可以设成 `仅个人可见`。
- **✏️ 分屏共创画布**
  - 聊出来的初稿一键送到右侧画布编辑，支持划选一段局部改写并对比前后改动，支持多版本恢复和排版导出。
- **📱 连飞书（主控模式 + 底部快捷菜单）**
  - 基于飞书官方 **WebSocket 长连接**，不用买服务器或折腾内网穿透，手机发条消息就能和本地助手联动：
    - **🎛️ 主控模式**：日常问候、查备份或查资料由主控直接回，明确属于日记/选题/复盘的消息会自动转给对应角色处理；
    - **🔘 底部菜单 + 卡片按钮**：一键切到指定角色、看今日简报、查看待办选题或立即备份 NAS；
    - 支持接收 **文字、图片、语音条和文件**，支持开启 macOS 后台开机自启（关掉 Antigravity 也能在线）。
- **💾 NAS 备份 & 本地密钥隔离**
  - **本地留一份原件，NAS 放一份完整镜像**：支持 **本地/绿联云同步文件夹**、**WebDAV**、**SSH + rsync** 三种方式，在 NAS 里直接就能打开看纯 Markdown 文件。
  - 敏感信息分开保存：`store.json` 存界面状态，`bridge-config.json` 存飞书/NAS 连接配置（避免多进程互相覆盖），`.secrets.local.json`（`0600` 权限）单独存密钥，**默认不会备份进 NAS**。

---

## 🏗️ 数据与进程结构

```mermaid
flowchart LR
  UserDesktop["Antigravity 桌面界面 (app.html)"] <-->|"MCP App JSON-RPC"| Server["MCP 服务 (bin/server.mjs)"]
  UserMobile["📱 手机飞书 (主控卡片 + 底部菜单)"] <-->|"官方 WebSocket 长连接"| Daemon["后台服务 (bin/feishu-daemon.mjs)"]

  Server <-->|"分片读写 + mtime 同步"| Workspace["本地 Markdown 目录 (diaries / topics / state)"]
  Daemon <-->|"监听 bridge-config.json"| Workspace
  Daemon -.->|"0600 单独读取"| Secrets["state/.secrets.local.json (不进 NAS 备份)"]

  Server & Daemon -->|"单向镜像 (自动跳过密钥)"| Mirror["NAS / 绿联云同步目录"]
  Mirror -->|"UGREENlink / WebDAV / SSH"| HomeNAS["🏠 家里 NAS"]
```

---

## 🚀 快速安装

### 运行环境
- **Node.js 20+**
- **[Antigravity (AGY)](https://antigravity.google/)** 且已登录 `agy` CLI（用来调用模型和看配额）
- macOS / Linux / Windows（开机自启 LaunchAgent 原生支持 macOS；Linux / Windows 可用 `pm2` 托管守护进程）

### 1. 构建并安装插件
```bash
git clone https://github.com/Robin9161/geminibot.git
cd geminibot
./install.sh
```
或者直接用 npm：
```bash
npm install
npm run install:plugin
```
脚本会自动安装依赖、用 `esbuild` 打包 `bin/app.html`、`bin/server.mjs` 与 `bin/feishu-daemon.mjs`，并复制到 `~/.gemini/config/plugins/geminibot`（可通过 `ANTIGRAVITY_PLUGIN_DIR` 改目录）。

### 2. 启用与使用
1. 在 Antigravity 打开 **Plugins Manager**，刷新并启用 **GeminiBot**；
2. 第一次启动会在本地（默认 `~/GeminiBot-Workspace`）自动建好干净文件夹、4 个默认伙伴和初始模板；
3. 点进右上角 **🎨 DIY**，写上你的称呼和常用模型就能开始用。

### 可选环境变量
| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `GEMINIBOT_WORKSPACE` | `~/GeminiBot-Workspace` | 本地资料与聊天记录存放目录 |
| `AGY_BIN` | `~/.local/bin/agy`（自动查找） | `agy` CLI 路径 |
| `ANTIGRAVITY_PLUGIN_DIR` | `~/.gemini/config/plugins/geminibot` | 插件安装位置 |
| `GEMINIBOT_DAEMON_BIN` | `<PLUGIN_DIR>/bin/feishu-daemon.mjs` | 后台守护脚本路径 |

---

## 📱 连飞书（3 分钟配好）

走飞书官方 **WebSocket 长连接**，不需要公网 IP 或云主机：

1. 打开 [飞书开放平台](https://open.feishu.cn/app) 新建一个**企业自建应用**，开启 **「机器人」** 能力，记下 **凭证与基础信息** 里的 `App ID` 和 `App Secret`。
2. 在 **权限管理** 给应用开通这些权限：
   - `im:message`
   - `im:message:send_as_bot`
   - `im:message.p2p_msg:readonly` / `im:message.group_at_msg:readonly`
   - `im:resource`（收发图片和文件用）
3. 回到 GeminiBot 界面 **DIY → 连飞书**，填入 `App ID` 和 `App Secret`，点 **「保存并连接」**（顺手把下面的「macOS 开机后台运行」打开，因为飞书要求客户端在线时才能保存长连接配置）。
4. 回到飞书开放平台 **事件与回调**：
   - 事件配置选 **「使用长连接接收事件」**，添加 `im.message.receive_v1` 和 `application.bot.menu_v6`；
   - 回调配置选 **「使用长连接接收回调」**，添加 `card.action.trigger`。
5. *(推荐开启)* 在 **应用能力 → 机器人 → 机器人自定义菜单** 配置底部菜单（触发方式全选「推送事件」）：

| 一级菜单 | 二级菜单建议 | Event ID (`event_key`) |
| :--- | :--- | :--- |
| **🎛️ 主控台** | *(直接触发)* | `open_panel` |
| **🎭 切换角色** | `💡 选题师` / `📔 日记师` / `🪞 反思师` / `🎬 视频师` / `✍️ 更多角色` | `switch_topic` / `switch_diary` / `switch_reflect` / `switch_video` / `switch_more` |
| **⚡ 快捷操作** | `🎛️ 回到主控` / `📋 今日简报` / `☁️ 立即备份 NAS` / `📊 运行状态` | `mode_master` / `today_brief` / `nas_sync_now` / `studio_status` |

6. 在开放平台新建一个版本并发布（个人可见不用审核），然后去手机飞书给机器人发一句 `你好` 或 `/菜单`，主控卡片就会弹出来。

<details>
<summary>💡 飞书常用文本指令</summary>

- `/菜单` 或 `/panel`：打开主控台卡片（带所有角色的快捷切换按钮）
- `/主控` 或 `/auto`：切回主控模式
- `/切换 <角色名>` 或 `@角色名`：切到对应角色连续对话；`@角色名 问题` 为单次提问
- `/简报`：发一条今天的新简报、日记摘要和待办选题
- `/备份`：马上把本地文件镜像到 NAS
- `/状态`：看一眼飞书长连接、后台进程和上次备份时间

</details>

---

## 💾 绿联 / 通用 NAS 备份

坚持**本地一份原件 + NAS 一份镜像**，不打包不加密，在 NAS 手机 App 里就能直接打开看每篇 Markdown 日记和选题。

| 方式 | 适合什么情况 | 怎么配 |
| :--- | :--- | :--- |
| **📁 同步文件夹 / 挂载盘** *(推荐绿联用户)* | 想在外面也通过绿联云 UGREENlink **免端口转发**自动传回家 | GeminiBot 定时镜像到本地 `~/Backups/GeminiBot`；在绿联云客户端建一条「仅上传」同步任务指过去即可 |
| **🌐 WebDAV 直连** | 家里有 DDNS、公网 IPv6 或 Tailscale | 填 `https://<host>:5006` 和账号密码，按改动文件增量上传 |
| **🔐 SSH + rsync** | 局域网或 Tailscale 内网同步 | 填好 NAS IP、用户名和目标目录即可 |

> 🔒 **安全说明**：`state/.secrets.local.json`（飞书和 WebDAV 密码）、`state/.daemon-status.json`、临时 `.tmp` 文件和 `.plugin-src/` 默认**自动排除**，不会同步到 NAS。

---

## 📁 目录说明

```text
geminibot/
├── assets/
│   └── logo.svg                 # 图标
├── docs/
│   └── screenshots/             # 界面截图
├── scripts/
│   ├── build.mjs                # esbuild 打包脚本（生成 bin/app.html, server.mjs, feishu-daemon.mjs）
│   └── install.mjs              # 一键安装到 Antigravity 插件目录
├── src/
│   ├── server-src.mjs           # MCP 服务、工具路由、冷启动初始化、多进程 mtime 保护
│   ├── feishu-daemon-src.mjs    # 后台守护进程（飞书长连接 + NAS 定时同步 + 简报推送）
│   ├── feishu-bridge.mjs        # 飞书消息分发、主控卡片、按钮回调与自定义菜单
│   ├── bridge-config-store.mjs  # 独立读写 state/bridge-config.json
│   ├── secrets-store.mjs        # 0600 权限读写 state/.secrets.local.json
│   ├── nas-sync.mjs             # 本地同步目录 / WebDAV / SSH+rsync 备份逻辑
│   ├── runner.mjs               # agy CLI 调用、主控路由、模型额度检查与切换
│   ├── drawer-store.mjs         # 日记双栏解析、选题看板、阅历索引与成品库
│   ├── persona-store.mjs        # 我的画像、月度统计与角色记忆读写
│   ├── canvas-store.mjs         # 画布文档与历史版本
│   ├── presets.mjs              # 模型清单、场景模板与预设角色
│   ├── thread-store.mjs         # 按对话 ID 分片保存聊天记录
│   └── client.js / view-*.js    # 前端页面（今日 / 阅历 / 我的画像 / 画布 / 资料栏 / DIY）
├── install.sh                   # 一键安装脚本
├── mcp_config.json              # Antigravity MCP 配置
├── plugin.json                  # 插件元信息
├── package.json
└── LICENSE                      # MIT License
```

---

## 📄 开源协议

使用 [MIT License](LICENSE) 开源。
