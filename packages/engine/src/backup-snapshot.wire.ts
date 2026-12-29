import { DiagCode, type SnapshotBackupResult, assertSnapshotId, createCapcliError } from "@capcli/protocol";
import { acquireExclusiveFileLock, newTraceId, rename, vacuumSqliteInto } from "@capcli/runtime";
import type { MirrorTarget } from "./driver.types.js";
import { pushRestoredMirrorSnapshot } from "./mirror.wire.js";
import { readDbInstanceId, stageVerifiedSnapshotCopy, unlinkStaleWalSidecars } from "./sqlite-file.wire.js";
import { openEngineStore } from "./store-boot.wire.js";
import { isLiveDbPathCore, liveDbLockPathCore } from "./store-policy.core.js";
import type { EngineStore } from "./store.types.js";

export function vacuumBackup(store: EngineStore, destDir: string, snapshotId: string): SnapshotBackupResult {
  if (destDir.includes("\0") || destDir.includes("'") || destDir.trim() !== destDir || destDir.length === 0) {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unsafe backup destDir ${destDir}`, culprit: "caller" });
  }
  const filePath = `${destDir}/${assertSnapshotId(snapshotId)}.db`;
  vacuumSqliteInto(store.session.rw, destDir, filePath);
  return { snapshot_id: snapshotId, file_path: filePath };
}

const withLiveDbLock = async <T>(dbPath: string, run: () => Promise<T> | T): Promise<T> => {
  if (!isLiveDbPathCore(dbPath)) return run();
  const lock = acquireExclusiveFileLock(liveDbLockPathCore(dbPath));
  try {
    return await run();
  } finally {
    lock.release();
  }
};

export function restoreSnapshotFile(dbPath: string, snapshotPath: string): void {
  const tmp = `${dbPath}.restore.tmp`;
  stageVerifiedSnapshotCopy(snapshotPath, tmp);
  if (!isLiveDbPathCore(dbPath)) {
    unlinkStaleWalSidecars(dbPath);
    rename(tmp, dbPath);
    return;
  }
  const lock = acquireExclusiveFileLock(liveDbLockPathCore(dbPath));
  try {
    unlinkStaleWalSidecars(dbPath);
    rename(tmp, dbPath);
  } finally {
    lock.release();
  }
}

export function createBackupSnapshot(store: EngineStore, destDir: string, nowMs: number): SnapshotBackupResult {
  const snapshotId = `snap_${nowMs}_${newTraceId().replaceAll("-", "").slice(0, 8)}`;
  return vacuumBackup(store, destDir, snapshotId);
}

export async function restoreFromSnapshot(dbPath: string, snapshotPath: string, nowMs: number, mirror?: MirrorTarget): Promise<void> {
  const tmp = `${dbPath}.restore.tmp`;
  stageVerifiedSnapshotCopy(snapshotPath, tmp);
  openEngineStore({ dbPath: tmp, policy: { kind: "bootstrap" } }).close();
  await withLiveDbLock(dbPath, async () => {
    unlinkStaleWalSidecars(dbPath);
    rename(tmp, dbPath);
    if (mirror !== undefined) {
      await pushRestoredMirrorSnapshot(mirror.config, dbPath, readDbInstanceId(dbPath), nowMs, mirror.s3);
    }
  });
}
