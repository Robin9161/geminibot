# 更新日志 (Changelog)

所有重要变更均在此文件中按版本号记录。v6.0.0 代表从原型阶段（v5.1.0）全面升级为面向日常思考与自我复盘闭环的正式发布版。

---

## [6.7.0] - 2026-12-17

### 一句话 AI 丰满捏人 2.0、角色试镜预览卡、定制破冰开场白与增量精修
- **高密度行为编译与安全上下文注入（`src/lib/ai-playability.mjs`）**：
  - 升级 `synthesizePersonaFromWish` 支持 `mode: "create" | "refine"` 双模式，仅引用公开 `userProfile`（绝不触碰私密日记），单次调用生成含「立场视角 + 3 条 IF-THEN 行为铁律 + 2 组真实口语 Few-Shot 示范 + 去 AI 腔边界」的紧凑 `systemPrompt`，同步产出 `welcomeMessage`、`personaHighlights` 与 `suggestedRoutine`。
  - 新增 `extractRoutineIntent` 与双层防打扰护栏：仅当愿望/微调指令显式包含时间、频率或主动追问要求时才允许默认勾选开启定时任务；学习/陪伴类角色仅展示默认关闭的一键建议；纯按需工具角色返回 `null`。
  - 强化 JSON 严格校验（`isValidPersonaObj`）与诚实降级回报（`fallback`、`fallbackReason`、`modelUsed`、`durationMs`），防止超时残缺片段误判为成功，并优化离线规则兜底的角色命名、外教/日记声纹与开场白。
- **非开发者试镜预览卡、破冰芯片与老角色增量润色（`src/modals.js`、`src/styles.css`）**：
  - 新建角色弹窗新增 4 枚破冰灵感芯片；生成后自动展示「角色试镜预览卡」，包含诚实降级告警与一键重试、3 条白话性格亮点、可编辑开场白预览框、一键开启定时建议条、4 枚定向微调按钮与自定义增量润色框。
  - 编辑已有角色弹窗开放同一套增量润色卡片，保留现有角色身份、指定模型、沙箱目录与自定义头像，无需推倒重来。
  - 生成/润色请求透传 `timeoutMs: 85_000` 防误超时；保存自定义定时指令时正确写入 `routine.kind = "custom"`。
- **定制开场白落地与零工具膨胀契约（`src/server-src.mjs`、`src/lib/tool-schema.mjs`、`src/lib/tools-manifest.mjs`）**：
  - 在现有 `app_manage_bot` 上平滑扩展 `mode`、`instruction`、`currentDraft` 与 `welcomeMessage`，全量 MCP 工具数稳守 **24** 个。
  - `app_manage_bot(action: "create")` 直接将 `welcomeMessage` 写入角色首条欢迎消息与会话预览，告别机械模板开场白。
- **测试补全（`test/phase18-persona-synthesis-v67.test.mjs`）**：
  - 覆盖定时意图识别、公开画像注入、防打扰双重护栏、增量精修保留既有权限/模型、残缺 JSON 诚实降级回归保护、真实 MCP 端到端链路与 JSDOM 交互验证。

---

## [6.6.3] - 2026-12-13

### 宽屏全幅工作台、AI 复盘驾驶舱排版升级与模型选择持久化
- **全站宽屏布局释放（`src/styles.css`）**：
  - `.gb-stage-inner` 最大宽度从 `1080px` 放宽至 `1680px`，`.gb-stage-scroll` 采用自适应留白 `clamp(18px, 2.6vw, 38px)`；聊天区 `.gb-messages-inner`、`.gb-input-inner`、`.gb-pipe-track` 从 `780px` 放宽至 `1060px`；月历双栏优化为 `1.55fr / minmax(350px, 1fr)`。
- **AI 协作复盘驾驶舱与沉浸排版（`src/view-calendar.js`、`src/styles.css`）**：
  - 宽屏（`@container gb-stage (min-width: 1120px)`）下上半区升级为左右双栏（左 2×2 高光 KPI + 设备快照，右演化趋势卡），趋势柱状图改为 `auto-fit` 均衡铺满，不再缩在左侧。
  - 下半区左侧「近期协作日期」加宽至 `270–340px` 并支持粘性停靠与选中左强调条；右侧复盘正文升级字号（14px）、行高（1.82）、标题装饰与 `96ch` 舒适阅读行宽，底部可执行承诺改用多列网格。
