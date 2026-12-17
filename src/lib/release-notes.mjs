export const RELEASE_REPO_SLUG = "Robin9161/geminibot";
export const RELEASE_REPO_URL = `https://github.com/${RELEASE_REPO_SLUG}`;
export const RELEASE_API_LATEST_URL = `https://api.github.com/repos/${RELEASE_REPO_SLUG}/releases/latest`;
export const RELEASE_PAGE_URL = `${RELEASE_REPO_URL}/releases`;

/**
 * 解析语义化版本号（支持可选 v 前缀与预发布后缀）。
 */
export function parseSemver(raw) {
  const s = String(raw || "").trim().replace(/^v/i, "");
  const m = s.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!m) return null;
  return {
    raw: s,
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease: m[4] ? m[4].split(".") : [],
  };
}

/**
 * 对比两个 SemVer 版本：a > b 返回 1，a < b 返回 -1，相等或无法比较返回 0。
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (!aPre.length && !bPre.length) return 0;
  if (!aPre.length && bPre.length) return 1;
  if (aPre.length && !bPre.length) return -1;
  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const x = aPre[i];
    const y = bPre[i];
    if (x === y) continue;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) return Number(x) > Number(y) ? 1 : -1;
    if (xNum && !yNum) return -1;
    if (!xNum && yNum) return 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

export function isNewerVersion(remoteVersion, currentVersion) {
  return compareSemver(remoteVersion, currentVersion) > 0;
}

/**
 * 面向普通用户的内置版本功能汇报（按新到旧排列）。
 * 同时用于：
 * 1) 升级重载后首次打开的「新功能播报（What's New）」离线弹窗；
 * 2) scripts/package-release.mjs 生成 GitHub Release 正文与 release-manifest.json。
 */
