import type { JcsValue, SchemaNode } from "@capcli/protocol";
import type { LifecycleSweepResult, MirrorConfig, SnapshotBackupResult } from "./driver.types";
import { createBackupSnapshotCore, restoreFromSnapshotCore, runLifecycleSweepCore } from "./mirror.core";
import { assertNoVaultLeakCore, redactSecretsCore, synthesizePiiCore } from "./privacy.core";
import type { EngineStoreHandle } from "./store.types";

export function assertNoVaultLeak(payloadText: string, vaultLiterals: readonly string[]): void {
  assertNoVaultLeakCore(payloadText, vaultLiterals);
}

export function redactSecrets(value: JcsValue, schema: SchemaNode | null): JcsValue {
  return redactSecretsCore(value, schema);
}

export function synthesizePii(value: JcsValue, schema: SchemaNode | null, seed: string): JcsValue {
  return synthesizePiiCore(value, schema, seed);
}

export function runLifecycleSweep(_store: EngineStoreHandle, nowMs: number, journalArchiveDir: string | null): LifecycleSweepResult {
  return runLifecycleSweepCore(nowMs, journalArchiveDir);
}

export function createBackupSnapshot(_store: EngineStoreHandle, destDir: string): SnapshotBackupResult {
  return createBackupSnapshotCore(destDir);
}

export function restoreFromSnapshot(_dbPath: string, snapshotPath: string, mirrorConfig?: MirrorConfig): void {
  restoreFromSnapshotCore(snapshotPath, mirrorConfig);
}
