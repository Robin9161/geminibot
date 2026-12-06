import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const DEFAULT_MAX_IMPORT_FILES = 200;
export const DEFAULT_MAX_FILE_BYTES = 512 * 1024; // 512 KB

/**
 * 规范化路径用于跨平台比较：Windows 与 macOS 默认大小写不敏感，统一转小写。
 */
export function normalizePathCmp(p, platform = process.platform) {
  const raw = String(p || "");
  if (platform === "win32") {
    const resolved = path.win32.resolve(raw);
    return resolved.toLowerCase();
  }
  const resolved = raw.startsWith("/") ? path.posix.resolve(raw) : path.resolve(raw);
  return platform === "darwin" ? resolved.toLowerCase() : resolved;
}

/**
 * 判断目标真实路径是否严格位于根目录之内（禁止 ../ 或软链逃逸）。
 */
export function isWithinRealRoot(targetReal, rootReal, platform = process.platform) {
  if (!targetReal || !rootReal) return false;
  const a = normalizePathCmp(rootReal, platform);
  const b = normalizePathCmp(targetReal, platform);
  if (a === b) return true;
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const rel = pathMod.relative(a, b);
  return Boolean(rel) && !rel.startsWith("..") && !pathMod.isAbsolute(rel);
}

/**
 * 拦截磁盘根目录及 OS 关键系统目录，防止全盘或系统目录被只读索引。
 */
export function isSystemDangerousRoot(realDir, platform = process.platform) {
  const norm = normalizePathCmp(realDir, platform);
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const parsed = pathMod.parse(norm);
  if (norm === normalizePathCmp(parsed.root, platform)) return true;

  if (platform === "win32") {
    const winRoot = normalizePathCmp(process.env.WINDIR || "C:\\Windows", "win32");
    const pf = normalizePathCmp(process.env.PROGRAMFILES || "C:\\Program Files", "win32");
    const pf86 = normalizePathCmp(process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)", "win32");
    const sysDirs = [winRoot, pf, pf86];
    return sysDirs.some((d) => norm === d || norm.startsWith(`${d}\\`));
  }

  const posixDanger = ["/bin", "/sbin", "/usr", "/etc", "/var", "/dev", "/proc", "/sys", "/system", "/library"];
  return posixDanger.some((d) => norm === d || norm.startsWith(`${d}/`));
}

export function computeKbRootHash(realRoot, platform = process.platform) {
  const key = normalizePathCmp(realRoot, platform);
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 12);
}

/**
 * 校验外部 Markdown / 知识库根目录安全性（防软链/Junction/系统根目录）。
 */
export async function validateSafeKbRoot(rawDir, { platform = process.platform } = {}) {
  const rawInput = String(rawDir || "").trim();
  if (!rawInput) {
    return {
      ok: false,
      error: "MISSING_SOURCE_DIR",
      message: "请填写要只读导入的本地 Markdown / Obsidian 目录路径",
    };
  }

  const expanded = path.resolve(rawInput.replace(/^~(?=$|[\\/])/, os.homedir()));
  const rootLstat = await fs.lstat(expanded).catch(() => null);
  if (!rootLstat) {
    return {
      ok: false,
      error: "SOURCE_DIR_NOT_FOUND",
      message: `目录不存在：${expanded}`,
    };
  }
  if (rootLstat.isSymbolicLink()) {
    return {
      ok: false,
      error: "SOURCE_DIR_SYMLINK_FORBIDDEN",
      message: `安全拒绝：禁止将符号链接或 Junction 目录作为导入根目录（${expanded}）`,
    };
  }
  if (!rootLstat.isDirectory()) {
    return {
      ok: false,
      error: "SOURCE_DIR_NOT_DIRECTORY",
      message: `路径不是普通目录：${expanded}`,
    };
  }

  const realRoot = await fs.realpath(expanded).catch(() => null);
  if (!realRoot) {
    return {
      ok: false,
      error: "SOURCE_DIR_UNRESOLVABLE",
      message: `无法解析目录真实路径：${expanded}`,
    };
  }

  // 比对父目录 realpath + 自身 basename 与目录 realpath，彻底拦截同 basename 的 Windows Junction
  const parentReal = await fs.realpath(path.dirname(expanded)).catch(() => null);
  const expectedSelfReal = parentReal ? path.join(parentReal, path.basename(expanded)) : expanded;
  if (normalizePathCmp(realRoot, platform) !== normalizePathCmp(expectedSelfReal, platform)) {
    return {
      ok: false,
      error: "SOURCE_DIR_SYMLINK_FORBIDDEN",
      message: `安全拒绝：导入根目录疑似符号链接或目录联接（${expanded} -> ${realRoot}）`,
    };
  }

  if (isSystemDangerousRoot(realRoot, platform)) {
    return {
      ok: false,
      error: "DANGEROUS_SYSTEM_ROOT",
      message: `安全拒绝：禁止导入系统关键目录或磁盘根目录（${realRoot}）`,
    };
  }

  return {
    ok: true,
    expanded,
    realRoot,
    rootHash: computeKbRootHash(realRoot, platform),
  };
}
