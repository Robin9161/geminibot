import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { closeIndexDb } from "../../src/lib/index-db.mjs";

/**
 * 创建隔离的临时 GeminiBot 工作区目录，并自动管理 GEMINIBOT_WORKSPACE 环境变量与跨平台清理。
 * @param {{ prefix?: string, setEnv?: boolean }} [options]
 */
export async function createTmpWorkspace({ prefix = "geminibot-test-", setEnv = true } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const cfgDir = await fs.mkdtemp(path.join(os.tmpdir(), `${prefix}cfg-`));
  const hadPrevEnv = Object.hasOwn(process.env, "GEMINIBOT_WORKSPACE");
  const prevWorkspace = process.env.GEMINIBOT_WORKSPACE;
  const hadPrevDeviceEnv = Object.hasOwn(process.env, "GEMINIBOT_DEVICE_FILE");
  const prevDeviceFile = process.env.GEMINIBOT_DEVICE_FILE;
  const hadPrevLocalDevEnv = Object.hasOwn(process.env, "GEMINIBOT_LOCAL_DEVICE_FILE");
  const prevLocalDevFile = process.env.GEMINIBOT_LOCAL_DEVICE_FILE;
  const hadPrevSecretsEnv = Object.hasOwn(process.env, "GEMINIBOT_SECRETS_FILE");
  const prevSecretsFile = process.env.GEMINIBOT_SECRETS_FILE;
  const hadPrevDisableHostScanEnv = Object.hasOwn(process.env, "GEMINIBOT_DISABLE_HOST_LOG_SCAN");
  const prevDisableHostScan = process.env.GEMINIBOT_DISABLE_HOST_LOG_SCAN;

  await fs.mkdir(path.join(dir, "state", "logs"), { recursive: true });

  if (setEnv) {
    process.env.GEMINIBOT_WORKSPACE = dir;
    if (!hadPrevDeviceEnv) {
      process.env.GEMINIBOT_DEVICE_FILE = path.join(cfgDir, "device.json");
    }
    if (!hadPrevLocalDevEnv) {
      process.env.GEMINIBOT_LOCAL_DEVICE_FILE = path.join(cfgDir, "local-device.json");
    }
    if (!hadPrevSecretsEnv) {
      process.env.GEMINIBOT_SECRETS_FILE = path.join(cfgDir, "secrets.json");
    }
    if (!hadPrevDisableHostScanEnv) {
      process.env.GEMINIBOT_DISABLE_HOST_LOG_SCAN = "1";
    }
  }

  let cleaned = false;
  async function cleanup() {
    if (cleaned) return;
    cleaned = true;

    try {
      closeIndexDb(dir);
    } catch {}

    if (setEnv) {
      if (hadPrevEnv) {
        process.env.GEMINIBOT_WORKSPACE = prevWorkspace;
      } else {
        delete process.env.GEMINIBOT_WORKSPACE;
      }
      if (hadPrevDeviceEnv) {
        process.env.GEMINIBOT_DEVICE_FILE = prevDeviceFile;
      } else {
        delete process.env.GEMINIBOT_DEVICE_FILE;
      }
      if (hadPrevLocalDevEnv) {
        process.env.GEMINIBOT_LOCAL_DEVICE_FILE = prevLocalDevFile;
      } else {
        delete process.env.GEMINIBOT_LOCAL_DEVICE_FILE;
      }
      if (hadPrevSecretsEnv) {
        process.env.GEMINIBOT_SECRETS_FILE = prevSecretsFile;
      } else {
        delete process.env.GEMINIBOT_SECRETS_FILE;
      }
      if (hadPrevDisableHostScanEnv) {
        process.env.GEMINIBOT_DISABLE_HOST_LOG_SCAN = prevDisableHostScan;
      } else {
        delete process.env.GEMINIBOT_DISABLE_HOST_LOG_SCAN;
      }
    }

    // Windows 下偶发文件句柄延迟释放，配合重试保证临时目录彻底清理
    let lastErr = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        if (fsSync.existsSync(dir)) {
          await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
        }
        if (fsSync.existsSync(cfgDir)) {
          await fs.rm(cfgDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
        }
        return;
      } catch (err) {
        lastErr = err;
        await new Promise((r) => setTimeout(r, 80 * (attempt + 1)));
      }
    }
    if (lastErr && (fsSync.existsSync(dir) || fsSync.existsSync(cfgDir))) {
      throw lastErr;
    }
  }

  return {
    dir,
    cfgDir,
    stateDir: path.join(dir, "state"),
    logsDir: path.join(dir, "state", "logs"),
    cleanup,
  };
}