- **复盘模型选择持久化修复（`src/view-calendar.js`）**：
  - `#aiw-model-sel` 绑定 `change` 事件写入 `state.aiWorkSelectedModel` 并静默保存至 `studio.aiWorkReview.modelId`，避免点击生成重绘时下拉框回弹为默认模型。

---

## [6.6.2] - 2026-12-13

### AI 复盘异步防超时、双端共享库实时/手动同步与冲突免疫
- **AI 协作复盘异步后台生成与超时透传（`src/server-src.mjs`、`src/lib/tool-schema.mjs`、`src/lib/tools-manifest.mjs`、`src/ui/api.js`、`src/view-calendar.js`、`src/view-today.js`）**：
  - `ai_work_generate` 支持 `async: true` 后台执行与同日并发防重，新增 `ai_work_generate_status` 查询实时阶段与结果；前端封装 `runAsyncAiWorkGenerate` 轮询进度，彻底消除 MCP 客户端/宿主机 60 秒 `Request timed out`。
  - `callTool` 支持 `timeoutMs` 透传，为 `sync_now`、`digest_generate`、`narrative`、`catchup_digest` 等长耗时请求放宽超时。
- **双设备共用共享库：上线自动同步 + 全局一键手动同步（`src/lib/cluster-runtime.mjs`、`src/server-src.mjs`、`src/ui/sidebar.js`、`src/client.js`、`src/view-calendar.js`）**：
  - `clusterRuntime.start()` 首次心跳就绪后立即执行一次上线全量双向同步（并在同步前自动增量补采本机近 7 天快照），不再干等 60 秒。
  - 侧边栏底部在线状态旁新增一键「同步」按钮，支持任意页面手动触发整库双向无损同步并自动刷新当前激活视图与 FTS5 索引。
  - 复盘页「双端同步」（`ai_work_sync_snapshot`）在采集本机快照后立即联动 `clusterRuntime.syncNow()` 拉取另一台设备的最新快照与复盘。
- **冲突副本全面屏蔽、快照防缩水与 SMB 锁加固（`src/lib/sync-merge.mjs`、`src/lib/sync-engine.mjs`、`src/nas-sync.mjs`、`src/ai-work-review-store.mjs`、`src/lib/storage.mjs`）**：
  - `isConflictRelPath` 与 `shouldSkipSyncPath` 同时识别并跳过 `.conflict-*` 与 Syncthing `.sync-conflict-*` 副本；`listAiWorkReviews` 严格匹配 `YYYY-MM-DD.md` 并按日期去重，杜绝趋势图重复日期。
  - 本机 AI 快照导出改为与已有磁盘快照按 `tool::sessionId` 并集合并，避免重扫导致历史会话缩水丢失。
  - `withFileLock` 释放锁遇 Windows SMB 盘 `EBUSY/EPERM/EACCES` 自动退避重试。

---

## [6.6.1] - 2026-12-10

### 全链路交互反馈升级、实时状态透视与 Windows 原生适配
- **P0 · 全局可感知交互反馈系统（`src/ui/common.js`、`src/ui/api.js`、`src/ui/shell.js`、`src/ui/sidebar.js`、`src/styles.css`）**：
  - 统一按钮异步封装 `withButtonBusy`：点击即禁用防连点、挂载旋转 `.gb-spinner` 与进行中文案，支持可选持久 `loadingToast`（请求结束时自动收起且绝不覆盖结果提示）与 DOM 重绘后安全复原。
  - 顶部全局不定长进度条 `#gb-top-progress`（140ms 防闪烁延迟）与 `callTool()` 活动追踪联动，慢请求自动在顶部与侧边栏同步提示当前动作。
  - Toast 升级：迁移至顶部居中避免遮挡右下角按钮，内置 `info / success / warning / error / loading` 语义边框色、`role="alert"` 无障碍播报与持久加载态句柄。
  - 侧边栏左下角新增实时运行状态条 `#gb-sb-status`（展示当前活动、生成中任务数与健康状态，点击直达系统体检），并修正集群徽章精准区分 `👑 主控` / `🛡️ 备援` / `⚙️ 工作机` / `⏳ 待接管`。
  - 聊天与二次刷新零盲区：发消息瞬间显示 `[data-sending-bubble]` 连接占位气泡，流式气泡新增 1 秒跳动计时器与模型徽章；日历/AI 复盘/画像/协同画布/系统体检与段位卡弹窗全面补齐二次加载 `.gb-inline-loading-bar` 与按钮禁用态。