export const RELEASE_NOTES_CATALOG = Object.freeze([
  {
    version: "6.7.0",
    date: "2026-12-17",
    title: "一句话 AI 丰满捏人 2.0：行为铁律、试镜预览卡、定制开场白与老角色增量润色",
    summary:
      "彻底告别「写一堆空洞形容词、聊两句像普通客服」的捏人体验！现在只需输入一句话（或点一枚破冰灵感），AI 会一次性编译出带真实声纹示范的立体人设、进聊天框第一句的本色开场白，并支持在试镜卡里一键微调或直接给老角色增量润色。",
    highlights: [
      "🎭 一句话生成「活人感」立体人设：用 IF-THEN 行为铁律 + 2 组真实口语对话示范 + 去 AI 腔禁语替代空洞形容词，第一天就立住性格",
      "💬 角色试镜预览卡 & 专属开场白：不懂 Prompt 也能先看 3 条核心性格亮点、直接预览和修改 TA 进聊天框的第一句打招呼，创建后立刻生效",
      "🪄 一键定向微调 & 老角色增量丰满：点「更立体丰满 / 更犀利敢怼 / 更温和陪伴 / 加每晚21点追问」或输入一句意见，保留原有身份和头像定向润色（编辑已有角色也开放！）",
      "⏰ 主动定时防打扰护栏：只有愿望里明确说了「每天晚上9点抽查」等时间意图才自动帮你填好定时任务；普通学习/陪伴角色仅提供默认关闭的一键建议，零打扰",
      "🛡️ 诚实降级与一键重试：网络波动或模型超时时绝不悄悄拿模板冒充大模型，清晰提示并支持一键原地重试",
    ],
    details: `## 本次更新亮点

- **单次高密度行为人设编译（\`src/lib/ai-playability.mjs\`）**：
  - 仅安全参考你的公开资料（严禁触碰私密日记），在单次低延迟调用内同时产出 4 段结构化 \`systemPrompt\`（立场视角、3 条 IF-THEN 行为铁律、2 组贴合领域的真实口语示范、与凝练/犀利滑块自洽的去八股禁语）、\`welcomeMessage\`、\`personaHighlights\` 与 \`suggestedRoutine\`。
  - 强制双层防打扰护栏：仅当用户愿望或微调指令显式提到定时/频率/主动催促时才允许默认勾选开启定时任务，其余学习陪伴类仅展示默认关闭的一键建议。
  - 严格 JSON 完整性校验与诚实降级：模型超时或返回残缺片段时绝不伪装成功，明确返回 \`fallback: true\` 与原因，并提供一键重试。
- **零门槛试镜预览与增量精修交互（\`src/modals.js\`、\`src/styles.css\`）**：
  - 新建伙伴弹窗新增 4 枚破冰灵感芯片（英语口语严师 / 毒舌方案挑刺官 / 深夜情绪日记师 / 领域学习导师）；生成后立即展开「角色试镜预览卡」，展示 3 条大白话性格亮点、可编辑开场白预览、可选定时追问条以及 4 枚定向微调按钮 + 自定义微调输入框。
  - 编辑已有伙伴弹窗同样开放「AI 增量丰满 / 润色」入口，保留老角色既有身份、模型、沙箱权限与自传头像，零推倒重来成本。
- **定制开场白直通聊天首条消息（\`src/server-src.mjs\`）**：
  - 领养创建角色时自动将 \`welcomeMessage\` 作为聊天室第一条本色破冰消息落地，替代旧版机械模板句；MCP 工具数继续稳守 24 个零膨胀。`,
  },
  {
    version: "6.6.3",
    date: "2026-12-13",
    title: "宽屏全幅工作台升级、AI 复盘驾驶舱排版与模型选择持久化",
    summary:
      "全面释放宽屏显示器左右空间！主工作台与聊天区大幅拓宽，AI 协作复盘升级为「上半区双栏驾驶舱 + 下半区粘性目录与沉浸正文」，并修复切换复盘模型后重绘跳回默认模型的问题。",
    highlights: [
      "🖥️ 全站宽屏舒展布局：主舞台最大宽度由 1080px 升级至 1680px，聊天与输入框拓宽至 1060px，彻底消除宽屏下两侧大片黑边",
      "📊 AI 复盘上半区双栏驾驶舱：宽屏下左置 2×2 顶部高光 KPI 卡与设备快照、右置自适应列宽趋势柱状图，一屏尽览不拥挤",
      "📖 沉浸式复盘阅读与粘性日期栏：左侧日期列表支持粘性停靠与柔和强调条，右侧正文优化字号、行高、标题视觉层次与双列可执行承诺网格",
      "🎯 复盘模型选择实时记住：切换 Neon/Opus 等模型后立即保持选中并持久化配置，重绘进度条时不再跳回默认模型",
    ],
    details: `## 本次更新亮点

- **宽屏空间充分利用**：将 \`.gb-stage-inner\` 放宽至 \`1680px\`、\`.gb-messages-inner / .gb-input-inner / .gb-pipe-track\` 放宽至 \`1060px\`，月历双栏与全站卡片自适应舒展，同时保留小窗响应式容器断点。
- **AI 协作复盘驾驶舱与排版精雕**：宽屏（\`>=1120px\`）下上半区指标与演化趋势自动左右并排，趋势柱状图改为 \`auto-fit\` 均衡铺展；下半区左侧日期列表支持粘性停靠与独立滚动，右侧正文提升字号/行高/标题层级，改进承诺改为多列网格。
- **修复模型下拉框重绘回弹**：为 \`#aiw-model-sel\` 绑定 \`change\` 事件并同步持久化至 \`studio.aiWorkReview.modelId\`，切换模型与生成期间重绘均不再跳回默认 Opus。`,
  },
  {
    version: "6.6.2",
    date: "2026-12-13",
    title: "AI 复盘异步防超时、双端上线即同步与一键手动同步",
    summary:
      "彻底根治高推理模型生成复盘时的 60 秒 Request timed out 报错，并打通多设备共享库体验：设备上线自动补齐双向同步，侧边栏常驻一键「同步」按钮，同时全面屏蔽 Syncthing 冲突副本与历史快照缩水问题。",
    highlights: [
      "🚀 AI 协作复盘全面异步化：后台执行 + 实时阶段轮询（同步双端 → 生成复盘 → 推送共享库），再长的深度复盘也不会触发 60 秒超时",
      "🔄 双端共用一套库 + 全局一键手动同步：上线启动立刻双向补齐；侧边栏左下角新增「同步」快捷按钮，任意页面随时一键双向同步并刷新当前视图",
      "🧠 复盘页「双端同步」一步到位：先补采本机近 7 天 AI 日志再立即双向拉推共享库，直接汇总两台设备最新数据",
      "🛡️ 彻底免疫冲突副本与快照缩水：自动屏蔽 `.sync-conflict-` 冲突文件杜绝趋势图重复日期；历史本机快照改用并集合并保护，不再因日志轮转丢失会话",
      "🔒 SMB 映射盘文件锁退避重试：修复 Windows 挂载盘释放锁偶发 `EBUSY` 噪音，双端协作更稳",
    ],
    details: `## 本次更新亮点

- **AI 协作复盘异步任务化（告别 60s 超时）**：\`app_insights\` 的 \`ai_work_generate\` 支持 \`async: true\` 立即返回 \`jobId\`，前端通过新增的 \`ai_work_generate_status\` 轮询实时阶段，同日防重并发；同时为 \`callTool\` 增加 \`timeoutMs\` 透传，全面保护长耗时摘要、小结与同步操作。
- **双设备上线即同步 & 侧边栏全局一键手动同步**：\`clusterRuntime.start()\` 首次心跳完成后立即触发上线全量双向同步（不再干等 60 秒），同步前自动补采本机近 7 天快照；侧边栏底部新增「同步」快捷按钮，点击即可在任意页面手动触发全库双向无损合并并自动刷新当前页面。
- **复盘页升级为「双端同步」**：\`ai_work_sync_snapshot\` 导出本机快照后立即执行共享库双向同步，确保立刻看到另一台设备的最新快照与复盘。
- **全面屏蔽外部同步冲突副本 & 历史快照防缩水**：\`isConflictRelPath\`、\`shouldSkipSyncPath\` 与复盘/快照扫描全面排除 \`.sync-conflict-*\` 并按日期去重，解决趋势图重复柱子；本机快照导出与已有磁盘快照按会话并集合并，防止重扫导致数据缩水；SMB 锁释放新增 \`EBUSY\` 退避重试。`,
  },
  {
    version: "6.6.1",
    date: "2026-12-10",
    title: "全链路点击反馈、实时运行状态条与 Windows 深度适配",
    summary:
      "彻底告别「点下去不知道插件在干嘛」的焦虑！所有异步按钮现在都有清晰的旋转加载与防连点反馈，左下角常驻实时运行状态条，并补齐 Windows 绿联云客户端与映射盘自动识别。",
    highlights: [
      "⏳ 全量按钮忙碌态 + 顶部全局进度条：点击任意保存、同步、测试、采纳按钮立即进入旋转态并防重复提交，耗时请求自动亮起顶部轻进度条",
      "📡 侧边栏实时运行状态条：一眼看清当前是在处理请求、生成对话还是待机就绪，精准区分「👑 主控 / 🛡️ 备援 / ⚙️ 工作机」角色",
      "💬 聊天与二次刷新零盲区：发消息立即出现「连接中」占位气泡，流式回复新增实时已等待计时与模型徽章；阅历、画像、段位卡与画布二次刷新不再闪烁无反馈",
      "✨ 补齐显式操作与未保存提示：表单修改后亮起「有未保存更改」提示，抽屉搜索/新建补齐显式按钮，语音听写新增红色脉冲录制态，Toast 升级至顶部居中不遮挡按钮",
      "🪟 Windows 原生环境适配：自动探测 Windows 绿联云桌面端与 SMB 映射盘（如 Z:\\）并使用反斜杠路径格式",
    ],
    details: `## 本次更新亮点

- **全链路即时点击反馈（P0）**：封装统一的 \`withButtonBusy\` 忙碌态与顶部全局细进度条，覆盖聊天、今日、阅历/AI 复盘、画像、DIY、抽屉、画布与弹窗全部异步动作；耗时操作同步显示可自动收起的加载中提示，杜绝静默无响应或误连点。
- **侧边栏实时运行状态条 & 精准角色徽章**：左下角实时呈现当前请求/进行中任务数/体检健康度，并将备援设备与工作机从「待接管」中清晰区分出来。
- **聊天、二次刷新与表单细节打磨（P1）**：发消息即刻展示提交占位气泡，流式气泡增加实时秒表与当前模型标签；阅历/AI 复盘/画像/画布/段位卡二次加载展示顶部轻进度条；DIY 设置页修改字段自动浮现「有未保存更改」提示，皮肤/强调色即时生效且失败回滚；抽屉补齐显式「搜索 / + 添加」按钮。
- **Windows 原生适配与多机角色持久化修复（P2）**：\`getNasEnvironmentInfo()\` 支持自动识别 Windows 绿联云客户端与 \`net use\` SMB 映射盘，快捷填入路径自动使用 Windows 反斜杠格式；修复切换「备援 / 工作机」角色后在后续自动保存或同步时被旧内存快照覆盖回「主控」的隐患。`,
  },
  {
    version: "6.6.0",
    date: "2026-12-10",
    title: "自动更新提醒、功能汇报与一键热更新上线",
    summary:
      "不用再记着手动敲命令行升级啦！现在插件会自动发现新版，用大白话告诉你多了哪些实用功能，点一下按钮就能完成安全升级。",
    highlights: [
      "🔔 自动检测新版：左下角版本号旁亮起轻提示徽章，绝不强行弹窗打断聊天",
      "📋 清晰的功能汇报：更新前能看本版亮点，升完首次打开还会弹出一次「新功能播报」",
      "⚡ 一键下载热更新：免装 Git、免编译，强制校验 SHA-256 哈希并自动保留配置与数据，异常自动回滚",
      "🛡️ 网络受限自动兜底：支持配置备用镜像源，连不上 GitHub 时可一键复制升级指令或让 Antigravity 代升",
    ],
    details: `## 本次更新亮点

- **左下角新版提醒**：后台静默检查更新（默认每 6 小时一次，断网/弱网零阻塞），发现新版时在左下角亮起克制的提示标签，点击即可查看详细更新汇报。
- **一键安全热更新**：点击「立即更新」后直接下载官方预构建安装包，自动核对整包及每个文件的 SHA-256 指纹，严格只替换插件核心文件，绝不覆盖你的 \`mcp_config.json\` 和个人记录，最后开关重载插件即可生效。
- **升级后首开「新功能播报」**：每次升级完重新打开工作台，都会自动用通俗易懂的卡片播报这一版的新玩法（离线也能看），不再错过好功能。
- **DIY → 版本与更新管理页**：新增专属更新设置面板，支持手动检查、切换自动检查、配置公司内网/备用镜像源，以及随时翻看历史更新日志。`,
  },
  {
    version: "6.5.1",
    date: "2026-12-10",
    title: "阅历直通多端 AI 协作轨迹 + 跨集群安全合并加固",
    summary:
      "在 Mac 和 Windows 双端同步后，阅历月历格子和复盘列表现在可以直接看到两台电脑每天的 AI 协作足迹。",
    highlights: [
      "📅 「阅历 → 按天翻看」月历直接点亮每日双端 AI 协作场次，哪怕没写日记也不再空白",
      "🗂️ 「AI 协作复盘」左侧自动汇总所有已同步待复盘日期，一键直达生成复盘",
      "🔄 启动和同步日志时自动补扫近 7 天本机记录，不漏同步过去几天的对话",
      "🔒 加固跨集群合并保护，防止切换同步目录时远端旧画像覆盖本地较新画像",
    ],
    details: `## 本次更新亮点

- **月历直接看双端 AI 轨迹**：选中任一天，右侧直接展示「当日多端 AI 协作轨迹」卡（会话数、工具调用数、各设备分布）并可一键跳转生成当日复盘。
- **待复盘日期一目了然**：左侧历史列表自动合并「已复盘」与「待复盘」日期，再也不用手动猜日期切换选择器。
- **跨集群合并无损保护**：切换 NAS 集群时强制清空旧基线缓存走三方无损合并，确保最新人物画像和对话记录零丢失。`,
  },
  {
    version: "6.5.0",
    date: "2026-12-09",
    title: "全景数据个人画像（Self-Atlas）升级",
    summary:
      "个人画像全面可视化，结合你的日记、决策与多端 AI 协作习惯，用雷达图、倾向滑块与活跃节律直观看懂自己。",
    highlights: [
      "🧭 新增六维协作雷达图、四组行为倾向滑块与 24 小时脑力节律图",
      "📝 自动剥离系统标签干扰，精准提炼你的高频思考词与表达 DNA",
      "🛡️ 安装脚本升级保护：重复安装/更新插件时自动保留原有 mcp_config.json",
    ],
    details: `## 本次更新亮点

- **直观数据图表**：将原本分散的文字画像升级为可交互的全景个人数据视图，涵盖协作雷达、行为倾向、时段节律与高频关注主题。
- **安装更省心**：覆盖更新插件时自动保留你的自定义工作区配置与 Node 路径。`,
  },
]);

