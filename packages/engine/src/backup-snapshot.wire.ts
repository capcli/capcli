import type { EngineStoreHandle, MirrorConfig, SnapshotBackupResult } from "@capcli/protocol";
import { newTraceId, nowMs } from "@capcli/runtime";
import { pushRestoredMirrorSnapshot } from "./mirror.wire.js";
import { restoreSnapshotFile, vacuumBackup } from "./sqlite-backup.wire.js";
import { readDbInstanceId } from "./sqlite-file.adapter.js";
import { openEngineStore } from "./store-boot.wire.js";

export function createBackupSnapshot(store: EngineStoreHandle, destDir: string): SnapshotBackupResult {
  const snapshotId = `snap_${nowMs()}_${newTraceId().replaceAll("-", "").slice(0, 8)}`;
  return vacuumBackup(store, destDir, snapshotId);
}
export async function restoreFromSnapshot(dbPath: string, snapshotPath: string, mirrorConfig?: MirrorConfig): Promise<void> {
  restoreSnapshotFile(dbPath, snapshotPath);
  openEngineStore(dbPath).close();
  if (mirrorConfig !== undefined) {
    await pushRestoredMirrorSnapshot(mirrorConfig, dbPath, readDbInstanceId(dbPath));
  }
}
