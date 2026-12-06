import { execFile, execFileSync, spawn } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getWorkspaceDir } from "./log.mjs";

const execFileAsync = promisify(execFile);

const capabilityCache = new Map();
let cachedProxyEnv = null;

/**
 * 清理代理探测缓存与 CLI 能力缓存（主要用于测试隔离）。
 */
export function resetAgyCaches() {
  capabilityCache.clear();
  cachedProxyEnv = null;
}

function getEnvInsensitive(env, keyName) {
  if (!env || typeof env !== "object") return undefined;
  if (Object.hasOwn(env, keyName) && env[keyName] !== undefined) return env[keyName];
  const lower = keyName.toLowerCase();
  for (const k of Object.keys(env)) {
    if (k.toLowerCase() === lower && env[k] !== undefined) return env[k];
  }
  return undefined;
}

function expandHomePrefix(p, homedir = os.homedir()) {
  const s = String(p || "").trim();
  if (!s) return "";
  return s.replace(/^~(?=$|[\\/])/, homedir);
}

function isExecutableFile(filePath, { platform = process.platform, existsSync = fsSync.existsSync, statSync = fsSync.statSync } = {}) {
  try {
    if (!existsSync(filePath)) return false;
    const st = statSync(filePath);
    if (!st || typeof st.isFile !== "function" || !st.isFile()) return false;
    if (platform !== "win32" && typeof st.mode === "number") {
      return (st.mode & 0o111) !== 0;
    }
    return true;
  } catch {
    return false;
  }
}

function getOrderedWinExts(env) {
  const rawExt = String(getEnvInsensitive(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD");
  const parsed = rawExt
    .split(";")
    .map((x) => x.trim().toLowerCase())
    .filter((x) => x.startsWith("."));
  const preferred = [".exe", ".cmd", ".bat"];
  const rest = parsed.filter((x) => !preferred.includes(x));
  return [...new Set([...preferred, ...rest, ""])];
}

function joinTargetPath(dir, name, platform) {
  if (platform !== "win32") return path.posix.join(dir, name);
  // POSIX 宿主（如 macOS CI）模拟 win32 扫描真实 POSIX 路径时保留正斜杠，避免 existsSync 找不到文件
  if (process.platform !== "win32" && String(dir || "").startsWith("/")) {
    return path.posix.join(dir, name);
  }
  return path.win32.join(dir, name);
}

/**
 * 跨平台定位 Antigravity CLI 可执行文件：
 * 优先级：env.AGY_BIN -> ~/.local/bin/agy -> env.PATH 扫描 -> 常见安装路径 -> 兜底 "agy"。
 */
export function resolveAgyBin({
  env = process.env,
  platform = process.platform,
  homedir = os.homedir(),
  existsSync = fsSync.existsSync,
  statSync = fsSync.statSync,
} = {}) {
  const rawOverride = getEnvInsensitive(env, "AGY_BIN");
  if (rawOverride && String(rawOverride).trim()) {
    const expanded = expandHomePrefix(String(rawOverride).trim(), homedir);
    const hasSep = /[\\/]/.test(expanded);
    if (hasSep) {
      return path.isAbsolute(expanded) ? expanded : path.resolve(expanded);
    }
    if (isExecutableFile(expanded, { platform, existsSync, statSync })) {
      return expanded;
    }
    if (expanded.toLowerCase() !== "agy") {
      return expanded;
    }
  }

  const checkOpts = { platform, existsSync, statSync };
  const localDir = platform === "win32" ? path.join(homedir, ".local", "bin") : path.posix.join(homedir, ".local", "bin");
  const localExts = platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const ext of localExts) {
    const candidate = platform === "win32" ? path.join(localDir, `agy${ext}`) : path.posix.join(localDir, `agy${ext}`);
    if (isExecutableFile(candidate, checkOpts)) {
      return candidate;
    }
  }

  const pathStr = String(getEnvInsensitive(env, "PATH") || "");
  if (pathStr) {
    const delim = platform === "win32" ? ";" : ":";
    const dirs = pathStr.split(delim).map((d) => d.trim().replace(/^"(.*)"$/, "$1")).filter(Boolean);
    const exts = platform === "win32" ? getOrderedWinExts(env) : [""];
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = joinTargetPath(dir, `agy${ext}`, platform);
        if (isExecutableFile(candidate, checkOpts)) {
          return candidate;
        }
      }
    }
  }

  const commonCandidates = [];
  if (platform === "win32") {
    const localAppData =
      getEnvInsensitive(env, "LOCALAPPDATA") || path.win32.join(homedir, "AppData", "Local");
    const programFiles = getEnvInsensitive(env, "ProgramFiles") || "C:\\Program Files";
    const programFilesX86 = getEnvInsensitive(env, "ProgramFiles(x86)");
    commonCandidates.push(
      path.win32.join(localAppData, "Programs", "Antigravity", "cli", "bin", "agy.exe"),
      path.win32.join(localAppData, "Antigravity", "bin", "agy.exe"),
      path.win32.join(programFiles, "Antigravity", "cli", "bin", "agy.exe")
    );
    if (programFilesX86) {
      commonCandidates.push(path.win32.join(programFilesX86, "Antigravity", "cli", "bin", "agy.exe"));
    }
  } else if (platform === "darwin") {
    commonCandidates.push(
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
      "/Applications/Antigravity.app/Contents/Resources/app/bin/agy",
      "/Applications/Antigravity.app/Contents/MacOS/agy"
    );
  } else {
    commonCandidates.push("/usr/local/bin/agy", "/usr/bin/agy");
  }

  for (const candidate of commonCandidates) {
    if (isExecutableFile(candidate, checkOpts)) {
      return candidate;
    }
  }

  return "agy";
}