- **P1 · 消除静默点击、表单未保存提示与显式触发入口（`src/view-today.js`、`src/view-calendar.js`、`src/view-atlas.js`、`src/view-diy.js`、`src/drawer.js`、`src/view-canvas.js`、`src/modals.js`、`src/ui/composer.js`、`src/ui/chat.js`）**：
  - 全量 70+ 处异步按钮补齐 `withButtonBusy` 或明确 Toast 反馈（皮肤/强调色即时乐观切换与失败回滚、休假模式提示、AI 复盘趋势立即高亮、画像采纳/忽略/刷新校准提示、看板阶段切换提示、语音听写红色脉冲录制态）。
  - DIY 设置 7 个分区新增 `diyDirty`「有未保存更改」提示胶囊，编辑即亮起、保存后自动消除。
  - 抽屉检索、新建看板卡片与新增职能记忆补齐显式「搜索 / + 添加」按钮及检索加载卡片，不再强依赖键盘回车。
- **P2 · Windows 原生 NAS 探测、跨平台行尾规范与飞书角色持久化修复（`src/nas-sync.mjs`、`src/view-diy.js`、`src/lib/cluster-runtime.mjs`、`src/lib/store-manager.mjs`、`.gitattributes`）**：
  - `getNasEnvironmentInfo()` 在 Windows 自动检测绿联云客户端安装目录，并通过 `net use` 解析已连接的 SMB 映射盘符（兼容中英文系统并跳过已断开盘符），快捷填充路径自动使用反斜杠（如 `Z:\GeminiBot`）。
  - 修复 `set_feishu_role` / `takeover_feishu_host` 切换本机飞书角色后未同步更新内存 `store.studio.feishu.localRole`，以及 `persistStore()` 使用旧内存快照覆盖磁盘 `local-device.json` 导致 `standby` 被重置回 `primary` 的缺陷。
  - `.gitattributes` 补齐 `*.css` 与 `*.yml` 强制 LF 规则，确保 Win ↔ Mac 双端协同开发零换行符噪音。

---

## [6.6.0] - 2026-12-10

### 自动更新提醒、通俗功能汇报与一键安全热更新（Auto-Update & What's New）
- **零外部依赖更新引擎（`src/lib/update-manager.mjs` & `src/lib/release-notes.mjs`）**：
  - 后台静默检查 GitHub Releases 最新版本（6 小时本地缓存 + ETag 304 节流 + 弱网短超时零阻塞），支持配置自定义 HTTPS 备用镜像清单 URL 适配公司内网或弱网环境。
  - 强制安全校验：仅信任官方 GitHub 域名或用户显式配置的 HTTPS 镜像源、整包与 5 个白名单核心文件（`bin/app.html`、`bin/server.mjs`、`bin/feishu-daemon.mjs`、`plugin.json`、`assets/logo.svg`）双重 `SHA-256` 校验、阻止降级覆盖与低版本 Node 安装、绝不触碰用户 `mcp_config.json` 与工作区数据，写盘异常自动回滚原文件。
- **更新前功能汇报 + 升级后首开「新功能播报（What's New）」**：
  - 侧边栏左下角常驻版本条，发现新版时亮起克制的「有新版」轻提示；安装完等待重载时展示「待重载」提示。
  - 点击弹出「版本更新与功能汇报」弹窗：展示大白话更新亮点、完整日志、一键下载热更新按钮，以及网络受限时的兜底方案（一键复制给 Antigravity 的升级指令 / Mac 与 Windows 命令）。
  - 升级重载后首次打开工作台自动弹出一次离线「新功能播报」卡片（不与新手引导冲突），并在 `DIY → 版本与更新` 提供统一管理页与历史版本档案。
