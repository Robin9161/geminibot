<div align="center">

<img src="./assets/logo.svg" width="84" height="84" alt="GeminiBot Logo" />

# GeminiBot v6.6.3

**装进 Antigravity 侧边栏的本地「Grok Bot」型多角色协作、长期自我认知、AI 协作复盘与团队高可玩性工作台**

复用软件内置模型额度（免额外订阅费用） · 本地 Markdown 优先 · 每日多工具 AI 协作复盘与五维段位卡 · 全景可视化个人画像 · 单角色 `GBROLE1.` 口令互传 · 红蓝军修罗场 & 双模型盲盒 PK · NAS 异构双向同步 & 单飞书 `@设备` 派单 · 一键 SHA-256 热更新

[![Version](https://img.shields.io/badge/version-6.6.3-E87D3E.svg)](#)
[![Node](https://img.shields.io/badge/node-%3E%3D22.5.0-10B981.svg)](#)
[![Platforms](https://img.shields.io/badge/platform-Windows%20%7C%20macOS-6366F1.svg)](#)
[![License](https://img.shields.io/badge/license-MIT-64748B.svg)](#)

[核心定位与能力](#为什么做-geminibot-v6) · [界面预览](#界面预览) · [快速安装](#快速安装) · [模块架构与专题文档](#专题文档) · [项目结构](#项目目录结构)

</div>

---

## 为什么做 GeminiBot v6

很多用户同时需要两件事，却往往找不到合并方案：
1. **像 Grok Bot 一样随时可用的侧边栏多模型伙伴**：直接在 Antigravity 插件侧栏中发起深度对话、切换 Gemini / Claude / GPT 等模型池或双模型平行对比，直接消费宿主已登录的内置额度，不需要额外购买另一套独立 Bot 订阅；
2. **一个真正长期了解自己、帮你复盘纠错的工作台**：聊天记录和随手记不只是过眼云烟。GeminiBot 把每一次对话、双栏日记、预测与承诺、每月行为卡点都沉淀在本机 Markdown 目录，并通过证据验真与量化校准（Brier Score）帮你看清「自己以为的自己」和「真实记录里的自己」之间的差距。

### v6.6.3 核心特性一览

- **每日多工具 AI 协作复盘 & 宽屏驾驶舱（v6.2–v6.6.3）**：自动采集本机 Antigravity / GeminiBot / Codex CLI / Claude Code / Cursor 协作日志（自动脱敏、文件级缓存单遍采集提速千倍），通过 Map-Reduce 跨设备聚合并以高推理模型生成结构化复盘档案；支持后台异步生成（彻底消除长任务 60s 超时）、复盘模型选择持久化、多端协作轨迹月历与最高 `1680px` 宽屏双栏驾驶舱布局。
- **自动更新提醒、功能汇报与一键 SHA-256 热更新（v6.6.0）**：后台静默检测 GitHub Releases（支持自定义 HTTPS 镜像清单），采用 5 个核心产物白名单与双重 `SHA-256` 校验安全热替换，绝不触碰 `mcp_config.json` 与工作区数据，写盘异常自动回滚；升级后首开自动展示通俗「新功能播报」。
- **全链路交互反馈与双端共享库实时同步（v6.6.1–v6.6.2）**：覆盖 70+ 异步动作的统一防连点/加载反馈、顶部进度条与侧边栏实时运行状态条；支持设备上线自动全量双向同步与侧栏一键手动同步，屏蔽 `.conflict-*` / `.sync-conflict-*` 冲突副本干扰，并在 Windows 下自动探测绿联云客户端与 SMB 映射盘符、加固 SMB 锁退避重试。
- **全景数据个人画像（Self-Atlas，v6.4–v6.5）**：可视化个人画像驾驶舱，涵盖六维协作雷达、行为倾向滑块、24 小时脑力节律、30 天热力图与高频词云；底层继续坚持反幻觉原文逐字核验（`verifyEvidence`）、修订快照、30 天回收站与跨月重复卡点模式检出。
- **团队高可玩性协作套件（v6.3）**：本地脱敏五维 AI 协作段位卡（`SSS`–`B` + 2x HiDPI PNG 海报导出）、单角色 `GBROLE1.` 灵魂卡口令非破坏领养、一句话 AI 捏人、红蓝军修罗场群聊工作坊，以及双模型匿名盲盒 PK 擂台与个人口味胜率榜。
- **绿联 NAS 异构双向无损同步与多设备飞书派单**：同一集群支持 Windows 本地挂载盘（`Z:\GeminiBot`）与外出 macOS WebDAV 无损双向同步（`store.json` 三方合并、`threads/*.jsonl` 按消息 ID 并集归并、双侧编辑保留 `.conflict-*` 副本、大附件按需惰性拉取、防串库 `cluster.json` 与 `AES-256-GCM` 15 分钟加密配对包 `GBPAIR1.`）；全集群采用 90s 唯一飞书长连接主控租约与离线自动接管，支持在单一飞书机器人内直接 `@设备名 任务` / `@设备 @角色` 定向派单，目标设备离线时自动弹出「入队等上线执行 / 立即改由主控代办」二选一确认卡，并在模型额度页展示按设备分桶调用明细。

- **极简起步 + 按需扩展角色包**：新安装默认只开启「**日记师**」与「**反思师**」两位核心伙伴（降低初始心智负担；从 v5 升级的老用户会完整保留原有角色与设定）。在 DIY 中可按需一键幂等安装 5 套场景扩展包：内容创作者（`creator`）、学习与研究（`student`）、求职面试（`job_seeker`）、独立开发 / 创业（`founder`）、身心与习惯（`health`）。
- **4 步可跳过新手引导 & Obsidian 只读导入**：支持填写自定称呼与思考原则、一键导入本地 Obsidian / Markdown 文件夹（仅只读构建外部知识库索引，严格校验拒绝软链接、Windows Junction 及系统敏感根目录）。
- **三态响应式工作台 & Antigravity 360px 窄侧栏到 1680px 宽屏自适应**：基于 `@container` 容器查询自适应 `360px` 窄侧栏到 `1680px` 宽屏全幅舞台；提供 32 会话 `0 ms` LRU 乐观秒切缓存、长消息轻量 `sinceId` 增量轮询、`beforeId` 历史分页、逐行 LCS Diff 协同画布以及 `Ctrl+K` / `Cmd+K` 全局指令面板。
- **长期自我认知闭环（防幻觉 + 决策校准 + 言行对照）**：
  - **复盘账本（决策 / 预测 / 承诺）**：支持对话中确认 `<geminibot-decision>` 卡片或从「今日」手动记入待验证项；到期自动推送复盘提醒；客观计算 **Brier 校准分**、5 档置信度命中分布曲线、承诺兑现率与最近几个月「言行对照」交叉比对；反思角色内置非临床诊断边界与危机安抚引导。
- **本地 SQLite FTS5 全文与中文兼容检索**：内置 Node.js 原生 `node:sqlite` + FTS5 `trigram` 索引（`state/.index.sqlite`），支持 3 字以上高频前缀查询以及 1–2 字中文子串回退检索，提供历史上的今天（`N 个月前 / 年前`）与「阅历」未读汇总。
- **额度透明与预算软保护**：按「角色 × 任务类型（对话/例行/摘要/画像/改写/对比/其他）× 模型池 × 近 14 天趋势」本地透视调用；支持配置每日总调用上限与后台任务上限（到达阈值自动暂停后台例行与自动提案）；后台任务强制收敛至低档模型以保护主额度。
- **隐私数据边界（`private: true`）**：单篇日记支持标为「🔒 仅本地私密（不送模型）」——从检索、历史摘要、画像提取、画布上下文到所有模型 Prompt 均强制排除，且严禁在远端透漏。
- **数据可靠性与跨平台守护进程**：聊天消息改用 JSONL 追加写入（发现损坏时将损坏原件备份为同级 `.corrupt-*` 副本并自愈重整）；`bin/server.mjs` 采用单写者租约 `.writer.lock.json` 与 `state/inbox/`（异常事件移入 `state/inbox/.deadletter/`）协调后台进程；Windows 与 macOS 均原生支持 Antigravity CLI 探测（绕过 `cmd.exe` 参数转义风险）与飞书长连接守护进程（由 `src/feishu-bridge.mjs` 托管 Windows Task Scheduler `schtasks` / macOS LaunchAgent）。
- **飞书安全配对 & NAS 零删除同步**：飞书接入采用 6 位一次性配对码绑定主人 OpenID，默认仅限私聊生效，密钥独立写入系统安全配置目录（`icacls` / `0600`）；NAS 备份支持 WebDAV（支持 SHA-256 证书指纹锁定与明文风险告警）、挂载盘与 SSH，严格零删除策略并排除本地密钥及 SQLite 索引库。

---

## 界面预览

| 今日工作台与待复盘提醒（`1280px`） | 反思承诺确认卡 & 双栏私密日记抽屉 |
| :---: | :---: |
| ![今日工作台](./docs/screenshots/01-studio-today.png) | ![对话确认卡与私密抽屉](./docs/screenshots/02-chat-drawer.png) |

| 画像校准曲线、Brier 分数与复盘台账 | DIY 额度透明与近 14 天趋势透视 |
| :---: | :---: |
| ![画像校准曲线与复盘台账](./docs/screenshots/03-atlas-calibration.png) | ![DIY 额度与每日预算](./docs/screenshots/04-diy-quota-privacy.png) |

<div align="center">

**Antigravity 窄侧栏容器自适应视图（`360px`）**

<img src="./docs/screenshots/05-narrow-pane-360.png" width="380" alt="Antigravity 360px 窄侧栏自适应" />

</div>

---

## 快速安装

### 前置条件

1. **Node.js `>= 22.5.0`**（用于原生内置 `node:sqlite` FTS5 引擎，详见 `package.json` 中的 `engines.node`）。
2. 已安装并登录 **Antigravity** 客户端与 `agy` CLI（GeminiBot 所有对话与后台生成均通过宿主 `agy` 调用，无需单独申请 API Key 或订阅）。

### 一键安装到本机 Antigravity 插件目录

```bash
git clone https://github.com/Robin9161/geminibot.git
cd geminibot
npm install
npm run install:plugin
```

macOS / Linux 也可以直接运行安装脚本：

```bash
./install.sh
```

`npm run install:plugin` 会自动检测 Node.js 版本（低于 `22.5.0` 时拒绝安装并给出提示）、安装依赖、构建产物到 `~/.gemini/config/plugins/geminibot/bin`（或 Windows `%USERPROFILE%\.gemini\config\plugins\geminibot\bin`），并复制 `plugin.json`、`mcp_config.json` 与图标资源。重启或在 Antigravity Plugins Manager 中启用 **GeminiBot** 即可在侧边栏打开。

> 说明：默认本地工作区初始化路径为 `~/GeminiBot-Workspace`（可通过环境变量 `GEMINIBOT_WORKSPACE` 覆盖）；飞书与 NAS 等敏感密钥保存在操作系统的安全配置目录，绝不写入工作区 Markdown 或 Git 目录。

---

## 开发、校验与测试

仓库完整运行在独立沙盒与离线伪装 CLI（`test/helpers/fake-agy.mjs`）上，开发与 CI 过程**不消耗真实模型额度**：

```bash
# 代码语法检查 + 自定义 Lint + MCP 工具 Schema 契约校验（24 个工具）
npm run check

# 运行完整自动化测试套件（Phase 0 - Phase 17 全量单元测试、集成测试与 FTS5 压测）
npm test

# 构建单文件 MCP App 前端产物（bin/app.html）及后端/飞书守护进程入口
npm run build

# 打包免编译热更新发布包（.bundle.json.gz + release-manifest.json + SHA256SUMS.txt）
npm run package:release
```

GitHub Actions 工作流（[`.github/workflows/ci.yml`](./.github/workflows/ci.yml)）在每个 `push` 与 `pull_request` 上针对 `windows-latest` 与 `macos-latest`、Node `22` 与 `24` 自动执行 `npm run check`、`npm test` 与 `npm run build`。

---

## 专题文档

- [系统架构说明 (`docs/ARCHITECTURE.md`)](./docs/ARCHITECTURE.md)：MCP App 协议架构、单写者租约、JSONL 事件化存储、FTS5 检索架构与防注入边界。
- [隐私与安全白皮书 (`docs/PRIVACY.md`)](./docs/PRIVACY.md)：密钥隔离存储权限模型、模型上下文边界、`private: true` 排除保证、飞书配对与 NAS TLS 指纹锁定。
- [v5 → v6 升级与回退指南 (`docs/UPGRADE-v6.md`)](./docs/UPGRADE-v6.md)：自动备份策略、无损数据迁移清单、Node 版本要求与只读恢复模式。
- [更新日志 (`CHANGELOG.md`)](./CHANGELOG.md)：v6.0.0 至 v6.6.3 全阶段完整变更记录。

---

## 项目目录结构

```text
geminibot/
├── assets/
│   └── logo.svg                     # 品牌矢量徽标
├── bin/                             # 构建产出与 MCP / 飞书守护运行入口
│   ├── app.html                     # 单文件前端构建包
│   ├── server.mjs                   # MCP Server 打包入口
│   └── feishu-daemon.mjs            # 飞书后台长连接守护进程入口
├── docs/
│   ├── ARCHITECTURE.md              # 架构设计与数据流说明
│   ├── PRIVACY.md                   # 隐私数据流与安全边界说明
│   ├── UPGRADE-v6.md                # v5 -> v6 无损升级指南
│   └── screenshots/                 # v6.0.0 实机校验截图 (01~05)
├── scripts/
│   ├── build.mjs                    # esbuild 打包脚本
│   ├── check-schemas.mjs            # TOOLS_MANIFEST 与 TOOL_SCHEMAS 一致性检查
│   ├── install.mjs                  # 跨平台插件安装脚本（含 Node>=22.5 检查）
│   ├── lint.mjs                     # 跨平台换行、版本号及安全 Lint
│   ├── package-release.mjs          # 热更新发布包与 SHA-256 校验清单一键打包
│   └── run-tests.mjs                # 自动化测试统一运行器
├── src/
│   ├── lib/
│   │   ├── migrations/              # v5 -> v6 自动备份与幂等迁移引擎
│   │   ├── agy.mjs                  # Antigravity CLI 探测与跨平台执行器
│   │   ├── ai-playability.mjs       # 本地脱敏五维 AI 协作段位与流派测算
│   │   ├── ai-work-collectors.mjs   # 多工具（Antigravity/Codex/Claude/Cursor/GeminiBot）日志采集与脱敏
│   │   ├── arena-presets.mjs        # 红蓝修罗场等群聊工作坊预设
│   │   ├── cluster-lease.mjs        # 25s 设备心跳、90s 飞书主控租约、并发锁与日运行锁
│   │   ├── cluster-runtime.mjs      # server / daemon 共用集群协调与派单生命周期控制器
│   │   ├── daemon-controller.mjs    # 守护进程状态恢复、inbox/租约事件路由与早报推进
│   │   ├── device-dispatch.mjs      # 跨设备 @派单 inbox/pending-offline/running/outbox 状态机
│   │   ├── device-identity.mjs      # 设备 ID、昵称/别名与大小写无关匹配规格
│   │   ├── index-db.mjs             # SQLite FTS5 trigram 索引与外部知识库索引
│   │   ├── kb-security.mjs          # 知识库路径校验（防软链/Junction/系统根目录）
│   │   ├── local-device-store.mjs   # 本机专属 NAS 传输与飞书主控角色状态（local-device.json）
│   │   ├── log.mjs                  # 结构化日志与自动轮转
│   │   ├── markdown-import.mjs      # Obsidian / Markdown 只读批导入与前置元数据解析
│   │   ├── preview-store.mjs        # 聊天大附件 Base64 剥离存储 (attachments/previews/)
│   │   ├── quota-core.mjs / quota.mjs # 用量矩阵与按设备分桶统计、低档约束与预算熔断
│   │   ├── release-notes.mjs        # Release 端点定义、Semver 比较与新功能播报解析
│   │   ├── role-packs.mjs           # 5 套可选场景扩展包与幂等安装
│   │   ├── routine-scheduler.mjs    # 本地时区定时任务与离线补跑引擎
│   │   ├── storage.mjs              # 原子写、跨平台文件锁（含 SMB 退避重试）与严格 JSON 解析
│   │   ├── store-manager.mjs        # 工作区状态读写与本机字段隔离管理
│   │   ├── sync-engine.mjs / sync-merge.mjs # NAS 双向同步引擎、结构化合并与冲突/惰性附件处理
│   │   ├── time.mjs                 # 工作室时区与安全日期工具
│   │   ├── tool-schema.mjs          # 24 个 MCP 工具 Zod 校验契约
│   │   ├── tools-manifest.mjs       # MCP 工具清单定义
│   │   ├── update-manager.mjs       # 自动检查更新、SHA-256 校验与白名单安全热替换引擎
│   │   ├── version.mjs              # 全局版本号单一数据源 (6.6.3)
│   │   ├── webdav-client.mjs        # WebDAV & 挂载盘统一抽象后端（含 ETag/If-Match CAS）
│   │   └── writer-lease.mjs         # .writer.lock 单写者租约与 inbox 收敛
│   ├── ui/                          # 前端模块化视图与状态层
│   │   ├── api.js / common.js / composer.js / chat.js
│   │   ├── markdown.js / onboarding.js / shell.js / sidebar.js / state.js
│   ├── ai-work-review-store.mjs     # 每日多设备 AI 协作快照聚合与复盘档案存储
│   ├── decision-store.mjs           # 决策/预测/承诺 Markdown 账本、Brier 校准与言行对照
│   ├── digest-store.mjs             # 周报/月报按需增量摘要生成
│   ├── drawer-store.mjs             # Markdown 文件系统、双栏日记与结构化标签处理
│   ├── feishu-bridge.mjs / feishu-daemon-src.mjs # 飞书长连接、6位配对、@设备 派单与系统后台托管
│   ├── nas-sync.mjs                 # WebDAV / 挂载盘 / SSH 零删除备份与共享同步辅助
│   ├── persona-store.mjs            # 反幻觉自我画像、原文验真、重复卡点与月度快照
│   ├── runner.mjs                   # 伙伴对话调度、多设备上下文标注与隐私过滤
│   ├── secrets-store.mjs            # 系统安全目录隔离密钥与 AES-256-GCM 加密配对迁移包
│   ├── server-src.mjs               # MCP 服务端路由主控
│   ├── thread-store.mjs             # JSONL 增量线程读写与坏行隔离
│   └── view-*.js / drawer.js / modals.js / presets.mjs / styles.css
├── test/                            # Phase 0 - Phase 17 完整集成测试与压测辅助
├── CHANGELOG.md
├── install.sh
├── mcp_config.json
├── package.json
└── plugin.json
```