/**
 * 探测 Antigravity CLI 可用性，返回真实定位路径与可用标志。
 */
export function probeAgyAvailability(opts = {}) {
  const existsSync = opts.existsSync || fsSync.existsSync;
  const statSync = opts.statSync || fsSync.statSync;
  const platform = opts.platform || process.platform;
  const bin = resolveAgyBin(opts);
  if (bin === "agy") {
    return { ok: false, available: false, bin: "agy", reason: "NOT_FOUND" };
  }
  const ok = isExecutableFile(bin, { platform, existsSync, statSync }) || (/\.mjs$/i.test(bin) && existsSync(bin));
  return {
    ok,
    available: ok,
    bin,
    ...(ok ? {} : { reason: "ENOENT" }),
  };
}

export const WIN_CMD_MAX_LENGTH = 7000;

function extractNodeShimEntry(cmdPath, { existsSync = fsSync.existsSync, statSync = fsSync.statSync, readFileSync = fsSync.readFileSync } = {}) {
  try {
    if (!existsSync(cmdPath)) return null;
    const st = statSync(cmdPath);
    if (!st || !st.isFile() || st.size > 65_536) return null;
    const content = readFileSync(cmdPath, "utf-8");
    const cmdDir = path.dirname(cmdPath);
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || /^(?:rem\b|::|@?echo\b|if\s+exist\b|set(?:local)?\b|goto\b|:)/i.test(line)) continue;
      // 匹配 npm / pnpm / yarn / node shim 透传模式: "<node|_prog>" "<entry.(js|mjs|cjs)>" %*
      const m = line.match(
        /(?:^|[&\s])"?(?:%_prog%|(?:[^\r\n"&|]*[\\/])?node(?:\.exe)?)"?[ \t]+(?:"([^"\r\n]+?\.(?:mjs|cjs|js))"|([^\s"\r\n]+?\.(?:mjs|cjs|js)))[ \t]+%\*[ \t]*$/i
      );
      if (!m) continue;
      let rawEntry = (m[1] || m[2] || "").trim();
      if (!rawEntry) continue;
      rawEntry = rawEntry.replace(/%(?:~)?dp0%[\\/]?/gi, `${cmdDir}${path.sep}`);
      if (path.sep === "/") {
        rawEntry = rawEntry.replace(/\\/g, "/");
      }
      const entryPath = path.resolve(cmdDir, rawEntry);
      if (existsSync(entryPath) && statSync(entryPath).isFile()) {
        return entryPath;
      }
    }
  } catch {}
  return null;
}

function resolveWinCmdBypass(
  resolved,
  { platform = process.platform, existsSync = fsSync.existsSync, statSync = fsSync.statSync, readFileSync = fsSync.readFileSync } = {}
) {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(resolved)) return null;
  const siblingExe = resolved.replace(/\.(cmd|bat)$/i, ".exe");
  if (isExecutableFile(siblingExe, { platform, existsSync, statSync })) {
    return { kind: "exe", command: siblingExe };
  }
  const nodeEntry = extractNodeShimEntry(resolved, { existsSync, statSync, readFileSync });
  if (nodeEntry) {
    return { kind: "node_shim", entryPath: nodeEntry };
  }
  return null;
}