- **全自动发布打包流水线（`scripts/package-release.mjs` & `.github/workflows/release.yml`）**：
  - 推送 `v*` 标签即可自动跑完校验、测试、构建，产出免编译 `.bundle.json.gz` 压缩包、`release-manifest.json` 与 `SHA256SUMS.txt` 并发布 GitHub Release。

---

## [6.5.1] - 2026-12-10

### 阅历直通多端 AI 协作轨迹 + 跨集群安全合并加固
- **「阅历 → 按天翻看」接入双端 AI 协作轨迹**：月历格子点亮每日 Mac/Win 双端 AI 协作场次，右侧展示当日多端轨迹卡并支持一键跳转 AI 协作复盘。
- **「阅历 → AI 协作复盘」合并待复盘日期**：左侧自动列出全部已同步多端快照日期（区分「已复盘」与「待复盘」），启动及同步日志时自动单遍补扫近 7 天快照。
- **跨集群无损合并防覆盖加固**：`forceJoinCluster` 切换集群时自动重置旧集群 `manifest.files` 与 `baseJsonCache`，防止远端旧画像覆盖本地较新画像；同步修复 `store-manager.mjs` 外部 `clusterId` 更新拾取。

---

## [6.5.0] - 2026-12-09

### 全景数据个人画像（Self-Atlas）升级与安装升级保护
- 全景可视化个人画像：六维协作雷达图、四组行为倾向滑块、24 小时脑力节律图、高频思考词与表达 DNA，并自动过滤系统 XML 通知标签干扰。
- `scripts/install.mjs` 升级安装时自动保留现有 `mcp_config.json`。

---

## [6.3.1] - 2026-12-09

### 千倍级性能提速与大厂级零等待交互精修（Performance & Interaction Polish）
- **后端与多工具日志采集百倍/千倍提速**：
  - `src/lib/time.mjs`：为 `isValidTimezone` 与宿主系统时区探测引入内存缓存，消除海量日志逐行解析时重复实例化 `Intl.DateTimeFormat` 的核心热点。
  - `src/lib/ai-work-collectors.mjs` & `src/ai-work-review-store.mjs`：实现分钟级时间分桶缓存、JSONL 行级快速预筛（跳过超大无关 `TOOL_RESPONSE` / `function_call_output` 行）、按 `(mtimeMs, size, timezone)` 精确自动失效的文件级多日期分桶缓存，以及单遍批量采集接口 `collectLocalDeviceAiWorkRange` / `loadDaySnapshotsRange`（60 真实会话压测下 `ai_work_tier_card` 热调用从 **9,738.6 ms 降至 7.75 ms，提速 1,256 倍**）。
  - `src/drawer-store.mjs` & `src/decision-store.mjs` & `src/nas-sync.mjs`：为 Markdown 资料索引、决策台账与 NAS 环境探测补齐按 `(mtimeMs, size)` 校验缓存，`app_drawer(index)` 降至 **3.75 ms**，`app_bootstrap` 热响应提速 **2.3 倍**。
- **前端会话 `0 ms` 秒切缓存与零等待乐观 UI**：
  - `src/client.js` & `src/ui/state.js`：新增 32 会话 LRU 内存快照缓存、启动后空闲预热与单调递增 `selectThreadSeq` 防竞态令牌，会话切换 `0 ms` 即刻渲染（零加载闪屏），后台静默通过 `sinceId` 增量校准。
  - `src/ui/sidebar.js`：引入渲染 HTML 脏比对防抖，彻底消除流式 `600 ms` 轮询重建侧栏 DOM 导致的悬停丢失与点击吞事件问题；分组折叠、唤醒角色与主题皮肤切换升级为 `0 ms` 乐观响应（失败自动回滚）。
  - `src/ui/composer.js`：发送消息升级为 `0 ms` 乐观气泡即刻上屏与输入框瞬时清空（支持飞行期间无缝续敲下一句，发送失败自动无损回滚草稿、引用与附件）；修复连续语音听写 `resultIndex` 重复累加拼接 Bug。
