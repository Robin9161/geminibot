export const APP_URI = "ui://geminibot/app.html";
export const APP_ONLY = { ui: { visibility: ["app"] } };

export const TOOLS_MANIFEST = [
  {
    name: "open_geminibot",
    title: "GeminiBot",
    description: "打开 GeminiBot（多角色本地助手：今日主页、阅历、我的画像、分屏画布、飞书连接与 NAS 备份）。",
    inputSchema: { type: "object", properties: { threadId: { type: "string" } } },
    _meta: {
      ui: { resourceUri: APP_URI },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "aux_pane", title: "GeminiBot" },
          { type: "global", title: "GeminiBot" },
        ],
      },
    },
  },
  { name: "app_bootstrap", inputSchema: { type: "object", properties: {} }, _meta: APP_ONLY },
  {
    name: "app_get_thread",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
        markRead: { type: "boolean" },
        beforeId: { type: "string" },
        sinceId: { type: "string" },
        limit: { type: "integer" },
      },
      required: ["threadId"],
    },
    _meta: APP_ONLY,
  },
  {
    name: "app_chat_send",
    inputSchema: {
      type: "object",
      properties: {
        threadId: { type: "string" },
        isGroup: { type: "boolean" },
        text: { type: "string" },
        effort: { type: "string" },
        modelOverride: { type: "string" },
        refs: { type: "array" },
        attachments: { type: "array" },
        activeCanvas: { type: "object" },
      },
      required: ["threadId", "text"],
    },
    _meta: APP_ONLY,
  },
  {
    name: "app_msg_action",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string" },
        threadId: { type: "string" },
        isGroup: { type: "boolean" },
        msgId: { type: "string" },
        altModelId: { type: "string" },
        feedback: { type: "string" },
        targetId: { type: "string" },
        targetIsGroup: { type: "boolean" },
        text: { type: "string" },
        title: { type: "string" },
        category: { type: "string" },
        sourceRoleId: { type: "string" },
        sourceRoleName: { type: "string" },
      },
      required: ["action"],
    },
    _meta: APP_ONLY,
  },
  {
    name: "app_stop_job",
    inputSchema: { type: "object", properties: { threadId: { type: "string" } }, required: ["threadId"] },
    _meta: APP_ONLY,
  },
  {
    name: "app_manage_bot",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string" },
        botId: { type: "string" },
        memoryId: { type: "string" },
        text: { type: "string" },
        data: { type: "object" },
      },
      required: ["action"],
    },
    _meta: APP_ONLY,
  },
  {
    name: "app_manage_group",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string" },
        groupId: { type: "string" },
        botId: { type: "string" },
        data: { type: "object" },
      },
      required: ["action"],
    },
    _meta: APP_ONLY,
  },
  {
    name: "app_manage_section",
    inputSchema: {
      type: "object",
      properties: { action: { type: "string" }, sectionId: { type: "string" }, data: { type: "object" } },
      required: ["action"],
    },
    _meta: APP_ONLY,
  },
  {
    name: "app_drawer",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string" },
        relPath: { type: "string" },
        date: { type: "string" },
        mood: { type: "integer" },
        content: { type: "string" },
        query: { type: "string" },
        topicId: { type: "string" },
        artifactId: { type: "string" },
        status: { type: "string" },
        data: { type: "object" },
      },
      required: ["action"],
    },
    _meta: APP_ONLY,
  },
  {
    name: "app_calendar",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string" },
        yearMonth: { type: "string" },
        domain: { type: "string" },
        date: { type: "string" },
        ids: { type: "array" },
        items: { type: "array" },
        rangeLabel: { type: "string" },
      },
      required: ["action"],
    },
    _meta: APP_ONLY,
  },
  {
    name: "app_studio_config",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string" },
        data: { type: "object" },
        packId: { type: "string" },
        packJson: { type: "string" },
      },
      required: ["action"],
    },
    _meta: APP_ONLY,
  },
  {
    name: "app_quick_capture",
    inputSchema: {
      type: "object",
      properties: { text: { type: "string" }, targetBotId: { type: "string" } },
      required: ["text"],
    },
    _meta: APP_ONLY,
  },
  {
    name: "app_routine_center",
    inputSchema: {
      type: "object",
      properties: { action: { type: "string" }, botId: { type: "string" } },
      required: ["action"],
    },
    _meta: APP_ONLY,
  },
  {
    name: "app_upload_attachment",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string" }, mime: { type: "string" }, base64: { type: "string" } },
      required: ["base64"],
    },
    _meta: APP_ONLY,
  },
  {
    name: "app_fetch_url",
    inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
    _meta: APP_ONLY,
  },
  {
    name: "app_persona",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string" },
        section: { type: "string" },
        itemId: { type: "string" },
        title: { type: "string" },
        detail: { type: "string" },
        userNote: { type: "string" },
        privateOnly: { type: "boolean" },
        acceptIds: { type: "array" },
        rejectIds: { type: "array" },
      },
      required: ["action"],
    },
    _meta: APP_ONLY,
  },
  {
    name: "app_canvas",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string" },
        docId: { type: "string" },
        versionId: { type: "string" },
        title: { type: "string" },
        content: { type: "string" },
        selectedText: { type: "string" },
        instruction: { type: "string" },
        modelId: { type: "string" },
        label: { type: "string" },
        sourceThreadId: { type: "string" },
        sourceMsgId: { type: "string" },
        sourceRoleName: { type: "string" },
        topicId: { type: "string" },
      },
      required: ["action"],
    },
    _meta: APP_ONLY,
  },
  {
    name: "app_pipeline_control",
    inputSchema: {
      type: "object",
      properties: { groupId: { type: "string" }, action: { type: "string" }, feedbackText: { type: "string" } },
      required: ["groupId", "action"],
    },
    _meta: APP_ONLY,
  },
  {
    name: "app_insights",
    inputSchema: {
      type: "object",
      properties: { action: { type: "string" }, yearMonth: { type: "string" } },
      required: ["action"],
    },
    _meta: APP_ONLY,
  },
  {
    name: "app_health",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string" },
        forceRefresh: { type: "boolean" },
        backupName: { type: "string" },
      },
      required: ["action"],
    },
    _meta: APP_ONLY,
  },
  {
    name: "app_feishu",
    inputSchema: {
      type: "object",
      properties: { action: { type: "string" }, data: { type: "object" }, text: { type: "string" } },
      required: ["action"],
    },
    _meta: APP_ONLY,
  },
  {
    name: "app_nas_backup",
    inputSchema: {
      type: "object",
      properties: { action: { type: "string" }, data: { type: "object" } },
      required: ["action"],
    },
    _meta: APP_ONLY,
  },
];
