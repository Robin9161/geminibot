import assert from "node:assert/strict";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { searchWorkspaceDocs } from "../src/drawer-store.mjs";
import { loadOrCreateDeviceIdentity } from "../src/lib/device-identity.mjs";
import { closeIndexDb } from "../src/lib/index-db.mjs";
import { createStoreManager } from "../src/lib/store-manager.mjs";
import {
  ensureAttachmentMaterialized,
  listConflictFiles,
  pushDirtyFiles,
  recordSoftDelete,
  resolveConflictFile,
  runBidirectionalSync,
} from "../src/lib/sync-engine.mjs";
import {
  computeNormalizedSha1,
  isWindowsUnsafeOrNoisePath,
  mergeStructuredJsonByPath,
  mergeThreadJsonl,
  normalizeSyncRelPath,
} from "../src/lib/sync-merge.mjs";
import { createMountDirBackend, createWebDavBackend } from "../src/lib/webdav-client.mjs";
import { buildRsyncArgs, collectSyncFiles, shouldSkipSyncPath } from "../src/nas-sync.mjs";
import { appendThreadMessage, deleteThreadMessage, readThread } from "../src/thread-store.mjs";
import { createTmpWorkspace } from "./helpers/tmp-workspace.mjs";

function xmlEscape(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * 基于真实目录的内置 Mock WebDAV HTTP 服务器，支持 PROPFIND(infinity & 1)/MKCOL/GET/HEAD/PUT(If-Match/If-None-Match)/DELETE。
 */
async function startFsWebdavServer(rootDir, { rejectConditionalWith501 = false, disableInfinity = false } = {}) {
  await fs.mkdir(rootDir, { recursive: true });
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const rawPath = decodeURIComponent(url.pathname).replace(/^\/+/, "");
      const relClean = rawPath.replace(/\/+$/, "");
      const targetAbs = path.resolve(rootDir, ...relClean.split("/").filter(Boolean));
      const rootAbs = path.resolve(rootDir);
      if (targetAbs !== rootAbs && !targetAbs.startsWith(rootAbs + path.sep)) {
        res.statusCode = 403;
        res.end("Forbidden");
        return;
      }

      const chunks = [];
      for await (const ch of req) chunks.push(ch);
      const reqBuf = Buffer.concat(chunks);

      const computeEtag = async (fp, st) => {
        if (!st || !st.isFile()) return "";
        const buf = await fs.readFile(fp);
        return `"${crypto.createHash("sha1").update(buf).digest("hex")}"`;
      };

      if (req.method === "MKCOL") {
        await fs.mkdir(targetAbs, { recursive: true });
        res.statusCode = 201;
        res.end();
        return;
      }

      if (req.method === "HEAD") {
        const st = await fs.stat(targetAbs).catch(() => null);
        if (!st || !st.isFile()) {
          res.statusCode = 404;
          res.end();
          return;
        }
        res.statusCode = 200;
        res.setHeader("Content-Length", String(st.size));
        res.setHeader("ETag", await computeEtag(targetAbs, st));
        res.setHeader("Last-Modified", st.mtime.toUTCString());
        res.end();
        return;
      }

      if (req.method === "GET") {
        const st = await fs.stat(targetAbs).catch(() => null);
        if (!st || !st.isFile()) {
          res.statusCode = 404;
          res.end("Not Found");
          return;
        }
        const buf = await fs.readFile(targetAbs);
        res.statusCode = 200;
        res.setHeader("ETag", `"${crypto.createHash("sha1").update(buf).digest("hex")}"`);
        res.setHeader("Last-Modified", st.mtime.toUTCString());
        res.end(buf);
        return;
      }

      if (req.method === "PUT") {
        const ifMatch = req.headers["if-match"];
        const ifNoneMatch = req.headers["if-none-match"];
        if (rejectConditionalWith501 && (ifMatch || ifNoneMatch)) {
          res.statusCode = 501;
          res.end("Not Implemented");
          return;
        }
        const st = await fs.stat(targetAbs).catch(() => null);
        if (ifNoneMatch === "*" && st && st.isFile()) {
          res.statusCode = 412;
          res.end("Precondition Failed");
          return;
        }
        if (ifMatch) {
          if (!st || !st.isFile()) {
            res.statusCode = 412;
            res.end("Precondition Failed");
            return;
          }
          const curEtag = await computeEtag(targetAbs, st);
          if (curEtag !== String(ifMatch).trim()) {
            res.statusCode = 412;
            res.end("Precondition Failed");
            return;
          }
        }
        await fs.mkdir(path.dirname(targetAbs), { recursive: true });
        await fs.writeFile(targetAbs, reqBuf);
        const newEtag = `"${crypto.createHash("sha1").update(reqBuf).digest("hex")}"`;
        res.statusCode = st ? 204 : 201;
        res.setHeader("ETag", newEtag);
        res.end();
        return;
      }

      if (req.method === "DELETE") {
        await fs.rm(targetAbs, { recursive: true, force: true });
        res.statusCode = 204;
        res.end();
        return;
      }

      if (req.method === "PROPFIND") {
        const depth = String(req.headers.depth || "infinity").toLowerCase();
        if (disableInfinity && depth === "infinity") {
          res.statusCode = 403;
          res.end("Depth infinity disabled");
          return;
        }
        const st = await fs.stat(targetAbs).catch(() => null);
        if (!st) {
          res.statusCode = 404;
          res.end();
          return;
        }

        const collected = [];
        const addEntry = async (absP, urlP, statObj) => {
          const isDir = statObj.isDirectory();
          const href = "/" + urlP.split("/").filter(Boolean).map(encodeURIComponent).join("/") + (isDir ? "/" : "");
          const etag = isDir ? "" : await computeEtag(absP, statObj);
          collected.push({ href, isDir, size: isDir ? 0 : statObj.size, etag, mtime: statObj.mtime.toUTCString() });
        };

        await addEntry(targetAbs, relClean, st);
        if (st.isDirectory() && depth !== "0") {
          const walk = async (curAbs, curUrlRel, curDepth) => {
            const ents = await fs.readdir(curAbs, { withFileTypes: true }).catch(() => []);
            for (const e of ents) {
              const childAbs = path.join(curAbs, e.name);
              const childRel = curUrlRel ? `${curUrlRel}/${e.name}` : e.name;
              const childSt = await fs.stat(childAbs).catch(() => null);
              if (!childSt) continue;
              await addEntry(childAbs, childRel, childSt);
              if (childSt.isDirectory() && depth === "infinity" && curDepth < 12) {
                await walk(childAbs, childRel, curDepth + 1);
              }
            }
          };
          await walk(targetAbs, relClean, 1);
        }

        const xml = `<?xml version="1.0" encoding="utf-8"?>\n<d:multistatus xmlns:d="DAV:">\n${collected
          .map(
            (c) => `<d:response>
  <d:href>${xmlEscape(c.href)}</d:href>
  <d:propstat><d:prop>
    ${c.isDir ? "<d:resourcetype><d:collection/></d:resourcetype>" : `<d:resourcetype/><d:getcontentlength>${c.size}</d:getcontentlength><d:getetag>${xmlEscape(c.etag)}</d:getetag>`}
    <d:getlastmodified>${xmlEscape(c.mtime)}</d:getlastmodified>
  </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
</d:response>`
          )
          .join("\n")}\n</d:multistatus>`;
        res.statusCode = 207;
        res.setHeader("Content-Type", "application/xml; charset=utf-8");
        res.end(xml);
        return;
      }

      res.statusCode = 405;
      res.end();
    } catch (err) {
      res.statusCode = 500;
      res.end(String(err?.message || err));
    }
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

describe("Phase 10B · 绿联 NAS 异构双向无损同步（MountDir ↔ WebDAV）", () => {
  it("1. collectSyncFiles 与 bidirectional sync 完整覆盖 digests/ 与 reviews/decisions/", async () => {
    const ws = await createTmpWorkspace();
    const nasRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gb-nas-dir-"));
    try {
      await fs.mkdir(path.join(ws.dir, "digests", "weekly"), { recursive: true });
      await fs.mkdir(path.join(ws.dir, "reviews", "decisions"), { recursive: true });
      await fs.writeFile(path.join(ws.dir, "digests", "weekly", "2026-W49.md"), "# 周报\n重点复盘\n", "utf-8");
      await fs.writeFile(
        path.join(ws.dir, "reviews", "decisions", "dec-1.md"),
        "---\nid: dec-1\ntitle: 测试决策\nstatus: open\n---\n内容\n",
        "utf-8"
      );

      const collected = await collectSyncFiles({ workspaceDir: ws.dir });
      assert.ok(collected.some((f) => f.relPath === "digests/weekly/2026-W49.md"));
      assert.ok(collected.some((f) => f.relPath === "reviews/decisions/dec-1.md"));

      const mgr = createStoreManager();
      await mgr.loadStore();
      const dev = await loadOrCreateDeviceIdentity();
      const backend = createMountDirBackend(nasRoot);
      const res = await runBidirectionalSync({ workspaceDir: ws.dir, backend, deviceIdentity: dev, storeMgr: mgr });
      assert.equal(res.ok, true);
      assert.equal(fsSync.existsSync(path.join(nasRoot, "digests", "weekly", "2026-W49.md")), true);
      assert.equal(fsSync.existsSync(path.join(nasRoot, "reviews", "decisions", "dec-1.md")), true);
    } finally {
      await fs.rm(nasRoot, { recursive: true, force: true });
      await ws.cleanup();
    }
  });

  it("2. 真实异构互通：Win(MountDirBackend Z:\\GeminiBot) ↔ 共享 NAS ↔ Mac(WebDavBackend)，JSONL 并发无损合并与删除墓碑", async () => {
    const nasSharedDir = await fs.mkdtemp(path.join(os.tmpdir(), "gb-shared-nas-"));
    const srv = await startFsWebdavServer(nasSharedDir, { disableInfinity: true });

    const wsWin = await createTmpWorkspace();
    const wsMacDir = await fs.mkdtemp(path.join(os.tmpdir(), "gb-mac-ws-"));
    const devMacFile = path.join(wsMacDir, ".dev-mac.json");
    try {
      // Win 初始化集群与首轮同步
      const mgrWin = createStoreManager();
      await mgrWin.loadStore();
      const winDev = await loadOrCreateDeviceIdentity();
      const winBackend = createMountDirBackend(path.join(nasSharedDir, "GeminiBot"));
      const t0 = Date.now() - 10_000;

      await appendThreadMessage(
        "bot-diary",
        { id: "m-base", sender: "user", text: "共同起点消息", ts: t0 },
        { workspaceDir: wsWin.dir, deviceId: winDev.deviceId, updatedAt: t0 }
      );
      await appendThreadMessage(
        "bot-diary",
        { id: "m-del", sender: "user", text: "待删旧消息", ts: t0 + 100 },
        { workspaceDir: wsWin.dir, deviceId: winDev.deviceId, updatedAt: t0 + 100 }
      );

      const s1 = await runBidirectionalSync({ workspaceDir: wsWin.dir, backend: winBackend, deviceIdentity: winDev, storeMgr: mgrWin });
      assert.equal(s1.ok, true);

      // Mac 通过 WebDAV 外网接入同一共享 NAS
      const macBackend = createWebDavBackend({
        webdavUrl: srv.baseUrl,
        webdavRemoteDir: "/GeminiBot",
      });
      const macDev = await loadOrCreateDeviceIdentity({ filePath: devMacFile });
      const s2 = await runBidirectionalSync({ workspaceDir: wsMacDir, backend: macBackend, deviceIdentity: macDev });
      assert.equal(s2.ok, true);

      const macInitMsgs = await readThread("bot-diary", { workspaceDir: wsMacDir, limit: 0 });
      assert.ok(macInitMsgs.messages.some((m) => m.id === "m-base"));

      // 断网离线并发写入：Win 写 m-win-1 且删除 m-del；Mac 写 m-mac-1 且新增一篇日记
      await appendThreadMessage(
        "bot-diary",
        { id: "m-win-1", sender: "user", text: "家里Win离线新增消息", ts: t0 + 1000 },
        { workspaceDir: wsWin.dir, deviceId: winDev.deviceId, updatedAt: t0 + 1000 }
      );
      await deleteThreadMessage("bot-diary", "m-del", {
        workspaceDir: wsWin.dir,
        deviceId: winDev.deviceId,
        deletedAt: t0 + 1500,
      });

      await appendThreadMessage(
        "bot-diary",
        { id: "m-mac-1", sender: "bot", text: "外网Mac离线新增回复", ts: t0 + 1100 },
        { workspaceDir: wsMacDir, deviceId: macDev.deviceId, updatedAt: t0 + 1100 }
      );
      await fs.mkdir(path.join(wsMacDir, "diaries", "entries"), { recursive: true });
      await fs.writeFile(
        path.join(wsMacDir, "diaries", "entries", "2026-12-06.md"),
        "---\ndate: 2026-12-06\ntags: [同步验证]\nmood: 5\nprivate: false\n---\n\n# 异构同步记录\n\n外网 Mac 写下的独家内容_MAC_SYNC_KEYWORD。\n",
        "utf-8"
      );

      // Mac 先同步推送 -> Win 同步合并 -> Mac 再拉回最终一致
      const s3 = await runBidirectionalSync({ workspaceDir: wsMacDir, backend: macBackend, deviceIdentity: macDev });
      assert.equal(s3.ok, true);
      const s4 = await runBidirectionalSync({ workspaceDir: wsWin.dir, backend: winBackend, deviceIdentity: winDev, storeMgr: mgrWin });
      assert.equal(s4.ok, true);
      assert.ok(s4.merged >= 1);
      const s5 = await runBidirectionalSync({ workspaceDir: wsMacDir, backend: macBackend, deviceIdentity: macDev });
      assert.equal(s5.ok, true);

      const finalWinMsgs = (await readThread("bot-diary", { workspaceDir: wsWin.dir, limit: 0 })).messages.map((m) => m.id);
      const finalMacMsgs = (await readThread("bot-diary", { workspaceDir: wsMacDir, limit: 0 })).messages.map((m) => m.id);
      assert.deepEqual(finalWinMsgs, finalMacMsgs);
      assert.ok(finalWinMsgs.includes("m-base"));
      assert.ok(finalWinMsgs.includes("m-win-1"));
      assert.ok(finalWinMsgs.includes("m-mac-1"));
      assert.equal(finalWinMsgs.includes("m-del"), false, "删除墓碑必须阻止已删消息复活");

      // Win 的 SQLite FTS5 在同步拉取后立即能搜到 Mac 新建的日记
      const hits = await searchWorkspaceDocs("MAC_SYNC_KEYWORD", { workspaceDir: wsWin.dir });
      assert.ok(hits.some((h) => h.relPath === "diaries/entries/2026-12-06.md"));

      // 验证 JSONL 合并纯函数顺序确定性 + 超过 30 天陈旧墓碑自动裁剪
      const t1 = `${JSON.stringify({ op: "msg", msg: { id: "a", ts: 10, deviceId: "d1", text: "1" } })}\n`;
      const t2 = `${JSON.stringify({ op: "msg", msg: { id: "b", ts: 10, deviceId: "d2", text: "2" } })}\n`;
      assert.equal(mergeThreadJsonl(t1, t2), mergeThreadJsonl(t2, t1));

      const staleNow = 1_800_000_000_000;
      const staleTomb = `${JSON.stringify({ op: "delete", id: "old-msg", deletedAt: staleNow - 31 * 86_400_000 })}\n`;
      const freshTomb = `${JSON.stringify({ op: "delete", id: "fresh-msg", deletedAt: staleNow - 2 * 86_400_000 })}\n`;
      const mergedPruned = mergeThreadJsonl(staleTomb, freshTomb, { nowMs: staleNow });
      assert.equal(mergedPruned.includes("old-msg"), false);
      assert.equal(mergedPruned.includes("fresh-msg"), true);
    } finally {
      closeIndexDb(wsMacDir);
      await srv.close();
      await fs.rm(nasSharedDir, { recursive: true, force: true });
      await fs.rm(wsMacDir, { recursive: true, force: true });
      await wsWin.cleanup();
    }
  });

  it("3. MD 同篇并发编辑保留 .conflict-* 副本零丢字、无 If-Match 501 降级预检、大附件懒加载与 NFD/NFC 归一化", async () => {
    const nasDir = await fs.mkdtemp(path.join(os.tmpdir(), "gb-nas-conf-"));
    // 专门打开 rejectConditionalWith501 验证不支持 If-Match 的服务器降级逻辑！
    const srv = await startFsWebdavServer(nasDir, { rejectConditionalWith501: true });
    const wsA = await createTmpWorkspace();
    const wsB = await fs.mkdtemp(path.join(os.tmpdir(), "gb-ws-b-"));
    try {
      const beA = createWebDavBackend({ webdavUrl: srv.baseUrl, webdavRemoteDir: "/GeminiBot" });
      const beB = createWebDavBackend({ webdavUrl: srv.baseUrl, webdavRemoteDir: "/GeminiBot" });
      const devA = await loadOrCreateDeviceIdentity();
      const devB = { deviceId: "dev-mac-b", name: "外出Mac" };

      await fs.mkdir(path.join(wsA.dir, "diaries", "entries"), { recursive: true });
      await fs.writeFile(path.join(wsA.dir, "diaries", "entries", "note.md"), "# 初始标题\n第一版\n", "utf-8");

      // 大附件（超过阈值 2048 B）
      await fs.mkdir(path.join(wsA.dir, "attachments", "2026-12"), { recursive: true });
      const bigBuf = Buffer.alloc(4096, 0x42);
      await fs.writeFile(path.join(wsA.dir, "attachments", "2026-12", "big-photo.png"), bigBuf);

      const mgrA = createStoreManager();
      await mgrA.loadStore();
      await runBidirectionalSync({ workspaceDir: wsA.dir, backend: beA, deviceIdentity: devA, storeMgr: mgrA });

      // B 仅按阈值 2048 同步：大附件应走懒加载而非立即落盘
      const resBInit = await runBidirectionalSync({
        workspaceDir: wsB,
        backend: beB,
        deviceIdentity: devB,
        localDeviceState: { syncState: { lazyAttachmentThresholdBytes: 2048 } },
      });
      assert.equal(resBInit.lazyAttachmentsCount, 1);
      assert.equal(fsSync.existsSync(path.join(wsB, "attachments", "2026-12", "big-photo.png")), false);

      // 按需点开下载大附件
      const mat = await ensureAttachmentMaterialized({
        workspaceDir: wsB,
        backend: beB,
        relPath: "attachments/2026-12/big-photo.png",
      });
      assert.equal(mat.ok, true);
      assert.equal(mat.downloaded, true);
      assert.equal(fsSync.readFileSync(path.join(wsB, "attachments", "2026-12", "big-photo.png")).length, 4096);

      // A 与 B 同时改同一篇 MD
      await fs.writeFile(path.join(wsA.dir, "diaries", "entries", "note.md"), "# 标题\nA 的修改版本\n", "utf-8");
      await fs.writeFile(path.join(wsB, "diaries", "entries", "note.md"), "# 标题\nB 的修改版本\n", "utf-8");

      await runBidirectionalSync({ workspaceDir: wsA.dir, backend: beA, deviceIdentity: devA, storeMgr: mgrA });
      const resBConf = await runBidirectionalSync({ workspaceDir: wsB, backend: beB, deviceIdentity: devB });
      assert.equal(resBConf.conflicts.length, 1);

      const foundConflicts = await listConflictFiles(wsB);
      assert.equal(foundConflicts.length, 1);
      assert.ok(foundConflicts[0].conflictRelPath.includes(".conflict-外出Mac-"));
      assert.equal(
        await fs.readFile(path.join(wsB, "diaries", "entries", "note.md"), "utf-8"),
        "# 标题\nA 的修改版本\n"
      );

      // keep_both 将冲突稿保存为独立归档且清掉 .conflict-*
      const resolved = await resolveConflictFile({
        workspaceDir: wsB,
        conflictRelPath: foundConflicts[0].conflictRelPath,
        resolution: "keep_both",
      });
      assert.equal(resolved.ok, true);
      assert.equal((await listConflictFiles(wsB)).length, 0);
      assert.equal(
        await fs.readFile(path.join(wsB, ...resolved.resolvedRelPath.split("/")), "utf-8"),
        "# 标题\nB 的修改版本\n"
      );

      // 集群 ID 不匹配防串库校验
      const alienBackend = createMountDirBackend(path.join(nasDir, "AlienCluster"));
      await alienBackend.putBuffer("sync/cluster.json", Buffer.from(JSON.stringify({ clusterId: "other-cluster-999" })));
      const mismatch = await runBidirectionalSync({ workspaceDir: wsA.dir, backend: alienBackend, deviceIdentity: devA, storeMgr: mgrA });
      assert.equal(mismatch.ok, false);
      assert.equal(mismatch.error, "CLUSTER_MISMATCH");

      // Win/Mac 路径 NFC 与 CRLF/LF 归一化及脏推送
      const nfd = "diaries/entries/Cafe\u0301.md";
      assert.equal(normalizeSyncRelPath(nfd), "diaries/entries/Caf\u00e9.md");
      assert.equal(isWindowsUnsafeOrNoisePath("diaries/bad:file?.md"), true);
      assert.equal(isWindowsUnsafeOrNoisePath("diaries/.DS_Store"), true);
      assert.equal(
        computeNormalizedSha1(Buffer.from("a\r\nb\r\n"), "x.md"),
        computeNormalizedSha1(Buffer.from("a\nb\n"), "x.md")
      );

      // 显式软删除传播
      await fs.writeFile(path.join(wsA.dir, "diaries", "entries", "to-delete.md"), "temp\n", "utf-8");
      await pushDirtyFiles({ workspaceDir: wsA.dir, backend: beA, relPaths: ["diaries/entries/to-delete.md"], deviceIdentity: devA });
      await runBidirectionalSync({ workspaceDir: wsB, backend: beB, deviceIdentity: devB });
      assert.equal(fsSync.existsSync(path.join(wsB, "diaries", "entries", "to-delete.md")), true);

      await recordSoftDelete({ workspaceDir: wsA.dir, relPath: "diaries/entries/to-delete.md", deviceId: devA.deviceId });
      await fs.unlink(path.join(wsA.dir, "diaries", "entries", "to-delete.md"));
      await runBidirectionalSync({ workspaceDir: wsA.dir, backend: beA, deviceIdentity: devA, storeMgr: mgrA });
      await runBidirectionalSync({ workspaceDir: wsB, backend: beB, deviceIdentity: devB });
      assert.equal(fsSync.existsSync(path.join(wsB, "diaries", "entries", "to-delete.md")), false);
    } finally {
      closeIndexDb(wsB);
      await srv.close();
      await fs.rm(nasDir, { recursive: true, force: true });
      await fs.rm(wsB, { recursive: true, force: true });
      await wsA.cleanup();
    }
  });

  it("4. 墓碑被更新编辑推翻后次轮同步不复删、结构化 JSON 3-way 合并与根目录末尾分隔符兼容", async () => {
    const nasRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gb-p10-tomb-"));
    const wsA = await createTmpWorkspace();
    const wsB = await fs.mkdtemp(path.join(os.tmpdir(), "gb-p10-tomb-b-"));
    try {
      const mgrA = createStoreManager();
      await mgrA.loadStore();
      const devA = await loadOrCreateDeviceIdentity();
      // 显式传入带末尾分隔符的挂载路径，模拟 Windows Z:\ 驱动器根目录语义
      const beA = createMountDirBackend(nasRoot + path.sep);
      const beB = createMountDirBackend(nasRoot);
      const devB = { deviceId: "dev-mac-b", name: "MacB", aliases: [] };

      let now = 1_796_600_000_000;
      await fs.mkdir(path.join(wsA.dir, "diaries", "entries"), { recursive: true });
      await fs.writeFile(path.join(wsA.dir, "diaries", "entries", "reborn.md"), "initial\n", "utf-8");
      await runBidirectionalSync({ workspaceDir: wsA.dir, backend: beA, deviceIdentity: devA, storeMgr: mgrA, nowFn: () => now });
      await runBidirectionalSync({ workspaceDir: wsB, backend: beB, deviceIdentity: devB, nowFn: () => now + 100 });

      // A 端先删除并推送墓碑到 NAS
      now += 5000;
      await recordSoftDelete({ workspaceDir: wsA.dir, relPath: "diaries/entries/reborn.md", deviceId: devA.deviceId });
      await fs.unlink(path.join(wsA.dir, "diaries", "entries", "reborn.md"));
      await runBidirectionalSync({ workspaceDir: wsA.dir, backend: beA, deviceIdentity: devA, storeMgr: mgrA, nowFn: () => now });

      // B 端在删除之后写出更新的新版本（> deletedAt + 2000）
      now += 10_000;
      await fs.writeFile(path.join(wsB, "diaries", "entries", "reborn.md"), "reborn v2\n", "utf-8");
      await fs.utimes(path.join(wsB, "diaries", "entries", "reborn.md"), now / 1000, now / 1000);

      // 第一轮同步：B 推翻墓碑并上传 reborn v2
      const syncB1 = await runBidirectionalSync({ workspaceDir: wsB, backend: beB, deviceIdentity: devB, nowFn: () => now });
      assert.equal(syncB1.ok, true);
      assert.equal(fsSync.existsSync(path.join(wsB, "diaries", "entries", "reborn.md")), true);

      // 第二轮同步（含连续同步 A 与 B）：已推翻的远端墓碑不得在下一轮再次误删文件
      now += 2000;
      await runBidirectionalSync({ workspaceDir: wsA.dir, backend: beA, deviceIdentity: devA, storeMgr: mgrA, nowFn: () => now });
      const syncB2 = await runBidirectionalSync({ workspaceDir: wsB, backend: beB, deviceIdentity: devB, nowFn: () => now + 100 });
      assert.equal(syncB2.deleted, 0);
      assert.equal(fsSync.existsSync(path.join(wsA.dir, "diaries", "entries", "reborn.md")), true);
      assert.equal(fsSync.existsSync(path.join(wsB, "diaries", "entries", "reborn.md")), true);

      // pushDirtyFiles 拒绝白名单之外路径
      await fs.writeFile(path.join(wsA.dir, "state", "local-device.json"), "{}", "utf-8");
      const dirtyRes = await pushDirtyFiles({
        workspaceDir: wsA.dir,
        backend: beA,
        relPaths: ["state/local-device.json"],
        deviceIdentity: devA,
        storeMgr: mgrA,
      });
      assert.equal(dirtyRes.pushed, 0);
      assert.equal(fsSync.existsSync(path.join(nasRoot, "state", "local-device.json")), false);

      // 3-way merge: topics.json、persona-atlas.json restore_deleted、canvas strings、store.json sections[].botIds
      const mergedTopics = mergeStructuredJsonByPath(
        "state/topics.json",
        {
          schema: "geminibot.topics",
          version: 2,
          items: [
            { id: "top-2", title: "保持2", updatedAt: 100 },
            { id: "top-a", title: "A新增", updatedAt: 200 },
          ],
        },
        {
          schema: "geminibot.topics",
          version: 2,
          items: [
            { id: "top-1", title: "旧话题1", updatedAt: 100 },
            { id: "top-2", title: "B改标题", updatedAt: 220 },
          ],
        },
        {
          baseObj: {
            schema: "geminibot.topics",
            version: 2,
            items: [
              { id: "top-1", title: "旧话题1", updatedAt: 100 },
              { id: "top-2", title: "保持2", updatedAt: 100 },
            ],
          },
        }
      );
      const topicIds = mergedTopics.merged.items.map((x) => x.id);
      assert.equal(topicIds.includes("top-1"), false);
      assert.equal(topicIds.includes("top-a"), true);
      assert.equal(mergedTopics.merged.items.find((x) => x.id === "top-2")?.title, "B改标题");

      const mergedAtlas = mergeStructuredJsonByPath(
        "state/persona-atlas.json",
        {
          version: 1,
          updatedAt: "2026-12-06",
          sections: {
            traits: [{ id: "t1", label: "恢复的特质", updatedAt: "2026-12-06" }],
            values: [],
            taste: [],
            evolution: [],
            patterns: [],
          },
          deletedItems: [],
        },
        {
          version: 1,
          updatedAt: "2026-12-05",
          sections: {
            traits: [{ id: "t2", label: "B新增特质", updatedAt: "2026-12-05" }],
            values: [],
            taste: [],
            evolution: [],
            patterns: [],
          },
          deletedItems: [{ id: "t1", deletedTs: 1000 }],
        },
        {
          baseObj: {
            version: 1,
            updatedAt: "2026-12-04",
            sections: { traits: [], values: [], taste: [], evolution: [], patterns: [] },
            deletedItems: [{ id: "t1", deletedTs: 1000 }],
          },
        }
      );
      assert.equal(mergedAtlas.merged.deletedItems.length, 0);
      assert.equal(mergedAtlas.merged.sections.traits.some((x) => x.id === "t1"), true);
      assert.equal(mergedAtlas.merged.sections.traits.some((x) => x.id === "t2"), true);

      const mergedCanvas = mergeStructuredJsonByPath(
        "state/canvas/draft-1.json",
        { id: "draft-1", body: "较新内容", updatedAt: "2026-12-06 10:30" },
        { id: "draft-1", body: "较旧内容", updatedAt: "2026-12-06 09:00" }
      );
      assert.equal(mergedCanvas.merged.body, "较新内容");

      const mergedStore = mergeStructuredJsonByPath(
        "state/store.json",
        {
          studio: { clusterId: "c1" },
          bots: [{ id: "bot-2" }, { id: "bot-a" }, { id: "bot-b" }],
          groups: [],
          sections: [{ id: "sec-1", botIds: ["bot-2", "bot-a"], updatedAt: 200 }],
        },
        {
          studio: { clusterId: "c1" },
          bots: [{ id: "bot-1" }, { id: "bot-2" }, { id: "bot-b" }],
          groups: [],
          sections: [{ id: "sec-1", botIds: ["bot-1", "bot-2", "bot-b"], updatedAt: 200 }],
        },
        {
          baseObj: {
            studio: { clusterId: "c1" },
            bots: [{ id: "bot-1" }, { id: "bot-2" }],
            groups: [],
            sections: [{ id: "sec-1", botIds: ["bot-1", "bot-2"], updatedAt: 100 }],
          },
        }
      );
      const secBots = mergedStore.merged.sections[0].botIds;
      assert.equal(secBots.includes("bot-1"), false);
      assert.equal(secBots.includes("bot-2"), true);
      assert.equal(secBots.includes("bot-a"), true);
      assert.equal(secBots.includes("bot-b"), true);

      // canvas/versions 保留 v2 包装壳 & .migrated.json 不参与同步
      const mergedVers = mergeStructuredJsonByPath(
        "state/canvas/versions/doc-1.json",
        { schema: "geminibot.canvas.versions", version: 2, docId: "doc-1", versions: [{ id: "v2", ts: 200 }] },
        { schema: "geminibot.canvas.versions", version: 2, docId: "doc-1", versions: [{ id: "v1", ts: 100 }] }
      );
      assert.equal(mergedVers.merged.schema, "geminibot.canvas.versions");
      assert.equal(mergedVers.merged.version, 2);
      assert.equal(mergedVers.merged.docId, "doc-1");
      assert.equal(mergedVers.merged.versions.length, 2);

      await fs.mkdir(path.join(wsA.dir, "state", "timeline"), { recursive: true });
      await fs.writeFile(path.join(wsA.dir, "state", "timeline", ".migrated.json"), "{}", "utf-8");
      const collected = await collectSyncFiles({ workspaceDir: wsA.dir });
      assert.equal(collected.some((f) => f.relPath.endsWith(".migrated.json")), false);
    } finally {
      closeIndexDb(wsB);
      await fs.rm(nasRoot, { recursive: true, force: true });
      await fs.rm(wsB, { recursive: true, force: true });
      await wsA.cleanup();
    }
  });

  it("5. shouldSkipSyncPath 跳过 *.bak.* 且仅更新本机同步状态时不触发无效轮转与次轮重传", async () => {
    assert.equal(shouldSkipSyncPath("state/store.json.bak.1", "store.json.bak.1"), true);
    assert.equal(shouldSkipSyncPath("state/store.json.bak.3", "store.json.bak.3"), true);
    assert.equal(shouldSkipSyncPath("diaries/entries/bak-note.md", "bak-note.md"), false);
    assert.equal(buildRsyncArgs("user@host:/dst").includes("--exclude=*.bak.[0-9]*"), true);

    const ws = await createTmpWorkspace();
    const nasRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gb-bak-skip-nas-"));
    try {
      const dev = { deviceId: "dev-bak-1", name: "Win主机", aliases: ["Win"], platform: "win32" };
      const be = createMountDirBackend(nasRoot);
      const mgr = createStoreManager({ getWorkspaceDirFn: () => ws.dir });
      await mgr.loadStore();
      mgr.getStore().studio.nasBackup = {
        ...mgr.getStore().studio.nasBackup,
        enabled: true,
        mode: "mount",
        mountPath: nasRoot,
        syncMode: "bidirectional",
      };
      await mgr.persistStore();

      // 修改一处共享字段触发一次真正 store.json 落盘，从而生成 store.json.bak.1
      mgr.getStore().studio.briefFocus = "系统工程";
      await mgr.persistStore();
      const bak1Path = path.join(ws.stateDir, "store.json.bak.1");
      assert.equal(fsSync.existsSync(bak1Path), true);
      const bak1Before = await fs.readFile(bak1Path, "utf-8");

      const res1 = await runBidirectionalSync({
        workspaceDir: ws.dir,
        backend: be,
        deviceIdentity: dev,
        localDeviceState: mgr.getLocalDeviceState(),
        storeMgr: mgr,
      });
      assert.equal(res1.ok, true);
      assert.equal((res1.conflicts || []).length, 0);

      // 模拟真实 cluster-runtime.syncNow()：仅写回本机同步进度并 persistStore()
      mgr.getStore().studio.nasBackup.lastSyncAt = res1.syncedAt;
      mgr.getStore().studio.nasBackup.lastStatus = res1.message;
      mgr.getStore().studio.nasBackup.lastFilesSynced = res1.filesSynced;
      mgr.getStore().studio.nasBackup.lastError = "";
      await mgr.persistStore();
      assert.equal(
        await fs.readFile(bak1Path, "utf-8"),
        bak1Before,
        "仅更新本机同步进度时 store.json 未变更，不得无效轮转覆盖 store.json.bak.1"
      );

      const res2 = await runBidirectionalSync({
        workspaceDir: ws.dir,
        backend: be,
        deviceIdentity: dev,
        localDeviceState: mgr.getLocalDeviceState(),
        storeMgr: mgr,
      });
      assert.equal(res2.ok, true);
      assert.equal(res2.pulled, 0, "仅更新本机 lastSyncAt 后二次同步 pulled 必须为 0");
      assert.equal(res2.pushed, 0, "仅更新本机 lastSyncAt 后二次同步 pushed 必须为 0");
      assert.equal((res2.conflicts || []).length, 0);

      const remoteStateFiles = await be.listDir("state");
      assert.equal(
        remoteStateFiles.some((x) => /\.bak\.\d+$/i.test(x.name || "")),
        false,
        "远端 NAS state/ 不应包含任何 *.bak.* 本机轮转备份文件"
      );
    } finally {
      closeIndexDb(ws.dir);
      await fs.rm(nasRoot, { recursive: true, force: true });
      await ws.cleanup();
    }
  });

  it("6. forceJoinCluster 跨集群合并时重置旧 manifest/base 缓存，无损保留本地较新 persona-atlas 且支持外部 clusterId 同步", async () => {
    const nasOldRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gb-p10-old-cluster-"));
    const nasNewRoot = await fs.mkdtemp(path.join(os.tmpdir(), "gb-p10-new-cluster-"));
    const ws = await createTmpWorkspace();
    try {
      const beOld = createMountDirBackend(nasOldRoot);
      const beNew = createMountDirBackend(nasNewRoot);
      const devMac = { deviceId: "dev-mac-switch", name: "Mac-Switch", platform: "darwin" };
      const mgr = createStoreManager({ getWorkspaceDirFn: () => ws.dir });
      await mgr.loadStore();
      mgr.getStore().studio.clusterId = "cluster-old-aaa";
      await mgr.persistStore();

      const atlasPath = path.join(ws.dir, "state", "persona-atlas.json");
      const newerMacAtlas = {
        version: 1,
        updatedAt: "2026-12-09",
        headline: "Mac 12月9日最新画像结论",
        onboardingPending: false,
        sections: {
          traits: [{ id: "tr-mac-1", title: "深挖根因", updatedAt: "2026-12-09" }],
          values: [],
          taste: [],
          evolution: [],
          patterns: [],
        },
        deletedItems: [],
        pendingProposal: null,
      };
      await fs.writeFile(atlasPath, JSON.stringify(newerMacAtlas, null, 2) + "\n", "utf-8");

      // 先与旧集群同步，在本地建立旧集群的 manifest.files + base-cache
      const syncOld = await runBidirectionalSync({
        workspaceDir: ws.dir,
        backend: beOld,
        deviceIdentity: devMac,
        storeMgr: mgr,
      });
      assert.equal(syncOld.ok, true);

      // 新集群（Win 主 NAS）里有一份更旧的 12-04 画像和另一条专属条目
      await beNew.putBuffer(
        "sync/cluster.json",
        Buffer.from(JSON.stringify({ version: 1, clusterId: "cluster-new-bbb", createdAt: Date.now() }, null, 2))
      );
      const olderWinAtlas = {
        version: 1,
        updatedAt: "2026-12-04",
        headline: "Win 12月4日旧画像结论",
        onboardingPending: false,
        sections: {
          traits: [{ id: "tr-win-1", title: "快速试错", updatedAt: "2026-12-04" }],
          values: [],
          taste: [],
          evolution: [],
          patterns: [],
        },
        deletedItems: [],
        pendingProposal: null,
      };
      await beNew.putBuffer("state/persona-atlas.json", Buffer.from(JSON.stringify(olderWinAtlas, null, 2) + "\n", "utf-8"));

      // 未开启 forceJoinCluster 时应触发 CLUSTER_MISMATCH
      const blocked = await runBidirectionalSync({
        workspaceDir: ws.dir,
        backend: beNew,
        deviceIdentity: devMac,
        storeMgr: mgr,
      });
      assert.equal(blocked.ok, false);
      assert.equal(blocked.error, "CLUSTER_MISMATCH");

      // 开启 forceJoinCluster 合并加入新集群：必须走 3-way 无损合并，绝不能被远端 12-04 旧版静默覆盖
      const joined = await runBidirectionalSync({
        workspaceDir: ws.dir,
        backend: beNew,
        deviceIdentity: devMac,
        storeMgr: mgr,
        forceJoinCluster: true,
      });
      assert.equal(joined.ok, true);
      assert.equal(joined.clusterId, "cluster-new-bbb");

      const mergedLocalAtlas = JSON.parse(await fs.readFile(atlasPath, "utf-8"));
      assert.equal(mergedLocalAtlas.updatedAt, "2026-12-09");
      assert.equal(mergedLocalAtlas.headline, "Mac 12月9日最新画像结论");
      const traitIds = mergedLocalAtlas.sections.traits.map((t) => t.id);
      assert.equal(traitIds.includes("tr-mac-1"), true);
      assert.equal(traitIds.includes("tr-win-1"), true);

      const remoteAtlasGot = await beNew.getBuffer("state/persona-atlas.json");
      const mergedRemoteAtlas = JSON.parse(remoteAtlasGot.buffer.toString("utf-8"));
      assert.equal(mergedRemoteAtlas.updatedAt, "2026-12-09");
      assert.equal(mergedRemoteAtlas.sections.traits.length, 2);

      // 校验 store-manager.syncExternalStoreChanges() 能正确拾取磁盘外部更新后的 clusterId
      const storePath = path.join(ws.dir, "state", "store.json");
      const rawDiskStore = JSON.parse(await fs.readFile(storePath, "utf-8"));
      rawDiskStore.studio.clusterId = "cluster-external-ccc";
      await fs.writeFile(storePath, JSON.stringify(rawDiskStore, null, 2) + "\n", "utf-8");
      const futureTime = new Date(Date.now() + 5000);
      await fs.utimes(storePath, futureTime, futureTime);
      await mgr.syncExternalStoreChanges({ includeThreads: false });
      assert.equal(mgr.getStore().studio.clusterId, "cluster-external-ccc");
    } finally {
      closeIndexDb(ws.dir);
      await fs.rm(nasOldRoot, { recursive: true, force: true });
      await fs.rm(nasNewRoot, { recursive: true, force: true });
      await ws.cleanup();
    }
  });
});