- **大厂级视觉微交互、快捷键与窄栏布局修复**：
  - `src/styles.css`：修复超短用户气泡下 `.gb-hover-bar` 挤压成竖条重叠的布局缺陷，补齐 `max-content` 宽度约束与 `::after` 隐形悬停过渡桥；为 `.gb-modal-head` 补齐 `360px` 窄侧栏自动换行；打磨按钮 `:active` 微缩物理回弹、输入框聚焦柔光环及抽屉/浮层/Toast 弹簧入场动效（完整适配 `prefers-reduced-motion`）。
  - `src/modals.js` & `src/ui/shell.js`：修复 `Cmd/Ctrl+K` 命令面板中 `arena` 群聊模式标签，升级多词模糊检索并新增一键换肤、隐私遮罩、新建角色与 AI 复盘直达指令；新增 `Cmd/Ctrl+1~4` 主视图秒切、`Cmd/Ctrl+B` 侧栏收折与 `Cmd/Ctrl+/` 聚焦输入框快捷键。

---

## [6.3.0] - 2026-12-08

### 团队分享与高可玩性协作套件（Playability & Team Sharing Suite）
- **AI 协作段位与五维流派鉴定卡（`src/lib/ai-playability.mjs` & `src/ai-work-review-store.mjs`）**：
  - 首日零门槛破冰：自动回溯本机近 7 / 30 天多工具（Antigravity / Claude Code / Codex / Cursor / GeminiBot）协作快照，100% 本地脱敏（零代码路径或对话原文外泄）测算五维能力雷达（指令清晰度、首轮稳定度、工具杠杆率、抗错韧性、多模调度力）、综合段位（`SSS` ~ `B`）、8 大实战流派称号及旁观老友锐评。
  - 弹窗内置纯矢量 SVG 五维雷达与 2x HiDPI Canvas 海报渲染器，支持一键复制高清 PNG 海报直粘飞书群、下载 `.png` 海报以及复制脱敏战报文案。
- **单角色 `GBROLE1.` 灵魂卡互传 & 一句话 AI 抽卡捏人（`src/modals.js` & `src/server-src.mjs`）**：
  - `export_card` / `import_card`：支持将任意调教成熟的单角色导出为 `GBROLE1.<deflate+base64url>` 紧凑分享口令（自动剥离私人 `memories`、本机挂载目录并将权限收敛至安全笔记/联网级）；同事粘贴口令即可**增量非破坏领养**（重名自动区分，绝不覆盖现有角色）。
  - `generate_persona`：新建伙伴弹窗支持输入一句话愿望，由宿主模型自动合成角色名、动物形象、口头禅、凝练/犀利滑块、快捷胶囊与结构化 System Prompt（离线或预算受限时自动走规则合成兜底）。
- **多角色红蓝修罗场预设 & 双模型匿名盲盒 PK 擂台（`src/lib/arena-presets.mjs`、`src/runner.mjs` & `src/ui/chat.js`）**：
  - 新增第 3 种群聊协作秩序模式 `arena`（🔥 红蓝修罗场攻防：首轮亮剑 → 中场狙击反驳 → 压轴终审输出必改漏洞与行动清单），并内置 3 套一键组队开局工作坊（**🔥 红蓝军方案修罗场**、**⛓️ 碎碎念转汇报流水线**、**🎬 爆款选题脚本工坊**，幂等复用专职搭子并自动预填开场引导词）。
  - 消息级 **「🎲 盲盒PK」**（`blind_pk_start` / `blind_pk_vote` / `adopt_blind_pk`）：自动挑选异构模型池同档位挑战者，随机打乱左右位置以「🅰️ 神秘选手甲 vs 🅱️ 神秘选手乙」匿名同台盲测，投票后揭晓真身、支持一键采纳挑战版，并在「DIY → 额度与模型」沉淀个人双模型盲测口味胜率榜。

---

## [6.2.0] - 2026-12-08

