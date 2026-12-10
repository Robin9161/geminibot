import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { JSDOM } from "jsdom";

import { buildReleasePackage } from "../scripts/package-release.mjs";
import {
  buildManualUpgradeGuide,
  compareSemver,
  extractHighlightsFromMarkdown,
  isNewerVersion,
} from "../src/lib/release-notes.mjs";
import { atomicWriteBuffer } from "../src/lib/storage.mjs";
import {
  ackWhatsNew,
  ALLOWED_UPDATE_FILES,
  applyPluginUpdate,
  checkForUpdate,
  getCachedUpdateSummary,
  OFFICIAL_UPDATE_HOSTS,
  updatePreferences,
  validateUpdateUrl,
  verifyAndUnpackBundle,
} from "../src/lib/update-manager.mjs";
import { bindModalDOM, renderModal } from "../src/modals.js";
import { renderSidebarDOM } from "../src/ui/sidebar.js";
import { createInitialState } from "../src/ui/state.js";
import { bindDiyView, renderDiyView } from "../src/view-diy.js";
import { createTmpWorkspace } from "./helpers/tmp-workspace.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function sha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function createFakeBundleGz({
  version = "6.7.0",
  minNodeVersion = "22.5.0",
  pluginJsonVersion = version,
  extraFile = null,
  tamperFileSha = false,
} = {}) {
  const files = {};
  for (const rel of ALLOWED_UPDATE_FILES) {
    const content =
      rel === "plugin.json"
        ? JSON.stringify({ name: "geminibot", version: pluginJsonVersion }, null, 2)
        : `// updated ${rel} for v${version}\n`;
    const buf = Buffer.from(content, "utf-8");
    files[rel] = {
      encoding: "utf8",
      size: buf.length,
      sha256: tamperFileSha && rel === "bin/app.html" ? "0".repeat(64) : sha256(buf),
      content,
    };
  }
  if (extraFile) {
    const buf = Buffer.from("evil", "utf-8");
    files[extraFile] = { encoding: "utf8", size: buf.length, sha256: sha256(buf), content: "evil" };
  }
  const payload = {
    schema: "geminibot.plugin.bundle",
    formatVersion: 1,
    version,
    publishedAt: "2026-12-11T08:00:00Z",
    minNodeVersion,
    files,
  };
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(payload), "utf-8"));
  return { gz, sha: sha256(gz) };
}

