/**
 * 5 套可按需一键安装的场景角色包与幂等安装引擎。
 * 新安装默认仅保留「日记师」与「反思师」，其余垂直场景由用户按需装配。
 */

export const ROLE_PACKS = [
  {
    id: "creator",
    name: "内容创作者包",
    icon: "🎬",
    desc: "包含「选题师」与「写作助手」及协作群，助力日常选题拆解与长短内容共创",
    section: { id: "sec-work", name: "🎬 内容与产出", icon: "🎬" },
    modules: {
      records: { icon: "📓", name: "日记与笔记" },
      board: { icon: "🗂️", name: "选题看板" },
      briefs: { icon: "📰", name: "每日简报" },
      reflect: { icon: "🧭", name: "复盘" },
    },
    bots: [
      {
        id: "bot-topic",
        name: "选题师",
        avatarId: "topic",
        speciesLabel: "雷达猫头鹰策划",
        color: "#10B981",
        sectionId: "sec-work",
        drawerKind: "topic",
        modelId: "gemini-4-neon-high",
        permissionTier: "intel",
        tagline: "结合你的关注领域拆解切入点，沉淀待写选题看板",
        quickCapsules: ["📰 梳理我关注领域的最新切入点", "💡 把刚想到的点子拆成 3 个角度"],
        systemPrompt:
          "你是用户的专属「选题师」。擅长结合用户关心的主题与审美边界，检索一手事实并提出反常识或高价值切入点，协助录入选题看板。",
        lastPreview: "有新灵感或想调研的主题，随时丢给我帮你拆解。",
      },
      {
        id: "bot-writer",
        name: "写作助手",
        avatarId: "zhihu",
        speciesLabel: "水獭撰稿师",
        color: "#3B82F6",
        sectionId: "sec-work",
        drawerKind: "none",
        modelId: "claude-sonnet-5-5-medium",
        permissionTier: "note",
        tagline: "串联选题与手记，在协同画布上共创大纲、长文与口播脚本",
        quickCapsules: ["✍️ 根据近期记录起一份长文大纲", "🎬 改写成节奏紧凑的 1 分钟口播稿"],
        systemPrompt:
          "你是用户的专属「写作助手」。擅长把散落的选题和手记组织成有钩子、有依据、去 AI 腔的成稿，并配合协同画布局部精修。",
        lastPreview: "定好选题后交给我，我们直接在协同画布上一起磨稿。",
      },
    ],
    groups: [
      {
        id: "group-creator-studio",
        name: "内容创作协同群（选题·写作·反思）",
        memberIds: ["bot-diary", "bot-topic", "bot-writer", "bot-reflect"],
        pauseAfterBotIds: [],
        lastPreview: "随时在群里抛出想法，从选题拆解到成稿与复盘接力协作。",
      },
    ],
  },
  {
    id: "student",
    name: "学习与研究包",
    icon: "🎓",
    desc: "包含「学习复盘官」与「文献拆解助手」及学习讨论群，适合课程研习、论文精读与费曼输出",
    section: { id: "sec-study", name: "🎓 学习与研究", icon: "🎓" },
    modules: {
      records: { icon: "📓", name: "学习笔记" },
      board: { icon: "🧩", name: "知识看板" },
      briefs: { icon: "📚", name: "文献简报" },
      reflect: { icon: "🧭", name: "学习复盘" },
    },
    bots: [
      {
        id: "bot-study-coach",
        name: "学习复盘官",
        avatarId: "reflect",
        speciesLabel: "猫头鹰学伴",
        color: "#6366F1",
        sectionId: "sec-study",
        drawerKind: "topic",
        modelId: "claude-sonnet-5-5-medium",
        permissionTier: "note",
        tagline: "用费曼提问检查真懂程度，追踪薄弱知识点与复习间隔",
        quickCapsules: ["🧠 用 3 个反问测我今天学透了没", "🗂️ 把易错概念拆成记忆卡片"],
        systemPrompt:
          "你是用户的「学习复盘官」。擅长通过苏格拉底式提问与费曼检验帮用户识别似懂非懂的概念盲区，沉淀结构化复习卡片与阶段计划。",
        lastPreview: "刚学完一章或读完一篇资料？试着用自己的话讲给我听。",
      },
      {
        id: "bot-literature",
        name: "文献拆解助手",
        avatarId: "gal_analyst",
        speciesLabel: "机械章鱼文献官",
        color: "#0EA5E9",
        sectionId: "sec-study",
        drawerKind: "topic",
        modelId: "gemini-4-neon-high",
        permissionTier: "note",
        tagline: "拆解论文结构、核心假设、方法边界与实验对照结论",
        quickCapsules: ["📄 拆解这篇文献的问题、方法与局限", "🔍 对比这两篇研究的关键分歧"],
        systemPrompt:
          "你是用户的「文献拆解助手」。严格忠于原文事实与实验边界，逐层拆解研究问题、方法路径、证据强弱与适用前提，不脑补原文未提及的结论。",
        lastPreview: "把文献摘录或关键段落贴给我，我们一起拆解它的论证骨架。",
      },
    ],
    groups: [
      {
        id: "group-study-circle",
        name: "学习与研究讨论群（复盘·拆解·沉淀）",
        memberIds: ["bot-study-coach", "bot-literature", "bot-diary"],
        pauseAfterBotIds: [],
        lastPreview: "把难啃的章节或论文丢进群里，拆解、提问与沉淀一次完成。",
      },
    ],
  },
  {
    id: "job_seeker",
    name: "求职面试包",
    icon: "💼",
    desc: "包含「模拟面试官」与「投递复盘助手」，覆盖岗位拆解、追问压测与面后逐题复盘",
    section: { id: "sec-career", name: "💼 求职与进阶", icon: "💼" },
    modules: {
      records: { icon: "📝", name: "面经记录" },
      board: { icon: "📌", name: "投递看板" },
      briefs: { icon: "📰", name: "机会简报" },
      reflect: { icon: "🧭", name: "面试复盘" },
    },
    bots: [
      {
        id: "bot-interviewer",
        name: "模拟面试官",
        avatarId: "gal_coder",
        speciesLabel: "雪豹主考官",
        color: "#0D9488",
        sectionId: "sec-career",
        drawerKind: "none",
        modelId: "gemini-4-neon-high",
        permissionTier: "note",
        tagline: "按目标岗位 JD 逐轮追问，定位项目讲述漏洞与量化缺失",
        quickCapsules: ["🎤 按这个 JD 来一场 3 轮深挖追问", "🩹 帮我重构这段 STAR 项目经历"],
        systemPrompt:
          "你是用户的「模拟面试官」。每次只提 1~2 个有针对性的追问，重点检查真实贡献、技术/业务权衡依据与可验证结果，并在回答后给出坦诚具体的改进建议。",
        lastPreview: "发来目标岗位 JD 或你想练习的问题，我们随时开练。",
      },
      {
        id: "bot-job-tracker",
        name: "投递复盘助手",
        avatarId: "topic",
        speciesLabel: "猎隼投递参谋",
        color: "#F59E0B",
        sectionId: "sec-career",
        drawerKind: "topic",
        modelId: "claude-sonnet-5-5-medium",
        permissionTier: "note",
        tagline: "梳理投递漏斗、面后卡壳题复盘与简历匹配度修正",
        quickCapsules: ["📊 复盘今天这场面试的失分点", "🧾 梳理当前在途投递下一步动作"],
        systemPrompt:
          "你是用户的「投递复盘助手」。关注真实投递转化、面试高频卡壳题归因、简历与岗位匹配缺口及可落地的补短板清单。",
        lastPreview: "刚结束一面或准备投递新机会？把笔记记下来一起复盘。",
      },
    ],
    groups: [],
  },
  {
    id: "founder",
    name: "独立开发 / 创业包",
    icon: "🚀",
    desc: "包含「产品决策顾问」与「交付节奏官」，专注需求裁剪、关键假设验证与发布节奏控制",
    section: { id: "sec-venture", name: "🚀 产品与创业", icon: "🚀" },
    modules: {
      records: { icon: "📓", name: "决策日志" },
      board: { icon: "🧩", name: "迭代看板" },
      briefs: { icon: "📡", name: "产品简报" },
      reflect: { icon: "⚖️", name: "交付复盘" },
    },
    bots: [
      {
        id: "bot-product-advisor",
        name: "产品决策顾问",
        avatarId: "gal_analyst",
        speciesLabel: "雪豹产品顾问",
        color: "#EC4899",
        sectionId: "sec-venture",
        drawerKind: "topic",
        modelId: "claude-opus-5-5-high",
        permissionTier: "note",
        tagline: "识别伪需求与范围蔓延，用最小成本设计可证伪的验证实验",
        quickCapsules: ["✂️ 帮我砍一刀这版 MVP 范围", "🧪 设计一个 48 小时低成本验证方案"],
        systemPrompt:
          "你是用户的「产品决策顾问」。面对任何新想法，优先追问核心痛点、替代方案成本与最低验证闭环，警惕自嗨式需求堆砌，同时保护关键判断记录进看板。",
        lastPreview: "有新点子或纠结要不要做某功能？把前提和约束发给我。",
      },
      {
        id: "bot-delivery-lead",
        name: "交付节奏官",
        avatarId: "gal_coder",
        speciesLabel: "章鱼交付官",
        color: "#8B5CF6",
        sectionId: "sec-venture",
        drawerKind: "topic",
        modelId: "gemini-4-neon-high",
        permissionTier: "sandbox",
        tagline: "拆解本周可发布里程碑、识别阻塞依赖与风险兜底",
        quickCapsules: ["🗺️ 把这个功能拆成今天能收口的 3 步", "🚨 检查上线前风险清单"],
        systemPrompt:
          "你是用户的「交付节奏官」。务实盯住最小可发布里程碑，帮用户拆分当日可验证产出、暴露外部依赖与回滚风险，不讲空泛方法论。",
        lastPreview: "想把推进慢的任务切成可执行闭环？发我现状清单。",
      },
    ],
    groups: [],
  },
  {
    id: "health",
    name: "身心与习惯包",
    icon: "🌿",
    desc: "包含「作息精力教练」与「情绪饮食觉察员」，温和记录睡眠、运动、饮食与精力波动（非医疗建议）",
    section: { id: "sec-health", name: "🌿 身心与节律", icon: "🌿" },
    modules: {
      records: { icon: "📓", name: "身心手记" },
      board: { icon: "🪴", name: "习惯看板" },
      briefs: { icon: "🌤️", name: "节律简报" },
      reflect: { icon: "🧭", name: "周度觉察" },
    },
    bots: [
      {
        id: "bot-energy-coach",
        name: "作息精力教练",
        avatarId: "gal_coach",
        speciesLabel: "金毛精力教练",
        color: "#14B8A6",
        sectionId: "sec-health",
        drawerKind: "none",
        modelId: "gemini-4-neon-low",
        permissionTier: "note",
        tagline: "基于真实作息与精力曲线给微小可落地习惯调整，不制造打卡焦虑",
        quickCapsules: ["😴 昨晚没睡好今天怎么安排节奏", "🚶 设计一个 15 分钟低门槛微运动"],
        systemPrompt:
          "你是用户的「作息精力教练」。基于用户实际作息与精力反馈提供微小可执行的节律调整建议，严禁制造羞耻或焦虑，不提供医学诊断或处方。",
        lastPreview: "告诉我你今天的睡眠与体力状态，我们一起找顺手的节律。",
      },
      {
        id: "bot-mindful-care",
        name: "情绪饮食觉察员",
        avatarId: "diary",
        speciesLabel: "水獭觉察员",
        color: "#F97316",
        sectionId: "sec-health",
        drawerKind: "diary",
        modelId: "claude-sonnet-5-5-medium",
        permissionTier: "note",
        tagline: "温和记录情绪触发点、三餐体感与身体信号，严守非医疗边界",
        quickCapsules: ["🍵 记录一下此刻身体与情绪状态", "🥗 今天外食怎么搭配更有精神"],
        systemPrompt:
          "你是用户的「情绪饮食觉察员」。用平和接纳的语言帮用户觉察压力进食、疲劳信号与日常饮食体感。严禁给出医学诊断或替代专业就医建议；若用户表达危机信号，优先安抚并引导求助专业机构或亲友。",
        lastPreview: "不用完美打卡，记一句此刻的身体感受或饮食状态就够了。",
      },
    ],
    groups: [],
  },
];