### 每日 AI 协作复盘（Multi-Tool + Multi-Device Map-Reduce）
- **多工具本机日志采集与跨工具去重（`src/lib/ai-work-collectors.mjs`）**：
  - 统一采集本机 **Antigravity**（过滤无真人输入的纯子代理会话）、**GeminiBot**（跳过 `private: true` 私密对话）、**Codex CLI**（同时兼容 `response_item` 与 `event_msg` 并剥离 `# AGENTS` / `<environment_context>` 系统包裹及 5 秒重复去重）、**Claude Code**（过滤 `isMeta` / 纯 `tool_result`）以及 **Cursor**（通过只读 `node:sqlite` 安全读取 `state.vscdb`，缺失或锁冲突时优雅降级）。
  - 采集阶段自动脱敏 API Key / Bearer Token / JWT / 私钥 / 连接口令，并基于语义指纹检出跨不同 AI 工具发送的重复提问，防止重复计工并产出诊断证据。
- **Map-Reduce 跨设备聚合与高推理旁观者复盘（`src/ai-work-review-store.mjs`）**：
  - **Map 阶段**：后台桌面端（`server-src.mjs`）与飞书常驻守护进程（`feishu-daemon-src.mjs`）每 15 分钟检查本机协作变化，内容哈希未变零写盘，变化时写入设备独占快照 `state/ai-work-snapshots/<YYYY-MM-DD>--<deviceId>.json`（随绿联 NAS 双向同步无冲突，默认保留 90 天自动清理）。
  - **Reduce 阶段**：聚合当天全设备快照与 GeminiBot 对话，使用高推理模型（默认 `claude-opus-5-5-high`）生成口语化、加重底层拆解的四段式复盘（`一、干了什么 / 二、做的好的部分 / 三、存在的问题（存在的问题 · 证据 · 第一性原理拆解 · 正确思路） / 四、总结`），落盘为只读档案 `reviews/ai-work/<YYYY-MM-DD>.md`，自动写入 SQLite FTS5 全文索引并纳入 `digest-store` 多级摘要。
  - 支持 `detectStaleDeviceSnapshots` 新设备晚到同步漂移提醒与一键合并重生成，每晚默认 `22:30` 全集群幂等触发并向飞书推送精简复盘摘要卡片。
- **前端闭环与 CI 邮件降噪（UI & Workflow）**：
  - 「今日」新增复盘入口卡，「阅历」新增 **「AI 协作复盘」** 子视图（支持任意日期补生成、近 7/30 天演化趋势与高频卡点标签、一键「就这份复盘继续追问」带入反思师、以及一键「转为复盘承诺」进入 7 天承诺账本追踪），「DIY → 定时任务 / 隐私」支持全量启停、数据源勾选、触发时间与模型配置。
  - `.github/workflows/ci.yml` 收窄 `push` 触发范围至 `main` 与 `v*` 标签并启用 `concurrency` 防重复告警邮件。

---

## [6.1.1] - 2026-12-06

### 双向同步幂等与本地备份保护修复（Sync & Storage Fix）
- **排除本机轮转备份文件同步（`src/nas-sync.mjs`）**：在 `shouldSkipSyncPath` 与 `buildRsyncArgs` 中跳过 `*.bak.<N>`（如 `store.json.bak.1~3`）本机原子写崩溃轮转文件，防止本机同步与跨机双端同步将其反复上传或互相覆盖。
- **消除仅更新本机同步状态时的无效轮转（`src/lib/store-manager.mjs`）**：在 `persistStore()` 中若剥离本机独占字段后写入 `state/store.json` 的内容与磁盘完全一致，跳过 `rotateBackups` 与重写 `store.json`（保留合法损坏检测），保证真实双向同步在更新 `lastSyncAt` 后仍严格满足次轮零拉取/零推送幂等。

---

## [6.1.0] - 2026-12-06