function quoteWinCmdArg(arg) {
  // 拍平换行防止 cmd.exe 按行拆解命令注入；先按 Windows CRT 规则加引号，再按 cmd 两轮解析做双层脱字符转义
  const s = String(arg ?? "").replace(/[\r\n]+/g, " ");
  if (s !== "" && !/[\s"%!^&|<>()\\;,=]/.test(s)) return s;
  let crt = '"';
  let bs = 0;
  for (const ch of s) {
    if (ch === "\\") {
      bs++;
    } else if (ch === '"') {
      crt += "\\".repeat(bs * 2 + 1) + '"';
      bs = 0;
    } else {
      crt += "\\".repeat(bs) + ch;
      bs = 0;
    }
  }
  crt += "\\".repeat(bs * 2) + '"';
  return crt.replace(/([()%!^"<>&|;, \t])/g, "^^^$1");
}

function quoteWinCmdExeTarget(cmdPath) {
  const s = String(cmdPath || "");
  if (/[\r\n"]/.test(s)) {
    throw new Error("Antigravity CLI 路径不能包含引号或换行符");
  }
  return /[\s&|<>^()%;,=]/.test(s) ? `"${s}"` : s;
}

/**
 * 判断指定 CLI 二进制在当前平台下是否只能经由 cmd.exe 启动，并返回推荐的 Prompt 预算字符数。
 */
export function getPromptBudgetForBin({
  bin = null,
  env = process.env,
  platform = process.platform,
  existsSync = fsSync.existsSync,
  statSync = fsSync.statSync,
  readFileSync = fsSync.readFileSync,
} = {}) {
  const resolved = bin || resolveAgyBin({ env, platform, existsSync, statSync });
  if (platform === "win32" && /\.(cmd|bat)$/i.test(resolved)) {
    const bypass = resolveWinCmdBypass(resolved, { platform, existsSync, statSync, readFileSync });
    if (!bypass) return 4_000;
  }
  return 24_000;
}

/**
 * 根据二进制后缀与平台生成安全的 spawn 参数规格（优先绕开 cmd.exe，绝不使用 shell: true，始终 windowsHide: true）。
 */
export function buildAgySpawnSpec(
  bin,
  args = [],
  {
    platform = process.platform,
    existsSync = fsSync.existsSync,
    statSync = fsSync.statSync,
    readFileSync = fsSync.readFileSync,
    maxCmdLength = WIN_CMD_MAX_LENGTH,
  } = {}
) {
  const resolved = String(bin || "agy");
  if (/\.mjs$/i.test(resolved)) {
    return {
      command: process.execPath,
      args: [resolved, ...args],
      options: { shell: false, windowsHide: true },
    };
  }
  if (platform === "win32" && /\.(cmd|bat)$/i.test(resolved)) {
    const bypass = resolveWinCmdBypass(resolved, { platform, existsSync, statSync, readFileSync });
    if (bypass?.kind === "exe") {
      return {
        command: bypass.command,
        args: [...args],
        options: { shell: false, windowsHide: true },
      };
    }
    if (bypass?.kind === "node_shim") {
      return {
        command: process.execPath,
        args: [bypass.entryPath, ...args],
        options: { shell: false, windowsHide: true },
      };
    }

    const target = quoteWinCmdExeTarget(resolved);
    const innerCmd = [target, ...args.map(quoteWinCmdArg)].join(" ");
    const specArgs = ["/d", "/s", "/c", `"${innerCmd}"`];
    const cmdLineLen = "cmd.exe".length + specArgs.reduce((acc, a) => acc + 1 + a.length, 0);
    if (cmdLineLen > maxCmdLength) {
      const err = new Error(
        `Antigravity CLI (.cmd) 命令行总长 (${cmdLineLen}) 超过 Windows cmd.exe 安全上限 (${maxCmdLength} 字符)，请精简上下文或将 AGY_BIN 配置为 agy.exe / Node .js 入口。`
      );
      err.code = "WIN_CMD_TOO_LONG";
      throw err;
    }
    return {
      command: "cmd.exe",
      args: specArgs,
      options: { shell: false, windowsVerbatimArguments: true, windowsHide: true },
    };
  }
  return {
    command: resolved,
    args: [...args],
    options: { shell: false, windowsHide: true },
  };
}

function normalizeProxyUrl(raw, defaultScheme = "http") {
  const s = String(raw || "").trim();
  if (!s || /[\s\r\n\x00-\x1f]/.test(s)) return "";
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s);
  const candidate = hasScheme ? s : `${defaultScheme}://${s}`;
  try {
    const u = new URL(candidate);
    if (!u.hostname) return "";
    if (!hasScheme) {
      const p = Number(u.port);
      if (!u.port || !Number.isInteger(p) || p < 1 || p > 65535) return "";
    }
    return hasScheme ? s : candidate;
  } catch {
    return "";
  }
}

function parseWindowsProxySettings(regOutput) {
  const out = String(regOutput || "");
  const enableMatch = out.match(/^[ \t]*ProxyEnable[ \t]+REG_DWORD[ \t]+(?:0x([0-9a-fA-F]+)|(\d+))/im);
  if (!enableMatch) return {};
  const enabledVal = enableMatch[1] ? parseInt(enableMatch[1], 16) : parseInt(enableMatch[2], 10);
  if (enabledVal !== 1) return {};

  const srvMatch = out.match(/^[ \t]*ProxyServer[ \t]+REG_SZ[ \t]*([^\r\n]*)/im);
  const rawServer = srvMatch?.[1]?.trim();
  if (!rawServer) return {};

  const result = {};
  if (!rawServer.includes("=")) {
    const url = normalizeProxyUrl(rawServer, "http");
    if (url) {
      result.HTTPS_PROXY = url;
      result.HTTP_PROXY = url;
      result.https_proxy = url;
      result.http_proxy = url;
    }
    return result;
  }

  for (const part of rawServer.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const proto = part.slice(0, eqIdx).trim().toLowerCase();
    const addr = part.slice(eqIdx + 1).trim();
    if (!addr) continue;
    if (proto === "https") {
      const url = normalizeProxyUrl(addr, "http");
      if (url) {
        result.HTTPS_PROXY = url;
        result.https_proxy = url;
      }
    } else if (proto === "http") {
      const url = normalizeProxyUrl(addr, "http");
      if (url) {
        result.HTTP_PROXY = url;
        result.http_proxy = url;
      }
    } else if (proto === "socks" || proto === "socks5") {
      const url = normalizeProxyUrl(addr, "socks5");
      if (url) {
        result.ALL_PROXY = url;
        result.all_proxy = url;
      }
    }
  }
  if (!result.HTTPS_PROXY && result.HTTP_PROXY) {
    result.HTTPS_PROXY = result.HTTP_PROXY;
    result.https_proxy = result.HTTP_PROXY;
  }
  return result;
}

function parseDarwinProxySettings(scutilOutput) {
  const out = String(scutilOutput || "");
  const result = {};
  const httpsOn = /HTTPSEnable\s*:\s*1/.test(out);
  const httpsHost = out.match(/HTTPSProxy\s*:\s*(\S+)/)?.[1];
  const httpsPort = out.match(/HTTPSPort\s*:\s*(\d+)/)?.[1];
  if (httpsOn && httpsHost && httpsPort) {
    const url = `http://${httpsHost}:${httpsPort}`;
    result.HTTPS_PROXY = url;
    result.https_proxy = url;
  }
  const httpOn = /HTTPEnable\s*:\s*1/.test(out);
  const httpHost = out.match(/HTTPProxy\s*:\s*(\S+)/)?.[1];
  const httpPort = out.match(/HTTPPort\s*:\s*(\d+)/)?.[1];
  if (httpOn && httpHost && httpPort) {
    const url = `http://${httpHost}:${httpPort}`;
    result.HTTP_PROXY = url;
    result.http_proxy = url;
    if (!result.HTTPS_PROXY) {
      result.HTTPS_PROXY = url;
      result.https_proxy = url;
    }
  }
  return result;
}

/**
 * 获取供 Antigravity CLI 子进程继承的环境变量（含跨平台系统代理自动继承）。
 */
export function getAgyEnv({
  env = process.env,
  platform = process.platform,
  execFileSyncFn = execFileSync,
} = {}) {
  const hasExplicitProxy = ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy", "HTTP_PROXY", "http_proxy"].some(
    (k) => Boolean(env?.[k] && String(env[k]).trim())
  );
  if (hasExplicitProxy) {
    return { ...env };
  }

  const canUseCache = env === process.env && platform === process.platform && execFileSyncFn === execFileSync;
  if (canUseCache && cachedProxyEnv) {
    return { ...env, ...cachedProxyEnv };
  }

  let detected = {};
  if (platform === "darwin") {
    try {
      const out = execFileSyncFn("/usr/sbin/scutil", ["--proxy"], {
        encoding: "utf-8",
        timeout: 1200,
      });
      detected = parseDarwinProxySettings(out);
    } catch {}
  } else if (platform === "win32") {
    try {
      const out = execFileSyncFn(
        "reg",
        ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
        {
          encoding: "utf-8",
          timeout: 1200,
          windowsHide: true,
        }
      );
      detected = parseWindowsProxySettings(out);
    } catch {}
  }

  if (canUseCache) {
    cachedProxyEnv = detected;
  }
  return { ...env, ...detected };
}

/**
 * 解析 agy --help 文本输出中的 CLI 能力标识。
 */
export function parseAgyCapabilitiesFromHelp(rawHelp = "") {
  const clean = String(rawHelp || "").replace(/\x1b\[[0-9;]*m/g, "");
  let resumeFlag = null;
  if (/(?:^|[\s,])-r(?:\s|,|$)/m.test(clean)) {
    resumeFlag = "-r";
  } else if (/(?:^|[\s,])--conversation(?:\s|=|,|$)/m.test(clean)) {
    resumeFlag = "--conversation";
  } else if (/(?:^|[\s,])--resume(?:\s|=|,|$)/m.test(clean)) {
    resumeFlag = "--resume";
  }

  return {
    model: /(?:^|[\s,])--model(?:\s|=|,|$)/m.test(clean),
    effort: /(?:^|[\s,])--effort(?:\s|=|,|$)/m.test(clean),
    outputFormat: /(?:^|[\s,])--output-format(?:\s|=|,|$)/m.test(clean),
    resumeFlag,
    sandbox: /(?:^|[\s,])--sandbox(?:\s|=|,|$)/m.test(clean),
    addDir: /(?:^|[\s,])--add-dir(?:\s|=|,|$)/m.test(clean),
  };
}

/**
 * 探测指定 Antigravity CLI 的支持参数能力，结果按 (bin, mtimeMs) 缓存以防止不同 AGY_BIN 互相污染。
 */
export async function probeAgyCapabilities({
  bin = null,
  env = process.env,
  platform = process.platform,
  statSync = fsSync.statSync,
  execFileFn = execFileAsync,
} = {}) {
  const resolvedBin = bin || resolveAgyBin({ env, platform });
  let mtimeKey = "unknown";
  try {
    const st = statSync(resolvedBin);
    if (st && typeof st.mtimeMs === "number") mtimeKey = String(st.mtimeMs);
  } catch {}
  const cacheKey = `${resolvedBin}::${mtimeKey}`;
  if (execFileFn === execFileAsync && capabilityCache.has(cacheKey)) {
    return capabilityCache.get(cacheKey);
  }

  const spec = buildAgySpawnSpec(resolvedBin, ["--help"], { platform });
  try {
    const res = await execFileFn(spec.command, spec.args, {
      ...spec.options,
      env: getAgyEnv({ env, platform }),
      timeout: 6000,
    });
    const combined = `${res?.stdout || ""}\n${res?.stderr || ""}`;
    const caps = {
      probedOk: true,
      bin: resolvedBin,
      mtimeKey,
      ...parseAgyCapabilitiesFromHelp(combined),
    };
    if (execFileFn === execFileAsync) {
      capabilityCache.set(cacheKey, caps);
    }
    return caps;
  } catch {
    return {
      probedOk: false,
      bin: resolvedBin,
      mtimeKey,
      model: false,
      effort: false,
      outputFormat: false,
      resumeFlag: null,
      sandbox: false,
      addDir: false,
    };
  }
}

/**
 * 根据能力探测结果构建 agy 命令行参数（支持按需传递 --model 与 --effort）：
 * - Go 版 CLI 遇到首个位置参数即停止解析后续 flag，因此所有选项必须严格排在 `-p` 与末尾提示词之前；
 * - 若实际传递的 `--model` 已携带档位后缀（`-(low|medium|high|xhigh|max)`），仅在 `effort` 与后缀一致时传递 `--effort`，避免真实 CLI 报错档位冲突。
 */
export function buildAgyArgs({
  prompt,
  resumeSessionId = null,
  modelId = null,
  effort = "medium",
  addDirs = [],
  capabilities = null,
  existsSync = fsSync.existsSync,
} = {}) {
  const caps = capabilities || {
    model: true,
    effort: true,
    outputFormat: true,
    resumeFlag: "-r",
    sandbox: true,
    addDir: true,
  };
  const args = [];
  if (resumeSessionId && caps.resumeFlag) {
    args.push(caps.resumeFlag, resumeSessionId);
  }
  if (caps.outputFormat) {
    args.push("--output-format", "stream-json");
  }
  if (caps.sandbox) {
    args.push("--sandbox");
  }
  const cleanModel = String(modelId || "").trim();
  const passModel = Boolean(cleanModel && caps.model);
  if (passModel) {
    args.push("--model", cleanModel);
  }
  const modelTierMatch = passModel ? cleanModel.match(/-(low|medium|high|xhigh|max)$/i) : null;
  const normEffort = String(effort || "").trim().toLowerCase();
  if (normEffort && caps.effort && (!modelTierMatch || normEffort === modelTierMatch[1].toLowerCase())) {
    args.push("--effort", normEffort);
  }
  if (caps.addDir) {
    for (const d of addDirs || []) {
      if (d && existsSync(d)) {
        args.push("--add-dir", d);
      }
    }
  }
  const rawPrompt = String(prompt ?? "");
  const safePrompt = /^\s*-/.test(rawPrompt) ? ` ${rawPrompt}` : rawPrompt;
  args.push("-p", safePrompt);
  return args;
}

const SECTION_ASSEMBLY_ORDER = ["base", "history", "kb", "refs", "attachments", "canvas", "tail"];
const SECTION_TRUNCATE_PRIORITY = ["history", "kb", "refs", "attachments", "canvas"];
const TRUNCATE_MARKER = "\n…（因长度预算已精简）";

function joinSections(secMap) {
  return SECTION_ASSEMBLY_ORDER.map((k) => String(secMap[k] || "").trim())
    .filter(Boolean)
    .join("\n\n");
}

function truncateSectionWithUntrustedSafety(text, keepLen, marker) {
  const CLOSE_TAG = "\n</untrusted>";
  let chunk = text.slice(0, keepLen);
  const openCount = (chunk.match(/<untrusted\b/gi) || []).length;
  const closeCount = (chunk.match(/<\/untrusted>/gi) || []).length;
  if (openCount > closeCount) {
    const lastOpen = chunk.toLowerCase().lastIndexOf("<untrusted");
    const tagEnd = chunk.indexOf(">", lastOpen);
    if (tagEnd === -1) {
      // 未完整的开标签头直接舍去
      chunk = chunk.slice(0, lastOpen);
    } else {
      const innerMax = Math.max(tagEnd + 1, keepLen - CLOSE_TAG.length);
      if (innerMax <= keepLen) {
        chunk = `${text.slice(0, innerMax)}${CLOSE_TAG}`;
      } else {
        chunk = chunk.slice(0, lastOpen);
      }
    }
  } else {
    // 防止截断出残缺的 <untrusted 开头片段
    const trailingOpen = chunk.search(/<u(?:n(?:t(?:r(?:u(?:s(?:t(?:e(?:d)?)?)?)?)?)?)?)?$/i);
    if (trailingOpen !== -1) {
      chunk = chunk.slice(0, trailingOpen);
    }
  }
  return `${chunk}${marker}`;
}

function finalizeMaxCharsWithUntrustedSafety(text, maxChars) {
  if (text.length <= maxChars) return text;
  let cut = text.slice(0, maxChars);
  const CLOSE_TAG = "\n</untrusted>";
  const openCount = (cut.match(/<untrusted\b/gi) || []).length;
  const closeCount = (cut.match(/<\/untrusted>/gi) || []).length;
  if (openCount > closeCount) {
    const lastOpen = cut.toLowerCase().lastIndexOf("<untrusted");
    const tagEnd = cut.indexOf(">", lastOpen);
    if (tagEnd === -1 || maxChars - CLOSE_TAG.length < tagEnd + 1) {
      cut = cut.slice(0, lastOpen);
    } else {
      cut = `${text.slice(0, maxChars - CLOSE_TAG.length)}${CLOSE_TAG}`;
    }
  }
  return cut;
}

/**
 * 按预算拼装 Prompt（确保总长度 <= maxChars，规避 Windows 32KB CreateProcess 限制）：
 * 超限时按固定优先级裁剪：history -> kb -> refs -> attachments -> canvas，保留完整 base 与 tail。
 * @param {Record<string, string>} sections
 * @param {{ maxChars?: number }} [opts]
 * @returns {{ prompt: string, truncatedSections: string[], totalChars: number, maxChars: number }}
 */
export function buildBudgetedPrompt(sections = {}, { maxChars = 24_000 } = {}) {
  const cur = {};
  for (const key of SECTION_ASSEMBLY_ORDER) {
    cur[key] = typeof sections[key] === "string" ? sections[key].trim() : "";
  }

  const truncatedSections = [];
  const markTruncated = (key) => {
    if (!truncatedSections.includes(key)) truncatedSections.push(key);
  };

  let prompt = joinSections(cur);
  if (prompt.length <= maxChars) {
    return { prompt, truncatedSections, totalChars: prompt.length, maxChars };
  }

  for (const key of SECTION_TRUNCATE_PRIORITY) {
    prompt = joinSections(cur);
    if (prompt.length <= maxChars) break;
    const text = cur[key];
    if (!text) continue;

    const excess = prompt.length - maxChars;
    const minKeep = TRUNCATE_MARKER.length + 32;
    if (text.length - excess < minKeep) {
      cur[key] = "";
      markTruncated(key);
      continue;
    }

    const keepLen = Math.max(0, text.length - excess - TRUNCATE_MARKER.length);
    if (keepLen <= 0) {
      cur[key] = "";
    } else if (key === "history") {
      // 历史对话优先保留离当前轮次最近的尾部消息
      cur[key] = `…（早期历史已精简）\n${text.slice(-keepLen)}`.slice(0, keepLen + TRUNCATE_MARKER.length);
    } else {
      cur[key] = truncateSectionWithUntrustedSafety(text, keepLen, TRUNCATE_MARKER);
    }
    markTruncated(key);
  }

  prompt = joinSections(cur);
  if (prompt.length > maxChars && cur.base) {
    const excess = prompt.length - maxChars;
    const keepBase = Math.max(0, cur.base.length - excess - 2);
    cur.base = keepBase > 0 ? `${cur.base.slice(0, keepBase)}…` : "";
    markTruncated("base");
    prompt = joinSections(cur);
  }

  if (prompt.length > maxChars) {
    prompt = finalizeMaxCharsWithUntrustedSafety(prompt, maxChars);
    markTruncated("tail");
  }

  return {
    prompt,
    truncatedSections,
    totalChars: prompt.length,
    maxChars,
  };
}

/**
 * 跨平台终止子进程及其衍生进程树：
 * - Windows: taskkill /PID <pid> /T /F（兜底 proc.kill("SIGTERM")）
 * - POSIX: 向进程组 -proc.pid 发送 SIGTERM，未退出时补发 SIGKILL（兜底 proc.kill("SIGTERM")）
 */
export function killProcessTree(
  proc,
  { platform = process.platform, execFileFn = execFile, killFn = process.kill, graceMs = 350 } = {}
) {
  if (!proc || !proc.pid) return Promise.resolve();
  const pid = proc.pid;

  if (platform === "win32") {
    return new Promise((resolve) => {
      try {
        execFileFn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 3000 }, (err) => {
          if (err) {
            try { proc.kill("SIGTERM"); } catch {}
          }
          resolve();
        });
      } catch {
        try { proc.kill("SIGTERM"); } catch {}
        resolve();
      }
    });
  }

  return new Promise((resolve) => {
    try {
      killFn(-pid, "SIGTERM");
    } catch {
      try { proc.kill("SIGTERM"); } catch {}
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      proc.off?.("close", finish);
      resolve();
    };
    const timer = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try {
          killFn(-pid, "SIGKILL");
        } catch {
          try { proc.kill("SIGKILL"); } catch {}
        }
      }
      finish();
    }, graceMs);
    proc.once?.("close", finish);
  });
}

