import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const TEST_DIR = path.join(ROOT_DIR, "test");

function collectTestFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTestFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".test.mjs")) {
      results.push(full);
    }
  }
  return results.sort();
}

const testFiles = collectTestFiles(TEST_DIR);
if (!testFiles.length) {
  console.error(`❌ 未在 ${TEST_DIR} 下找到任何 *.test.mjs 测试文件`);
  process.exit(1);
}

const relFiles = testFiles.map((f) => path.relative(ROOT_DIR, f));
console.log(`🧪 运行测试文件 (${relFiles.length} 个): ${relFiles.join(", ")}`);

const res = spawnSync(process.execPath, ["--test", "--test-concurrency=4", ...testFiles], {
  cwd: ROOT_DIR,
  stdio: "inherit",
  env: {
    ...process.env,
    GEMINIBOT_DISABLE_UPDATE_CHECK: process.env.GEMINIBOT_DISABLE_UPDATE_CHECK || "1",
    GEMINIBOT_DISABLE_DAEMON_RESTART: process.env.GEMINIBOT_DISABLE_DAEMON_RESTART || "1",
  },
});

if (res.error) {
  console.error(`❌ 运行测试失败: ${res.error.message}`);
  process.exit(1);
}
process.exit(res.status ?? 1);
