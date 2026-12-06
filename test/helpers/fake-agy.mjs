import { spawn as nodeSpawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const FAKE_AGY_SCRIPT = `import fs from "node:fs";

const args = process.argv.slice(2);
let mode = process.env.FAKE_AGY_MODE || "stream_json";
let convId = process.env.FAKE_AGY_CONV_ID || "conv-fake-001";
let responseText = process.env.FAKE_AGY_RESPONSE || "你好，这是来自 fake-agy 的模拟回复。";
let delayMs = Number(process.env.FAKE_AGY_DELAY_MS || 0);
let exitCode = Number(process.env.FAKE_AGY_EXIT_CODE || 1);
let usageOutput = process.env.FAKE_AGY_USAGE_TEXT || "";
let helpOutput = process.env.FAKE_AGY_HELP_TEXT || "";

if (process.env.FAKE_AGY_CONFIG && fs.existsSync(process.env.FAKE_AGY_CONFIG)) {
  try {
    const cfg = JSON.parse(fs.readFileSync(process.env.FAKE_AGY_CONFIG, "utf-8"));
    if (cfg.mode) mode = cfg.mode;
    if (cfg.convId) convId = cfg.convId;
    if (cfg.responseText !== undefined) responseText = cfg.responseText;
    if (cfg.delayMs !== undefined) delayMs = Number(cfg.delayMs);
    if (cfg.exitCode !== undefined) exitCode = Number(cfg.exitCode);
    if (cfg.usageOutput !== undefined) usageOutput = cfg.usageOutput;
    if (cfg.helpOutput !== undefined) helpOutput = cfg.helpOutput;
  } catch (err) {
    process.stderr.write("Invalid FAKE_AGY_CONFIG: " + err.message + "\\n");
    process.exit(2);
  }
}

process.on("SIGTERM", () => {
  process.exit(143);
});

if (args.includes("--version") || args.includes("-v")) {
  process.stdout.write("agy 1.0.0\\n");
  process.exit(0);
}

if (args.includes("--help") || args.includes("-h")) {
  const txt =
    helpOutput ||
    [
      "agy 1.0.0",
      "Usage of fake-agy:",
      "  --add-dir                       Add a directory to the workspace",
      "  --conversation                  Resume a previous conversation by ID",
      "  --effort                        Reasoning effort level (low, medium, high)",
      "  --model                         Model identifier to use",
      "  --output-format                 Output format (text, stream-json)",
      "  -p, --print                     Run a single prompt non-interactively",
      "  -r                              Short alias for resume conversation",
      "  --sandbox                       Run in a sandbox",
    ].join("\\n") + "\\n";
  process.stdout.write(txt);
  process.exit(0);
}

if (args.includes("usage")) {
  if (mode === "usage_empty") {
    process.exit(0);
  }
  if (mode === "auth_required") {
    process.stderr.write("Authentication required. Please visit the URL https://example.com/auth\\n");
    process.exit(1);
  }
  const txt =
    usageOutput ||
    [
      "Gemini Models Weekly Limit Remaining 85%",
      "Gemini Models Five Hour Limit Remaining 90%",
      "Claude and GPT models Weekly Limit Remaining 72%",
      "Claude and GPT models Five Hour Limit Remaining 88%",
    ].join("\\n") + "\\n";
  process.stdout.write(txt);
  process.exit(0);
}

if (mode === "auth_required") {
  process.stdout.write("Authentication required. Please visit the URL https://example.com/login\\n");
  process.stderr.write("Waiting for authentication...\\n");
  setTimeout(() => process.exit(1), 50);
} else if (mode === "partial_timeout") {
  const waitMs = delayMs > 0 ? delayMs : 60000;
  const partialText = process.env.FAKE_AGY_PARTIAL_TEXT || responseText || "已产出的半截流式结果";
  const mid = Math.max(1, Math.floor(partialText.length / 2));
  const p1 = partialText.slice(0, mid);
  const p2 = partialText.slice(mid);
  process.stdout.write(
    JSON.stringify({
      event: "step_update",
      step_update: { conversation_id: convId, step_type: "agent_response", text_delta: p1 },
    }) + "\\n"
  );
  if (p2) {
    process.stdout.write(
      JSON.stringify({
        event: "step_update",
        step_update: { conversation_id: convId, step_type: "agent_response", text_delta: p2 },
      }) + "\\n"
    );
  }
  setTimeout(() => {
    process.stdout.write(
      JSON.stringify({ event: "result", result: { conversation_id: convId, response: "late", argv: args } }) + "\\n"
    );
    process.exit(0);
  }, waitMs);
} else if (mode === "timeout") {
  const waitMs = delayMs > 0 ? delayMs : 60000;
  setTimeout(() => {
    process.stdout.write(
      JSON.stringify({ event: "result", result: { conversation_id: convId, response: "late", argv: args } }) + "\\n"
    );
    process.exit(0);
  }, waitMs);
} else if (mode === "error") {
  process.stderr.write(process.env.FAKE_AGY_STDERR || "fake-agy simulated error\\n");
  process.exit(exitCode);
} else {
  const emit = () => {
    const mid = Math.max(1, Math.floor(responseText.length / 2));
    const part1 = responseText.slice(0, mid);
    const part2 = responseText.slice(mid);
    const lines = [
      {
        event: "step_update",
        step_update: { conversation_id: convId, step_type: "agent_response", text_delta: part1 },
      },
      {
        event: "step_update",
        step_update: { conversation_id: convId, step_type: "agent_response", text_delta: part2 },
      },
      {
        event: "result",
        result: { conversation_id: convId, response: responseText, argv: args },
      },
    ];
    for (const obj of lines) {
      process.stdout.write(JSON.stringify(obj) + "\\n");
    }
    process.exit(0);
  };
  if (delayMs > 0) setTimeout(emit, delayMs);
  else emit();
}
`;

function quoteWinCmdArg(arg) {
  const s = String(arg);
  if (s === "") return '""';
  if (!/[\s"&|<>^()]/.test(s)) return s;
  return `"${s.replace(/"/g, '\\"')}"`;
}

function findPathValue(obj) {
  if (!obj) return undefined;
  if (obj.PATH !== undefined) return obj.PATH;
  for (const k of Object.keys(obj)) {
    if (k.toLowerCase() === "path") return obj[k];
  }
  return undefined;
}

/**
 * 在临时目录生成跨平台假 agy 可执行文件（Windows .cmd/.bat + node wrapper，POSIX chmod +x）。
 * @param {{ dir?: string, config?: Record<string, any> }} [options]
 */
export async function createFakeAgy(options = {}) {
  const ownsDir = !options.dir;
  const dir = options.dir || (await fs.mkdtemp(path.join(os.tmpdir(), "geminibot-fake-agy-")));
  await fs.mkdir(dir, { recursive: true });

  const scriptPath = path.join(dir, "agy-fake.mjs");
  const posixBinPath = path.join(dir, "agy");
  const cmdPath = path.join(dir, "agy.cmd");
  const batPath = path.join(dir, "agy.bat");
  const configPath = path.join(dir, "fake-agy-config.json");

  await fs.writeFile(scriptPath, FAKE_AGY_SCRIPT, "utf-8");

  // POSIX 可执行脚本（直接使用当前 node 路径确保不依赖 PATH 中的 node）
  const posixScript = `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`;
  await fs.writeFile(posixBinPath, posixScript, "utf-8");
  if (process.platform !== "win32") {
    await fs.chmod(posixBinPath, 0o755);
  }

  // Windows .cmd / .bat wrapper
  const winWrapper = `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`;
  await fs.writeFile(cmdPath, winWrapper, "utf-8");
  await fs.writeFile(batPath, winWrapper, "utf-8");

  if (options.config) {
    await fs.writeFile(configPath, JSON.stringify(options.config, null, 2), "utf-8");
  }

  const binPath = process.platform === "win32" ? cmdPath : posixBinPath;

  function buildEnv(extraEnv = {}) {
    const basePath = findPathValue(extraEnv) ?? findPathValue(process.env) ?? "";
    const merged = {
      ...process.env,
      AGY_BIN: binPath,
      ...(options.config ? { FAKE_AGY_CONFIG: configPath } : {}),
      ...extraEnv,
    };
    // 清理 Windows 下 Path / PATH 等大小写变体，避免环境变量阴影冲突
    for (const key of Object.keys(merged)) {
      if (key.toLowerCase() === "path") {
        delete merged[key];
      }
    }
    merged.PATH = basePath ? `${dir}${path.delimiter}${basePath}` : dir;
    return merged;
  }

  /**
   * 跨平台启动 fake-agy 进程（Windows 经由 cmd.exe /d /s /c 配合外层引号调用 .cmd，POSIX 直接执行）。
   * @param {string[]} args
   * @param {import("node:child_process").SpawnOptions & { useNodeWrapper?: boolean, extraEnv?: Record<string, string> }} [spawnOpts]
   */
  function spawnAgy(args = [], spawnOpts = {}) {
    const { useNodeWrapper = false, extraEnv = {}, env: customEnv, ...restOpts } = spawnOpts;
    const baseEnv = customEnv ? { ...customEnv, ...extraEnv } : extraEnv;
    const env = buildEnv(baseEnv);

    if (useNodeWrapper) {
      return nodeSpawn(process.execPath, [scriptPath, ...args], {
        stdio: ["ignore", "pipe", "pipe"],
        ...restOpts,
        env,
      });
    }
    if (process.platform === "win32") {
      const innerCmd = [quoteWinCmdArg(cmdPath), ...args.map(quoteWinCmdArg)].join(" ");
      return nodeSpawn("cmd.exe", ["/d", "/s", "/c", `"${innerCmd}"`], {
        windowsVerbatimArguments: true,
        stdio: ["ignore", "pipe", "pipe"],
        ...restOpts,
        env,
      });
    }
    return nodeSpawn(posixBinPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      ...restOpts,
      env,
    });
  }

  async function cleanup() {
    if (!ownsDir) return;
    for (let i = 0; i < 6; i++) {
      try {
        if (fsSync.existsSync(dir)) {
          await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
        }
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 60 * (i + 1)));
      }
    }
  }

  return {
    dir,
    binPath,
    posixBinPath,
    cmdPath,
    batPath,
    scriptPath,
    configPath,
    buildEnv,
    spawn: spawnAgy,
    cleanup,
  };
}
