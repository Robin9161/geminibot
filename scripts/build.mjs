import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const SRC_DIR = path.join(ROOT_DIR, "src");
const OUT_BIN = process.env.GEMINIBOT_OUT_BIN || path.join(ROOT_DIR, "bin");

await fs.mkdir(OUT_BIN, { recursive: true });

const clientBundle = await esbuild.build({
  entryPoints: [path.join(SRC_DIR, "client.js")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  write: false,
});
const clientCode = clientBundle.outputFiles[0].text.replace(/<\/script>/gi, "<\\/script>");
const css = await fs.readFile(path.join(SRC_DIR, "styles.css"), "utf-8");

const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>GeminiBot Studio</title>
  <style>${css}</style>
</head>
<body>
  <div id="app"></div>
  <script type="module">${clientCode}</script>
</body>
</html>
`;

await fs.writeFile(path.join(OUT_BIN, "app.html"), html, "utf-8");

const BANNER_JS =
  'import { createRequire as __gbCreateRequire } from "node:module"; import __gbPath from "node:path"; import { fileURLToPath as __gbFileUrl } from "node:url"; const require = __gbCreateRequire(import.meta.url); const __filename = __gbFileUrl(import.meta.url); const __dirname = __gbPath.dirname(__filename);';

await esbuild.build({
  entryPoints: [path.join(SRC_DIR, "server-src.mjs")],
  bundle: true,
  format: "esm",
  platform: "node",
  target: ["node22"],
  external: ["bufferutil", "utf-8-validate", "node:sqlite"],
  banner: { js: BANNER_JS },
  outfile: path.join(OUT_BIN, "server.mjs"),
});

await esbuild.build({
  entryPoints: [path.join(SRC_DIR, "feishu-daemon-src.mjs")],
  bundle: true,
  format: "esm",
  platform: "node",
  target: ["node22"],
  external: ["bufferutil", "utf-8-validate", "node:sqlite"],
  banner: { js: BANNER_JS },
  outfile: path.join(OUT_BIN, "feishu-daemon.mjs"),
});

const [appStat, srvStat, dmStat] = await Promise.all([
  fs.stat(path.join(OUT_BIN, "app.html")),
  fs.stat(path.join(OUT_BIN, "server.mjs")),
  fs.stat(path.join(OUT_BIN, "feishu-daemon.mjs")),
]);
console.log(
  `Built -> ${OUT_BIN}\n  app.html (${appStat.size} bytes)\n  server.mjs (${srvStat.size} bytes)\n  feishu-daemon.mjs (${dmStat.size} bytes)`
);
