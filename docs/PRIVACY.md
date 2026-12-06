# GeminiBot v6.0.0 隐私与数据安全边界说明

GeminiBot 的核心设计前提是「**长期个人记录由用户自己掌控，绝不捆绑额外云端账户，不把私密自白暴露给无关角色或外部服务**」。本文件说明数据存放在哪里、哪些数据会经宿主发送给模型、以及我们如何实现本地隔离。

---

## 1. 数据存放与系统密钥隔离

### 1.1 工作区数据（本地纯文件）
用户所有记忆、对话记录、日记、话题看板、决策台账与画像快照均以明文 Markdown 与 JSON/JSONL 保存在本机工作区目录（默认 `~/GeminiBot-Workspace`，可通过 `GEMINIBOT_WORKSPACE` 指定）：
- `diaries/entries/*.md`：双栏日记原件与前端标定的 `mood` / `private` 元数据
- `reviews/decisions/*.md`：决策、概率预测与个人承诺复盘台账
- `topics/`、`archive/`：选题看板、简报与归档文档
- `state/`：应用设置 `store.json`、对话 `threads/*.jsonl`、画像 `persona-atlas.json`、派生的 FTS5 搜索库 `.index.sqlite`、升级备份 `.backup-v5-*`

### 1.2 敏感凭证独立保存（绝不进入工作区或备份清单）
飞书应用密钥（`feishuAppSecret`）、WebDAV 密码（`nasWebdavPass`）以及飞书主人配对凭证（`feishu-pair.json`）均由 `src/secrets-store.mjs` 保存在操作系统的用户安全配置目录中，**与工作区完全物理隔离**：
- **Windows**：`%APPDATA%\geminibot\secrets.json`（写入时执行 `icacls <file> /inheritance:r /grant:r <当前用户>:F`，仅当前系统账户拥有完全访问权，拒绝其他同机账号继承读取）
- **macOS / Linux**：`$XDG_CONFIG_HOME/geminibot/secrets.json`（默认 `~/.config/geminibot/secrets.json`，目录权限 `0700`、文件权限 `0600`）

工作区内仅保留脱敏状态；若旧版本工作区存在历史 `.secrets.local.json`，升级启动时会自动安全迁移至系统目录并清理旧文件内容。同时 `src/nas-sync.mjs` 通过 `SKIP_BASENAMES`（排除 `.secrets.local.json`、`.git` 等固定文件名）及 `shouldSkipSyncPath` / `buildRsyncArgs`（额外排除 `.index.sqlite*` 与 `*.sqlite*`）强制过滤敏感凭证与本地索引库，避免密钥或索引随同步泄露。

---

## 2. 什么数据发给模型 vs 什么数据绝对留在本机

### 2.1 发送范围与额度路径
GeminiBot 不直连任何自建代理服务器；所有 AI 推理均在本机调用已安装的 **Antigravity CLI (`agy`)**，使用你在 Antigravity 客户端中登录账号的内置模型额度：
- **主动对话时**：发送该角色的设定 Prompt、当前线程近期安全消息（按字数预算裁剪）、该角色激活的少数工作记忆、用户已确认且非私密过滤的画像摘要、以及你在本次提问中显式 `# 引用` 的资料文本（如果该篇非私密）。
- **后台按需功能时**：
  - 点击生成周期摘要或「我的画像」整理建议时，仅截取对应时间窗口内的公开非私密素材，包裹在 `<untrusted>` 防注入边界标签中送往模型。
  - **不会全库扫描上传**：所有工作区文件不会全量发送到云端模型；检索依赖本地 SQLite FTS5 完成，仅在前端展示或单条明确引用时参与计算。

### 2.2 `private: true`（仅本地私密）端到端排除保证
任意日记可随时在右侧抽屉顶部或随手记中标记为 `🔒 仅本地私密（不送模型）`（写入 Markdown frontmatter `private: true`）。一旦标记：
1. **搜索排除**：本地 FTS5 索引记录标记 `is_private = 1`；用于 AI Prompt 的资料检索（`excludePrivate: true`）会在 SQL `WHERE is_private = 0` 层硬性过滤，前端主动搜索仍可在本地抽屉查看。
2. **摘要与历史整理排除**：`src/digest-store.mjs` 在汇聚日/周/月/年摘要、随手记上下文与未读总结时强制跳过 `private: true` 文档。
3. **自我画像与重复卡点排除**：`src/persona-store.mjs` 在触发模型分析特征与跨月扫描前跳过私密日记。
4. **手动 `# 引用` 拦截**：即使用户或自动化误将私密日记路径填入当前对话的 `# 引用` 列表，运行期（`src/runner.mjs`）也会主动剥离该引用且拒绝对模型透传正文。
5. **个人画像条目可见性隔离（`privateOnly`）**：在「我的画像」中标为「仅个人可见」的特质条目，仅向个人日常类角色（日记/反思）提供上下文，不会发送给选题师、写作助手等外向/产出类伙伴。

> 额外提示：侧边栏与桌面版内置全局「隐私遮罩」开关（快捷键在 Windows 上 `Ctrl+Shift+H`，macOS 上 `Cmd+Shift+H`），开启后可即时模糊敏感日记标题与画像预览。

---

## 3. 外部知识库只读导入安全规则

在引导流程或 DIY 中关联本地 Obsidian / Markdown 文件夹时（`src/lib/kb-security.mjs`）：
- **严格只读**：只索引摘要与搜索倒排，**永不修改、移动或写入**你的原始外部笔记库文件。
- **反逃逸与系统防护**：执行 `lstat` 与真实路径 `realpath` 一致性校验，禁止软链接（Symlink）及 Windows Junction 目录逃逸；拒绝 `/`、`C:\`、`C:\Windows`、`/etc`、`/usr`、`/System` 等磁盘根目录与操作系统敏感路径。
- **体积与数量限制**：单次导入有安全上限控制（默认最多 200 篇、单篇不超过 512 KB），防止误选庞大媒体库导致内存或磁盘索引失控。

---

## 4. 远程通信安全（飞书 & NAS）

### 4.1 飞书长连接认证与权限收紧
- **6 位一次性配对码**：飞书机器人即使拿到消息，若发送人不在 `ownerOpenIds` 白名单内，必须先在桌面端「DIY → 连飞书」生成有时效限制的 6 位随机配对码，并在 **显式私聊（`p2p`）** 中发送配对成功才绑定主人。
- **默认禁止群聊唤醒**：`allowGroupChat` 默认关闭（`false`），陌生人或未授权群聊触发会被直接拦截拒绝；所有来自飞书的外部文本都标记为 `isUntrustedInput: true`，防止外部消息通过群聊或转发夹带注入系统指令。

### 4.2 NAS 零删除同步与 TLS 校验
- **绝对零删除原则**：无论是挂载目录拷贝、WebDAV 上传还是 SSH/rsync 同步，均遵循本地增量覆盖或增量同步，**绝不在任何模式下发出远端清理/批量覆盖危险命令**，并在配置异常时拒绝继续。
- **WebDAV 证书校验**：支持填入自签名 HTTPS 服务的 **64 位 SHA-256 证书指纹锁定**（`tlsCertFingerprint`），防止局域网/公网中间人劫持；使用明文 `http://` 且携带账密时主动提示安全警告。
- **Markdown 外链防护**：前端（`src/ui/markdown.js`）仅允许渲染 `http://`、`https://` 及受控的本地相对/data 协议，严禁脚本协议，且聊天中的第三方远程图片默认折叠为手动点击加载（防止追踪像素泄露本机 IP）。
