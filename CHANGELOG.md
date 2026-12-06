# 更新日志 (Changelog)

所有重要变更均在此文件中按版本号记录。v6.0.0 代表从原型阶段（v5.1.0）全面升级为面向日常思考与自我复盘闭环的正式发布版。

---

## [6.0.0] - 2026-12-06

### 安全与隐私边界（Security & Privacy）
- **飞书安全配对与权限收敛**：新增 6 位随机一次性配对码绑定主人 OpenID 流程，绑定前拒绝未授权命令；`allowGroupChat` 默认关闭（仅限显式私聊 `p2p`）；所有来自飞书的外部文本标记为 `isUntrustedInput`。
- **系统安全目录凭证隔离**：`feishuAppSecret` 与 `nasWebdavPass` 独立持久化在 Windows `%APPDATA%\geminibot\secrets.json`（严格 `icacls` 单用户 ACL）或 macOS/Linux `~/.config/geminibot/secrets.json`（`0600`），并自动兼容迁移工作区历史 `.secrets.local.json`。
- **单篇日记私密开关（`private: true`）**：支持随手与抽屉把日记标为「🔒 仅本地私密（不送模型）」；从本地 FTS5 AI 检索 SQL（`WHERE is_private = 0`）、摘要、画像提取、画布上下文、手写引用与 `runner.mjs` 全部链路硬性阻断外送。
- **NAS 传输加固**：新增 WebDAV HTTPS SHA-256 证书指纹锁定（`tlsCertFingerprint`）与明文 `http://` 传输安全提示。
- **外部知识库安全导入边界（`src/lib/kb-security.mjs`）**：通过 `lstat` + `realpath` 校验阻断软链接及 Windows Junction 目录逃逸，拦截图谋访问系统关键目录与磁盘根目录，限制单次导入文件数（默认 200）及单文件字节上限（512 KB）。
- **防注入隔离 & XSS 防护**：外部素材与参考正文经 `<untrusted>` 包装并转义闭合标签，结构化标签解析引入随机 nonce 代码占位屏蔽；前端 Markdown 输出经过消毒清洗且禁用危险 `javascript:` / 内嵌脚本，外部图片默认按需显式加载；接入全部 23 个 MCP 工具的 Zod Schema 强检验。

### 数据可靠性与跨平台架构（Reliability & Cross-Platform）
- **单写者租约与事件队列（`src/lib/writer-lease.mjs`）**：通过 `.writer.lock.json` 租约与 `state/inbox/` 事件协调消除主 MCP Server 与飞书后台进程并发覆写风险。
- **JSONL 增量对话与大附件剥离**：对话历史拆分至 `state/threads/*.jsonl`（损坏时备份原件为同级 `.corrupt-*` 并自愈重整），`state/inbox/` 失败事件隔离至 `state/inbox/.deadletter/`，聊天大图 Base64 剥离存储于 `attachments/previews/`。
- **v5 → v6 无损自动迁移（`src/lib/migrations/v5-to-v6.mjs`）**：首次升级自动备份 `state/.backup-v5-*`，将线程、时间线、画布拆分为轻量级增量文件，并在极端解析损坏时触发 `recoveryMode` 只读保护。
- **Windows / macOS 原生全支持**：重构 `src/lib/agy.mjs` 跨平台探测 `agy` CLI（正确识别 `.cmd`/`.exe` 并防范 Windows `cmd.exe` 参数转义问题，并将全部 CLI 选项严格置于 `-p` 位置参数之前以兼容 Go 版 `agy` 参数解析，同时对以 `-` 开头的提示词做安全前导空格防护并自动规避带档位后缀的 `--model` 与 `--effort` 参数冲突）；由 `src/feishu-bridge.mjs` 托管 Windows 任务计划程序 `schtasks` 与 macOS `LaunchAgent`，并配合 `src/lib/daemon-controller.mjs` 协调状态恢复与消息路由；全库消除对 POSIX `process.env.HOME` 的硬编码，修复工作区时区格式化与离线错过的定时任务补跑。

### 自我认知与复盘纠错闭环（Self-Understanding & Review Loop）
- **反幻觉画像系统（`src/persona-store.mjs`）**：废除静态模板种子强行写入模型 Prompt 的做法（历史未修改种子降级为 `suggested` 建议态）；所有 AI 新增特质须经 `verifyEvidence` 原文引文逐字核对，支持「我改过」修订快照、30 天回收站、`privateOnly`（仅个人日常伙伴可见）开关、以及跨记录出现 `>= 3` 次的「重复卡点模式（Patterns）」扫描和月度画像快照演进。
- **决策 / 预测 / 承诺账本与 Brier 校准（`src/decision-store.mjs`）**：
  - 支持对话流中识别并确认 `<geminibot-decision>` 卡片，及在「今日」手动记入待复盘决策、概率预测与个人承诺。
  - 到期与承诺前夕通过主服务租约锁（`.decision-reminder.lock`）自动提醒复盘；复盘界面直观对比 **总 Brier 分数**、**概率预测专项 Brier 分数**、**5 档置信度校准 SVG 曲线**、**个人承诺兑现率**与最近几个月的「**言行对照**」。
  - 为反思角色增加非医疗/非临床诊断与危机求助安抚安全护栏。
- **本地 SQLite FTS5 `trigram` 长期记忆检索（`src/lib/index-db.mjs`）**：支持 1~2 字中文及 3+ 字子串高速毫秒级检索，支撑「今日 · 历史上的今天（N 个月前 / 年前）」、「阅历」年度概览 / 跨月对比 / 严格未读汇总以及超长历史消息分页。

### 额度透明、新手引导与响应式体验（Quota, Onboarding & UX）
- **按需求减法重构新手体验（`src/ui/onboarding.js` & `src/lib/role-packs.mjs`）**：新安装精选保留 2 个核心角色（「日记师」与「反思师」），移除硬编码作者笔名与科技评测简报偏好；提供 4 步可跳过新手引导、Obsidian/Markdown 只读导入、以及 5 套按需一键幂等装配的扩展角色包。
- **额度透明与预算熔断（`src/lib/quota-core.mjs`）**：在「DIY → 额度与模型」按角色 × 任务类型 × 模型池 × 近 14 天趋势展示透明调用统计；不依赖不可信百分比估算，提供本地精确台账计数与可选每日总调用/后台调用预算上限。
- **前端工程化重构与窄侧栏适配（`src/ui/*`）**：将单体脚本拆分为模块化前端架构；采用 `@container` 容器查询完美适配 Antigravity `360px` 窄侧栏到桌面大屏；升级协同画布为逐行 LCS Diff 与 `oldText` 锚点复核；支持长列表增量 `sinceId` 轮询、`Ctrl+K`/`Cmd+K` 指令面板、三态一致反馈与完整键盘/IME 无障碍体验。

### 工程基线与文档体系（Engineering & Docs）
- **工程基线与全端 CI**：统一版本号单一数据源（`src/lib/version.mjs`），建立跨平台换行/版本/安全 Lint、23 工具 Schema 契约检查、`npm test` 离线隔离测试框架以及 Windows/macOS（Node 22/24）双端 GitHub Actions CI。
- **全套文档与实机截图**：重写 `README.md` 并交付 `docs/ARCHITECTURE.md`、`docs/PRIVACY.md`、`docs/UPGRADE-v6.md` 与 `docs/screenshots/01~05` v6.0.0 新版预览图。
