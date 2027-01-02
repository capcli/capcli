import { DiagCode, type SnapshotBackupResult, assertSnapshotId, failCore } from "@capcli/protocol";
import { newTraceId, renameWithRetry, unlinkFile, vacuumSqliteInto } from "@capcli/runtime";
import type { EngineStore, MirrorTarget } from "./engine.types.js";
import { acquireDbReplacementLocks, readDbInstanceId, stageVerifiedSnapshotCopy, unlinkStaleWalSidecars } from "./instance.wire.js";
import { openEngineStore } from "./instance.wire.js";
import { pushRestoredMirrorSnapshot } from "./mirror.wire.js";
import { withStoreDb } from "./store.wire.js";

function vacuumBackup(store: EngineStore, destDir: string, snapshotId: string): SnapshotBackupResult {
  if (destDir.includes("\0") || destDir.includes("'") || destDir.trim() !== destDir || destDir.length === 0) {
    failCore(DiagCode.E_CONTRACT_VIOLATION, `unsafe backup destDir ${destDir}`, "caller");
  }
  const filePath = `${destDir}/${assertSnapshotId(snapshotId)}.db`;
  withStoreDb(store, "rw", (db) => vacuumSqliteInto(db, destDir, filePath));
  return { snapshot_id: snapshotId, file_path: filePath };
}

const beginSnapshotReplace = (
  dbPath: string,
  snapshotPath: string,
  prepare?: (tmp: string) => void,
): { readonly tmp: string; readonly release: () => void } => {
  const tmp = `${dbPath}.restore-${newTraceId()}.tmp`;
  try {
    stageVerifiedSnapshotCopy(snapshotPath, tmp);
    prepare?.(tmp);
    const locks = acquireDbReplacementLocks(dbPath, tmp);
    try {
      unlinkStaleWalSidecars(dbPath);
      renameWithRetry(tmp, dbPath);
      unlinkStaleWalSidecars(tmp);
    } catch (err) {
      locks.release();
      throw err;
    }
    return { tmp, release: () => locks.release() };
  } catch (err) {
    unlinkFile(tmp);
    unlinkStaleWalSidecars(tmp);
    throw err;
  }
};

export function restoreSnapshotFile(dbPath: string, snapshotPath: string): void {
  beginSnapshotReplace(dbPath, snapshotPath).release();
}

export function createBackupSnapshot(store: EngineStore, destDir: string, nowMs: number): SnapshotBackupResult {
  const snapshotId = `snap_${nowMs}_${newTraceId().replaceAll("-", "").slice(0, 8)}`;
  return vacuumBackup(store, destDir, snapshotId);
}

export async function restoreFromSnapshot(dbPath: string, snapshotPath: string, nowMs: number, mirror?: MirrorTarget): Promise<void> {
  const replace = beginSnapshotReplace(dbPath, snapshotPath, (tmp) => openEngineStore(tmp, { kind: "bootstrap" }).close());
  try {
    if (mirror !== undefined) {
      await pushRestoredMirrorSnapshot(mirror.config, dbPath, readDbInstanceId(dbPath), nowMs, mirror.s3);
    }
  } catch (err) {
    unlinkFile(replace.tmp);
    unlinkStaleWalSidecars(replace.tmp);
    throw err;
  } finally {
    replace.release();
  }
}
