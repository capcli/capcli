import {
  type BlobRefInput,
  type BlobRow,
  type EngineStoreHandle,
  type LifecycleSweepResult,
  type MirrorConfig,
  type MirrorLease,
  type SnapshotBackupResult,
  canonicalizeJcs,
} from "@capcli/protocol";
import { writeCompressedArchiveFileAdapter } from "./bundle-archive.adapter";
import { hmacSha256HexAdapter } from "./crypto.adapter";
import { buildMirrorArchiveKeyCore } from "./mirror.core";
import { pushRestoredMirrorSnapshot } from "./mirror.wire";
import {
  assertBlobScopeAccessCore,
  assertBlobUploadPolicyCore,
  assertNoVaultLeakCore,
  redactSecrets,
  synthesizePiiCore,
} from "./privacy.core";
import { newUuidAdapter, nowMsAdapter } from "./runtime.adapter";
import { s3PutObjectAdapter } from "./s3.adapter";
import {
  deleteArchivedJournalRowsAdapter,
  readColdJournalRowsAdapter,
  readDbInstanceIdAdapter,
  restoreSnapshotFileAdapter,
  vacuumBackupAdapter,
} from "./sqlite-backup.adapter";
import {
  attachBlobRefAdapter,
  detachBlobRefsAdapter,
  getBlobAdapter,
  putBlobAdapter,
  sweepLifecycleRowsAdapter,
} from "./sqlite-blobs.adapter";
import { buildJournalArchiveFilenameCore } from "./store.core";

export function putBlob(
  store: EngineStoreHandle,
  bytes: Uint8Array,
  mime: string,
  allowedMime: readonly string[],
  maxBytes: number,
  ref: BlobRefInput,
  nowMs: number = nowMsAdapter(),
): string {
  assertBlobUploadPolicyCore(bytes.byteLength, mime, allowedMime, maxBytes);
  return putBlobAdapter(store, bytes, mime, ref, nowMs);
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

export { redactSecrets };

export const synthesizePii = (
  value: Parameters<typeof synthesizePiiCore>[0],
  schema: Parameters<typeof synthesizePiiCore>[1],
  seed: string,
): ReturnType<typeof synthesizePiiCore> => synthesizePiiCore(value, schema, seed, hmacSha256HexAdapter);

export async function runLifecycleSweep(
  store: EngineStoreHandle,
  nowMs: number,
  journalArchiveDir: string | null,
  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
  maxJournalHotDays?: number,
): Promise<LifecycleSweepResult> {
  let archivedJournalRows = 0;
  if (journalArchiveDir !== null) {
    const coldRows = readColdJournalRowsAdapter(store, nowMs, maxJournalHotDays);
    if (coldRows.length > 0) {
      const seqs = coldRows.map((r) => r.seq);
      const archiveName = buildJournalArchiveFilenameCore(seqs[0] ?? 0, seqs[seqs.length - 1] ?? 0);
      const archiveBytes = writeCompressedArchiveFileAdapter(journalArchiveDir, archiveName, canonicalizeJcs(coldRows));
      if (mirror !== undefined) {
        const url = buildMirrorArchiveKeyCore(mirror.config.uri, archiveName);
        const etag = await s3PutObjectAdapter(url, {}, archiveBytes);
        if (etag === null || etag.length === 0) throw new Error(`mirror archive PUT missing etag ${archiveName}`);
      }
      // Delete EXACTLY the archived seq IDs — never a `seq <=` range (hot-row hazard).
      archivedJournalRows = deleteArchivedJournalRowsAdapter(store, seqs);
    }
  }
  const swept = sweepLifecycleRowsAdapter(store, nowMs);
  return { ...swept, archivedJournalRows };
}

export function createBackupSnapshot(store: EngineStoreHandle, destDir: string): SnapshotBackupResult {
  const snapshotId = `snap_${nowMsAdapter()}_${newUuidAdapter().replaceAll("-", "").slice(0, 8)}`;
  return vacuumBackupAdapter(store, destDir, snapshotId);
}

export async function restoreFromSnapshot(dbPath: string, snapshotPath: string, mirrorConfig?: MirrorConfig): Promise<void> {
  restoreSnapshotFileAdapter(dbPath, snapshotPath);
  if (mirrorConfig !== undefined) {
    await pushRestoredMirrorSnapshot(mirrorConfig, dbPath, readDbInstanceIdAdapter(dbPath));
  }
}