export function getReleaseNotesForVersion(version) {
  const target = String(version || "").trim().replace(/^v/i, "");
  return RELEASE_NOTES_CATALOG.find((item) => item.version === target) || null;
}

export function getRecentReleaseNotes(limit = 5) {
  return RELEASE_NOTES_CATALOG.slice(0, Math.max(1, Number(limit) || 5));
}

/**
 * 从普通 Markdown 发布说明中抽取最多 5 条简洁亮点（用于兜底解析手动创建的 GitHub Release）。
 */
export function extractHighlightsFromMarkdown(markdown, maxItems = 5) {
  const lines = String(markdown || "").split(/\r?\n/);
  const out = [];
  for (const raw of lines) {
    const line = raw.trim();
    const m = line.match(/^(?:[-*+]|\d+[.)])\s+(.+)$/);
    if (!m) continue;
    const cleaned = m[1]
      .replace(/\*\*(.+?)\*\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .trim();
    if (cleaned.length >= 4 && !out.includes(cleaned)) {
      out.push(cleaned.slice(0, 120));
      if (out.length >= maxItems) break;
    }
  }
  return out;
}

/**
 * 生成面向普通用户与开发者的降级手动升级指南（网络受限或无预构建包时兜底）。
 */
export function buildManualUpgradeGuide({ version = "", releaseUrl = RELEASE_PAGE_URL } = {}) {
  const verLabel = version ? `v${String(version).replace(/^v/i, "")}` : "最新版";
  return {
    releaseUrl: releaseUrl || RELEASE_PAGE_URL,
    agyPrompt: `请帮我把本地 GeminiBot 插件安全升级到 GitHub（${RELEASE_REPO_SLUG}）的 ${verLabel}：保留我现有的 mcp_config.json 和工作区数据不要覆盖，安装完成后告诉我重载插件。`,
    macCommand: `git clone --depth 1 ${RELEASE_REPO_URL}.git /tmp/geminibot-up && cd /tmp/geminibot-up && npm ci && npm run install:plugin`,
    winCommand: `git clone --depth 1 ${RELEASE_REPO_URL}.git "$env:TEMP\\geminibot-up"; cd "$env:TEMP\\geminibot-up"; npm ci; npm run install:plugin`,
  };
}
