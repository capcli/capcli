import {
  type BlobRefInput,
  type BlobRow,
  type EngineStoreHandle,
  type JcsValue,
  type LifecycleSweepResult,
  type MirrorConfig,
  type SchemaNode,
  type SnapshotBackupResult,
  UnimplementedError,
} from "@capcli/protocol";
import {
  assertBlobScopeAccessCore,
  assertBlobUploadPolicyCore,
  assertNoVaultLeakCore,
  redactSecretsCore,
  synthesizePiiCore,
} from "./privacy.core";
import { restoreSnapshotFileAdapter, runLifecycleSweepAdapter, vacuumBackupAdapter } from "./sqlite-ops.adapter";
import { attachBlobRefAdapter, detachBlobRefsAdapter, getBlobAdapter, putBlobAdapter } from "./sqlite-store.adapter";

export function putBlob(
  store: EngineStoreHandle,
  scopeKey: string,
  bytes: Uint8Array,
  mime: string,
  allowedMime: readonly string[],
  maxBytes: number,
  strictIsolation: boolean,
  ref?: BlobRefInput,
): string {
  assertBlobUploadPolicyCore(bytes.byteLength, mime, allowedMime, maxBytes);
  return putBlobAdapter(store, scopeKey, bytes, mime, strictIsolation, ref);
}

export function getBlob(store: EngineStoreHandle, scopeKey: string, sha256: string, strictIsolation: boolean): BlobRow | null {
  const found = getBlobAdapter(store, sha256);
  if (found === null) return null;
  assertBlobScopeAccessCore(found.scopes, scopeKey, strictIsolation);
  return found.blob;
}

export function attachBlobRef(store: EngineStoreHandle, sha256: string, ref: BlobRefInput): void {
  attachBlobRefAdapter(store, sha256, ref);
}

export function detachBlobRefs(store: EngineStoreHandle, scopeKey: string, refKind: string, refId: string): number {
  return detachBlobRefsAdapter(store, scopeKey, refKind, refId);
}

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
  if (mirrorConfig !== undefined) throw new UnimplementedError("lifecycle.restoreMirrorSnapshot");
}