/**
 * 兼容 Windows/macOS 的友好错误提示格式化。
 */
export function formatFriendlyError(rawMsg) {
  const m = String(rawMsg || "");
  if (m === "AUTH_REQUIRED" || /Authentication required|not logged into Antigravity|authentication timed out/i.test(m)) {
    return "当前 Antigravity CLI 登录凭证未就绪或会话已过期。请在终端运行一次 `agy` 完成登录后，再回来重试。";
  }
  return m;
}

const STEP_LABELS = {
  search_web: "🔍 正在检索全网一手信源…",
  read_url_content: "🌐 正在精读网页原文…",
  open_browser_url: "🖥️ 正在浏览器中打开页面…",
  browser_subagent: "🖥️ 正在后台浏览器执行…",
  run_command: "⚙️ 正在沙箱环境执行工具…",
  view_file: "📖 正在翻阅本地历史记忆…",
  read_file: "📖 正在翻阅本地历史记忆…",
  grep_search: "🔎 正在检索历史归档…",
  agent_response: "✍️ 正在输入…",
};

export function stripPartialXml(s) {
  return String(s || "").replace(/<geminibot-(?:diary|topic|daily|widget|memory|canvas|decision)[\s\S]*$/i, "").trim();
}

async function ensureDefaultSystemCwd() {
  const sysDir = path.join(getWorkspaceDir(), "workspaces", "_system");
  await fs.mkdir(sysDir, { recursive: true });
  return sysDir;
}

