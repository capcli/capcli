import { DiagCode, type SnapshotBackupResult, assertSnapshotId, createCapcliError } from "@capcli/protocol";
import { newTraceId, rename, vacuumSqliteInto } from "@capcli/runtime";
import type { MirrorTarget } from "./driver.types.js";
import { pushRestoredMirrorSnapshot } from "./mirror.wire.js";
import { readDbInstanceId, stageVerifiedSnapshotCopy, unlinkStaleWalSidecars } from "./sqlite-file.wire.js";
import { openEngineStore } from "./store-boot.wire.js";
import type { EngineStore } from "./store.types.js";

export function vacuumBackup(store: EngineStore, destDir: string, snapshotId: string): SnapshotBackupResult {
  if (destDir.includes("\0") || destDir.includes("'") || destDir.trim() !== destDir || destDir.length === 0) {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unsafe backup destDir ${destDir}`, culprit: "caller" });
  }
  const filePath = `${destDir}/${assertSnapshotId(snapshotId)}.db`;
  vacuumSqliteInto(store.session.rw, destDir, filePath);
  return { snapshot_id: snapshotId, file_path: filePath };
}

export function restoreSnapshotFile(dbPath: string, snapshotPath: string): void {
  const tmp = `${dbPath}.restore.tmp`;
  stageVerifiedSnapshotCopy(snapshotPath, tmp);
  unlinkStaleWalSidecars(dbPath);
  rename(tmp, dbPath);
}

export function createBackupSnapshot(store: EngineStore, destDir: string, nowMs: number): SnapshotBackupResult {
  const snapshotId = `snap_${nowMs}_${newTraceId().replaceAll("-", "").slice(0, 8)}`;
  return vacuumBackup(store, destDir, snapshotId);
}

export async function restoreFromSnapshot(dbPath: string, snapshotPath: string, nowMs: number, mirror?: MirrorTarget): Promise<void> {
  restoreSnapshotFile(dbPath, snapshotPath);
  openEngineStore({ dbPath, policy: { kind: "bootstrap" } }).close();
  if (mirror !== undefined) {
    await pushRestoredMirrorSnapshot(mirror.config, dbPath, readDbInstanceId(dbPath), nowMs, mirror.s3);
  }
}
