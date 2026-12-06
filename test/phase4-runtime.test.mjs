import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { JSDOM } from "jsdom";

import { renderModal } from "../src/modals.js";
import { createStarterStore, createStoreManager } from "../src/lib/store-manager.mjs";
import {
  appendCraftMemory,
  formatActiveCraftMemories,
  getBeijingDate,
  getBeijingNow,
  getBeijingWeekday,
  normalizeCraftMemories,
} from "../src/drawer-store.mjs";
import {
  getDaemonStatus,
  installFeishuDaemon,
  resolveDaemonBin,
  uninstallFeishuDaemon,
  WIN_DAEMON_TASK_NAME,
} from "../src/feishu-bridge.mjs";
import {
  buildAgyArgs,
  buildAgySpawnSpec,
  buildBudgetedPrompt,
  formatFriendlyError,
  getAgyEnv,
  getPromptBudgetForBin,
  killProcessTree,
  probeAgyAvailability,
  probeAgyCapabilities,
  resetAgyCaches,
  resolveAgyBin,
  runAgyStream,
} from "../src/lib/agy.mjs";
import { sanitizeMemories } from "../src/lib/pack-import.mjs";
import {
  fetchAgyUsage,
  getUsageSnapshot,
  recordModelUsage,
  resetUsageCache,
  resolveEffectiveModel,
  USAGE_TTL_MS,
} from "../src/lib/quota.mjs";
import {
  createRoutineScheduler,
  getRoutineLockPath,
  shouldAutoTriggerRoutine,
} from "../src/lib/routine-scheduler.mjs";
import {
  getConfiguredTimezone,
  getLocalDate,
  getLocalDayOfWeek,
  getLocalNow,
  getLocalWeekday,
  normalizeLocalParts,
  setConfiguredTimezone,
} from "../src/lib/time.mjs";
import {
  checkSystemHealth,
  findGuestMention,
  routeQuickCapture,
  runBotDmTurn,
  runGroupChatTurn,
  selectGroupQueue,
} from "../src/runner.mjs";
import { renderDiyView } from "../src/view-diy.js";
import { renderTodayView } from "../src/view-today.js";
import { createFakeAgy } from "./helpers/fake-agy.mjs";
import { createTmpWorkspace } from "./helpers/tmp-workspace.mjs";

const ROOT_DIR = path.resolve(import.meta.dirname, "..");

async function startMcpSession({ workspaceDir, env = {}, timeoutMs = 15_000 }) {
  const proc = spawn(process.execPath, [path.join(ROOT_DIR, "src", "server-src.mjs")], {
    env: {
      ...process.env,
      GEMINIBOT_WORKSPACE: workspaceDir,
      GEMINIBOT_APP_HTML: path.join(ROOT_DIR, "README.md"),
      ...env,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let nextId = 1;
  const pending = new Map();
  let buf = "";

  proc.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf-8");
    const lines = buf.split(/\r?\n/);
    buf = lines.pop() || "";
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      try {
        const msg = JSON.parse(t);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const { resolve, timer } = pending.get(msg.id);
          clearTimeout(timer);
          pending.delete(msg.id);
          resolve(msg);
        }
      } catch {}
    }
  });

  function sendRaw(obj) {
    proc.stdin.write(`${JSON.stringify(obj)}\n`);
  }

  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP timeout on ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }

  async function init() {
    const res = await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "phase4-test", version: "1.0.0" },
    });
    sendRaw({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
    return res;
  }

  async function callTool(name, args = {}) {
    return request("tools/call", { name, arguments: args });
  }

  async function close() {
    for (const { timer } of pending.values()) clearTimeout(timer);
    pending.clear();
    try {
      proc.stdin.end();
    } catch {}
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        try { proc.kill("SIGTERM"); } catch {}
        resolve();
      }, 1500);
      proc.once("close", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  return { init, callTool, close };
}

