import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { TOOL_SCHEMAS } from "../src/lib/tool-schema.mjs";
import { TOOLS_MANIFEST } from "../src/lib/tools-manifest.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const EXPECTED_TOOL_COUNT = 23;
const errors = [];

const manifestNames = TOOLS_MANIFEST.map((t) => t.name);
const manifestSet = new Set(manifestNames);
const schemaNames = Object.keys(TOOL_SCHEMAS);
const schemaSet = new Set(schemaNames);

if (manifestNames.length !== manifestSet.size) {
  errors.push("TOOLS_MANIFEST 中存在重复工具名");
}
if (manifestNames.length !== EXPECTED_TOOL_COUNT) {
  errors.push(`TOOLS_MANIFEST 工具数量异常：期望 ${EXPECTED_TOOL_COUNT}，实际 ${manifestNames.length}`);
}
if (schemaNames.length !== EXPECTED_TOOL_COUNT) {
  errors.push(`TOOL_SCHEMAS 工具数量异常：期望 ${EXPECTED_TOOL_COUNT}，实际 ${schemaNames.length}`);
}

for (const name of manifestNames) {
  if (!schemaSet.has(name)) {
    errors.push(`TOOLS_MANIFEST 中的工具 "${name}" 缺少对应的 Zod schema`);
  }
}
for (const name of schemaNames) {
  if (!manifestSet.has(name)) {
    errors.push(`TOOL_SCHEMAS 中存在多余工具 "${name}"（未在 TOOLS_MANIFEST 注册）`);
  }
  const schema = TOOL_SCHEMAS[name];
  if (!schema || typeof schema.safeParse !== "function") {
    errors.push(`TOOL_SCHEMAS["${name}"] 不是有效的 Zod schema`);
  }
}

// 静态检查 src/server-src.mjs，确认未绕过 TOOLS_MANIFEST 与 validateToolArgs
const serverSrc = fs.readFileSync(path.join(ROOT_DIR, "src", "server-src.mjs"), "utf-8");
if (!serverSrc.includes("TOOLS_MANIFEST")) {
  errors.push("src/server-src.mjs 未使用共享的 TOOLS_MANIFEST");
}
if (!serverSrc.includes("validateToolArgs")) {
  errors.push("src/server-src.mjs 未调用 validateToolArgs");
}
const listToolsBlock = serverSrc.match(/server\.setRequestHandler\(\s*ListToolsRequestSchema\s*,[\s\S]*?\)\s*\);/);
if (!listToolsBlock || !listToolsBlock[0].includes("TOOLS_MANIFEST")) {
  errors.push("src/server-src.mjs 的 ListToolsRequestSchema 未返回 TOOLS_MANIFEST");
}

if (errors.length) {
  console.error("❌ Schema 一致性检查失败：\n" + errors.map((e) => `  - ${e}`).join("\n"));
  process.exit(1);
}

console.log(`✅ Schema 一致性检查通过：全部 ${manifestNames.length} 个 MCP 工具均与 Zod schema 精确对齐`);
