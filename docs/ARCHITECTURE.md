# GeminiBot v6.0.0 系统架构说明

GeminiBot 是一个运行在 Antigravity 宿主环境内的 **MCP App（Ext-Apps）扩展**：后端通过标准输入输出（stdio）与宿主通信并管理本地工作区数据，前端打包为单文件交互界面挂载于宿主侧边栏或独立视图中。

---

## 1. 整体分层

```text
+-------------------------------------------------------------------+
| Antigravity Host (UI Frame + Built-in Model Quota CLI `agy`)      |
+------------------------+------------------------+-----------------+
                         | JSON-RPC (stdio / Ext-Apps UI)
                         v
+-------------------------------------------------------------------+
| bin/server.mjs (src/server-src.mjs)                               |
|  - 23 个声明式 MCP 工具（tools-manifest.mjs + tool-schema.mjs）    |
|  - 单写者租约（.writer.lock.json） + state/inbox/ 消息收敛         |
|  - runner.mjs 调用本地 `agy` CLI（带跨平台 cmd.exe 参数安全转义）   |
+--------+-----------------------------+------------------+---------+
         |                             |                  |
         v                             v                  v
+-------------------+       +--------------------+  +-----------------+
| bin/app.html      |       | 工作区持久化层       |  | 后台守护进程     |
| (src/ui/* +       |       | - threads/*.jsonl  |  | bin/feishu-     |
|  view-*.js 打包)  |       | - diaries/**/*.md  |  | daemon.mjs      |
| - 增量 sinceId轮询 |       | - reviews/**/*.md  |  | (Win: schtasks  |
| - beforeId 分页   |       | - state/store.json |  |  mac: LaunchAgent)
| - @container适配  |       | - .index.sqlite    |  +--------+--------+
+-------------------+       +--------------------+           |
                                                              v
                                                     state/inbox/*.json
```

---

## 2. MCP App 工具面（23 个工具）

前后端通信统一走 MCP `tools/call`，并在入口处使用 Zod Schema（`src/lib/tool-schema.mjs`）校验全部参数：

- **UI 入口（1 个）**：`open_geminibot`（声明 `ui://geminibot/app.html` 资源以及 `aux_pane` / `global` 宿主入口）
- **应用内部工具（22 个，`_meta.ui.visibility = ["app"]`）**：
  - 核心与会话：`app_bootstrap`、`app_get_thread`、`app_chat_send`、`app_msg_action`、`app_stop_job`
  - 伙伴与架构配置：`app_manage_bot`、`app_manage_group`、`app_manage_section`、`app_studio_config`、`app_routine_center`
  - 档案与协同：`app_drawer`、`app_calendar`、`app_canvas`、`app_pipeline_control`、`app_quick_capture`、`app_upload_attachment`、`app_fetch_url`
  - 认知与诊断：`app_persona`、`app_insights`、`app_health`、`app_feishu`、`app_nas_backup`

---

## 3. 多进程并发、原子持久化与单写者协调

### 3.1 原子写入与文件锁（`src/lib/storage.mjs`）
- JSON 与文本文件写入统一采用「临时文件写入 → `renameWithRetry` 原子替换」流程，避免半写损坏，并针对 Windows 杀软/索引短时占用实现了指数退避重试。
- `readJsonStrict` 在解析失败时保留损坏原件（重命名为 `.corrupt-*`），不静默覆盖为空对象；当核心工作区状态异常时进入 `recoveryMode` 只读恢复模式，可在健康检查弹窗中选择还原轮转备份（`store.json.bak.1 ~ .3`），或手动对照 `state/.backup-v5-*` 回退。

### 3.2 对话线程的 JSONL 增量模型（`src/thread-store.mjs`）
- 每个对话线程独立存储为 `state/threads/<threadId>.jsonl`，追加新消息无需重写整份历史 JSON，显著降低 I/O 放大。
- 解析器容忍末尾或中间单行损坏：遇到损坏行时将原文件备份隔离至同级 `<threadId>.jsonl.corrupt-<ts>-<rand4>`，并提取其余完整消息自愈重写 `.jsonl`。
- 聊天内嵌图片 Base64 由 `src/lib/preview-store.mjs` 剥离落地到 `attachments/previews/`，防止大体积二进制膨胀 `jsonl`；前端拉取支持 `sinceId`（增量轮询）与 `beforeId`（向上翻页）。

### 3.3 Server / Feishu Daemon 单写者协调（`src/lib/writer-lease.mjs` & `src/lib/daemon-controller.mjs`）
- 主 MCP Server 在启动后维护心跳（`state/.server-status.json`）并持有 `state/.writer.lock.json` 单写者租约。
- 飞书守护进程在写入工作区消息、记忆或触发复盘提醒时遵循以下机制（由 `src/lib/daemon-controller.mjs` 的 `routeDaemonEvent` 协调路由）：
  - 当检测到 Server 在线时，不直接争抢 `store.json` 或 `threads/*.jsonl`，而是将变更事件写入 `state/inbox/`，由主 Server 消费并原子合并（损坏或多次处理失败的事件隔离到 `state/inbox/.deadletter/`）。
  - 仅在 Server 离线且守护进程安全取得写者租约后，才由守护进程直接驱动本地写入，消除双端并发写覆盖风险。

