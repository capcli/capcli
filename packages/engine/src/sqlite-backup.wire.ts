import { DiagCode, type EngineStoreHandle, type SnapshotBackupResult, assertSnapshotId, createCapcliError } from "@capcli/protocol";
import { renameFile, unlinkFile } from "@capcli/runtime";
import { stageVerifiedSnapshotCopyAdapter } from "./sqlite-file.adapter.js";
import { vacuumIntoFileAdapter } from "./sqlite-pool.adapter.js";

export function unlinkStaleWalSidecars(dbPath: string): void {
  for (const suffix of ["-wal", "-shm"]) unlinkFile(`${dbPath}${suffix}`);
}
export function vacuumBackup(store: EngineStoreHandle, destDir: string, snapshotId: string): SnapshotBackupResult {
  if (destDir.includes("\0") || destDir.includes("'") || destDir.trim() !== destDir || destDir.length === 0) {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unsafe backup destDir ${destDir}`, culprit: "caller" });
  }
  const filePath = `${destDir}/${assertSnapshotId(snapshotId)}.db`;
  vacuumIntoFileAdapter(store, destDir, filePath);
  return { snapshot_id: snapshotId, file_path: filePath };
}
export function restoreSnapshotFile(dbPath: string, snapshotPath: string): void {
  const tmp = `${dbPath}.restore.tmp`;
  stageVerifiedSnapshotCopyAdapter(snapshotPath, tmp);
  unlinkStaleWalSidecars(dbPath);
  renameFile(tmp, dbPath);
}
