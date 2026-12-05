import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { APP_VERSION } from "../src/lib/version.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const errors = [];

function toPosixRel(filePath) {
  return path.relative(ROOT_DIR, filePath).split(path.sep).join("/");
}

function walkFiles(dir, predicate, { ignoreDirs = new Set(["node_modules", ".git", "bin"]) } = {}) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isDirectory()) {
      if (!ignoreDirs.has(ent.name)) {
        out.push(...walkFiles(path.join(dir, ent.name), predicate, { ignoreDirs }));
      }
    } else if (ent.isFile()) {
      const full = path.join(dir, ent.name);
      if (predicate(full, ent.name)) out.push(full);
    }
  }
  return out;
}

// a) 语法检查：对 src/、scripts/、test/ 下所有 .mjs/.js 做 node --check（无顶层执行副作用）
const codeDirs = ["src", "scripts", "test"].map((d) => path.join(ROOT_DIR, d));
const jsFiles = codeDirs.flatMap((d) => walkFiles(d, (_, name) => /\.(mjs|js)$/.test(name)));
for (const file of jsFiles) {
  try {
    execFileSync(process.execPath, ["--check", file], { stdio: "pipe" });
  } catch (err) {
    const detail = err.stderr?.toString("utf-8").trim() || err.message;
    errors.push(`[语法检查] ${toPosixRel(file)}: ${detail}`);
  }
}

// b) 版本一致性检查：package.json、plugin.json、src/lib/version.mjs 必须一致，且禁止残留硬编码 5.0.0
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf-8"));
const plugin = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "plugin.json"), "utf-8"));
if (!APP_VERSION || pkg.version !== APP_VERSION || plugin.version !== APP_VERSION) {
  errors.push(
    `[版本一致性] package.json(${pkg.version}) / plugin.json(${plugin.version}) / version.mjs(${APP_VERSION}) 不一致`
  );
}

for (const rel of ["src/server-src.mjs", "src/client.js"]) {
  const content = fs.readFileSync(path.join(ROOT_DIR, rel), "utf-8");
  if (/["']5\.0\.0["']/.test(content)) {
    errors.push(`[版本残留] ${rel} 中仍存在硬编码 "5.0.0"`);
  }
  if (!content.includes("APP_VERSION")) {
    errors.push(`[版本引用] ${rel} 未引用 APP_VERSION`);
  }
}

// c) .sh 文件不得包含 \r\n
const shFiles = walkFiles(ROOT_DIR, (_, name) => name.endsWith(".sh"));
for (const shFile of shFiles) {
  const buf = fs.readFileSync(shFile);
  if (buf.includes(Buffer.from("\r\n")) || buf.includes(0x0d)) {
    errors.push(`[行尾检查] ${toPosixRel(shFile)} 包含 CRLF/CR 回车符，必须使用 LF`);
  }
}

// d) 禁止裸 marked.parse（仅 src/ui/markdown.js 允许封装调用）
for (const file of jsFiles) {
  const rel = toPosixRel(file);
  if (rel === "scripts/lint.mjs" || rel === "src/ui/markdown.js") continue;
  const content = fs.readFileSync(file, "utf-8");
  const matches = content.match(/\bmarked\.parse\b/g) || [];
  if (matches.length) {
    errors.push(
      `[安全规范] ${rel} 禁止直接使用裸 marked.parse，请改用 src/ui/markdown.js 的 renderMd（共 ${matches.length} 处）`
    );
  }
}

// e) 禁止 process.env.HOME
// TODO(Phase 4): 完成跨平台路径解析改造后，移除 persona-store.mjs 中的 process.env.HOME 基线豁免。
const ENV_HOME_BASELINE = new Map([["src/persona-store.mjs", 1]]);
for (const file of jsFiles) {
  const rel = toPosixRel(file);
  if (rel === "scripts/lint.mjs") continue;
  const content = fs.readFileSync(file, "utf-8");
  const matches = content.match(/\bprocess\.env\.HOME\b/g) || [];
  if (!matches.length) continue;
  const allowed = ENV_HOME_BASELINE.get(rel);
  if (allowed === undefined) {
    errors.push(`[跨平台规范] ${rel} 禁止使用 process.env.HOME，请使用 os.homedir()（共 ${matches.length} 处）`);
  } else if (matches.length > allowed) {
    errors.push(`[跨平台规范] ${rel} 中 process.env.HOME 数量 (${matches.length}) 超出 Phase 4 前基线 (${allowed})`);
  }
}

// f) Phase 2 数据可靠性规范：禁止 src/ 中在 storage.mjs 之外直接使用裸 fs.rename / renameSync 或绕过 withFileLock 直接引入 proper-lockfile
for (const file of jsFiles) {
  const rel = toPosixRel(file);
  if (!rel.startsWith("src/") || rel === "src/lib/storage.mjs") continue;
  const content = fs.readFileSync(file, "utf-8");
  if (/\b(?:fs|fsSync|promises)\.rename\s*\(|\brenameSync\s*\(/.test(content)) {
    errors.push(`[存储规范] ${rel} 禁止裸调用 rename/renameSync，请使用 src/lib/storage.mjs 的 renameWithRetry 或 atomicWrite*`);
  }
  if (/["']proper-lockfile["']/.test(content)) {
    errors.push(`[锁规范] ${rel} 禁止直接引入 proper-lockfile，请统一使用 src/lib/storage.mjs 的 withFileLock`);
  }
}

// g) Phase 2 NAS 安全规范：禁止 rsync 使用 --delete 危险参数
{
  const nasRel = "src/nas-sync.mjs";
  const nasContent = fs.readFileSync(path.join(ROOT_DIR, nasRel), "utf-8");
  if (/["']--delete["']/.test(nasContent)) {
    errors.push(`[备份规范] ${nasRel} 禁止使用 rsync --delete，请改用 --backup --backup-dir 保留旧版本`);
  }
}

if (errors.length) {
  console.error("❌ 静态检查未通过：\n" + errors.map((e) => `  - ${e}`).join("\n"));
  process.exit(1);
}

console.log(
  `✅ 静态检查通过：已校验 ${jsFiles.length} 个 JS/MJS 文件、${shFiles.length} 个 SH 文件，版本统一为 ${APP_VERSION}`
);