async function findRecentScreenshotInCwd(sinceMs, runtimeCwd = "") {
  if (!runtimeCwd) return null;
  const screenshotDir = path.join(runtimeCwd, "screenshots");
  const names = await fs.readdir(screenshotDir).catch(() => []);
  for (const fn of names) {
    if (!/\.(png|jpg|jpeg)$/i.test(fn)) continue;
    const fp = path.join(screenshotDir, fn);
    const st = await fs.stat(fp).catch(() => null);
    if (st && st.mtimeMs >= sinceMs && st.size > 500 && st.size < 450_000) {
      const b64 = (await fs.readFile(fp)).toString("base64");
      const ext = fn.toLowerCase().endsWith(".png") ? "png" : "jpeg";
      return `data:image/${ext};base64,${b64}`;
    }
  }
  return null;
}

function buildSpecWithWinCmdBudget({
  resolvedBin,
  prompt,
  resumeSessionId,
  modelId,
  effort,
  addDirs,
  capabilities,
  platform,
}) {
  const buildFor = (p) => {
    const args = buildAgyArgs({ prompt: p, resumeSessionId, modelId, effort, addDirs, capabilities });
    return buildAgySpawnSpec(resolvedBin, args, { platform });
  };
  try {
    return buildFor(prompt);
  } catch (err) {
    if (err?.code !== "WIN_CMD_TOO_LONG" || !prompt) throw err;
    const raw = String(prompt);
    const suffix = "\n…（已按 Windows .cmd 长度上限精简）";
    let lo = 0;
    let hi = raw.length;
    let bestSpec = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const candidatePrompt =
        mid === 0
          ? ""
          : mid > suffix.length + 16
          ? truncateSectionWithUntrustedSafety(raw, mid - suffix.length, suffix)
          : finalizeMaxCharsWithUntrustedSafety(raw, mid);
      try {
        bestSpec = buildFor(candidatePrompt);
        lo = mid + 1;
      } catch (e2) {
        if (e2?.code !== "WIN_CMD_TOO_LONG") throw e2;
        hi = mid - 1;
      }
    }
    if (!bestSpec) throw err;
    return bestSpec;
  }
}

