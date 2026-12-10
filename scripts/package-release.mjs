import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";
import {
  getReleaseNotesForVersion,
  RELEASE_REPO_URL,
} from "../src/lib/release-notes.mjs";
import { ALLOWED_UPDATE_FILES } from "../src/lib/update-manager.mjs";
import { APP_VERSION } from "../src/lib/version.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(__dirname, "..");

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * 将已构建的 5 个白名单插件产物打包为免编译 .bundle.json.gz + release-manifest.json + SHA256SUMS.txt + RELEASE_NOTES.md。
 */
export async function buildReleasePackage({
  rootDir = DEFAULT_ROOT,
  outDir = path.join(rootDir, "dist-release"),
  version = APP_VERSION,
  tagName = `v${version}`,
  publishedAt = new Date().toISOString(),
  baseDownloadUrl = `${RELEASE_REPO_URL}/releases/download/${tagName}`,
  autoBuild = true,
} = {}) {
  const missingBin = ["bin/app.html", "bin/server.mjs", "bin/feishu-daemon.mjs"].some(
    (rel) => !fsSync.existsSync(path.join(rootDir, ...rel.split("/")))
  );
  if (missingBin && autoBuild) {
    execFileSync(process.execPath, [path.join(rootDir, "scripts", "build.mjs")], {
      cwd: rootDir,
      stdio: "inherit",
    });
  }

  const filesObj = {};
  for (const relPath of ALLOWED_UPDATE_FILES) {
    const abs = path.join(rootDir, ...relPath.split("/"));
    const buf = await fs.readFile(abs);
    if (!buf.length) throw new Error(`打包失败：文件为空 ${relPath}`);
    filesObj[relPath] = {
      encoding: "utf8",
      size: buf.length,
      sha256: sha256Hex(buf),
      content: buf.toString("utf-8"),
    };
  }

  const bundlePayload = {
    schema: "geminibot.plugin.bundle",
    formatVersion: 1,
    version,
    publishedAt,
    minNodeVersion: "22.5.0",
    files: filesObj,
  };

  const jsonBuf = Buffer.from(JSON.stringify(bundlePayload), "utf-8");
  const gzBuf = zlib.gzipSync(jsonBuf, { level: 9 });
  const bundleSha256 = sha256Hex(gzBuf);
  const bundleFileName = `geminibot-plugin-v${version}.bundle.json.gz`;

  const noteEntry = getReleaseNotesForVersion(version) || {
    version,
    date: publishedAt.slice(0, 10),
    title: `GeminiBot v${version}`,
    summary: `GeminiBot v${version} 已发布，包含最新功能与稳定性优化。`,
    highlights: ["✨ 包含最新功能改进与问题修复"],
    details: `## GeminiBot v${version}\n\n- 包含最新功能改进与问题修复。`,
  };

  const cleanBase = String(baseDownloadUrl || "").replace(/\/+$/, "");
  const manifest = {
    schema: "geminibot.release.manifest",
    version,
    tagName,
    publishedAt,
    title: noteEntry.title,
    summary: noteEntry.summary,
    highlights: noteEntry.highlights,
    notes: noteEntry.details,
    minNodeVersion: "22.5.0",
    releaseUrl: `${RELEASE_REPO_URL}/releases/tag/${tagName}`,
    bundleFileName,
    bundleUrl: `${cleanBase}/${bundleFileName}`,
    bundleSha256,
    bundleSize: gzBuf.length,
  };

  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf-8");
  const manifestSha256 = sha256Hex(manifestBuf);
  const checksumsText = `${bundleSha256}  ${bundleFileName}\n${manifestSha256}  release-manifest.json\n`;
  const releaseNotesMd = [
    `# ${noteEntry.title}（${tagName}）`,
    "",
    noteEntry.summary,
    "",
    ...noteEntry.highlights.map((h) => `- ${h}`),
    "",
    noteEntry.details,
    "",
    "---",
    "",
    "### 安装与更新说明",
    "- **已有用户**：在 GeminiBot 插件左下角看到新版提示后，点击 **「立即更新」** 即可自动完成校验与热更新（自动保留原有 `mcp_config.json` 与工作区数据），完成后在 Antigravity 插件管理页开关重载一次生效。",
    `- **SHA-256 校验**：\`${bundleSha256}\`（\`${bundleFileName}\`）`,
    "",
  ].join("\n");

  await fs.mkdir(outDir, { recursive: true });
  await Promise.all([
    fs.writeFile(path.join(outDir, bundleFileName), gzBuf),
    fs.writeFile(path.join(outDir, "release-manifest.json"), manifestBuf),
    fs.writeFile(path.join(outDir, "SHA256SUMS.txt"), checksumsText, "utf-8"),
    fs.writeFile(path.join(outDir, "RELEASE_NOTES.md"), releaseNotesMd, "utf-8"),
  ]);

  return {
    outDir,
    bundleFileName,
    bundlePath: path.join(outDir, bundleFileName),
    manifestPath: path.join(outDir, "release-manifest.json"),
    checksumsPath: path.join(outDir, "SHA256SUMS.txt"),
    notesPath: path.join(outDir, "RELEASE_NOTES.md"),
    bundleSha256,
    bundleSize: gzBuf.length,
    manifest,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const res = await buildReleasePackage({});
  console.log(
    `📦 Release package ready -> ${res.outDir}\n` +
      `  ${res.bundleFileName} (${(res.bundleSize / 1024 / 1024).toFixed(2)} MB, sha256=${res.bundleSha256})\n` +
      `  release-manifest.json\n` +
      `  SHA256SUMS.txt\n` +
      `  RELEASE_NOTES.md`
  );
}
