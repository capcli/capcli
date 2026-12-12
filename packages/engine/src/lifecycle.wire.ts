import type { JcsValue, SchemaNode } from "@capcli/protocol";
import type { LifecycleSweepResult, MirrorConfig, SnapshotBackupResult } from "./driver.types";
import { assertNoVaultLeakCore, redactSecretsCore, synthesizePiiCore } from "./privacy.core";
import { restoreSnapshotFileAdapter, runLifecycleSweepAdapter, vacuumBackupAdapter } from "./sqlite-ops.adapter";
import type { EngineStoreHandle } from "./store.types";
import { createEngineError } from "./store.wire";

export function assertNoVaultLeak(payloadText: string, vaultLiterals: readonly string[]): void {
  assertNoVaultLeakCore(payloadText, vaultLiterals);
}

export function redactSecrets(value: JcsValue, schema: SchemaNode | null): JcsValue {
  return redactSecretsCore(value, schema);
}

export function synthesizePii(value: JcsValue, schema: SchemaNode | null, seed: string): JcsValue {
  return synthesizePiiCore(value, schema, seed);
}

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