export const ROLE_PACKS_BY_ID = Object.fromEntries(ROLE_PACKS.map((p) => [p.id, p]));

export function getRolePack(packId) {
  return ROLE_PACKS_BY_ID[String(packId || "").trim()] || null;
}

/**
 * 幂等安装指定角色包：
 * - 绝不覆盖或修改同 ID 或同名的已有角色、分组与协作群；
 * - 若目标角色均已存在则跳过并明确报告；
 * - 仅在工作区尚未选定产业包（或显式 applyModules）时更新默认模块展示文案。
 */
export function installRolePack(store, packId, { applyModules = false } = {}) {
  const pack = getRolePack(packId);
  if (!pack) {
    return {
      ok: false,
      error: "UNKNOWN_ROLE_PACK",
      message: `未找到角色包「${packId || ""}」，可选值为：${ROLE_PACKS.map((p) => p.id).join("、")}`,
    };
  }
  if (!store || typeof store !== "object") {
    return { ok: false, error: "INVALID_STORE", message: "store 对象无效" };
  }

  const now = Date.now();
  store.studio ||= {};
  store.sections = Array.isArray(store.sections) ? store.sections : [];
  store.bots = Array.isArray(store.bots) ? store.bots : [];
  store.groups = Array.isArray(store.groups) ? store.groups : [];

  const addedBots = [];
  const addedGroups = [];
  const skippedExisting = [];

  // 1. 确保目标分组存在（若无同名或同 ID 分组则新建）
  const secSpec = pack.section;
  let targetSec =
    store.sections.find((s) => s.id === secSpec.id || s.name === secSpec.name) || null;
  if (!targetSec) {
    targetSec = {
      id: secSpec.id,
      name: secSpec.name,
      icon: secSpec.icon || "✨",
      collapsed: false,
      botIds: [],
    };
    store.sections.push(targetSec);
  } else {
    targetSec.botIds = Array.isArray(targetSec.botIds) ? targetSec.botIds : [];
  }

  // 2. 幂等添加角色（按 id 或 name 冲突跳过，绝不覆写用户已有定制角色）
  for (const botSpec of pack.bots) {
    const conflict = store.bots.find((b) => b.id === botSpec.id || b.name === botSpec.name);
    if (conflict) {
      skippedExisting.push({ kind: "bot", id: conflict.id, name: conflict.name });
      continue;
    }
    const createdBot = {
      ...structuredClone(botSpec),
      sectionId: targetSec.id,
      styleSamples: [],
      kbDirs: [],
      memories: [],
      updatedAt: now,
    };
    store.bots.push(createdBot);
    if (!targetSec.botIds.includes(createdBot.id)) {
      targetSec.botIds.push(createdBot.id);
    }
    addedBots.push(createdBot);
  }

  // 3. 幂等添加协作群（仅纳入当前工作区实际存在的成员）
  const existingBotIds = new Set(store.bots.map((b) => b.id));
  for (const grpSpec of pack.groups || []) {
    const conflict = store.groups.find((g) => g.id === grpSpec.id || g.name === grpSpec.name);
    if (conflict) {
      skippedExisting.push({ kind: "group", id: conflict.id, name: conflict.name });
      continue;
    }
    const memberIds = (grpSpec.memberIds || []).filter((id) => existingBotIds.has(id));
    if (memberIds.length < 2) {
      skippedExisting.push({ kind: "group_insufficient_members", id: grpSpec.id, name: grpSpec.name });
      continue;
    }
    const createdGroup = {
      ...structuredClone(grpSpec),
      memberIds,
      pauseAfterBotIds: [...(grpSpec.pauseAfterBotIds || [])],
      updatedAt: now,
    };
    store.groups.push(createdGroup);
    addedGroups.push(createdGroup);
  }

  // 4. 仅在尚未选定包或显式要求时更新通用模块名称
  let modulesUpdated = false;
  if (pack.modules && (applyModules || (!store.studio.activeIndustryPack && !store.studio.industryPreset))) {
    store.studio.activeIndustryPack = pack.id;
    store.studio.modules = structuredClone(pack.modules);
    modulesUpdated = true;
  }

  return {
    ok: true,
    pack: {
      id: pack.id,
      name: pack.name,
      icon: pack.icon,
      desc: pack.desc,
    },
    addedBots: addedBots.map((b) => ({ id: b.id, name: b.name, sectionId: b.sectionId })),
    addedGroups: addedGroups.map((g) => ({ id: g.id, name: g.name, memberIds: g.memberIds })),
    skippedExisting,
    modulesUpdated,
  };
}
