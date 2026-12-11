import type { LifecycleSweepResult, MirrorConfig, SnapshotBackupResult } from "./driver.types";
import { createBackupSnapshotCore, restoreFromSnapshotCore, runLifecycleSweepCore } from "./mirror.core";
import { redactSecretsCore, synthesizePiiCore } from "./privacy.core";
import type { EngineStoreHandle } from "./store.types";

export function runLifecycleSweep(store: EngineStoreHandle, nowMs: number, journalArchiveDir: string | null): LifecycleSweepResult {
  redactSecretsCore(null, null);
  synthesizePiiCore(null, null, store.dbPath);
  return runLifecycleSweepCore(store.dbPath, nowMs, journalArchiveDir);
}

export function createBackupSnapshot(store: EngineStoreHandle, destDir: string): SnapshotBackupResult {
  return createBackupSnapshotCore(store.dbPath, destDir);
}

export function restoreFromSnapshot(dbPath: string, snapshotPath: string, mirrorConfig?: MirrorConfig): void {
  restoreFromSnapshotCore(dbPath, snapshotPath, mirrorConfig);
}
