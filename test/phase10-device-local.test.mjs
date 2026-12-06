import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  loadOrCreateDeviceIdentity,
  normalizeDeviceMentionToken,
  updateDeviceIdentity,
  validateDeviceNameAndAliases,
} from "../src/lib/device-identity.mjs";
import {
  applyLocalDeviceOverlay,
  extractLocalFieldsFromStore,
  loadLocalDeviceState,
  sanitizeStoreForSync,
  saveLocalDeviceState,
} from "../src/lib/local-device-store.mjs";
import { createStarterStore, createStoreManager } from "../src/lib/store-manager.mjs";
import {
  exportEncryptedPairingBundle,
  importEncryptedPairingBundle,
  loadSecrets,
  saveSecrets,
} from "../src/secrets-store.mjs";
import { createTmpWorkspace } from "./helpers/tmp-workspace.mjs";

describe("Phase 10A · 设备身份、配置分层与 AES-GCM 加密配对包", () => {
  it("1. device-identity 持久生成唯一 deviceId，并拦截重名与非法 @/空格 字符", async () => {
    const ws = await createTmpWorkspace();
    try {
      const dev1 = await loadOrCreateDeviceIdentity();
      assert.match(dev1.deviceId, /^dev-[0-9a-f]{8}$/);
      assert.ok(dev1.name.length > 0);

      // 再次加载保持同一个 deviceId
      const dev2 = await loadOrCreateDeviceIdentity();
      assert.equal(dev2.deviceId, dev1.deviceId);

      // 大小写归一化
      assert.equal(normalizeDeviceMentionToken("  @MacBook "), "macbook");

      // 非法字符与角色名/他人设备名冲突校验
      assert.equal(validateDeviceNameAndAliases({ name: "家里 Win" }).ok, false);
      assert.equal(validateDeviceNameAndAliases({ name: "Mac@Pro" }).ok, false);
      assert.equal(
        validateDeviceNameAndAliases({
          name: "日记师",
          bots: [{ id: "bot-diary", name: "日记师" }],
        }).error,
        "DEVICE_BOT_NAME_CONFLICT"
      );
      assert.equal(
        validateDeviceNameAndAliases({
          name: "工作机",
          aliases: ["macbook"],
          otherDevices: [{ deviceId: "dev-other", name: "MacBook", aliases: ["Mac"] }],
          selfDeviceId: dev1.deviceId,
        }).error,
        "DEVICE_NAME_CONFLICT"
      );

      // 合法改名与别名更新
      const updated = await updateDeviceIdentity(
        { name: "家里Win", aliases: ["Win", "台式机"] },
        {
          bots: [{ id: "bot-diary", name: "日记师" }],
          otherDevices: [{ deviceId: "dev-mac", name: "MacBook", aliases: ["Mac"] }],
        }
      );
      assert.equal(updated.name, "家里Win");
      assert.deepEqual(updated.aliases, ["Win", "台式机"]);
    } finally {
      await ws.cleanup();
    }
  });

  it("2. local-device-store 与 store-manager 双向模式下彻底剥离本机字段并保留 clusterId/熔断状态", async () => {
    const ws = await createTmpWorkspace();
    const secDir = await fs.mkdtemp(path.join(os.tmpdir(), "gb-p10-sec-"));
    const prevSec = process.env.GEMINIBOT_SECRETS_FILE;
    process.env.GEMINIBOT_SECRETS_FILE = path.join(secDir, "secrets.json");
    try {
      const mgr = createStoreManager();
      await mgr.loadStore();
      const s = mgr.getStore();
      assert.ok(s.studio.clusterId && s.studio.clusterId.length >= 16);

      // 写入大量本机独有字段 + 开启 bidirectional
      s.bots[0].agySessionId = "local-agy-session-win";
      s.bots[0].kbDirs = ["D:\\Obsidian"];
      s.bots[0].mountedDirs = ["Z:\\Assets"];
      s.studio.nasBackup.mode = "mount";
      s.studio.nasBackup.mountPath = "Z:\\GeminiBot";
      s.studio.nasBackup.webdavUrl = "https://nas.local:5006";
      s.studio.nasBackup.syncMode = "bidirectional";
      s.studio.nasBackup.enabled = true;
      s.studio.feishu.enabled = true;
      s.studio.feishu.appId = "cli_shared_appid";
      s.studio.modelRouting.pausedByBudget = true;

      await mgr.persistStore();

      // 验证落盘共享 store.json 彻底剥离了本机字段，但保留共享字段和 clusterId/pausedByBudget
      const rawDisk = JSON.parse(await fs.readFile(path.join(ws.stateDir, "store.json"), "utf-8"));
      assert.equal(rawDisk.bots[0].agySessionId, undefined);
      assert.equal(rawDisk.bots[0].kbDirs, undefined);
      assert.equal(rawDisk.bots[0].mountedDirs, undefined);
      assert.equal(rawDisk.studio.nasBackup.mountPath, undefined);
      assert.equal(rawDisk.studio.nasBackup.webdavUrl, undefined);
      assert.equal(rawDisk.studio.nasBackup.syncMode, "bidirectional");
      assert.equal(rawDisk.studio.feishu.enabled, undefined);
      assert.equal(rawDisk.studio.feishu.appId, "cli_shared_appid");
      assert.equal(rawDisk.studio.clusterId, s.studio.clusterId);
      assert.equal(rawDisk.studio.modelRouting.pausedByBudget, true);

      // 验证 local-device.json 保存了本机配置，并在全新 storeManager 重新加载后自动叠加还原
      const loc = await loadLocalDeviceState(ws.dir);
      assert.equal(loc.agySessions[s.bots[0].id], "local-agy-session-win");
      assert.deepEqual(loc.botLocalMounts[s.bots[0].id].kbDirs, ["D:\\Obsidian"]);
      assert.equal(loc.nasTransport.mountPath, "Z:\\GeminiBot");
      assert.equal(loc.syncState.syncMode, "bidirectional");

      const mgr2 = createStoreManager();
      await mgr2.loadStore();
      const s2 = mgr2.getStore();
      assert.equal(s2.bots[0].agySessionId, "local-agy-session-win");
      assert.deepEqual(s2.bots[0].kbDirs, ["D:\\Obsidian"]);
      assert.equal(s2.studio.nasBackup.mountPath, "Z:\\GeminiBot");
      assert.equal(s2.studio.feishu.enabled, true);

      // 纯工具函数单元测试
      const starter = createStarterStore();
      starter.bots[0].agySessionId = "sess-x";
      const extracted = extractLocalFieldsFromStore(starter);
      assert.equal(extracted.agySessions[starter.bots[0].id], "sess-x");
      const stripped = sanitizeStoreForSync(starter, { stripMachineOnly: true });
      assert.equal(stripped.bots[0].agySessionId, undefined);
      await saveLocalDeviceState(ws.dir, extracted);
      const overlayed = applyLocalDeviceOverlay(stripped, extracted);
      assert.equal(overlayed.bots[0].agySessionId, "sess-x");
    } finally {
      if (prevSec === undefined) delete process.env.GEMINIBOT_SECRETS_FILE;
      else process.env.GEMINIBOT_SECRETS_FILE = prevSec;
      await fs.rm(secDir, { recursive: true, force: true });
      await ws.cleanup();
    }
  });

  it("3. 加密配对迁移包（AES-256-GCM + scrypt）：正常迁移密钥、错口令/篡改/过期拒绝", async () => {
    const dirA = await fs.mkdtemp(path.join(os.tmpdir(), "gb-pair-a-"));
    const dirB = await fs.mkdtemp(path.join(os.tmpdir(), "gb-pair-b-"));
    const secPathA = path.join(dirA, "secrets.json");
    const secPathB = path.join(dirB, "secrets.json");
    try {
      await saveSecrets(
        { feishuAppSecret: "fs_sec_123456", nasWebdavPass: "nas_pass_!@#$" },
        { secretsPath: secPathA, execFileSyncFn: () => Buffer.from("") }
      );

      // 弱口令拦截
      await assert.rejects(
        () => exportEncryptedPairingBundle({ passphrase: "123", secretsPath: secPathA }),
        /至少|不能少于 6 位/
      );

      let now = 1_796_500_000_000;
      const expRes = await exportEncryptedPairingBundle({
        passphrase: "my-strong-pass-2026",
        secretsPath: secPathA,
        feishuAppId: "cli_test_app",
        clusterId: "cluster-abc-123",
        nasTransportHint: {
          mode: "webdav",
          webdavUrl: "https://nas.example.com:5006",
          webdavUser: "robin",
          webdavRemoteDir: "/GeminiBot",
        },
        ttlMs: 10 * 60_000,
        nowFn: () => now,
      });
      assert.equal(expRes.ok, true);
      assert.ok(expRes.bundle.startsWith("GBPAIR1."));
      // 确保密文中绝对不泄露明文密钥
      assert.equal(expRes.bundle.includes("fs_sec_123456"), false);
      assert.equal(expRes.bundle.includes("nas_pass_!@#$"), false);

      // 错口令拒绝
      const wrongPass = await importEncryptedPairingBundle({
        bundle: expRes.bundle,
        passphrase: "wrong-password",
        secretsPath: secPathB,
        execFileSyncFn: () => Buffer.from(""),
        nowFn: () => now + 1000,
      });
      assert.equal(wrongPass.ok, false);
      assert.equal(wrongPass.error, "DECRYPT_FAILED");

      // 篡改拒绝
      const tamperedBundle = expRes.bundle.slice(0, -3) + "XXX";
      const tampered = await importEncryptedPairingBundle({
        bundle: tamperedBundle,
        passphrase: "my-strong-pass-2026",
        secretsPath: secPathB,
        execFileSyncFn: () => Buffer.from(""),
        nowFn: () => now + 1000,
      });
      assert.equal(tampered.ok, false);

      // 过期拒绝
      const expired = await importEncryptedPairingBundle({
        bundle: expRes.bundle,
        passphrase: "my-strong-pass-2026",
        secretsPath: secPathB,
        execFileSyncFn: () => Buffer.from(""),
        nowFn: () => now + 11 * 60_000,
      });
      assert.equal(expired.ok, false);
      assert.equal(expired.error, "BUNDLE_EXPIRED");

      // 正常导入到设备 B
      const okImp = await importEncryptedPairingBundle({
        bundle: expRes.bundle,
        passphrase: "my-strong-pass-2026",
        secretsPath: secPathB,
        execFileSyncFn: () => Buffer.from(""),
        nowFn: () => now + 5000,
      });
      assert.equal(okImp.ok, true);
      assert.equal(okImp.clusterId, "cluster-abc-123");
      assert.equal(okImp.feishuAppId, "cli_test_app");
      assert.equal(okImp.hasFeishuSecret, true);
      assert.equal(okImp.hasNasPass, true);

      const loadedB = await loadSecrets({ secretsPath: secPathB });
      assert.equal(loadedB.feishuAppSecret, "fs_sec_123456");
      assert.equal(loadedB.nasWebdavPass, "nas_pass_!@#$");
    } finally {
      await fs.rm(dirA, { recursive: true, force: true });
      await fs.rm(dirB, { recursive: true, force: true });
    }
  });

  it("4. 传统单向 backup 模式在 store.json 保留本机字段，支持无缝回退", async () => {
    const ws = await createTmpWorkspace();
    try {
      const mgr = createStoreManager();
      await mgr.loadStore();
      const s = mgr.getStore();
      s.bots[0].agySessionId = "legacy-sess-win";
      s.bots[0].kbDirs = ["D:\\LegacyVault"];
      s.bots[0].mountedDirs = ["Z:\\LegacyAssets"];
      s.studio.nasBackup.mode = "mount";
      s.studio.nasBackup.mountPath = "Z:\\LegacyBackup";
      s.studio.nasBackup.syncMode = "backup";
      await mgr.persistStore();

      const rawDisk = JSON.parse(await fs.readFile(path.join(ws.stateDir, "store.json"), "utf-8"));
      assert.equal(rawDisk.studio.nasBackup.syncMode, "backup");
      assert.equal(rawDisk.studio.nasBackup.mountPath, "Z:\\LegacyBackup");
      assert.equal(rawDisk.bots[0].agySessionId, "legacy-sess-win");
      assert.deepEqual(rawDisk.bots[0].kbDirs, ["D:\\LegacyVault"]);
      assert.deepEqual(rawDisk.bots[0].mountedDirs, ["Z:\\LegacyAssets"]);

      // 回归验证 Major-2: store.json 与 bridge-config.json 同轮外部变更时绝不清零本机 botLocalMounts
      s.studio.nasBackup.syncMode = "bidirectional";
      await mgr.persistStore();
      const futureMs = Date.now() + 20_000;
      const diskStore = JSON.parse(await fs.readFile(path.join(ws.stateDir, "store.json"), "utf-8"));
      diskStore.bots[0].updatedAt = Number(diskStore.bots[0].updatedAt || 0) + 5000;
      diskStore.bots[0].tagline = "远端同步的新签名";
      await fs.writeFile(path.join(ws.stateDir, "store.json"), JSON.stringify(diskStore, null, 2), "utf-8");
      await fs.utimes(path.join(ws.stateDir, "store.json"), futureMs / 1000, futureMs / 1000);
      await fs.writeFile(
        path.join(ws.stateDir, "bridge-config.json"),
        JSON.stringify({ feishu: { enabled: true }, nasBackup: { mode: "mount", mountPath: "Z:\\GeminiBot" } }, null, 2),
        "utf-8"
      );
      await fs.utimes(path.join(ws.stateDir, "bridge-config.json"), futureMs / 1000, futureMs / 1000);
      await mgr.persistStore();
      const locAfter = await loadLocalDeviceState(ws.dir);
      assert.deepEqual(locAfter.botLocalMounts[s.bots[0].id].kbDirs, ["D:\\LegacyVault"]);
      assert.deepEqual(locAfter.botLocalMounts[s.bots[0].id].mountedDirs, ["Z:\\LegacyAssets"]);
      assert.equal(mgr.getStore().bots[0].agySessionId, "legacy-sess-win");
      assert.equal(mgr.getStore().bots[0].tagline, "远端同步的新签名");
    } finally {
      await ws.cleanup();
    }
  });
});
