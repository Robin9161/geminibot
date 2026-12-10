import { execFileSync } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

const [nodeMajor, nodeMinor] = process.versions.node.split(".").map((n) => Number(n) || 0);
if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 5)) {
  console.error(
    `❌ 当前 Node.js 版本为 v${process.versions.node}，GeminiBot v6 需要 Node.js >= 22.5.0（需支持 node:sqlite）。请升级 Node.js 后重试。`
  );
  process.exit(1);
}

const PLUGIN_DIR =
  process.env.ANTIGRAVITY_PLUGIN_DIR ||
  path.join(os.homedir(), ".gemini", "config", "plugins", "geminibot");

if (!fsSync.existsSync(path.join(ROOT_DIR, "node_modules"))) {
  console.log("Installing npm dependencies...");
  if (process.platform === "win32") {
    execFileSync("cmd.exe", ["/d", "/s", "/c", "npm.cmd", "install", "--no-audit", "--no-fund"], {
      cwd: ROOT_DIR,
      stdio: "inherit",
    });
  } else {
    execFileSync("npm", ["install", "--no-audit", "--no-fund"], {
      cwd: ROOT_DIR,
      stdio: "inherit",
    });
  }
}

console.log(`Building GeminiBot Studio -> ${path.join(PLUGIN_DIR, "bin")}`);
execFileSync(process.execPath, [path.join(__dirname, "build.mjs")], {
  cwd: ROOT_DIR,
  stdio: "inherit",
  env: { ...process.env, GEMINIBOT_OUT_BIN: path.join(PLUGIN_DIR, "bin") },
});

await fs.mkdir(path.join(PLUGIN_DIR, "assets"), { recursive: true });
await fs.copyFile(path.join(ROOT_DIR, "plugin.json"), path.join(PLUGIN_DIR, "plugin.json"));
const targetMcpCfg = path.join(PLUGIN_DIR, "mcp_config.json");
if (!fsSync.existsSync(targetMcpCfg)) {
  await fs.copyFile(path.join(ROOT_DIR, "mcp_config.json"), targetMcpCfg);
} else {
  console.log(`   Preserved existing mcp_config.json at: ${targetMcpCfg}`);
}
await fs.copyFile(path.join(ROOT_DIR, "assets", "logo.svg"), path.join(PLUGIN_DIR, "assets", "logo.svg"));

console.log(`\n✅ GeminiBot plugin installed at: ${PLUGIN_DIR}`);
console.log(`   Default workspace will initialize at: ${process.env.GEMINIBOT_WORKSPACE || path.join(os.homedir(), "GeminiBot-Workspace")}`);
console.log("   Please enable or reload GeminiBot in Antigravity Plugins Manager.");