### 多设备异构 NAS 双向无损同步（Multi-Device Sync & Cluster）
- **异构接入无损互通（`src/lib/webdav-client.mjs` & `src/lib/local-device-store.mjs`）**：同一集群支持室内 Windows 挂载盘（`MountDirBackend`，如 `Z:\GeminiBot`）与外出 Mac WebDAV（`WebDavBackend`）访问同一绿联 NAS 根目录；每台设备的连接地址、账号、挂载路径与飞书角色仅存于本机 `local-device.json` 与设备 `device.json`，双向同步自动剥离并严禁覆盖其它机器配置。
- **结构化合并与防冲突机制（`src/lib/sync-merge.mjs` & `src/lib/sync-engine.mjs`）**：
  - `store.json` 支持字段级三方合并（`bots`/`groups`/`sections` + 软删除墓碑）；`threads/*.jsonl` 按消息 `id` 并集时间归并并增量截断同步。
  - 双侧同时修改的 Markdown 与 Canvas 文本自动保留 `.conflict-<设备>-<时间戳>` 副本并弹出三按钮冲突处理（保留远端主本 / 用本地覆盖 / 两者保留归档）。
  - 新增 `cluster.json` 集群防串库拦截（支持用户确认 `force_join_cluster`）、大附件内容寻址去重（`sync/blobs/`）与按阈值惰性按需拉取（`materialize_attachment`）。
- **AES-256-GCM 加密配对迁移包（`src/secrets-store.mjs`）**：通过 `export_pairing_bundle` / `import_pairing_bundle` 生成 15 分钟有效 `GBPAIR1.` 一次性密文迁移包，新设备粘贴即可同步 NAS/飞书凭据与集群连接参数，明文密码永不落盘 NAS。

### 单飞书机器人 `@设备` 派单与主控无缝容灾（Single-Bot Feishu Dispatch）
- **90 秒唯一飞书主控租约与故障转移（`src/lib/cluster-lease.mjs` & `src/lib/cluster-runtime.mjs`）**：全集群维护 `25s` 设备心跳与 `90s` 唯一飞书 WebSocket 主控租约；主控离线超时 > 90s 时由有飞书密钥的备援/首选设备自动接管并推送主控切换通知（无密钥节点自动收敛为 `worker` 禁止夺权）；同机 `server` 与 `feishu-daemon` 通过 `canRunClusterTasksFn` 互斥并在失租时主动停桥。
- **`@设备名 任务` 定向派单与离线双按钮卡片（`src/lib/device-dispatch.mjs` & `src/feishu-bridge.mjs`）**：
  - 支持 `@device`、`@alias`（大小写不敏感）、`@device @bot` 与 `@bot @device` 组合及 `/设备` 面板指令。
  - 在线目标设备通过共享 NAS `sync/dispatch/inbox/` 认领执行，支持直发 REST（含 `uuid` 幂等去重）或无凭据节点写 `outbox/` 由主控代发，回复底栏统一标注 `📍 设备名 · 模型`；设备上下文同步注入 `runner.mjs` Prompt 与消息元数据（`deviceId`/`deviceName`）。
  - 目标设备离线时立即回复 **「📥 入队等上线执行 / ⚡ 改由当前主控代办」** 卡片，支持 `CAS` 防双击并在上线后自动升格执单或立即由在线主控以 `📍 主控（代办 设备名）` 落款代办。

### MCP 工具、并发锁、额度分桶与桌面 UI（Tools & UI）
- **新增第 24 个 MCP 工具 `app_devices`**（`list` / `rename` / `set_feishu_role` / `takeover_feishu_host` / `revoke` / `export_pairing_bundle` / `import_pairing_bundle`），同步扩展 `app_nas_backup`（`syncMode` / `list_conflicts` / `resolve_conflict` / `materialize_attachment` / `force_join_cluster`）与 `app_chat_send`（跨设备运行锁 `REMOTE_DEVICE_BUSY` 及 `forceOverride` 强行接管）。
- **额度按设备分桶与工作台界面升级**：`src/lib/quota-core.mjs` 新增 `dailyDeviceUsage` / `byDevice`；侧边栏新增集群在线/主控/冲突状态药丸按钮，DIY →「NAS 与多设备」支持双向配置、冲突解决、设备角色/吊销与配对包导入导出；新增 `test/phase10-*.test.mjs` 完整自动化测试套件。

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