describe("Phase 4 · 运行时与跨平台改造", () => {
  it("1. agy 跨平台探测、能力探测（同时传 --model 与 --effort）、代理探测与 Budget 优先级裁剪", async () => {
    resetAgyCaches();
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gb-agy-probe-"));
    try {
      // 1a. Windows PATH 优先 .exe 再 .cmd
      const winBinDir = path.join(tmpDir, "win-path");
      await fs.mkdir(winBinDir, { recursive: true });
      const winCmd = path.join(winBinDir, "agy.cmd");
      const winExe = path.join(winBinDir, "agy.exe");
      await fs.writeFile(winCmd, "@echo off\r\n", "utf-8");
      await fs.writeFile(winExe, "dummy-exe", "utf-8");

      const fakeHome = path.join(tmpDir, "empty-home");
      await fs.mkdir(fakeHome, { recursive: true });

      const resolvedWin = resolveAgyBin({
        env: { PATH: winBinDir, PATHEXT: ".CMD;.EXE" },
        platform: "win32",
        homedir: fakeHome,
      });
      assert.equal(resolvedWin, winExe, "win32 下扫描 PATH 应优先选择 .exe 而非 .cmd");

      // 1b. AGY_BIN 优先级最高，且未定位到真实文件时 probeAgyAvailability 返回 ok: false
      const resolvedOverride = resolveAgyBin({
        env: { AGY_BIN: winCmd, PATH: winBinDir },
        platform: "win32",
        homedir: fakeHome,
      });
      assert.equal(resolvedOverride, winCmd);
      assert.equal(probeAgyAvailability({ env: { AGY_BIN: winCmd }, platform: "win32", homedir: fakeHome }).ok, true);

      const missingProbe = probeAgyAvailability({
        env: { PATH: path.join(tmpDir, "no-such-dir") },
        platform: "linux",
        homedir: fakeHome,
        existsSync: () => false,
      });
      assert.equal(missingProbe.ok, false);
      assert.equal(missingProbe.bin, "agy");

      // 1c. buildAgySpawnSpec 针对 .mjs / 同名 .exe / npm .js shim / 纯 .cmd 绕行、防注入与 7000 长度限制
      const specMjs = buildAgySpawnSpec(path.join(tmpDir, "agy-fake.mjs"), ["-p", "hi"], { platform: "win32" });
      assert.equal(specMjs.command, process.execPath);
      assert.equal(specMjs.options.shell, false);
      assert.equal(specMjs.options.windowsHide, true);

      // 当 .cmd 同目录存在同名 .exe 时优先绕开 cmd.exe 直接执行 .exe
      const specSiblingExe = buildAgySpawnSpec(winCmd, ["-p", "hello world"], { platform: "win32" });
      assert.equal(specSiblingExe.command, winExe);
      assert.equal(specSiblingExe.options.shell, false);
      assert.equal(specSiblingExe.options.windowsHide, true);

      // npm / Node shim .cmd 绕开 cmd.exe，直接使用 process.execPath 执行且可安全传递 >9000 字符
      const shimDir = path.join(tmpDir, "npm-shim");
      const shimEntry = path.join(shimDir, "node_modules", "agy", "bin", "cli.mjs");
      await fs.mkdir(path.dirname(shimEntry), { recursive: true });
      await fs.writeFile(
        shimEntry,
        'const pIdx = process.argv.indexOf("-p");\nconsole.log(JSON.stringify({ event: "result", result: { response: "len:" + (pIdx !== -1 ? process.argv[pIdx + 1].length : 0) } }));\n',
        "utf-8"
      );
      const shimCmd = path.join(shimDir, "agy.cmd");
      await fs.writeFile(
        shimCmd,
        '@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\agy\\bin\\cli.mjs" %*\r\n',
        "utf-8"
      );
      const specShim = buildAgySpawnSpec(shimCmd, ["-p", "x".repeat(9500)], { platform: "win32" });
      assert.equal(specShim.command, process.execPath);
      assert.equal(specShim.args[0], shimEntry);
      assert.equal(specShim.options.shell, false);
      assert.equal(getPromptBudgetForBin({ bin: shimCmd, platform: "win32" }), 24_000);

      // 纯 .cmd（无同名 .exe、非 Node shim）走 cmd.exe /d /s /c 且强制 <= 7000 字符预算
      const pureCmdDir = path.join(tmpDir, "pure-cmd");
      await fs.mkdir(pureCmdDir, { recursive: true });
      const pureCmd = path.join(pureCmdDir, "dummy.cmd");
      await fs.writeFile(pureCmd, "@echo off\r\necho %*\r\n", "utf-8");
      const specCmd = buildAgySpawnSpec(pureCmd, ["-p", "hello world"], { platform: "win32" });
      assert.equal(specCmd.command, "cmd.exe");
      assert.deepEqual(specCmd.args.slice(0, 3), ["/d", "/s", "/c"]);
      assert.equal(specCmd.options.windowsVerbatimArguments, true);
      assert.equal(specCmd.options.windowsHide, true);
      assert.equal(getPromptBudgetForBin({ bin: pureCmd, platform: "win32" }), 4_000);

      // 纯 .cmd 超 7000 字符必须显式拒绝而不炸 Windows "命令行太长"
      assert.throws(
        () => buildAgySpawnSpec(pureCmd, ["-p", "A".repeat(7500)], { platform: "win32" }),
        (err) => err?.code === "WIN_CMD_TOO_LONG" && /agy\.exe/.test(err.message)
      );

      // 验证注入 payload 不再包含 cmd.exe 可闭合引号的 \"
      const injSpec = buildAgySpawnSpec(pureCmd, ["-p", 'hello " & echo INJECTED_RCE & echo "'], { platform: "win32" });
      assert.ok(injSpec.command.length + injSpec.args.join(" ").length <= 7000);

      if (process.platform === "win32") {
        // 真实 Windows cmd.exe spawn 实测：
        // 1) npm shim 可安全传 >9000 字符不报错
        const shimRun = await runAgyStream({
          prompt: "Z".repeat(9200),
          bin: shimCmd,
          capabilities: { model: false, effort: false, outputFormat: true, resumeFlag: null, sandbox: false, addDir: false },
          cwd: tmpDir,
        });
        assert.equal(shimRun.response, "len:9200");

        // 2) 纯 .cmd 防命令注入 / 防 %OS% 变量展开 / 换行拍平 / 超长预算自动裁剪
        const helperJs = path.join(pureCmdDir, "print-argv.mjs");
        await fs.writeFile(
          helperJs,
          'console.log(JSON.stringify({ event: "result", result: { response: JSON.stringify(process.argv.slice(2)) } }));\n',
          "utf-8"
        );
        const pureNodeForwardCmd = path.join(pureCmdDir, "dummy-forward.cmd");
        await fs.writeFile(
          pureNodeForwardCmd,
          `@echo off\r\n"${process.execPath}" "${helperJs}" --via-cmd %*\r\n`,
          "utf-8"
        );
        const capMinimal = { model: false, effort: false, outputFormat: false, resumeFlag: null, sandbox: false, addDir: false };
        const injPayload = 'hello " & echo INJECTED_RCE & echo "';
        const rInj = await runAgyStream({ prompt: injPayload, bin: pureNodeForwardCmd, capabilities: capMinimal, cwd: tmpDir });
        assert.doesNotMatch(rInj.response, /INJECTED_RCE\r?\n/);
        assert.deepEqual(JSON.parse(rInj.response), ["--via-cmd", "-p", injPayload]);

        const envPayload = "check %OS% %USERNAME%";
        const rEnv = await runAgyStream({ prompt: envPayload, bin: pureNodeForwardCmd, capabilities: capMinimal, cwd: tmpDir });
        assert.deepEqual(JSON.parse(rEnv.response), ["--via-cmd", "-p", envPayload]);

        const nlPayload = "line1\r\n& echo INJECTED_NL";
        const rNl = await runAgyStream({ prompt: nlPayload, bin: pureNodeForwardCmd, capabilities: capMinimal, cwd: tmpDir });
        assert.deepEqual(JSON.parse(rNl.response), ["--via-cmd", "-p", "line1 & echo INJECTED_NL"]);

        const rLong = await runAgyStream({ prompt: "Q".repeat(9200), bin: pureNodeForwardCmd, capabilities: capMinimal, cwd: tmpDir });
        const longArgv = JSON.parse(rLong.response);
        assert.equal(longArgv[0], "--via-cmd");
        assert.ok(longArgv[2].length < 7000 && longArgv[2].length > 1000, "纯 .cmd 超限应安全裁剪而不报命令行太长");
      }

      const specExe = buildAgySpawnSpec(winExe, ["-p", "hi"], { platform: "win32" });
      assert.equal(specExe.command, winExe);
      assert.equal(specExe.options.shell, false);
      assert.equal(specExe.options.windowsHide, true);

      // 1d. 能力探测按 (bin, mtime) 缓存隔离，且 --model 与 --effort 同时传递
      const fake1 = await createFakeAgy();
      const fake2 = await createFakeAgy({
        config: {
          helpOutput: "Usage:\n  --conversation  Resume by id\n  --print         Print\n  --sandbox       Sandbox\n",
        },
      });
      try {
        const caps1 = await probeAgyCapabilities({
          bin: fake1.scriptPath,
          env: fake1.buildEnv(),
        });
        assert.equal(caps1.probedOk, true);
        assert.equal(caps1.model, true);
        assert.equal(caps1.effort, true);
        assert.equal(caps1.outputFormat, true);
        assert.equal(caps1.resumeFlag, "-r");
        assert.equal(caps1.sandbox, true);
        assert.equal(caps1.addDir, true);

        const caps2 = await probeAgyCapabilities({
          bin: fake2.scriptPath,
          env: fake2.buildEnv(),
        });
        assert.equal(caps2.probedOk, true);
        assert.equal(caps2.model, false);
        assert.equal(caps2.effort, false);
        assert.equal(caps2.resumeFlag, "--conversation");

        // 同路径重写修改 mtime 后应重新探测
        const oldCaps2 = await probeAgyCapabilities({ bin: fake2.scriptPath, env: fake2.buildEnv() });
        assert.equal(oldCaps2.model, false);
        await fs.writeFile(
          fake2.scriptPath,
          (await fs.readFile(fake2.scriptPath, "utf-8")) + "\n// mtime-bump\n",
          "utf-8"
        );
        const future = new Date(Date.now() + 5000);
        await fs.utimes(fake2.scriptPath, future, future);
        const refreshedCaps2 = await probeAgyCapabilities({
          bin: fake2.scriptPath,
          env: {
            ...fake2.buildEnv(),
            FAKE_AGY_CONFIG: "",
            FAKE_AGY_HELP_TEXT: "  --model\n  --effort\n  --conversation\n",
          },
        });
        assert.equal(refreshedCaps2.model, true);
        assert.equal(refreshedCaps2.effort, true);

        // 验证 runAgyStream 真实同时传递 --model 与 --effort，且所有选项严格置于 -p 位置参数之前
        const builtArgs = buildAgyArgs({
          prompt: "test",
          resumeSessionId: "conv-1",
          modelId: "gemini-4-neon-high",
          effort: "high",
          addDirs: [tmpDir],
          capabilities: caps1,
        });
        assert.ok(builtArgs.includes("--model"));
        assert.ok(builtArgs.includes("--effort"));
        const pArgIdx = builtArgs.indexOf("-p");
        assert.equal(pArgIdx, builtArgs.length - 2, "-p 必须位于倒数第二位，紧接最终提示词");
        assert.equal(builtArgs[builtArgs.length - 1], "test");
        for (const opt of ["-r", "--output-format", "--sandbox", "--model", "--effort", "--add-dir"]) {
          const idx = builtArgs.indexOf(opt);
          assert.ok(idx !== -1 && idx < pArgIdx, `选项 ${opt} 必须严格排在 -p 位置参数之前`);
        }

        // 防护以 "-" 开头的提示词，防止被 Go flag 误判为未定义选项
        const dashPromptArgs = buildAgyArgs({ prompt: "- 列出三点", capabilities: caps1 });
        assert.equal(dashPromptArgs[dashPromptArgs.length - 2], "-p");
        assert.ok(!dashPromptArgs[dashPromptArgs.length - 1].startsWith("-"), "提示词首字符不可为 '-'");
        assert.match(dashPromptArgs[dashPromptArgs.length - 1], /^\s+- 列出三点$/);

        // 防 --model 档位后缀与 --effort 冲突
        const conflictLow = buildAgyArgs({ prompt: "test", modelId: "gemini-4-neon-low", effort: "medium", capabilities: caps1 });
        assert.ok(conflictLow.includes("--model"));
        assert.equal(conflictLow[conflictLow.indexOf("--model") + 1], "gemini-4-neon-low");
        assert.equal(conflictLow.includes("--effort"), false, "带 -low 后缀且 effort=medium 冲突时必须省略 --effort");

        const conflictOpus = buildAgyArgs({ prompt: "test", modelId: "claude-opus-5-5-high", effort: "low", capabilities: caps1 });
        assert.ok(conflictOpus.includes("--model"));
        assert.equal(conflictOpus[conflictOpus.indexOf("--model") + 1], "claude-opus-5-5-high");
        assert.equal(conflictOpus.includes("--effort"), false, "带 -high 后缀且 effort=low 冲突时必须省略 --effort");

        const matchedHigh = buildAgyArgs({ prompt: "test", modelId: "gemini-4-neon-high", effort: "high", capabilities: caps1 });
        assert.ok(matchedHigh.includes("--model"));
        assert.ok(matchedHigh.includes("--effort"));
        assert.equal(matchedHigh[matchedHigh.indexOf("--effort") + 1], "high");

        const customUnsuffixed = buildAgyArgs({ prompt: "test", modelId: "custom-model-v1", effort: "medium", capabilities: caps1 });
        assert.ok(customUnsuffixed.includes("--model"));
        assert.ok(customUnsuffixed.includes("--effort"));
        assert.equal(customUnsuffixed[customUnsuffixed.indexOf("--effort") + 1], "medium");

        const noModelArgs = buildAgyArgs({ prompt: "test", modelId: null, effort: "low", capabilities: caps1 });
        assert.equal(noModelArgs.includes("--model"), false);
        assert.ok(noModelArgs.includes("--effort"));
        assert.equal(noModelArgs[noModelArgs.indexOf("--effort") + 1], "low");

        const noModelCapArgs = buildAgyArgs({
          prompt: "test",
          modelId: "gemini-4-neon-low",
          effort: "medium",
          capabilities: { ...caps1, model: false },
        });
        assert.equal(noModelCapArgs.includes("--model"), false);
        assert.ok(noModelCapArgs.includes("--effort"), "caps.model=false 不传 --model 时不应抑制 --effort");
        assert.equal(noModelCapArgs[noModelCapArgs.indexOf("--effort") + 1], "medium");

        const conflictXhigh = buildAgyArgs({ prompt: "test", modelId: "gemini-4-neon-xhigh", effort: "medium", capabilities: caps1 });
        assert.equal(conflictXhigh.includes("--effort"), false, "-xhigh 与 medium 冲突时必须省略 --effort");
        const matchedXhigh = buildAgyArgs({ prompt: "test", modelId: "gemini-4-neon-xhigh", effort: "xhigh", capabilities: caps1 });
        assert.equal(matchedXhigh[matchedXhigh.indexOf("--effort") + 1], "xhigh");

        const conflictMax = buildAgyArgs({ prompt: "test", modelId: "custom-model-max", effort: "low", capabilities: caps1 });
        assert.equal(conflictMax.includes("--effort"), false, "-max 与 low 冲突时必须省略 --effort");
        const matchedMax = buildAgyArgs({ prompt: "test", modelId: "custom-model-max", effort: "max", capabilities: caps1 });
        assert.equal(matchedMax[matchedMax.indexOf("--effort") + 1], "max");

        const ws = await createTmpWorkspace();
        try {
          const streamRes = await runAgyStream({
            prompt: "同时传模型和推理强度",
            modelId: "gemini-4-neon-high",
            effort: "high",
            bin: fake1.scriptPath,
            env: fake1.buildEnv({ FAKE_AGY_RESPONSE: "双参数验证成功" }),
            cwd: ws.dir,
          });
          assert.equal(streamRes.response, "双参数验证成功");
        } finally {
          await ws.cleanup();
        }
      } finally {
        await fake1.cleanup();
        await fake2.cleanup();
      }

      // 1e. 跨平台代理探测（win32 reg & darwin scutil & env 优先）
      const envDirect = getAgyEnv({
        env: { HTTPS_PROXY: "http://10.0.0.2:3128" },
        platform: "win32",
        execFileSyncFn: () => {
          throw new Error("should not call reg when env proxy already set");
        },
      });
      assert.equal(envDirect.HTTPS_PROXY, "http://10.0.0.2:3128");

      const envWinSplit = getAgyEnv({
        env: {},
        platform: "win32",
        execFileSyncFn: () =>
          [
            "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
            "    ProxyEnable    REG_DWORD    0x1",
            "    ProxyServer    REG_SZ    http=127.0.0.1:8080;https=127.0.0.1:8443",
          ].join("\r\n"),
      });
      assert.equal(envWinSplit.HTTP_PROXY, "http://127.0.0.1:8080");
      assert.equal(envWinSplit.HTTPS_PROXY, "http://127.0.0.1:8443");

      const envWinDisabled = getAgyEnv({
        env: {},
        platform: "win32",
        execFileSyncFn: () => "    ProxyEnable    REG_DWORD    0x0\r\n    ProxyServer    REG_SZ    127.0.0.1:7890\r\n",
      });
      assert.equal(envWinDisabled.HTTPS_PROXY, undefined);

      // 空 ProxyServer 后紧跟 ProxyOverride 时绝不跨行误吞
      const envWinEmptyServer = getAgyEnv({
        env: {},
        platform: "win32",
        execFileSyncFn: () =>
          [
            "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
            "    ProxyEnable    REG_DWORD    0x1",
            "    ProxyServer    REG_SZ    ",
            "    ProxyOverride    REG_SZ    <local>",
          ].join("\r\n"),
      });
      assert.equal(envWinEmptyServer.HTTPS_PROXY, undefined);
      assert.equal(envWinEmptyServer.HTTP_PROXY, undefined);

      const envDarwin = getAgyEnv({
        env: {},
        platform: "darwin",
        execFileSyncFn: () => "HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7890\n",
      });
      assert.equal(envDarwin.HTTPS_PROXY, "http://127.0.0.1:7890");

      // 1f. buildBudgetedPrompt 预算控制、严格裁剪优先级、<untrusted> 闭合保护与 tail 标记
      const budgeted = buildBudgetedPrompt(
        {
          base: "BASE_SYSTEM_PROMPT",
          history: "H".repeat(250),
          kb: "K".repeat(250),
          refs: "R".repeat(250),
          attachments: "A".repeat(250),
          canvas: "C".repeat(250),
          tail: "TAIL_USER_QUESTION",
        },
        { maxChars: 650 }
      );
      assert.ok(budgeted.prompt.length <= 650, `应严格不超过 650 字符，实际 ${budgeted.prompt.length}`);
      assert.ok(budgeted.prompt.includes("BASE_SYSTEM_PROMPT"));
      assert.ok(budgeted.prompt.includes("TAIL_USER_QUESTION"));
      // 优先裁掉 history 和 kb，保留更靠后的 canvas
      assert.equal(budgeted.truncatedSections[0], "history");
      assert.equal(budgeted.truncatedSections[1], "kb");
      assert.ok(budgeted.prompt.includes("CCCC"), "优先级靠后的 canvas 应优先保留");

      // 截断 refs/attachments 时绝不破坏 <untrusted>...</untrusted> 闭合配对，且兜底切割记录 tail
      const untrustedBudget = buildBudgetedPrompt(
        {
          base: "BASE_SYS",
          refs: `<untrusted source="ref">\n${"X".repeat(420)}\n</untrusted>`,
          tail: "TAIL_END",
        },
        { maxChars: 240 }
      );
      assert.ok(untrustedBudget.prompt.length <= 240);
      assert.ok(untrustedBudget.truncatedSections.includes("refs"));
      const opens = (untrustedBudget.prompt.match(/<untrusted\b/g) || []).length;
      const closes = (untrustedBudget.prompt.match(/<\/untrusted>/g) || []).length;
      assert.equal(opens, 1, "截断后应保留 refs 的 <untrusted> 首段");
      assert.equal(opens, closes, "截断后 <untrusted> 与 </untrusted> 必须保持严格成对闭合");

      const tailCutBudget = buildBudgetedPrompt(
        {
          base: "BASE_SYS",
          refs: `<untrusted source="ref">\n${"R".repeat(80)}\n</untrusted>`,
          tail: `<untrusted source="user">${"Y".repeat(320)}</untrusted>`,
        },
        { maxChars: 180 }
      );
      assert.ok(tailCutBudget.prompt.length <= 180);
      assert.ok(tailCutBudget.truncatedSections.includes("tail"), "触发末尾兜底切割时应记入 tail");
      assert.equal(
        (tailCutBudget.prompt.match(/<untrusted\b/g) || []).length,
        (tailCutBudget.prompt.match(/<\/untrusted>/g) || []).length,
        "兜底切割后 <untrusted> 标签仍必须闭合"
      );
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("2. 进程树清理与 runAgyStream 超时保留部分流式输出 (partial: true)", async () => {
    // 2a. killProcessTree 跨平台命令构造（win32 taskkill & posix 进程组 -pid）
    let taskkillCall = null;
    const fakeProcWin = { pid: 43210, kill: () => {} };
    await killProcessTree(fakeProcWin, {
      platform: "win32",
      execFileFn: (cmd, args, _opts, cb) => {
        taskkillCall = { cmd, args };
        cb(null);
      },
    });
    assert.equal(taskkillCall.cmd, "taskkill");
    assert.deepEqual(taskkillCall.args, ["/PID", "43210", "/T", "/F"]);

    const posixSignals = [];
    const fakeProcPosix = new EventEmitter();
    fakeProcPosix.pid = 54321;
    fakeProcPosix.exitCode = null;
    fakeProcPosix.signalCode = null;
    fakeProcPosix.kill = (sig) => posixSignals.push(["proc", sig]);
    await killProcessTree(fakeProcPosix, {
      platform: "linux",
      graceMs: 30,
      killFn: (pid, sig) => posixSignals.push([pid, sig]),
    });
    assert.deepEqual(posixSignals[0], [-54321, "SIGTERM"]);
    assert.deepEqual(posixSignals[1], [-54321, "SIGKILL"]);

    // 2b. runAgyStream 使用 fake-agy partial_timeout 快速超时保留部分输出
    const ws = await createTmpWorkspace();
    const fake = await createFakeAgy();
    try {
      const partialRes = await runAgyStream({
        prompt: "测试流式部分超时",
        bin: fake.scriptPath,
        env: fake.buildEnv({
          FAKE_AGY_MODE: "partial_timeout",
          FAKE_AGY_PARTIAL_TEXT: "流式已输出前半段核心结论",
          FAKE_AGY_CONV_ID: "conv-partial-1",
          FAKE_AGY_DELAY_MS: "25000",
        }),
        cwd: ws.dir,
        timeoutMs: 220,
      });
      assert.equal(partialRes.partial, true);
      assert.equal(partialRes.timedOut, true);
      assert.equal(partialRes.conversationId, "conv-partial-1");
      assert.equal(partialRes.response, "流式已输出前半段核心结论");

      // 无任何流式输出的纯超时仍应明确 reject
      await assert.rejects(
        () =>
          runAgyStream({
            prompt: "测试纯超时",
            bin: fake.scriptPath,
            env: fake.buildEnv({ FAKE_AGY_MODE: "timeout", FAKE_AGY_DELAY_MS: "25000" }),
            cwd: ws.dir,
            timeoutMs: 180,
          }),
        /超时/
      );

      // runBotDmTurn 超时应附带 partial: true 与对应 badge
      const store = {
        studio: { defaultModel: "gemini-4-neon-medium", userProfile: { nickname: "你" } },
        bots: [{ id: "bot-partial", name: "测试助手", drawerKind: "none", memories: [] }],
      };
      const threads = { "bot-partial": [{ id: "u-1", sender: "user", text: "你好" }] };
      const prevBin = process.env.AGY_BIN;
      const prevMode = process.env.FAKE_AGY_MODE;
      const prevPartial = process.env.FAKE_AGY_PARTIAL_TEXT;
      const prevDelay = process.env.FAKE_AGY_DELAY_MS;
      process.env.AGY_BIN = fake.scriptPath;
      process.env.FAKE_AGY_MODE = "partial_timeout";
      process.env.FAKE_AGY_PARTIAL_TEXT = "超时前的部分有效回答";
      process.env.FAKE_AGY_DELAY_MS = "25000";
      try {
        const activeJobs = new Map();
        const okRun = await runBotDmTurn({
          store,
          threads,
          persistStore: async () => {},
          activeJobs,
          botId: "bot-partial",
          userText: "你好",
          userMsgId: "u-1",
          timeoutMs: 220,
        });
        assert.equal(okRun, true);
        const savedBotMsg = threads["bot-partial"].at(-1);
        assert.equal(savedBotMsg.partial, true);
        assert.equal(savedBotMsg.badge, "⏱️ 超时已保留部分输出");
        assert.equal(savedBotMsg.text, "超时前的部分有效回答");
      } finally {
        if (prevBin === undefined) delete process.env.AGY_BIN; else process.env.AGY_BIN = prevBin;
        if (prevMode === undefined) delete process.env.FAKE_AGY_MODE; else process.env.FAKE_AGY_MODE = prevMode;
        if (prevPartial === undefined) delete process.env.FAKE_AGY_PARTIAL_TEXT; else process.env.FAKE_AGY_PARTIAL_TEXT = prevPartial;
        if (prevDelay === undefined) delete process.env.FAKE_AGY_DELAY_MS; else process.env.FAKE_AGY_DELAY_MS = prevDelay;
      }

      // 2c. 跨平台错误提示不含 Mac 独占钥匙串话术，且取消状态防启动竞态
      const friendly = formatFriendlyError("AUTH_REQUIRED");
      assert.doesNotMatch(friendly, /钥匙串|Mac/);
      assert.match(friendly, /agy/);

      const preCancelledJob = { cancelled: true };
      await assert.rejects(
        () =>
          runAgyStream({
            prompt: "已提前取消不应 spawn",
            bin: fake.scriptPath,
            env: fake.buildEnv(),
            cwd: ws.dir,
            job: preCancelledJob,
          }),
        /STOPPED/
      );

      // 异步 probe 期间取消 job 也必须拒绝 spawn 抛 STOPPED
      const raceJob = { cancelled: false };
      setTimeout(() => {
        raceJob.cancelled = true;
      }, 0);
      await assert.rejects(
        () =>
          runAgyStream({
            prompt: "探测竞态取消不应 spawn",
            bin: fake.scriptPath,
            env: fake.buildEnv(),
            cwd: ws.dir,
            job: raceJob,
          }),
        /STOPPED/
      );
    } finally {
      await fake.cleanup();
      await ws.cleanup();
    }
  });

  it("3. quota 模块：3分钟 TTL、usage_empty->local_counter 降级、双限制与目标池保护、四类计数", async () => {
    resetUsageCache();
    const fake = await createFakeAgy();
    try {
      // 3a. usage_empty 降级为 local_counter 且 quotaKnown: false
      const emptyUsage = await fetchAgyUsage({
        force: true,
        bin: fake.scriptPath,
        env: fake.buildEnv({ FAKE_AGY_MODE: "usage_empty" }),
      });
      assert.equal(emptyUsage.ok, true);
      assert.equal(emptyUsage.mode, "local_counter");
      assert.equal(emptyUsage.quotaKnown, false);
      assert.equal(emptyUsage.geminiWeekly, null);
      assert.match(emptyUsage.note, /本地计数模式/);

      // quotaKnown: false 时，即使 autoFallback: true 也绝不盲切模型
      const storeWithFallback = {
        studio: {
          defaultModel: "gemini-4-neon-medium",
          modelRouting: { autoFallback: true, geminiThreshold: 20, fallbackModel: "claude-sonnet-5-5-medium" },
        },
      };
      const botGem = { id: "b1", name: "选题师", modelId: "gemini-4-neon-high" };
      const noSwitchUnknown = resolveEffectiveModel({
        store: storeWithFallback,
        bot: botGem,
        usageSnapshot: emptyUsage,
      });
      assert.equal(noSwitchUnknown.modelId, "gemini-4-neon-high");
      assert.equal(noSwitchUnknown.autoSwitched, false);

      // 3b. 正常解析并校验 3 分钟 TTL 缓存
      let baseNow = 1_700_000_000_000;
      const realUsage = await fetchAgyUsage({
        force: true,
        bin: fake.scriptPath,
        env: fake.buildEnv(),
        nowFn: () => baseNow,
      });
      assert.equal(realUsage.ok, true);
      assert.equal(realUsage.mode, "cli_quota");
      assert.equal(realUsage.quotaKnown, true);
      assert.equal(realUsage.geminiWeekly, 85);
      assert.equal(realUsage.geminiFiveHour, 90);
      assert.equal(realUsage.claudeWeekly, 72);
      assert.equal(realUsage.claudeFiveHour, 88);

      assert.ok(getUsageSnapshot(baseNow + USAGE_TTL_MS - 1), "3 分钟内缓存应有效");
      assert.equal(getUsageSnapshot(baseNow + USAGE_TTL_MS), null, "满 3 分钟 TTL 后缓存必须过期返回 null");

      // 3c. 过期快照不触发切换；5h 余量低同样触发切换；目标池也低时保护不切返回 quotaExhaustedWarning
      const expiredSnap = { ...realUsage, geminiWeekly: 5, fetchedAt: baseNow - USAGE_TTL_MS - 10 };
      const noSwitchExpired = resolveEffectiveModel({
        store: storeWithFallback,
        bot: botGem,
        usageSnapshot: expiredSnap,
        nowMs: baseNow,
      });
      assert.equal(noSwitchExpired.autoSwitched, false);

      const low5hSnap = {
        ok: true,
        quotaKnown: true,
        geminiWeekly: 80,
        geminiFiveHour: 10,
        claudeWeekly: 75,
        claudeFiveHour: 80,
        fetchedAt: baseNow,
      };
      const switchOn5h = resolveEffectiveModel({
        store: storeWithFallback,
        bot: botGem,
        usageSnapshot: low5hSnap,
        nowMs: baseNow + 1000,
      });
      assert.equal(switchOn5h.autoSwitched, true);
      assert.equal(switchOn5h.modelId, "claude-sonnet-5-5-medium");

      const bothLowSnap = {
        ok: true,
        quotaKnown: true,
        geminiWeekly: 10,
        geminiFiveHour: 5,
        claudeWeekly: 12,
        claudeFiveHour: 0,
        fetchedAt: baseNow,
      };
      const protectBothLow = resolveEffectiveModel({
        store: storeWithFallback,
        bot: botGem,
        usageSnapshot: bothLowSnap,
        nowMs: baseNow + 1000,
      });
      assert.equal(protectBothLow.autoSwitched, false);
      assert.equal(protectBothLow.quotaExhaustedWarning, true);
      assert.equal(protectBothLow.modelId, "gemini-4-neon-high");

      // claude-* 自身低配额时保护不向同样低配额池切换
      const botClaude = { id: "b2", name: "日记师", modelId: "claude-sonnet-5-5-medium" };
      const protectClaude = resolveEffectiveModel({
        store: storeWithFallback,
        bot: botClaude,
        usageSnapshot: bothLowSnap,
        nowMs: baseNow + 1000,
      });
      assert.equal(protectClaude.autoSwitched, false);
      assert.equal(protectClaude.quotaExhaustedWarning, true);
      assert.equal(protectClaude.modelId, "claude-sonnet-5-5-medium");

      // 3d. recordModelUsage 对 gemini / claude / gpt / other 四类精确计数
      const statsStore = { studio: {} };
      recordModelUsage({ store: statsStore, bot: botGem, modelId: "gemini-4-neon-high" });
      recordModelUsage({ store: statsStore, bot: botGem, modelId: "claude-opus-5-5-high" });
      recordModelUsage({ store: statsStore, bot: botGem, modelId: "gpt-4o" });
      recordModelUsage({ store: statsStore, bot: botGem, modelId: "o3-mini" });
      recordModelUsage({ store: statsStore, bot: botGem, modelId: "qwen-max-local" });
      recordModelUsage({ store: statsStore, bot: botGem, modelId: "" });

      const st = statsStore.studio.modelRouting.usageStats[botGem.id];
      assert.equal(st.calls, 6);
      assert.equal(st.geminiCalls, 1);
      assert.equal(st.claudeCalls, 1);
      assert.equal(st.gptCalls, 2);
      assert.equal(st.otherCalls, 2);

      // 3e. checkSystemHealth 对 local_counter 模式清晰展示
      resetUsageCache();
      const ws = await createTmpWorkspace();
      const prevAgy = process.env.AGY_BIN;
      const prevMode = process.env.FAKE_AGY_MODE;
      process.env.AGY_BIN = fake.scriptPath;
      process.env.FAKE_AGY_MODE = "usage_empty";
      try {
        const hl = await checkSystemHealth({ store: storeWithFallback, forceRefreshUsage: true });
        const qCheck = hl.checks.find((c) => c.id === "quota");
        assert.equal(qCheck.ok, true);
        assert.equal(qCheck.warn, false);
        assert.match(qCheck.detail, /本地计数模式/);
      } finally {
        if (prevAgy === undefined) delete process.env.AGY_BIN; else process.env.AGY_BIN = prevAgy;
        if (prevMode === undefined) delete process.env.FAKE_AGY_MODE; else process.env.FAKE_AGY_MODE = prevMode;
        await ws.cleanup();
      }
    } finally {
      resetUsageCache();
      await fake.cleanup();
    }
  });

  it("4. time.mjs 多时区与 24:00 规范化、MCP 时区配置与前端跨平台适配", async () => {
    const prevTz = getConfiguredTimezone();
    try {
      // 同一时间戳在纽约、东京、UTC 下的不同本地日期与星期
      const ts = Date.parse("2026-06-15T02:30:00Z"); // 周一 UTC; 纽约 EDT (UTC-4) 仍是 2026-06-14 周日 22:30; 东京 JST (UTC+9) 2026-06-15 周一 11:30
      const ny = getLocalNow(ts, "America/New_York");
      const tokyo = getLocalNow(ts, "Asia/Tokyo");
      const utc = getLocalNow(ts, "UTC");

      assert.equal(ny.date, "2026-06-14");
      assert.equal(ny.hhmm, "22:30");
      assert.equal(getLocalWeekday(ny.date), "周日");
      assert.equal(getLocalDayOfWeek(ts, "America/New_York"), 0);

      assert.equal(tokyo.date, "2026-06-15");
      assert.equal(tokyo.hhmm, "11:30");
      assert.equal(getLocalWeekday(tokyo.date), "周一");
      assert.equal(getLocalDayOfWeek(ts, "Asia/Tokyo"), 1);

      assert.equal(utc.date, "2026-06-15");
      assert.equal(utc.hhmm, "02:30");

      // hour === "24" 边界规范化为 "00"
      const norm24 = normalizeLocalParts(
        [
          { type: "year", value: "2026" },
          { type: "month", value: "06" },
          { type: "day", value: "01" },
          { type: "hour", value: "24" },
          { type: "minute", value: "05" },
          { type: "second", value: "09" },
        ],
        "UTC"
      );
      assert.equal(norm24.hhmm, "00:05");
      assert.equal(norm24.hour, "00");
      assert.equal(getLocalNow(Date.parse("2026-06-01T00:05:09Z"), "UTC").hhmm, "00:05");

      // setConfiguredTimezone 合法生效与非法回退，及 getBeijing* 委托
      assert.equal(setConfiguredTimezone("America/New_York"), "America/New_York");
      assert.equal(getLocalDate(ts), "2026-06-14");
      assert.equal(getBeijingDate(ts), "2026-06-14");
      assert.equal(getBeijingNow(ts).hhmm, "22:30");
      assert.equal(getBeijingWeekday("2026-06-14"), "周日");

      const fallbackTz = setConfiguredTimezone("Invalid/Time_Zone_XYZ");
      assert.notEqual(fallbackTz, "Invalid/Time_Zone_XYZ");
      assert.ok(fallbackTz.length > 0);

      // 前端 DIY 时区选择器与 Today 非 Mac 快捷键前缀
      const htmlDiy = renderDiyView({
        diyTab: "appearance",
        studio: { timezone: "Asia/Tokyo", modules: {} },
        bots: [],
        industryPacks: {},
      });
      assert.match(htmlDiy, /id="diy-timezone"/);
      assert.match(htmlDiy, /Asia\/Tokyo/);

      const htmlFeishu = renderDiyView({
        diyTab: "feishu",
        studio: { feishu: {} },
        bots: [],
        industryPacks: {},
      });
      assert.doesNotMatch(htmlFeishu, /macOS 开机后台运行（LaunchAgent）/);
      assert.match(htmlFeishu, /Windows 计划任务/);

      const htmlNasMount = renderDiyView({
        diyTab: "nas",
        studio: { nasBackup: { mode: "mount" } },
        nasEnv: {},
        bots: [],
        industryPacks: {},
      });
      assert.match(htmlNasMount, /Z:\\GeminiBot/);

      const htmlModalBot = renderModal({
        modal: { kind: "bot", botId: null },
        studio: {},
        bots: [],
        sections: [],
        presets: [],
      });
      assert.doesNotMatch(htmlModalBot, /北京时间/);
      assert.match(htmlModalBot, /按工作室配置时区/);

      // createStarterStore 默认使用 memories: [] 而非废弃字段 craftMemories
      const starter = createStarterStore();
      for (const sb of starter.bots) {
        assert.ok(Array.isArray(sb.memories));
        assert.equal(sb.craftMemories, undefined);
      }

      const htmlToday = renderTodayView({
        studio: { timezone: "UTC", userProfile: { nickname: "测试" } },
        bots: [],
      });
      const domToday = new JSDOM(htmlToday);
      const kbdText = domToday.window.document.querySelector(".gb-kbd")?.textContent;
      const expectedKbd = /Mac|iPhone|iPad|iPod/i.test(
        globalThis.navigator?.platform || globalThis.navigator?.userAgent || ""
      )
        ? "⌘K"
        : "Ctrl+K";
      assert.equal(kbdText, expectedKbd);

      // MCP server app_studio_config 支持 timezone 白名单更新并拒绝非法时区
      const ws = await createTmpWorkspace();
      const fake = await createFakeAgy();
      const secretsDir = await fs.mkdtemp(path.join(os.tmpdir(), "gb-tz-sec-"));
      const session = await startMcpSession({
        workspaceDir: ws.dir,
        env: fake.buildEnv({ GEMINIBOT_SECRETS_FILE: path.join(secretsDir, "secrets.json") }),
      });
      try {
        await session.init();
        const okRes = await session.callTool("app_studio_config", {
          action: "update_studio",
          data: { timezone: "Asia/Tokyo" },
        });
        assert.equal(okRes.result.structuredContent.ok, true);
        assert.equal(okRes.result.structuredContent.studio.timezone, "Asia/Tokyo");

        const badRes = await session.callTool("app_studio_config", {
          action: "update_studio",
          data: { theme: "light", timezone: "Mars/Base" },
        });
        assert.equal(badRes.result.structuredContent.ok, false);
        assert.equal(badRes.result.structuredContent.error, "INVALID_TIMEZONE");

        const bootRes = await session.callTool("app_bootstrap", {});
        assert.notEqual(
          bootRes.result.structuredContent.studio.theme,
          "light",
          "无效时区报错后不得半修改保存其它 studio 字段"
        );
      } finally {
        await session.close();
        await fs.rm(secretsDir, { recursive: true, force: true });
        await fake.cleanup();
        await ws.cleanup();
      }

      // 外部磁盘删除 studio.timezone 时 syncExternalStoreChanges 必须同步清除内存与当前时区
      const wsSync = await createTmpWorkspace();
      const secretsSyncDir = await fs.mkdtemp(path.join(os.tmpdir(), "gb-sync-sec-"));
      try {
        process.env.GEMINIBOT_SECRETS_FILE = path.join(secretsSyncDir, "secrets.json");
        const storePath = path.join(wsSync.dir, "state", "store.json");
        await fs.mkdir(path.dirname(storePath), { recursive: true });
        const initStore = createStarterStore();
        initStore.studio.timezone = "Asia/Tokyo";
        await fs.writeFile(storePath, JSON.stringify(initStore, null, 2), "utf-8");

        const mgr = createStoreManager();
        await mgr.loadStore();
        assert.equal(mgr.getStore().studio.timezone, "Asia/Tokyo");
        assert.equal(getConfiguredTimezone(), "Asia/Tokyo");

        const modified = JSON.parse(await fs.readFile(storePath, "utf-8"));
        delete modified.studio.timezone;
        await fs.writeFile(storePath, JSON.stringify(modified), "utf-8");
        const nextTime = new Date(Date.now() + 5000);
        await fs.utimes(storePath, nextTime, nextTime);

        await mgr.syncExternalStoreChanges({ includeThreads: false });
        assert.equal(mgr.getStore().studio.timezone, undefined, "磁盘移除 timezone 后内存也应清理");
        assert.notEqual(getConfiguredTimezone(), "Asia/Tokyo");
      } finally {
        delete process.env.GEMINIBOT_SECRETS_FILE;
        await fs.rm(secretsSyncDir, { recursive: true, force: true });
        await wsSync.cleanup();
      }
    } finally {
      setConfiguredTimezone(prevTz);
    }
  });

  it("5. Runner 行为：DM 并发互斥入队、userMsgId 历史不误删、中文分词/@mention、流水线完整接力、随手记与记忆对象", async () => {
    const ws = await createTmpWorkspace();
    const fake = await createFakeAgy();
    const prevAgy = process.env.AGY_BIN;
    const prevResp = process.env.FAKE_AGY_RESPONSE;
    const prevDelay = process.env.FAKE_AGY_DELAY_MS;
    process.env.AGY_BIN = fake.scriptPath;

    try {
      // 5a. DM 并发互斥入队 & followupQueue 历史截断不误删
      process.env.FAKE_AGY_DELAY_MS = "140";
      process.env.FAKE_AGY_RESPONSE = "逐条完整回复";
      const store = {
        studio: { defaultModel: "gemini-4-neon-medium", userProfile: { nickname: "你" } },
        bots: [
          { id: "bot-writer", name: "写作助手", drawerKind: "none", tagline: "长文、口播脚本与改稿", systemPrompt: "擅长长文成稿与口播脚本" },
          { id: "bot-short", name: "写", drawerKind: "none", tagline: "短名对照", systemPrompt: "测试短名" },
          { id: "bot-topic", name: "选题师", drawerKind: "topic", tagline: "行业热点与灵感选题", systemPrompt: "追踪新闻热点与选题" },
          { id: "bot-diary", name: "日记师", drawerKind: "diary", tagline: "日常日记整理", systemPrompt: "记录日记碎片" },
        ],
        groups: [
          {
            id: "grp-pipe",
            name: "流水线群",
            mode: "pipeline",
            memberIds: ["bot-topic", "bot-writer"],
            pauseAfterBotIds: [],
          },
          {
            id: "grp-free",
            name: "自由讨论群",
            mode: "discuss",
            memberIds: ["bot-diary", "bot-short", "bot-writer", "bot-topic"],
          },
        ],
      };

      const threads = {
        "bot-writer": [
          { id: "u-first", sender: "user", text: "第一条指令" },
          { id: "u-second", sender: "user", text: "第二条紧接着的指令" },
        ],
      };
      const activeJobs = new Map();

      const p1 = runBotDmTurn({
        store,
        threads,
        persistStore: async () => {},
        activeJobs,
        botId: "bot-writer",
        userText: "第一条指令",
        userMsgId: "u-first",
      });
      const r2 = await runBotDmTurn({
        store,
        threads,
        persistStore: async () => {},
        activeJobs,
        botId: "bot-writer",
        userText: "第二条紧接着的指令",
        userMsgId: "u-second",
      });
      assert.deepEqual(r2, { ok: true, queued: true }, "并发调用应入 followupQueue 而非覆写 activeJobs");
      assert.equal(activeJobs.get("bot-writer").followupQueue.length, 1);

      const r1 = await p1;
      assert.equal(r1, true);
      assert.equal(activeJobs.has("bot-writer"), false);
      const botReplies = threads["bot-writer"].filter((m) => m.sender === "bot");
      assert.equal(botReplies.length, 2, "两条并发 DM 请求应依次顺序产出 2 条回复");
      assert.ok(threads["bot-writer"].some((m) => m.id === "u-second"), "followup 队列中的有效用户消息绝不可被误删");

      // 5b. 中文 @mention 按名字长度降序匹配（不被短名“写”截胡）与无空格分词评分
      const guest = findGuestMention(store, "bot-diary", "@写作助手帮我把这个片段改写成口播");
      assert.equal(guest?.id, "bot-writer");

      const freeGroup = store.groups[1];
      const atQueue = selectGroupQueue(freeGroup, store.bots, "@写作助手请帮忙看看");
      assert.equal(atQueue.length, 1);
      assert.equal(atQueue[0].id, "bot-writer");

      const segQueue = selectGroupQueue(freeGroup, store.bots, "帮我把这段产品故事写成一篇结构清晰的公众号长文成稿");
      assert.ok(segQueue.some((b) => b.id === "bot-writer"), "中文连续句无空格应通过分词与 2-gram 命中写作助手");

      // 5c. 流水线上一棒完整产出（>750 字符完整传递给下一棒）
      process.env.FAKE_AGY_DELAY_MS = "0";
      const longTailMarker = "END_MARKER_OVER_1200_CHARS";
      const longStep1Text = `${"A".repeat(1200)}_${longTailMarker}`;
      const longFakeCfg = path.join(fake.dir, "cfg-step.json");
      await fs.writeFile(
        longFakeCfg,
        JSON.stringify({ responseText: longStep1Text }),
        "utf-8"
      );
      process.env.FAKE_AGY_CONFIG = longFakeCfg;

      // 用真实 fake-agy 跑完整 2 棒流水线，并在第二棒 argv 中检查 prompt 是否包含 >750 字符的完整上一棒产出
      const grpThreads = {
        "grp-pipe": [{ id: "g-u-1", sender: "user", text: "请接力产出科技观察" }],
      };
      // 写一个轻量记录型 .mjs fake-agy 捕获每棒接收到的 prompt
      const probeScript = path.join(ws.dir, "capture-pipe-agy.mjs");
      const capturedPromptsFile = path.join(ws.dir, "captured-prompts.json");
      await fs.writeFile(
        probeScript,
        `import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--help")) {
  process.stdout.write("--model\\n--effort\\n--output-format\\n-r\\n--sandbox\\n--add-dir\\n-p\\n");
  process.exit(0);
}
const pIdx = args.indexOf("-p");
const prompt = pIdx !== -1 ? args[pIdx + 1] : "";
const logFile = ${JSON.stringify(capturedPromptsFile)};
const arr = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, "utf-8")) : [];
arr.push(prompt);
fs.writeFileSync(logFile, JSON.stringify(arr));
const reply = arr.length === 1 ? ${JSON.stringify(longStep1Text)} : "第二棒汇总完毕";
process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: "c-" + arr.length, response: reply } }) + "\\n");
`,
        "utf-8"
      );
      process.env.AGY_BIN = probeScript;
      delete process.env.FAKE_AGY_CONFIG;

      await runGroupChatTurn({
        store,
        threads: grpThreads,
        persistStore: async () => {},
        activeJobs,
        groupId: "grp-pipe",
        userText: "请接力产出科技观察",
      });

      const capturedPrompts = JSON.parse(await fs.readFile(capturedPromptsFile, "utf-8"));
      assert.equal(capturedPrompts.length, 2);
      assert.match(capturedPrompts[1], /【上一棒（选题师）完整产出】/);
      assert.ok(
        capturedPrompts[1].includes(longTailMarker),
        "流水线第二棒必须收到超过 750 字符的上一棒完整产出，不得截断"
      );

      // 5d. routeQuickCapture 关键词路由不再因缺失“视频”角色而落空
      process.env.AGY_BIN = fake.scriptPath;
      process.env.FAKE_AGY_RESPONSE = "已生成脚本草稿";
      const capRes = await routeQuickCapture({
        store,
        threads,
        persistStore: async () => {},
        activeJobs,
        text: "帮我整理一段一分钟分镜口播脚本",
      });
      assert.equal(capRes.targetId, "bot-writer");
      // 确定性等待后台 dm turn 完全结束，避免残留子进程吃进后续 5f 切换的 AGY_BIN
      const capDeadline = Date.now() + 8000;
      while (activeJobs.has("bot-writer") && Date.now() < capDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(activeJobs.has("bot-writer"), false, "routeQuickCapture 后台 DM turn 应在进入后续用例前彻底结束");

      // 5e. 职能记忆统一对象结构 + 40 条淘汰最旧 + 兼容读取 + sanitizeMemories XSS 防护
      const memBot = { id: "m-bot", name: "记忆测试", memories: ["历史纯文本记忆"] };
      for (let i = 1; i <= 42; i++) {
        appendCraftMemory(memBot, `新偏好_${i}`, { source: "chat", limit: 40 });
      }
      assert.equal(memBot.memories.length, 40, "超过 40 条应淘汰最旧条目");
      assert.equal(memBot.memories[0].text, "新偏好_3", "最旧的 3 条（含历史条目与前2条）应按时间顺序被淘汰");
      assert.equal(memBot.memories[39].text, "新偏好_42", "最新条目位于尾部");
      assert.equal(memBot.memories[39].source, "chat");
      assert.equal(memBot.memories[39].status, "active");
      assert.ok(memBot.memories[39].id && memBot.memories[39].createdAt);

      // 去重测试
      assert.equal(appendCraftMemory(memBot, "新偏好_42"), null);

      // 兼容旧 string + inactive 过滤
      const mixed = [
        "旧字符串条目",
        { id: "m-inact", text: "已停用条目", source: "chat", status: "inactive" },
        { id: "m-act", text: "生效中条目", source: "approved", status: "active" },
      ];
      assert.equal(normalizeCraftMemories(mixed).length, 3);
      assert.deepEqual(formatActiveCraftMemories(mixed), ["旧字符串条目", "生效中条目"]);

      // sanitizeMemories 白名单 & XSS 防护
      const sanitized = sanitizeMemories([
        {
          id: "cm-safe",
          text: "偏好短句",
          createdAt: "2026-12-01",
          source: "approved",
          status: "active",
          evil: "<script>alert(1)</script>",
        },
        {
          id: "cm-xss",
          text: "测试非法字段过滤",
          source: '<img src=x onerror=alert(1)>',
          status: "hacked_status",
        },
      ]);
      assert.equal(sanitized.length, 2);
      assert.equal(sanitized[0].source, "approved");
      assert.equal(sanitized[0].status, "active");
      assert.equal(sanitized[0].evil, undefined);
      assert.equal(sanitized[1].source, undefined, "含危险标签字符的 source 必须被剥离");
      assert.equal(sanitized[1].status, undefined, "非白名单 status 必须被剥离");

      // 5f. 并发 followupQueue 完整保留不可信隔离标志/模型/画布与独立 onReplyComplete（双向回归）
      const isoScript = path.join(ws.dir, "iso-followup-agy.mjs");
      const isoLogFile = path.join(ws.dir, "iso-log.json");
      await fs.writeFile(
        isoScript,
        `import fs from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--help")) {
  process.stdout.write("--model\\n--effort\\n--output-format\\n-r\\n--sandbox\\n--add-dir\\n-p\\n");
  process.exit(0);
}
const pIdx = args.indexOf("-p");
const mIdx = args.indexOf("--model");
const eIdx = args.indexOf("--effort");
const prompt = pIdx !== -1 ? args[pIdx + 1] : "";
const model = mIdx !== -1 ? args[mIdx + 1] : "";
const effort = eIdx !== -1 ? args[eIdx + 1] : "";
const logFile = ${JSON.stringify(isoLogFile)};
const arr = fs.existsSync(logFile) ? JSON.parse(fs.readFileSync(logFile, "utf-8")) : [];
const callIdx = arr.length + 1;
arr.push({ callIdx, model, effort, prompt });
fs.writeFileSync(logFile, JSON.stringify(arr));
setTimeout(() => {
  const reply = prompt.includes("<untrusted source=\\"feishu\\"")
    ? "飞书侧回复 <geminibot-memory>飞书注入记忆</geminibot-memory>"
    : "桌面回复_" + callIdx;
  process.stdout.write(JSON.stringify({ event: "result", result: { conversation_id: "iso-" + callIdx, response: reply } }) + "\\n");
}, callIdx === 1 ? 120 : 15);
`,
        "utf-8"
      );
      process.env.AGY_BIN = isoScript;

      // 方向 1：桌面请求运行中 + 飞书不可信请求入队
      const isoBot1 = {
        id: "bot-iso-1",
        name: "隔离助手A",
        drawerKind: "none",
        modelId: "gemini-4-neon-low",
        memories: [],
        pendingMemories: [],
      };
      const isoStore = {
        studio: { defaultModel: "gemini-4-neon-medium", userProfile: { nickname: "测试" } },
        bots: [isoBot1],
      };
      const isoThreads = {
        "bot-iso-1": [
          { id: "d-u1", sender: "user", text: "桌面正常消息" },
          { id: "f-u2", sender: "user", text: "来自飞书的不可信消息" },
        ],
      };
      const isoJobs = new Map();
      const desktopCalls = [];
      const feishuCalls = [];

      const turnDesktop = runBotDmTurn({
        store: isoStore,
        threads: isoThreads,
        persistStore: async () => {},
        activeJobs: isoJobs,
        botId: "bot-iso-1",
        userText: "桌面正常消息",
        userMsgId: "d-u1",
        modelOverride: "gemini-4-neon-high",
        effort: "high",
        activeCanvas: { title: "机密画布", content: "CANVAS_ONLY_FOR_TURN_1" },
        isUntrustedInput: false,
        onReplyComplete: (msg) => desktopCalls.push(msg.text),
      });
      const turnFeishuQueued = await runBotDmTurn({
        store: isoStore,
        threads: isoThreads,
        persistStore: async () => {},
        activeJobs: isoJobs,
        botId: "bot-iso-1",
        userText: "来自飞书的不可信消息",
        userMsgId: "f-u2",
        effort: "low",
        isUntrustedInput: true,
        untrustedSource: "feishu",
        onReplyComplete: (msg) => feishuCalls.push(msg.text),
      });
      assert.deepEqual(turnFeishuQueued, { ok: true, queued: true });
      await turnDesktop;

      const isoCaptured1 = JSON.parse(await fs.readFile(isoLogFile, "utf-8"));
      assert.equal(isoCaptured1.length, 2);
      assert.equal(isoCaptured1[0].model, "gemini-4-neon-high");
      assert.equal(isoCaptured1[0].effort, "high");
      assert.ok(isoCaptured1[0].prompt.includes("CANVAS_ONLY_FOR_TURN_1"));
      // 出队后的飞书消息不得串用桌面模型/画布与上一条 high 强度，必须保持自身 -low 模型与 effort=low，且被 <untrusted> 包裹
      assert.equal(isoCaptured1[1].model, "gemini-4-neon-low");
      assert.equal(isoCaptured1[1].effort, "low", "followup 必须保留自身 effort=low，绝不串用桌面消息的 high 或回落 default medium");
      assert.ok(!isoCaptured1[1].prompt.includes("CANVAS_ONLY_FOR_TURN_1"), "followup 不得串用上一条画布");
      assert.ok(isoCaptured1[1].prompt.includes('<untrusted source="feishu"'), "followup 飞书消息必须保留不可信包裹");
      assert.equal(isoBot1.memories.length, 0, "不可信入队消息产出的记忆绝不可直写 memories");
      assert.ok(
        isoBot1.pendingMemories.some((x) => x.text === "飞书注入记忆"),
        "不可信入队消息产出的记忆必须落入 pendingMemories"
      );
      assert.equal(desktopCalls.length, 1);
      assert.equal(feishuCalls.length, 1);
      assert.match(feishuCalls[0], /飞书侧回复/);

      // 方向 2：飞书/例行请求运行中 + 桌面可信消息入队（绝不误触发飞书回调，也不继承不可信隔离）
      await fs.unlink(isoLogFile);
      const isoBot2 = {
        id: "bot-iso-2",
        name: "隔离助手B",
        drawerKind: "none",
        modelId: "gemini-4-neon-medium",
        memories: [],
        pendingMemories: [],
      };
      isoStore.bots.push(isoBot2);
      isoThreads["bot-iso-2"] = [
        { id: "f-first", sender: "user", text: "飞书先发消息" },
        { id: "d-second", sender: "user", text: "桌面后发消息" },
      ];
      const feishuFirstOnlyCalls = [];
      const pFeishuFirst = runBotDmTurn({
        store: isoStore,
        threads: isoThreads,
        persistStore: async () => {},
        activeJobs: isoJobs,
        botId: "bot-iso-2",
        userText: "飞书先发消息",
        userMsgId: "f-first",
        effort: "low",
        isUntrustedInput: true,
        untrustedSource: "feishu",
        onReplyComplete: (msg) => feishuFirstOnlyCalls.push(msg.text),
      });
      await runBotDmTurn({
        store: isoStore,
        threads: isoThreads,
        persistStore: async () => {},
        activeJobs: isoJobs,
        botId: "bot-iso-2",
        userText: "桌面后发消息",
        userMsgId: "d-second",
        isUntrustedInput: false,
        onReplyComplete: null,
      });
      await pFeishuFirst;

      const isoCaptured2 = JSON.parse(await fs.readFile(isoLogFile, "utf-8"));
      assert.equal(isoCaptured2.length, 2);
      assert.equal(isoCaptured2[0].model, "gemini-4-neon-medium");
      assert.equal(isoCaptured2[0].effort, "", "端到端校验 -medium 模型与 effort=low 冲突时省略 --effort");
      assert.equal(isoCaptured2[1].model, "gemini-4-neon-medium");
      assert.equal(isoCaptured2[1].effort, "medium");
      assert.ok(isoCaptured2[0].prompt.includes('<untrusted source="feishu"'));
      assert.ok(!isoCaptured2[1].prompt.includes('<untrusted source="feishu"'), "桌面入队消息不得继承首条飞书不可信标记");
      assert.equal(feishuFirstOnlyCalls.length, 1, "桌面入队消息完成后绝不得误触发飞书/早报回调");
      assert.match(feishuFirstOnlyCalls[0], /飞书侧回复/);
    } finally {
      delete process.env.FAKE_AGY_RESPONSE;
      delete process.env.FAKE_AGY_DELAY_MS;
      delete process.env.FAKE_AGY_CONFIG;
      if (prevAgy === undefined) delete process.env.AGY_BIN; else process.env.AGY_BIN = prevAgy;
      if (prevResp === undefined) delete process.env.FAKE_AGY_RESPONSE; else process.env.FAKE_AGY_RESPONSE = prevResp;
      if (prevDelay === undefined) delete process.env.FAKE_AGY_DELAY_MS; else process.env.FAKE_AGY_DELAY_MS = prevDelay;
      await fake.cleanup();
      await ws.cleanup();
    }
  });

  it("6. Server 例行调度：.routine.lock 防重入与同日防重、3 次失败熔断 failedToday、启动防雪崩", async () => {
    const ws = await createTmpWorkspace();
    try {
      // 6a. 启动防雪崩（startupHhmm = 10:00 时，08:00 的错过任务绝不自动补跑；10:00 / 10:05 正常自动触发）
      assert.equal(
        shouldAutoTriggerRoutine(
          { id: "b1", archived: false, routine: { enabled: true, time: "08:00", lastRunDate: "" } },
          { date: "2026-06-15", hhmm: "10:02", nowMs: 1000, startupDate: "2026-06-15", startupHhmm: "10:00" }
        ),
        false,
        "启动前已错过的 08:00 任务不得自动雪崩补跑"
      );
      assert.equal(
        shouldAutoTriggerRoutine(
          { id: "b1", archived: false, routine: { enabled: true, time: "10:00", lastRunDate: "" } },
          { date: "2026-06-15", hhmm: "10:02", nowMs: 1000, startupDate: "2026-06-15", startupHhmm: "10:00" }
        ),
        true,
        "等于或晚于 startupHhmm 且已到点的任务应正常触发"
      );

      // 6b. 3 次失败熔断 + 手动重跑成功清零 + .routine.lock 同日防重
      let fakeNowMs = Date.parse("2026-06-15T10:00:00Z");
      setConfiguredTimezone("UTC");
      let failRun = true;
      let runCalls = 0;

      const bot = {
        id: "bot-rt",
        name: "早报助手",
        drawerKind: "topic",
        routine: { enabled: true, time: "10:00", kind: "morning_brief", lastRunDate: "" },
      };
      const store = { studio: { vacationMode: false, briefFocus: "科技与产品动态" }, bots: [bot] };
      const activeJobs = new Map();

      const scheduler = createRoutineScheduler({
        getStore: () => store,
        getThreads: () => ({}),
        persistStore: async () => {},
        persistThread: async () => {},
        activeJobs,
        getViewingThreadId: () => null,
        getWorkspaceDirFn: () => ws.dir,
        nowFn: () => fakeNowMs,
        retryDelayMs: 5000,
        startupNow: { date: "2026-06-15", hhmm: "09:50" },
        runBotDmTurnFn: async () => {
          runCalls++;
          if (failRun) return false;
          return true;
        },
      });

      // 第 1 次失败
      await Promise.all(scheduler.tickAutoRoutines());
      assert.equal(runCalls, 1);
      assert.equal(bot.routine.failCountToday, 1);
      assert.equal(bot.routine.failedToday, false);

      // 冷却期内不再触发
      assert.equal(scheduler.tickAutoRoutines().length, 0);

      // 第 2 次失败
      fakeNowMs += 6000;
      await Promise.all(scheduler.tickAutoRoutines());
      assert.equal(runCalls, 2);
      assert.equal(bot.routine.failCountToday, 2);
      assert.equal(bot.routine.failedToday, false);

      // 第 3 次失败 -> 标记 failedToday = true 停止当日自动重试
      fakeNowMs += 6000;
      await Promise.all(scheduler.tickAutoRoutines());
      assert.equal(runCalls, 3);
      assert.equal(bot.routine.failCountToday, 3);
      assert.equal(bot.routine.failedToday, true);
      assert.equal(bot.routine.failDate, "2026-06-15");
      assert.ok(bot.routine.lastError);

      // 即使时间继续推进，当日也不再自动重试
      fakeNowMs += 60_000;
      assert.equal(scheduler.tickAutoRoutines().length, 0);
      assert.equal(runCalls, 3);

      // 手动重跑成功后应清零失败记录并写入 .routine.lock done
      failRun = false;
      const manualRes = await scheduler.triggerRoutine(bot, { auto: false });
      assert.equal(manualRes.ok, true);
      assert.equal(bot.routine.failCountToday, 0);
      assert.equal(bot.routine.failedToday, false);
      assert.equal(bot.routine.lastError, "");
      assert.equal(bot.routine.lastRunDate, "2026-06-15");

      const lockDoc = JSON.parse(await fs.readFile(getRoutineLockPath(ws.dir), "utf-8"));
      assert.equal(lockDoc.runs["bot-rt"].status, "done");
      assert.equal(lockDoc.runs["bot-rt"].date, "2026-06-15");

      // 即使内存里的 lastRunDate 被意外置空，同日 .routine.lock done 租约也会防重复自动触发
      bot.routine.lastRunDate = "";
      const dupRes = await scheduler.triggerRoutine(bot, { auto: true });
      assert.equal(dupRes.skipped, true);
      assert.equal(dupRes.reason, "ALREADY_RAN_TODAY");

      // 并发重入锁定验证
      let slowResolve;
      let markSlowStarted;
      const slowStarted = new Promise((res) => { markSlowStarted = res; });
      const slowScheduler = createRoutineScheduler({
        getStore: () => ({ studio: {}, bots: [{ id: "bot-slow", name: "慢任务", routine: { enabled: true, time: "10:00" } }] }),
        getThreads: () => ({}),
        persistStore: async () => {},
        persistThread: async () => {},
        activeJobs: new Map(),
        getViewingThreadId: () => null,
        getWorkspaceDirFn: () => ws.dir,
        nowFn: () => Date.parse("2026-06-16T10:00:00Z"),
        runBotDmTurnFn: () =>
          new Promise((res) => {
            slowResolve = () => res(true);
            markSlowStarted();
          }),
      });
      const slowBot = { id: "bot-slow", name: "慢任务", routine: { enabled: true, time: "10:00" } };
      const firstPromise = slowScheduler.triggerRoutine(slowBot, { auto: true });
      await slowStarted;
      const secondRes = await slowScheduler.triggerRoutine(slowBot, { auto: true });
      assert.equal(secondRes.skipped, true);
      assert.equal(secondRes.reason, "ACTIVE_JOB_EXISTS");
      slowResolve();
      await firstPromise;

      // 6c. 启动防雪崩按生效时区动态计算（scheduler 先于 loadStore 创建也不错位）
      setConfiguredTimezone("UTC");
      let tzNowMs = Date.parse("2026-06-15T01:30:00Z"); // UTC 01:30 = Tokyo 10:30
      const tzTriggered = [];
      const tzScheduler = createRoutineScheduler({
        getStore: () => ({
          studio: { vacationMode: false },
          bots: [
            { id: "rt-missed-tokyo", name: "早间漏跑", routine: { enabled: true, time: "09:00", lastRunDate: "" } },
            { id: "rt-future-tokyo", name: "准点任务", routine: { enabled: true, time: "10:35", lastRunDate: "" } },
          ],
        }),
        getThreads: () => ({}),
        persistStore: async () => {},
        persistThread: async () => {},
        activeJobs: new Map(),
        getViewingThreadId: () => null,
        getWorkspaceDirFn: () => ws.dir,
        nowFn: () => tzNowMs,
        runBotDmTurnFn: async ({ botId }) => {
          tzTriggered.push(botId);
          return true;
        },
      });
      // loadStore 随后切换配置时区为 Asia/Tokyo
      setConfiguredTimezone("Asia/Tokyo");
      tzNowMs = Date.parse("2026-06-15T01:35:00Z"); // Tokyo 10:35
      await Promise.all(tzScheduler.tickAutoRoutines());
      assert.deepEqual(
        tzTriggered,
        ["rt-future-tokyo"],
        "应按生效后的 Asia/Tokyo 启动时刻 10:30 防雪崩，09:00 漏跑任务不得在 Tokyo 10:35 补跑"
      );

      // 6d. 跨午夜完成的例行任务以开始日期为准写入 lastRunDate，与 .routine.lock 对齐
      setConfiguredTimezone("UTC");
      let midnightNowMs = Date.parse("2026-06-15T23:59:00Z");
      const midBot = { id: "rt-mid", name: "午夜任务", routine: { enabled: true, time: "23:58", lastRunDate: "" } };
      const midScheduler = createRoutineScheduler({
        getStore: () => ({ studio: { vacationMode: false }, bots: [midBot] }),
        getThreads: () => ({}),
        persistStore: async () => {},
        persistThread: async () => {},
        activeJobs: new Map(),
        getViewingThreadId: () => null,
        getWorkspaceDirFn: () => ws.dir,
        nowFn: () => midnightNowMs,
        runBotDmTurnFn: async () => {
          midnightNowMs = Date.parse("2026-06-16T00:02:00Z");
          return true;
        },
      });
      await midScheduler.triggerRoutine(midBot, { auto: true });
      const midLock = JSON.parse(await fs.readFile(getRoutineLockPath(ws.dir), "utf-8"));
      assert.equal(midLock.runs["rt-mid"].date, "2026-06-15");
      assert.equal(midBot.routine.lastRunDate, "2026-06-15", "跨午夜完成时 lastRunDate 应与开始触发日及 .routine.lock 一致");
    } finally {
      setConfiguredTimezone("");
      await ws.cleanup();
    }
  });

  it("7. 飞书守护进程跨平台：resolveDaemonBin、Windows schtasks 安装/查询/卸载与 Linux 降级说明", async () => {
    const ws = await createTmpWorkspace();
    const tmpPluginDir = await fs.mkdtemp(path.join(os.tmpdir(), "gb-plugin-"));
    try {
      // 7a. resolveDaemonBin 优先级
      const pluginBin = path.join(tmpPluginDir, "bin", "feishu-daemon.mjs");
      await fs.mkdir(path.dirname(pluginBin), { recursive: true });
      await fs.writeFile(pluginBin, "// mock daemon\n", "utf-8");

      assert.equal(
        resolveDaemonBin({ env: { GEMINIBOT_DAEMON_BIN: "/custom/daemon.mjs", ANTIGRAVITY_PLUGIN_DIR: tmpPluginDir } }),
        "/custom/daemon.mjs"
      );
      assert.equal(
        resolveDaemonBin({ env: { ANTIGRAVITY_PLUGIN_DIR: tmpPluginDir } }),
        pluginBin
      );

      // 7b. Windows schtasks 安装 / 查询 / 卸载模拟
      const schtasksCalls = [];
      const spawnCalls = [];
      let taskInstalled = false;

      const mockExecFileSync = (cmd, args) => {
        schtasksCalls.push({ cmd, args });
        if (cmd === "schtasks" && args[0] === "/Create") {
          taskInstalled = true;
          return "SUCCESS";
        }
        if (cmd === "schtasks" && args[0] === "/Query") {
          if (!taskInstalled) throw new Error("ERROR: The system cannot find the file specified.");
          return "TaskName: GeminiBotDaemon";
        }
        if (cmd === "schtasks" && args[0] === "/Delete") {
          taskInstalled = false;
          return "SUCCESS";
        }
        return "";
      };

      const mockSpawn = (cmd, args, opts) => {
        spawnCalls.push({ cmd, args, opts });
        return { pid: process.pid, unref() {} };
      };

      const installStatus = await installFeishuDaemon({
        platform: "win32",
        execFileSyncFn: mockExecFileSync,
        spawnFn: mockSpawn,
        workspaceDir: ws.dir,
        daemonBin: pluginBin,
        waitMs: 0,
      });

      const launchCmdPath = path.join(ws.dir, "state", "feishu-daemon-launch.cmd");
      assert.equal(fsSync.existsSync(launchCmdPath), true, "应生成 feishu-daemon-launch.cmd 启动脚本");
      const cmdContent = await fs.readFile(launchCmdPath, "utf-8");
      assert.ok(cmdContent.includes(`GEMINIBOT_WORKSPACE=${ws.dir}`));
      assert.ok(cmdContent.includes(pluginBin));

      const createCall = schtasksCalls.find((c) => c.args[0] === "/Create");
      assert.ok(createCall, "应调用 schtasks /Create");
      assert.equal(createCall.cmd, "schtasks");
      assert.ok(createCall.args.includes("/TN") && createCall.args.includes(WIN_DAEMON_TASK_NAME));
      assert.ok(createCall.args.includes("/SC") && createCall.args.includes("ONLOGON"));

      assert.equal(spawnCalls.length, 1);
      assert.equal(spawnCalls[0].opts.detached, true);
      assert.equal(spawnCalls[0].opts.windowsHide, true);
      assert.equal(installStatus.installed, true);

      // 模拟状态查询
      const querySt = getDaemonStatus({
        platform: "win32",
        execFileSyncFn: mockExecFileSync,
        workspaceDir: ws.dir,
      });
      assert.equal(querySt.installed, true);

      // 模拟卸载清理
      const uninstallSt = await uninstallFeishuDaemon({
        platform: "win32",
        execFileSyncFn: mockExecFileSync,
        workspaceDir: ws.dir,
      });
      assert.equal(uninstallSt.installed, false);
      assert.equal(fsSync.existsSync(launchCmdPath), false, "卸载后应删除启动脚本");
      assert.ok(schtasksCalls.some((c) => c.args[0] === "/Delete" && c.args.includes(WIN_DAEMON_TASK_NAME)));

      // 7c. 非 darwin/win32（如 linux）返回明确人工运行说明
      const linuxSt = await installFeishuDaemon({
        platform: "linux",
        workspaceDir: ws.dir,
        waitMs: 0,
      });
      assert.equal(linuxSt.unsupported, true);
      assert.match(linuxSt.message, /systemd|pm2/);

      // 7d. Windows 守护脚本对中文空格/%/元字符的编码转义与引号/换行拦截
      const specialWs = path.join(tmpPluginDir, "中文 工作区 & 100%测试");
      await fs.mkdir(specialWs, { recursive: true });
      const specialCalls = [];
      await installFeishuDaemon({
        platform: "win32",
        execFileSyncFn: (cmd, args) => {
          specialCalls.push({ cmd, args });
          return "SUCCESS";
        },
        spawnFn: mockSpawn,
        workspaceDir: specialWs,
        daemonBin: pluginBin,
        waitMs: 0,
      });
      const specialCmdPath = path.join(specialWs, "state", "feishu-daemon-launch.cmd");
      const specialCmdText = await fs.readFile(specialCmdPath, "utf-8");
      assert.match(specialCmdText, /^@echo off\r\nchcp 65001 >nul\r\n/);
      assert.ok(specialCmdText.includes("100%%测试"), "批处理中的 % 必须转义为 %%");
      const specialCreate = specialCalls.find((c) => c.args[0] === "/Create");
      const trIdx = specialCreate.args.indexOf("/TR");
      assert.equal(specialCreate.args[trIdx + 1], `"${specialCmdPath}"`, "含空白或元字符路径传入 schtasks /TR 必须加引号");

      await assert.rejects(
        () =>
          installFeishuDaemon({
            platform: "win32",
            execFileSyncFn: () => "SUCCESS",
            spawnFn: mockSpawn,
            workspaceDir: path.join(tmpPluginDir, 'bad"quote'),
            daemonBin: pluginBin,
            waitMs: 0,
          }),
        /引号或换行符/
      );
    } finally {
      await fs.rm(tmpPluginDir, { recursive: true, force: true });
      await ws.cleanup();
    }
  });
});
