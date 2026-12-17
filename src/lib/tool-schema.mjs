import { z } from "zod";

const nonEmptyStr = z.string().refine((s) => s.trim().length > 0, {
  message: "字段不能为空字符串",
});

// 开放对象保留额外属性，兼容前端扩展字段与版本演进
const openObject = z.object({}).passthrough();

export const TOOL_SCHEMAS = {
  open_geminibot: z
    .object({
      threadId: z.string().nullish(),
    })
    .passthrough(),

  app_bootstrap: openObject,

  app_get_thread: z
    .object({
      threadId: nonEmptyStr,
      markRead: z.boolean().optional(),
      beforeId: z.string().nullish(),
      sinceId: z.string().nullish(),
      limit: z.number().int().min(1).max(500).nullish(),
    })
    .passthrough(),

  app_chat_send: z
    .object({
      threadId: nonEmptyStr,
      isGroup: z.boolean().optional(),
      text: z.string(),
      effort: z.string().nullish(),
      modelOverride: z.string().nullish(),
      refs: z.array(z.unknown()).nullish(),
      attachments: z.array(z.unknown()).nullish(),
      activeCanvas: openObject.nullish(),
      forceOverride: z.boolean().optional(),
    })
    .passthrough(),

  app_msg_action: z
    .object({
      action: z.enum([
        "pin_topic",
        "save_artifact",
        "insert_divider",
        "forward",
        "regenerate",
        "alt_compare",
        "adopt_alt",
        "blind_pk_start",
        "blind_pk_vote",
        "adopt_blind_pk",
        "craft_feedback",
        "confirm_decision",
        "dismiss_decision",
      ]),
      threadId: z.string().nullish(),
      isGroup: z.boolean().nullish(),
      msgId: z.string().nullish(),
      altModelId: z.string().nullish(),
      feedback: z.string().nullish(),
      targetId: z.string().nullish(),
      targetIsGroup: z.boolean().nullish(),
      text: z.string().nullish(),
      title: z.string().nullish(),
      category: z.string().nullish(),
      sourceRoleId: z.string().nullish(),
      sourceRoleName: z.string().nullish(),
      decisionId: z.string().nullish(),
      kind: z.enum(["decision", "prediction", "commitment"]).nullish(),
      confidencePct: z.number().min(0).max(100).nullish(),
      reviewAt: z.string().nullish(),
      rationale: z.string().nullish(),
      vote: z.enum(["A", "B", "tie"]).nullish(),
    })
    .passthrough()
    .superRefine((val, ctx) => {
      if (
        [
          "insert_divider",
          "regenerate",
          "alt_compare",
          "adopt_alt",
          "blind_pk_start",
          "blind_pk_vote",
          "adopt_blind_pk",
          "craft_feedback",
          "confirm_decision",
          "dismiss_decision",
        ].includes(val.action) &&
        !String(val.threadId || "").trim()
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["threadId"],
          message: `action=${val.action} 需要 threadId`,
        });
      }
      if (
        [
          "alt_compare",
          "adopt_alt",
          "blind_pk_start",
          "blind_pk_vote",
          "adopt_blind_pk",
          "craft_feedback",
          "confirm_decision",
          "dismiss_decision",
        ].includes(val.action) &&
        !String(val.msgId || "").trim()
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["msgId"],
          message: `action=${val.action} 需要 msgId`,
        });
      }
      if (val.action === "blind_pk_vote" && !val.vote) {
        ctx.addIssue({
          code: "custom",
          path: ["vote"],
          message: "blind_pk_vote 需要 vote (A/B/tie)",
        });
      }
      if (["confirm_decision", "dismiss_decision"].includes(val.action) && !String(val.decisionId || "").trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["decisionId"],
          message: `action=${val.action} 需要 decisionId`,
        });
      }
      if (val.action === "forward" && !String(val.targetId || "").trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["targetId"],
          message: "forward 需要 targetId",
        });
      }
    }),

  app_stop_job: z
    .object({
      threadId: nonEmptyStr,
    })
    .passthrough(),

  app_manage_bot: z
    .object({
      action: z.enum([
        "create",
        "update",
        "toggle_pin",
        "toggle_archive",
        "reset_session",
        "update_memories",
        "approve_memory",
        "reject_memory",
        "update_routine",
        "run_routine_now",
        "export_card",
        "import_card",
        "generate_persona",
        "delete",
      ]),
      botId: z.string().nullish(),
      memoryId: z.string().nullish(),
      text: z.string().nullish(),
      cardToken: z.string().nullish(),
      includeStyleSamples: z.boolean().nullish(),
      wish: z.string().nullish(),
      mode: z.enum(["create", "refine"]).nullish(),
      instruction: z.string().nullish(),
      currentDraft: openObject.nullish(),
      sectionId: z.string().nullish(),
      data: openObject.optional(),
    })
    .passthrough()
    .superRefine((val, ctx) => {
      if (
        !["create", "import_card", "generate_persona"].includes(val.action) &&
        !String(val.botId || "").trim()
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["botId"],
          message: `action=${val.action} 需要 botId`,
        });
      }
      if (val.action === "import_card" && !String(val.cardToken || "").trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["cardToken"],
          message: "import_card 需要非空 cardToken",
        });
      }
      if (val.action === "generate_persona") {
        const isRefine = val.mode === "refine";
        const hasWish = Boolean(String(val.wish || "").trim());
        const hasInst = Boolean(String(val.instruction || "").trim());
        if (isRefine ? !hasInst && !hasWish : !hasWish) {
          ctx.addIssue({
            code: "custom",
            path: [isRefine ? "instruction" : "wish"],
            message: isRefine ? "refine 模式需要非空 instruction 或 wish" : "generate_persona 需要非空 wish",
          });
        }
      }
    }),

  app_manage_group: z
    .object({
      action: z.enum([
        "create",
        "create_preset",
        "update",
        "toggle_pause_node",
        "toggle_mode",
        "toggle_pin",
        "delete",
      ]),
      groupId: z.string().nullish(),
      botId: z.string().nullish(),
      presetId: z.string().nullish(),
      data: openObject.optional(),
    })
    .passthrough()
    .superRefine((val, ctx) => {
      if (!["create", "create_preset"].includes(val.action) && !String(val.groupId || "").trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["groupId"],
          message: `action=${val.action} 需要 groupId`,
        });
      }
      if (val.action === "create_preset" && !String(val.presetId || "").trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["presetId"],
          message: "create_preset 需要非空 presetId",
        });
      }
    }),

  app_manage_section: z
    .object({
      action: z.enum(["create", "rename", "toggle_collapse", "delete"]),
      sectionId: z.string().nullish(),
      data: openObject.optional(),
    })
    .passthrough()
    .superRefine((val, ctx) => {
      if (val.action !== "create" && !String(val.sectionId || "").trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["sectionId"],
          message: `action=${val.action} 需要 sectionId`,
        });
      }
    }),

  app_drawer: z
    .object({
      action: z.enum([
        "index",
        "read",
        "save",
        "set_diary_mood",
        "set_diary_private",
        "search",
        "ref_search",
        "topic_add",
        "topic_status",
        "topic_delete",
        "topic_update",
        "artifacts_list",
        "artifact_add",
        "artifact_delete",
      ]),
      relPath: z.string().nullish(),
      date: z.string().nullish(),
      mood: z.number().int().min(1).max(5).nullish(),
      private: z.boolean().nullish(),
      content: z.string().nullish(),
      query: z.string().nullish(),
      kinds: z.array(z.string()).nullish(),
      dateFrom: z.string().nullish(),
      dateTo: z.string().nullish(),
      limit: z.number().int().min(1).max(200).nullish(),
      topicId: z.string().nullish(),
      artifactId: z.string().nullish(),
      status: z.string().nullish(),
      data: openObject.optional(),
    })
    .passthrough()
    .superRefine((val, ctx) => {
      if ((val.action === "read" || val.action === "save") && !String(val.relPath || "").trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["relPath"],
          message: `action=${val.action} 需要 relPath`,
        });
      }
      if (val.action === "set_diary_mood" && !String(val.relPath || "").trim() && !String(val.date || "").trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["relPath"],
          message: "set_diary_mood 需要 relPath 或 date",
        });
      }
      if (val.action === "set_diary_private") {
        if (!String(val.relPath || "").trim() && !String(val.date || "").trim()) {
          ctx.addIssue({
            code: "custom",
            path: ["relPath"],
            message: "set_diary_private 需要 relPath 或 date",
          });
        }
        if (typeof val.private !== "boolean") {
          ctx.addIssue({
            code: "custom",
            path: ["private"],
            message: "set_diary_private 需要布尔值 private",
          });
        }
      }
      if (["topic_status", "topic_delete", "topic_update"].includes(val.action) && !String(val.topicId || "").trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["topicId"],
          message: `action=${val.action} 需要 topicId`,
        });
      }
      if (val.action === "artifact_delete" && !String(val.artifactId || "").trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["artifactId"],
          message: "artifact_delete 需要 artifactId",
        });
      }
    }),

  app_calendar: z
    .object({
      action: z.enum([
        "month",
        "year",
        "compare",
        "mark_read",
        "catchup_digest",
        "on_this_day",
        "digest_list",
        "digest_read",
        "digest_generate",
      ]),
      yearMonth: z.string().nullish(),
      year: z.string().nullish(),
      monthA: z.string().nullish(),
      monthB: z.string().nullish(),
      domain: z.string().nullish(),
      date: z.string().nullish(),
      ids: z.array(z.string()).nullish(),
      items: z.array(z.unknown()).nullish(),
      rangeLabel: z.string().nullish(),
      level: z.enum(["daily", "weekly", "monthly", "yearly"]).nullish(),
      period: z.string().nullish(),
      relPath: z.string().nullish(),
    })
    .passthrough()
    .superRefine((val, ctx) => {
      if (val.action === "compare" && (!String(val.monthA || "").trim() || !String(val.monthB || "").trim())) {
        ctx.addIssue({
          code: "custom",
          path: ["monthA"],
          message: "compare 需要同时指定 monthA 与 monthB",
        });
      }
      if (val.action === "digest_generate" && !val.level) {
        ctx.addIssue({
          code: "custom",
          path: ["level"],
          message: "digest_generate 需要指定 level (daily/weekly/monthly/yearly)",
        });
      }
    }),

  app_studio_config: z
    .object({
      action: z.enum([
        "update_studio",
        "apply_industry_pack",
        "install_role_pack",
        "import_markdown",
        "export_pack",
        "import_pack",
        "get_usage",
        "check_update",
        "apply_update",
        "update_prefs",
        "ack_whats_new",
      ]),
      data: openObject.optional(),
      packId: z.string().nullish(),
      packJson: z.string().nullish(),
      applyModules: z.boolean().nullish(),
      sourceDir: z.string().nullish(),
      botId: z.string().nullish(),
      maxFiles: z.number().int().min(1).max(1000).nullish(),
      force: z.boolean().nullish(),
      days: z.number().int().min(1).max(30).nullish(),
      version: z.string().nullish(),
      dismissVersion: z.string().nullish(),
      mirrorManifestUrl: z.string().nullish(),
      autoCheck: z.boolean().nullish(),
    })
    .passthrough()
    .superRefine((val, ctx) => {
      if ((val.action === "apply_industry_pack" || val.action === "install_role_pack") && !String(val.packId || "").trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["packId"],
          message: `${val.action} 需要 packId`,
        });
      }
      if (val.action === "import_markdown" && !String(val.sourceDir || "").trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["sourceDir"],
          message: "import_markdown 需要非空 sourceDir",
        });
      }
      if (val.action === "import_pack" && !String(val.packJson || "").trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["packJson"],
          message: "import_pack 需要 packJson",
        });
      }
    }),

  app_quick_capture: z
    .object({
      text: nonEmptyStr,
      targetBotId: z.string().nullish(),
    })
    .passthrough(),

  app_routine_center: z
    .object({
      action: z.enum(["status", "toggle_vacation", "run_now"]),
      botId: z.string().nullish(),
    })
    .passthrough()
    .superRefine((val, ctx) => {
      if (val.action === "run_now" && !String(val.botId || "").trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["botId"],
          message: "run_now 需要 botId",
        });
      }
    }),

  app_upload_attachment: z
    .object({
      name: z.string().nullish(),
      mime: z.string().nullish(),
      base64: nonEmptyStr,
    })
    .passthrough(),

  app_fetch_url: z
    .object({
      url: nonEmptyStr,
    })
    .passthrough(),

  app_persona: z
    .object({
      action: z.enum([
        "get",
        "propose",
        "apply",
        "add",
        "confirm",
        "correct",
        "archive_past",
        "restore_active",
        "toggle_private",
        "delete",
        "restore_deleted",
        "snapshot",
        "snapshots",
        "detect_patterns",
        "onboarding_interview",
        "set_tendencies",
        "reset_tendencies",
      ]),
      section: z.string().nullish(),
      itemId: z.string().nullish(),
      title: z.string().nullish(),
      detail: z.string().nullish(),
      userNote: z.string().nullish(),
      privateOnly: z.boolean().nullish(),
      acceptIds: z.array(z.string()).nullish(),
      rejectIds: z.array(z.string()).nullish(),
      yearMonth: z.string().nullish(),
      minCount: z.number().int().min(2).max(20).nullish(),
      answers: z.union([z.array(z.unknown()), openObject]).nullish(),
      tendencies: openObject.nullish(),
    })
    .passthrough()
    .superRefine((val, ctx) => {
      if (
        ["confirm", "correct", "archive_past", "restore_active", "toggle_private", "delete", "restore_deleted"].includes(val.action) &&
        !String(val.itemId || "").trim()
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["itemId"],
          message: `action=${val.action} 需要 itemId`,
        });
      }
      if (val.action === "onboarding_interview" && !val.answers) {
        ctx.addIssue({
          code: "custom",
          path: ["answers"],
          message: "onboarding_interview 需要 answers",
        });
      }
      if (val.action === "set_tendencies" && (!val.tendencies || typeof val.tendencies !== "object")) {
        ctx.addIssue({
          code: "custom",
          path: ["tendencies"],
          message: "set_tendencies 需要 tendencies 对象",
        });
      }
    }),

  app_canvas: z
    .object({
      action: z.enum(["list", "open", "save", "restore", "delete", "rewrite"]),
      docId: z.string().nullish(),
      versionId: z.string().nullish(),
      title: z.string().nullish(),
      content: z.string().nullish(),
      selectedText: z.string().nullish(),
      instruction: z.string().nullish(),
      modelId: z.string().nullish(),
      label: z.string().nullish(),
      sourceThreadId: z.string().nullish(),
      sourceMsgId: z.string().nullish(),
      sourceRoleName: z.string().nullish(),
      topicId: z.string().nullish(),
    })
    .passthrough()
    .superRefine((val, ctx) => {
      if (["save", "restore", "delete"].includes(val.action) && !String(val.docId || "").trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["docId"],
          message: `action=${val.action} 需要 docId`,
        });
      }
      if (val.action === "restore" && !String(val.versionId || "").trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["versionId"],
          message: "restore 需要 versionId",
        });
      }
    }),

  app_pipeline_control: z
    .object({
      groupId: nonEmptyStr,
      action: z.enum(["approve", "cancel"]),
      feedbackText: z.string().nullish(),
    })
    .passthrough(),

  app_insights: z
    .object({
      action: z.enum([
        "monthly",
        "narrative",
        "year",
        "compare",
        "on_this_day",
        "digest_list",
        "digest_read",
        "digest_generate",
        "decisions_overview",
        "decision_create",
        "decision_review",
        "words_vs_actions",
        "ai_work_status",
        "ai_work_sync_snapshot",
        "ai_work_list",
        "ai_work_read",
        "ai_work_generate",
        "ai_work_generate_status",
        "ai_work_trend",
        "ai_work_tier_card",
        "ai_work_push_feishu",
      ]),
      yearMonth: z.string().nullish(),
      year: z.string().nullish(),
      monthA: z.string().nullish(),
      monthB: z.string().nullish(),
      domain: z.string().nullish(),
      date: z.string().nullish(),
      level: z.enum(["daily", "weekly", "monthly", "yearly"]).nullish(),
      period: z.string().nullish(),
      relPath: z.string().nullish(),
      decisionId: z.string().nullish(),
      kind: z.enum(["decision", "prediction", "commitment"]).nullish(),
      title: z.string().nullish(),
      confidencePct: z.number().min(0).max(100).nullish(),
      reviewAt: z.string().nullish(),
      body: z.string().nullish(),
      rationale: z.string().nullish(),
      status: z.enum(["open", "reviewed", "fulfilled", "missed", "cancelled"]).nullish(),
      outcome: z.boolean().nullish(),
      outcomeNote: z.string().nullish(),
      deviationNote: z.string().nullish(),
      reviewedAt: z.string().nullish(),
      tags: z.array(z.string()).nullish(),
      months: z.number().int().min(1).max(12).nullish(),
      force: z.boolean().nullish(),
      pushFeishu: z.boolean().nullish(),
      modelId: z.string().nullish(),
      days: z.number().int().min(1).max(90).nullish(),
      skipLocalExport: z.boolean().nullish(),
      async: z.boolean().nullish(),
      jobId: z.string().nullish(),
      dateFrom: z.string().nullish(),
      dateTo: z.string().nullish(),
      limit: z.number().int().min(1).max(180).nullish(),
    })
    .passthrough()
    .superRefine((val, ctx) => {
      if (val.action === "compare" && (!String(val.monthA || "").trim() || !String(val.monthB || "").trim())) {
        ctx.addIssue({
          code: "custom",
          path: ["monthA"],
          message: "compare 需要同时指定 monthA 与 monthB",
        });
      }
      if (val.action === "digest_generate" && !val.level) {
        ctx.addIssue({
          code: "custom",
          path: ["level"],
          message: "digest_generate 需要指定 level (daily/weekly/monthly/yearly)",
        });
      }
      if (val.action === "decision_create" && !String(val.title || "").trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["title"],
          message: "decision_create 需要非空 title",
        });
      }
      if (val.action === "decision_review" && !String(val.decisionId || "").trim() && !String(val.relPath || "").trim()) {
        ctx.addIssue({
          code: "custom",
          path: ["decisionId"],
          message: "decision_review 需要 decisionId 或 relPath",
        });
      }
    }),

  app_health: z
    .object({
      action: z.enum(["check", "run_missed_routines", "restore_backup"]),
      forceRefresh: z.boolean().nullish(),
      backupName: z.string().nullish(),
    })
    .passthrough()
    .superRefine((val, ctx) => {
      if (val.action === "restore_backup" && (!val.backupName || !String(val.backupName).trim())) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "restore_backup 需要指定非空 backupName",
          path: ["backupName"],
        });
      }
    }),

  app_feishu: z
    .object({
      action: z.enum([
        "status",
        "test",
        "push_test",
        "daemon_start",
        "daemon_stop",
        "save",
        "reconnect",
        "generate_pair_code",
        "unbind_owner",
      ]),
      data: openObject.optional(),
      text: z.string().nullish(),
    })
    .passthrough(),

  app_nas_backup: z
    .object({
      action: z.enum([
        "status",
        "save",
        "test",
        "sync_now",
        "list_conflicts",
        "resolve_conflict",
        "materialize_attachment",
        "force_join_cluster",
      ]),
      data: openObject.optional(),
      conflictRelPath: z.string().nullish(),
      resolution: z.enum(["keep_remote", "keep_local", "keep_both"]).nullish(),
      relPath: z.string().nullish(),
    })
    .passthrough()
    .superRefine((val, ctx) => {
      if (val.action === "resolve_conflict" && !String(val.conflictRelPath || "").trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["conflictRelPath"],
          message: "resolve_conflict 需要指定 conflictRelPath",
        });
      }
      if (val.action === "materialize_attachment" && !String(val.relPath || "").trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["relPath"],
          message: "materialize_attachment 需要指定 relPath",
        });
      }
    }),

  app_devices: z
    .object({
      action: z.enum([
        "list",
        "rename",
        "set_feishu_role",
        "takeover_feishu_host",
        "revoke",
        "export_pairing_bundle",
        "import_pairing_bundle",
      ]),
      name: z.string().nullish(),
      aliases: z.array(z.string()).nullish(),
      targetDeviceId: z.string().nullish(),
      feishuRole: z.enum(["primary", "standby", "worker"]).nullish(),
      passphrase: z.string().nullish(),
      bundle: z.string().nullish(),
    })
    .passthrough()
    .superRefine((val, ctx) => {
      if (val.action === "rename" && !String(val.name || "").trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["name"],
          message: "rename 需要非空设备昵称 name",
        });
      }
      if (val.action === "set_feishu_role" && !val.feishuRole) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["feishuRole"],
          message: "set_feishu_role 需要指定 feishuRole (primary/standby/worker)",
        });
      }
      if (val.action === "revoke" && !String(val.targetDeviceId || "").trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["targetDeviceId"],
          message: "revoke 需要指定 targetDeviceId",
        });
      }
      if (
        (val.action === "export_pairing_bundle" || val.action === "import_pairing_bundle") &&
        String(val.passphrase || "").trim().length < 6
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["passphrase"],
          message: "一次性口令至少需要 6 位字符",
        });
      }
      if (val.action === "import_pairing_bundle" && !String(val.bundle || "").trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["bundle"],
          message: "import_pairing_bundle 需要粘贴加密配对包内容 bundle",
        });
      }
    }),
};

/**
 * 校验指定 MCP 工具的调用入参。
 * @param {string} toolName
 * @param {unknown} args
 * @returns {{ ok: true, data: Record<string, any> } | { ok: false, error: "UNKNOWN_TOOL" | "INVALID_PARAMS", details?: Array<{ path: string, code: string, message: string }> }}
 */
export function validateToolArgs(toolName, args = {}) {
  const schema = Object.hasOwn(TOOL_SCHEMAS, toolName) ? TOOL_SCHEMAS[toolName] : null;
  if (!schema) {
    return { ok: false, error: "UNKNOWN_TOOL" };
  }

  const input = args === undefined ? {} : args;
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: "INVALID_PARAMS",
      details: parsed.error.issues.map((issue) => ({
        path: issue.path.length ? issue.path.join(".") : "(root)",
        code: issue.code,
        message: issue.message,
      })),
    };
  }

  return { ok: true, data: parsed.data };
}
