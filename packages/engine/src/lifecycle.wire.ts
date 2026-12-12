import type { LifecycleSweepResult, MirrorConfig, SnapshotBackupResult } from "./driver.types";
import { restoreSnapshotFileAdapter, runLifecycleSweepAdapter, vacuumBackupAdapter } from "./sqlite-ops.adapter";
import type { EngineStoreHandle } from "./store.types";
import { createEngineError } from "./store.wire";

export function runLifecycleSweep(store: EngineStoreHandle, nowMs: number, journalArchiveDir: string | null): LifecycleSweepResult {
  return runLifecycleSweepAdapter(store, nowMs, journalArchiveDir);
}

export function createBackupSnapshot(store: EngineStoreHandle, destDir: string): SnapshotBackupResult {
  return vacuumBackupAdapter(store, destDir);
}

export function restoreFromSnapshot(dbPath: string, snapshotPath: string, mirrorConfig?: MirrorConfig): void {
  restoreSnapshotFileAdapter(dbPath, snapshotPath);
  if (mirrorConfig !== undefined) throw createEngineError("E_MIRROR_IO", "mirrored snapshot restore must re-seed mirror head");
}