/**
 * 跨平台流式执行 Antigravity CLI：
 * - 自动能力探测（可同时传递 --model 与 --effort）
 * - 超时后清理整棵进程树，并保留已产出的部分流式输出（partial: true, timedOut: true）
 */
export async function runAgyStream({
  prompt,
  resumeSessionId = null,
  modelId = null,
  effort = "medium",
  cwd = null,
  addDirs = [],
  job = null,
  timeoutMs = 180_000,
  bin = null,
  capabilities = null,
  env = process.env,
  platform = process.platform,
}) {
  if (job?.cancelled) throw new Error("STOPPED");
  const sysCwd = await ensureDefaultSystemCwd();
  if (job?.cancelled) throw new Error("STOPPED");
  const effectiveCwd = cwd && fsSync.existsSync(cwd) ? cwd : sysCwd;
  const resolvedBin = bin || resolveAgyBin({ env, platform });
  const caps = capabilities || (await probeAgyCapabilities({ bin: resolvedBin, env, platform }));
  if (job?.cancelled) throw new Error("STOPPED");
  const spec = buildSpecWithWinCmdBudget({
    resolvedBin,
    prompt,
    resumeSessionId,
    modelId,
    effort,
    addDirs,
    capabilities: caps,
    platform,
  });
  const effectiveTimeoutMs = Math.max(20, Number(timeoutMs || 180_000));
  const timeoutLabel =
    effectiveTimeoutMs >= 1000 ? `${Math.round(effectiveTimeoutMs / 1000)} 秒` : `${effectiveTimeoutMs}ms`;

  return new Promise((resolve, reject) => {
    if (job?.cancelled) {
      reject(new Error("STOPPED"));
      return;
    }
    const proc = spawn(spec.command, spec.args, {
      ...spec.options,
      cwd: effectiveCwd,
      env: getAgyEnv({ env, platform }),
      stdio: ["ignore", "pipe", "pipe"],
      ...(platform !== "win32" ? { detached: true } : {}),
    });

    if (job) {
      job.proc = proc;
      job.streamText = "";
      job.phaseLabel = "💭 正在思考…";
    }

    let lineBuf = "";
    let rawStdout = "";
    let fullStreamed = "";
    let finalResponse = "";
    let convId = null;
    let stderr = "";
    let authAborted = false;
    let timedOut = false;
    let sawJsonEvent = false;
    let settled = false;
    let forceSettleTimer = null;

    const checkAuthPrompt = (raw) => {
      if (!authAborted && /Authentication required\. Please visit the URL|Waiting for authentication/i.test(raw)) {
        authAborted = true;
        void killProcessTree(proc, { platform });
      }
    };

    const handleLine = (line) => {
      const t = line.trim();
      if (!t.startsWith("{")) return;
      try {
        const evt = JSON.parse(t);
        sawJsonEvent = true;
        if (evt.conversation_id) convId = evt.conversation_id;
        if (evt.event === "step_update" && evt.step_update) {
          const su = evt.step_update;
          if (su.conversation_id) convId = su.conversation_id;
          if (job && su.step_type && STEP_LABELS[su.step_type]) {
            job.phaseLabel = STEP_LABELS[su.step_type];
            if (su.step_type === "open_browser_url" || su.step_type === "browser_subagent" || su.step_type === "run_command") {
              findRecentScreenshotInCwd(job.startedAt || Date.now() - 15_000, effectiveCwd)
                .then((img) => { if (img && job) job.screenPreview = img; })
                .catch(() => {});
            }
          }
          if (typeof su.text_delta === "string") {
            fullStreamed += su.text_delta;
            if (job) job.streamText = stripPartialXml(fullStreamed);
          }
        } else if (evt.event === "result" && evt.result) {
          if (evt.result.conversation_id) convId = evt.result.conversation_id;
          if (typeof evt.result.response === "string") finalResponse = evt.result.response;
        }
      } catch {}
    };

    const settleClose = (code, sig) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceSettleTimer) clearTimeout(forceSettleTimer);

      if (lineBuf.trim()) handleLine(lineBuf);
      if (authAborted) {
        reject(new Error("AUTH_REQUIRED"));
        return;
      }
      if (job?.cancelled) {
        reject(new Error("STOPPED"));
        return;
      }
      if (timedOut) {
        const partialText = (finalResponse || fullStreamed).trim();
        if (partialText) {
          resolve({
            response: partialText,
            conversationId: convId,
            partial: true,
            timedOut: true,
          });
          return;
        }
        reject(new Error(`响应超时（超过 ${timeoutLabel}）`));
        return;
      }
      if (sig === "SIGTERM" || sig === "SIGKILL") {
        reject(new Error("STOPPED"));
        return;
      }

      const plainFallback = !caps.outputFormat && !sawJsonEvent ? rawStdout.replace(/\x1b\[[0-9;]*m/g, "").trim() : "";
      const text = (finalResponse || fullStreamed || plainFallback).trim();
      if (code !== 0 && !text) {
        reject(new Error(stderr.trim() || `agy exited ${code}`));
        return;
      }
      resolve({ response: text, conversationId: convId });
    };

    proc.stdout.on("data", (chunk) => {
      const s = chunk.toString();
      rawStdout += s;
      checkAuthPrompt(s);
      lineBuf += s;
      const parts = lineBuf.split(/\r?\n/);
      lineBuf = parts.pop() || "";
      for (const p of parts) handleLine(p);
    });
    proc.stderr.on("data", (d) => {
      const s = d.toString();
      stderr += s;
      checkAuthPrompt(s);
    });

    const timer = setTimeout(() => {
      timedOut = true;
      void killProcessTree(proc, { platform });
      forceSettleTimer = setTimeout(() => {
        settleClose(null, "SIGKILL");
      }, 1500);
      forceSettleTimer.unref?.();
    }, effectiveTimeoutMs);

    proc.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceSettleTimer) clearTimeout(forceSettleTimer);
      reject(e);
    });

    proc.on("close", (code, sig) => {
      settleClose(code, sig);
    });
  });
}