async function withDom(runFn) {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <div id="gb-sb-backdrop"></div>
      <aside id="gb-sidebar-host"></aside>
      <main id="gb-stage-scroll"></main>
      <div id="gb-modal-host"></div>
      <div id="gb-toast"></div>
    </body></html>`,
    { url: "http://localhost/" }
  );
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  try {
    return await runFn(dom);
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
}

async function startMcpSession({ workspaceDir, env = {}, timeoutMs = 15_000 }) {
  const proc = spawn(process.execPath, [path.join(ROOT_DIR, "src", "server-src.mjs")], {
    env: {
      ...process.env,
      GEMINIBOT_WORKSPACE: workspaceDir,
      GEMINIBOT_APP_HTML: path.join(ROOT_DIR, "README.md"),
      GEMINIBOT_DISABLE_HOST_LOG_SCAN: "1",
      GEMINIBOT_DISABLE_UPDATE_CHECK: "1",
      GEMINIBOT_DISABLE_DAEMON_RESTART: "1",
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

  const request = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP timeout: ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, timer });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  await request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "phase15-test", version: "1.0.0" },
  });
  proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);

  return {
    listTools: () => request("tools/list", {}),
    callTool: (name, args) => request("tools/call", { name, arguments: args }),
    close: async () => {
      proc.kill();
      await new Promise((r) => setTimeout(r, 40));
    },
  };
}

describe("Phase 15 · 自动更新检测、功能汇报、SHA-256 校验与安全热替换 (v6.6.0)", () => {
  it("1. SemVer 版本比对、Markdown 亮点提取与更新源 URL 安全校验", () => {
    assert.equal(compareSemver("6.6.0", "6.5.1"), 1);
    assert.equal(compareSemver("v6.6.0", "6.6.0"), 0);
    assert.equal(compareSemver("6.6.0-beta.1", "6.6.0"), -1);
    assert.equal(isNewerVersion("6.7.0", "6.6.0"), true);
    assert.equal(isNewerVersion("6.5.9", "6.6.0"), false);

    const hls = extractHighlightsFromMarkdown("## 亮点\n- **一键更新**：自动校验 SHA-256\n- 保留 `mcp_config.json`\n");
    assert.equal(hls.length, 2);
    assert.equal(hls[0], "一键更新：自动校验 SHA-256");

    assert.equal(validateUpdateUrl("https://api.github.com/repos/Robin9161/geminibot/releases/latest", { allowedHosts: OFFICIAL_UPDATE_HOSTS }).ok, true);
    assert.equal(validateUpdateUrl("http://api.github.com/repos/Robin9161/geminibot/releases/latest").ok, false);
    assert.equal(validateUpdateUrl("https://user:pass@github.com/a").ok, false);
    assert.equal(validateUpdateUrl("https://192.168.1.6/release-manifest.json").ok, false);
    assert.equal(validateUpdateUrl("https://evil.example.com/bundle.gz", { allowedHosts: OFFICIAL_UPDATE_HOSTS }).ok, false);
    assert.equal(validateUpdateUrl("http://127.0.0.1:9999/manifest.json", { allowLoopback: true }).ok, true);

    const guide = buildManualUpgradeGuide({ version: "6.7.0" });
    assert.ok(guide.agyPrompt.includes("v6.7.0"));
    assert.ok(guide.macCommand.includes("install:plugin"));
    assert.ok(guide.winCommand.includes("install:plugin"));
  });

  it("2. 预构建更新包安全校验：拒绝哈希篡改、白名单越权、降级攻击与低版本 Node", () => {
    const valid = createFakeBundleGz({ version: "6.7.0" });
    const okUnpacked = verifyAndUnpackBundle(valid.gz, {
      expectedVersion: "6.7.0",
      expectedSha256: valid.sha,
      currentVersion: "6.6.0",
    });
    assert.equal(okUnpacked.ok, true);
    assert.equal(okUnpacked.files.size, ALLOWED_UPDATE_FILES.length);

    // 整包 SHA-256 篡改拦截
    assert.throws(
      () =>
        verifyAndUnpackBundle(valid.gz, {
          expectedVersion: "6.7.0",
          expectedSha256: "f".repeat(64),
          currentVersion: "6.6.0",
        }),
      /SHA-256 校验不匹配/
    );

    // 单文件 SHA-256 篡改拦截
    const tampered = createFakeBundleGz({ version: "6.7.0", tamperFileSha: true });
    assert.throws(
      () =>
        verifyAndUnpackBundle(tampered.gz, {
          expectedVersion: "6.7.0",
          expectedSha256: tampered.sha,
          currentVersion: "6.6.0",
        }),
      /文件哈希校验失败/
    );

    // 注入白名单之外文件（如尝试覆写 mcp_config.json）拦截
    const injected = createFakeBundleGz({ version: "6.7.0", extraFile: "mcp_config.json" });
    assert.throws(
      () =>
        verifyAndUnpackBundle(injected.gz, {
          expectedVersion: "6.7.0",
          expectedSha256: injected.sha,
          currentVersion: "6.6.0",
        }),
      /白名单不一致/
    );

    // 降级攻击拦截
    const downgrade = createFakeBundleGz({ version: "6.5.0" });
    assert.throws(
      () =>
        verifyAndUnpackBundle(downgrade.gz, {
          expectedVersion: "6.5.0",
          expectedSha256: downgrade.sha,
          currentVersion: "6.6.0",
        }),
      /阻止降级覆盖/
    );

    // Node 版本不足拦截
    const hiNode = createFakeBundleGz({ version: "6.7.0", minNodeVersion: "99.0.0" });
    assert.throws(
      () =>
        verifyAndUnpackBundle(hiNode.gz, {
          expectedVersion: "6.7.0",
          expectedSha256: hiNode.sha,
          currentVersion: "6.6.0",
          nodeVersion: "22.10.0",
        }),
      /要求 Node\.js/
    );
  });

  it("3. 本地模拟发布服务全链路：检测更新、ETag 304、热替换保留 mcp_config.json、写盘失败自动回滚与重载清除", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "gb-p15-upd-"));
    const pluginDir = path.join(tmpDir, "plugin-install");
    const stateFile = path.join(tmpDir, "update-state.json");
    const fakeRepoDir = path.join(tmpDir, "fake-repo");
    const outReleaseDir = path.join(tmpDir, "dist-release");

    // 构造模拟插件安装目录（含用户自定义 mcp_config.json）
    await fs.mkdir(path.join(pluginDir, "bin"), { recursive: true });
    await fs.mkdir(path.join(pluginDir, "assets"), { recursive: true });
    const origMcp = JSON.stringify({ mcpServers: { studio: { command: "/custom/node", env: { GEMINIBOT_WORKSPACE: "/my/ws" } } } });
    await fs.writeFile(path.join(pluginDir, "mcp_config.json"), origMcp, "utf-8");
    await fs.writeFile(path.join(pluginDir, "plugin.json"), JSON.stringify({ name: "geminibot", version: "6.6.0" }), "utf-8");
    await fs.writeFile(path.join(pluginDir, "bin", "app.html"), "<html>old-6.6.0</html>", "utf-8");
    await fs.writeFile(path.join(pluginDir, "bin", "server.mjs"), "// old server 6.6.0\n", "utf-8");
    await fs.writeFile(path.join(pluginDir, "bin", "feishu-daemon.mjs"), "// old daemon 6.6.0\n", "utf-8");
    await fs.writeFile(path.join(pluginDir, "assets", "logo.svg"), "<svg>old</svg>", "utf-8");

    // 用真实 scripts/package-release.mjs 生成 v6.7.0 更新包
    await fs.mkdir(path.join(fakeRepoDir, "bin"), { recursive: true });
    await fs.mkdir(path.join(fakeRepoDir, "assets"), { recursive: true });
    await fs.writeFile(path.join(fakeRepoDir, "plugin.json"), JSON.stringify({ name: "geminibot", version: "6.7.0" }), "utf-8");
    await fs.writeFile(path.join(fakeRepoDir, "bin", "app.html"), "<html>new-6.7.0</html>", "utf-8");
    await fs.writeFile(path.join(fakeRepoDir, "bin", "server.mjs"), "// new server 6.7.0\n", "utf-8");
    await fs.writeFile(path.join(fakeRepoDir, "bin", "feishu-daemon.mjs"), "// new daemon 6.7.0\n", "utf-8");
    await fs.writeFile(path.join(fakeRepoDir, "assets", "logo.svg"), "<svg>new-6.7.0</svg>", "utf-8");

    let hitCount = 0;
    let releasePkg = null;
    const server = http.createServer(async (req, res) => {
      if (req.url === "/releases/latest") {
        hitCount++;
        if (req.headers["if-none-match"] === '"etag-670"') {
          res.writeHead(304, { etag: '"etag-670"' });
          res.end();
          return;
        }
        const base = `http://127.0.0.1:${server.address().port}`;
        res.writeHead(200, { "content-type": "application/json", etag: '"etag-670"' });
        res.end(
          JSON.stringify({
            tag_name: "v6.7.0",
            name: "v6.7.0 · 超顺滑自动更新测试版",
            body: "- 新增功能一\n- 新增功能二",
            published_at: "2026-12-11T08:00:00Z",
            html_url: "https://github.com/Robin9161/geminibot/releases/tag/v6.7.0",
            assets: [
              { name: "release-manifest.json", browser_download_url: `${base}/assets/release-manifest.json` },
              {
                name: releasePkg.bundleFileName,
                browser_download_url: `${base}/assets/${releasePkg.bundleFileName}`,
                size: releasePkg.bundleSize,
              },
            ],
          })
        );
        return;
      }
      if (req.url === "/assets/release-manifest.json") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(await fs.readFile(releasePkg.manifestPath));
        return;
      }
      if (req.url === `/assets/${releasePkg.bundleFileName}`) {
        res.writeHead(200, { "content-type": "application/gzip" });
        res.end(await fs.readFile(releasePkg.bundlePath));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    const base = `http://127.0.0.1:${port}`;
    try {
      releasePkg = await buildReleasePackage({
        rootDir: fakeRepoDir,
        outDir: outReleaseDir,
        version: "6.7.0",
        baseDownloadUrl: `${base}/assets`,
        autoBuild: false,
      });

      const env = {
        ...process.env,
        GEMINIBOT_UPDATE_STATE_FILE: stateFile,
        GEMINIBOT_UPDATE_API_URL: `${base}/releases/latest`,
        GEMINIBOT_ALLOW_LOOPBACK_UPDATE: "1",
        GEMINIBOT_DISABLE_DAEMON_RESTART: "1",
        ANTIGRAVITY_PLUGIN_DIR: pluginDir,
      };

      // 3a) 首次检查发现 v6.7.0 并具备一键更新能力
      const check1 = await checkForUpdate({ force: true, currentVersion: "6.6.0", env });
      assert.equal(check1.ok, true);
      assert.equal(check1.summary.hasUpdate, true);
      assert.equal(check1.summary.canAutoUpdate, true);
      assert.equal(check1.summary.latest.version, "6.7.0");
      assert.equal(check1.summary.showBadge, true);

      // 3b) 节流窗口内非强制检查命中缓存（零网络请求）
      const prevHits = hitCount;
      const checkCached = await checkForUpdate({ force: false, currentVersion: "6.6.0", env });
      assert.equal(checkCached.cached, true);
      assert.equal(hitCount, prevHits);

      // 3c) 模拟 7 小时后触发 ETag 304 Not Modified
      const check304 = await checkForUpdate({
        force: false,
        currentVersion: "6.6.0",
        env,
        nowFn: () => Date.now() + 7 * 3600 * 1000,
      });
      assert.equal(check304.ok, true);
      assert.equal(check304.notModified, true);

      // 3d) 模拟第 3 个文件写盘失败 -> 必须自动回滚全部已写文件！
      let writeIdx = 0;
      const failApply = await applyPluginUpdate({
        currentVersion: "6.6.0",
        pluginDir,
        env,
        writeFileFn: async (targetAbs, buf) => {
          writeIdx++;
          if (writeIdx === 3) throw new Error("Simulated Windows EBUSY lock");
          return atomicWriteBuffer(targetAbs, buf);
        },
      });
      assert.equal(failApply.ok, false);
      assert.equal(failApply.rolledBack, true);
      assert.equal(failApply.fallbackRequired, true);
      assert.equal(await fs.readFile(path.join(pluginDir, "bin", "app.html"), "utf-8"), "<html>old-6.6.0</html>");
      assert.equal(await fs.readFile(path.join(pluginDir, "mcp_config.json"), "utf-8"), origMcp);

      // 3e) 正常执行一键热替换 -> 5 文件更新成功、mcp_config.json 原样保留、标记待重载
      const okApply = await applyPluginUpdate({ currentVersion: "6.6.0", pluginDir, env });
      assert.equal(okApply.ok, true);
      assert.equal(okApply.installedVersion, "6.7.0");
      assert.equal(okApply.requiresReload, true);
      assert.equal(okApply.summary.pendingReloadVersion, "6.7.0");
      assert.equal(await fs.readFile(path.join(pluginDir, "bin", "app.html"), "utf-8"), "<html>new-6.7.0</html>");
      assert.equal(JSON.parse(await fs.readFile(path.join(pluginDir, "plugin.json"), "utf-8")).version, "6.7.0");
      assert.equal(await fs.readFile(path.join(pluginDir, "mcp_config.json"), "utf-8"), origMcp);

      // 3f) 模拟用户重载进入 v6.7.0 -> pendingReloadVersion 自动清除
      const afterReload = await getCachedUpdateSummary({ currentVersion: "6.7.0", env });
      assert.equal(afterReload.pendingReloadVersion, "");
      assert.equal(afterReload.hasUpdate, false);

      // 3g) 确认偏好与 What's New 已读持久化
      const prefRes = await updatePreferences({ autoCheck: false, dismissVersion: "6.8.0", env });
      assert.equal(prefRes.ok, true);
      assert.equal(prefRes.summary.autoCheck, false);

      const ackRes = await ackWhatsNew({ version: "6.6.0", env });
      assert.equal(ackRes.ok, true);
      assert.equal(ackRes.summary.shouldShowWhatsNew, false);
    } finally {
      server.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("4. 真实 MCP stdio 闭环：保持精确 24 工具、app_bootstrap 携带 updateInfo、app_studio_config 支持更新四动作", async () => {
    const ws = await createTmpWorkspace();
    const stateFile = path.join(ws.dir, "_update_state.json");
    let mcp = null;
    try {
      mcp = await startMcpSession({
        workspaceDir: ws.dir,
        env: { GEMINIBOT_UPDATE_STATE_FILE: stateFile },
      });

      const tools = (await mcp.listTools()).result.tools;
      assert.equal(tools.length, 24);

      const boot = (await mcp.callTool("app_bootstrap", {})).result.structuredContent;
      assert.ok(boot.updateInfo);
      assert.equal(boot.updateInfo.shouldShowWhatsNew, true);
      assert.ok(Array.isArray(boot.updateInfo.recentReleaseNotes));

      const ack = (await mcp.callTool("app_studio_config", { action: "ack_whats_new" })).result.structuredContent;
      assert.equal(ack.ok, true);
      assert.equal(ack.updateInfo.shouldShowWhatsNew, false);

      // 非法镜像 URL 必须被拒绝
      const badPref = (
        await mcp.callTool("app_studio_config", { action: "update_prefs", mirrorManifestUrl: "http://192.168.1.5/m.json" })
      ).result.structuredContent;
      assert.equal(badPref.ok, false);

      const okPref = (
        await mcp.callTool("app_studio_config", { action: "update_prefs", autoCheck: false })
      ).result.structuredContent;
      assert.equal(okPref.ok, true);
      assert.equal(okPref.updateInfo.autoCheck, false);
    } finally {
      if (mcp) await mcp.close();
      await ws.cleanup();
    }
  });

  it("5. JSDOM 前端闭环：侧边栏新版徽章、更新功能汇报弹窗、首开 What's New 播报与 DIY 版本页", async () => {
    await withDom(async (dom) => {
      const doc = dom.window.document;
      const state = createInitialState();
      state.bots = [{ id: "diary", name: "日记师", avatarId: "diary", color: "#E87D3E" }];
      state.updateInfo = {
        currentVersion: "6.6.0",
        hasUpdate: true,
        dismissed: false,
        showBadge: true,
        canAutoUpdate: true,
        pendingReloadVersion: "",
        autoCheck: true,
        mirrorManifestUrl: "",
        shouldShowWhatsNew: true,
        latest: {
          version: "6.7.0",
          title: "协作工作流大幅提速",
          summary: "让同事用起来更顺手",
          highlights: ["⚡ 极速响应", "🧩 新增模板市场"],
          notes: "## 详情\n- 更稳更快",
          bundleSize: 4 * 1024 * 1024,
        },
        currentReleaseNotes: {
          version: "6.6.0",
          date: "2026-12-10",
          title: "自动更新上线",
          summary: "不用再敲命令行",
          highlights: ["🔔 自动检测", "⚡ 一键热更新"],
          details: "## 详情\n测试播报",
        },
        recentReleaseNotes: [
          { version: "6.6.0", date: "2026-12-10", title: "自动更新上线", summary: "不用再敲命令行", highlights: ["🔔 自动检测"] },
        ],
        manualGuide: buildManualUpgradeGuide({ version: "6.7.0" }),
      };

      const calls = [];
      const mockApp = {
        callServerTool: async ({ name, arguments: args }) => {
          calls.push({ name, args });
          if (args.action === "apply_update") {
            return {
              structuredContent: {
                ok: true,
                installedVersion: "6.7.0",
                requiresReload: true,
                updateInfo: { ...state.updateInfo, pendingReloadVersion: "6.7.0", showBadge: true },
              },
            };
          }
          if (args.action === "ack_whats_new") {
            return {
              structuredContent: {
                ok: true,
                updateInfo: { ...state.updateInfo, shouldShowWhatsNew: false },
              },
            };
          }
          return { structuredContent: { ok: true, updateInfo: state.updateInfo } };
        },
      };

      const renderModalHost = () => {
        const host = doc.getElementById("gb-modal-host");
        host.innerHTML = renderModal(state);
        bindModalDOM({
          app: mockApp,
          state,
          renderModalHost,
          renderAll,
          refreshBootstrap: async () => {},
          selectThread: async () => {},
          setView: (v) => {
            state.view = v;
          },
          showToast: () => {},
        });
      };
      const renderSidebar = () => {
        renderSidebarDOM({
          app: mockApp,
          state,
          setView: (v) => {
            state.view = v;
          },
          selectThread: async () => {},
          refreshBootstrap: async () => {},
          renderAll,
          renderModalHost,
        });
      };
      const renderAll = () => {
        renderSidebar();
        renderModalHost();
      };

      renderSidebar();
      const verBtn = doc.querySelector("#btn-sb-update");
      assert.ok(verBtn);
      assert.ok(verBtn.classList.contains("has-update"));
      assert.ok(verBtn.textContent.includes("有新版"));

      // 点击侧边栏徽章 -> 弹出更新汇报弹窗 -> 点击一键更新
      verBtn.click();
      assert.equal(state.modal?.kind, "update");
      assert.ok(doc.querySelector("#btn-upd-apply"));
      assert.ok(doc.getElementById("gb-modal-host").innerHTML.includes("协作工作流大幅提速"));
      doc.querySelector("#btn-upd-apply").click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(calls.some((c) => c.args.action === "apply_update"), true);
      assert.equal(state.updateInfo.pendingReloadVersion, "6.7.0");
      assert.ok(doc.querySelector("#btn-sb-update").classList.contains("is-reload"));

      // 首开 What's New 播报 & 点击「我知道了」
      state.modal = { kind: "update", mode: "whats_new" };
      renderModalHost();
      assert.ok(doc.querySelector("#btn-upd-ack-whats-new"));
      doc.querySelector("#btn-upd-ack-whats-new").click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(calls.some((c) => c.args.action === "ack_whats_new"), true);
      assert.equal(state.updateInfo.shouldShowWhatsNew, false);

      // DIY -> 版本与更新页渲染与保存设置
      state.view = "diy";
      state.diyTab = "updates";
      const stage = doc.getElementById("gb-stage-scroll");
      stage.innerHTML = renderDiyView(state);
      bindDiyView({
        app: mockApp,
        state,
        renderAll,
        renderMain: () => {
          stage.innerHTML = renderDiyView(state);
        },
        renderModalHost,
        refreshBootstrap: async () => {},
        selectThread: async () => {},
        showToast: () => {},
      });
      assert.ok(stage.querySelector("#diy-upd-auto"));
      assert.ok(stage.querySelector("#diy-upd-mirror"));
      stage.querySelector("#diy-upd-save-prefs").click();
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(calls.some((c) => c.args.action === "update_prefs"), true);
    });
  });
});
