import type {
  BlobRefInput,
  BlobRow,
  EngineStoreHandle,
  JcsValue,
  LifecycleSweepResult,
  MirrorConfig,
  MirrorLease,
  SchemaNode,
  SnapshotBackupResult,
} from "@capcli/protocol";
import { canonicalizeEnvelope } from "@capcli/sdk";
import { sha256BytesAdapter, writeCompressedArchiveFileAdapter } from "./fs-vault.adapter";
import { buildMirrorArchiveKeyCore, signS3RequestCore } from "./mirror.core";
import { pushRestoredMirrorSnapshot } from "./mirror.wire";
import {
  assertBlobScopeAccessCore,
  assertBlobUploadPolicyCore,
  assertNoVaultLeakCore,
  redactSecretsCore,
  synthesizePiiCore,
} from "./privacy.core";
import { s3PutObjectAdapter } from "./s3.adapter";
import {
  deleteArchivedJournalRowsAdapter,
  readColdJournalRowsAdapter,
  restoreSnapshotFileAdapter,
  sweepLifecycleRowsAdapter,
  vacuumBackupAdapter,
} from "./sqlite-ops.adapter";
import {
  attachBlobRefAdapter,
  detachBlobRefsAdapter,
  getBlobAdapter,
  putBlobAdapter,
  readDbInstanceIdAdapter,
} from "./sqlite-store.adapter";
import { buildJournalArchiveFilenameCore } from "./store.core";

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

export async function runLifecycleSweep(
  store: EngineStoreHandle,
  nowMs: number,
  journalArchiveDir: string | null,
  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
): Promise<LifecycleSweepResult> {
  let archivedJournalRows = 0;
  if (journalArchiveDir !== null) {
    const coldRows = readColdJournalRowsAdapter(store, nowMs);
    if (coldRows.length > 0) {
      const fromSeq = coldRows[0]?.seq ?? 0;
      const toSeq = coldRows[coldRows.length - 1]?.seq ?? 0;
      const archiveName = buildJournalArchiveFilenameCore(fromSeq, toSeq);
      const archiveBytes = writeCompressedArchiveFileAdapter(journalArchiveDir, archiveName, canonicalizeEnvelope(coldRows));
      if (mirror !== undefined) {
        const url = buildMirrorArchiveKeyCore(mirror.config.uri, archiveName);
        await s3PutObjectAdapter(url, signS3RequestCore("PUT", url, {}, sha256BytesAdapter(archiveBytes)), archiveBytes);
      }
      archivedJournalRows = deleteArchivedJournalRowsAdapter(store, toSeq);
    }
  }
  const swept = sweepLifecycleRowsAdapter(store, nowMs);
  return { ...swept, archivedJournalRows };
}

export function createBackupSnapshot(store: EngineStoreHandle, destDir: string): SnapshotBackupResult {
  return vacuumBackupAdapter(store, destDir);
}

export async function restoreFromSnapshot(dbPath: string, snapshotPath: string, mirrorConfig?: MirrorConfig): Promise<void> {
  restoreSnapshotFileAdapter(dbPath, snapshotPath);
  if (mirrorConfig !== undefined) {
    await pushRestoredMirrorSnapshot(mirrorConfig, dbPath, readDbInstanceIdAdapter(dbPath));
  }
}
