import { getWorkspaceDir } from "../../drawer-store.mjs";
import { migrateV5ToV6, needsV5ToV6Migration } from "./v5-to-v6.mjs";

export { migrateV5ToV6, needsV5ToV6Migration };

/**
 * 检查并根据当前 store 版本按需执行幂等迁移。
 */
export async function runMigrations({ workspaceDir = getWorkspaceDir(), storeData = null, nowMs = Date.now() } = {}) {
  if (storeData && !needsV5ToV6Migration(storeData)) {
    return { migrated: false, reason: "ALREADY_V6", store: storeData };
  }
  return migrateV5ToV6({ workspaceDir, storeData, nowMs });
}