---

## 4. 本地检索与长期认知数据结构

### 4.1 SQLite FTS5 `trigram` 索引（`src/lib/index-db.mjs`）
- 运行期维护于工作区内的派生索引库 `state/.index.sqlite`（启用 WAL 模式，利用 Node.js `>= 22.5.0` 原生 `node:sqlite`）。
- 索引同步范围涵盖：个人日记（`diaries/entries`）、每日简报（`topics/daily`）、历史摘要（`digests`）、文本归档（`archive/transcripts-md`）、决策账本（`reviews/decisions`）以及用户授权只读导入的外部知识库。
- 检索策略：
  - `>= 3` 字符查询直接使用 `docs_fts MATCH` 的 FTS5 `trigram` 索引；
  - `1 ~ 2` 字符中文或短词自动回退至 SQL 参数化 `LIKE` 全字段检索，并严格按 `is_private = 0`（SQL 层隔离）过滤；
  - 检测索引损坏或架构版本陈旧时自动安全重建派生索引库，不影响源 Markdown 文件。
- **NAS 排除策略**：`src/nas-sync.mjs` 已在文件遍历阶段与 `rsync` 参数中显式排除 `.index.sqlite*` 与 `*.sqlite*`，防止二进制索引同步冲突。

### 4.2 结构化认知闭环（`src/persona-store.mjs` & `src/decision-store.mjs`）
- **防幻觉画像**：AI 提取的候选条目须引用真实 `relPath` 与原文引文（`verifyEvidence` 执行原文内容校验），通过后才进入主推荐区；每月快照持久化在 `state/` 支持增删演化比对（Evolution）。
- **重复卡点扫描（Patterns）**：基于本地记录跨条目频次扫描识别 `>= 3` 次重复阻塞点，附原文线索供用户人工确认。
- **决策与承诺账本（`reviews/decisions/*.md`）**：纯 Markdown + YAML frontmatter 持久保存，计算总 Brier Score、概率预测专项 Brier Score、5 档校准曲线、承诺兑现率与 `wordsVsActions`（言行对照）。
- **外部不可信内容边界**：外部网页、本地知识库、飞书输入以及提交给洞察模型汇总的引用片段，一律由 `wrapUntrusted`（`src/drawer-store.mjs`）包裹在转义后的 `<untrusted source="..." name="...">` 隔离标签中；结构化标签提取器在解析前后使用每轮随机 `nonce`（`<<GB_CODE_<nonce>_...>>`）屏蔽代码块干扰，避免提示词注入覆盖系统指令。

---

## 5. 前端架构与协同画布

- 原单体脚本已拆分为 `src/ui/` 职责清晰模块：`state.js`、`api.js`、`markdown.js`、`common.js`、`sidebar.js`、`chat.js`、`composer.js`、`onboarding.js`、`shell.js` 配合各功能视图 `src/view-*.js`。
- 构建期由 `scripts/build.mjs`（esbuild）将 JS、CSS 与依赖合并输出单个零外链运行包 `bin/app.html`，保障在宿主 WebView 中离线秒开。
- 样式使用 CSS Container Queries（`container-type: inline-size` 配合 `< 720px` 与 `< 900px` 断点）精准适配 Antigravity 侧边栏与桌面大窗口。
- 协同画布（`src/view-canvas.js` & `src/canvas-store.mjs`）提供基于行级 LCS（最长公共子序列）的 Diff 对比，并对部分改写应用 `oldText` 锚点复核，防止静默误覆盖相邻段落。

---

## 6. 跨平台运行时与飞书守护架构（`src/lib/agy.mjs`、`src/feishu-bridge.mjs` & `src/lib/daemon-controller.mjs`）

- **Antigravity CLI 定位与参数防护**：跨平台按 `env.AGY_BIN` → `~/.local/bin/agy` → `PATH` → 常见桌面端路径探测；针对 Windows 下 `.cmd` / `.bat` 封装的 CLI，识别并通过安全长度检查与引号/转义包装规避 `cmd.exe` BatBadBut 风险，所有普通文本输入优先通过 stdin 管道传送。
- **守护进程托管与运行协调**：由 `src/feishu-bridge.mjs` 负责系统后台服务的安装/卸载与状态探测，配合 `src/lib/daemon-controller.mjs` 处理崩溃恢复、定时早报协调及 `inbox` 事件路由：
  - **Windows**：通过系统原生 `schtasks` 创建计划任务在后台驻留 `bin/feishu-daemon.mjs`。
  - **macOS**：生成并加载用户级 `LaunchAgent` plist 托管 `bin/feishu-daemon.mjs`。
- **本地额度管理**：`src/lib/quota-core.mjs` 记录每次调用的角色、任务类型与模型池，强制后台自动任务仅允许选用白名单或 `-low` 档模型，并提供每日总上限/后台上限触发后的自动软暂停机制。
