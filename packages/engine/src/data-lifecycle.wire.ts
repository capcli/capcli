import {
  type BlobRefInput,
  type BlobRow,
  DEFAULT_SYSTEM_LIMITS,
  type EngineStoreHandle,
  type LifecycleSweepResult,
  type MirrorConfig,
  type MirrorLease,
  type SnapshotBackupResult,
  assertSafeRelativePath,
  canonicalizeJcs,
  createCapcliError,
} from "@capcli/protocol";
import { compressBytesZstAdapter } from "./bundle-archive.adapter.js";
import { hmacSha256HexAdapter } from "./crypto.adapter.js";
import { writeFileAtomicAdapter } from "./fs-safe.adapter.js";
import { buildMirrorArchiveKeyCore } from "./mirror.core.js";
import { pushRestoredMirrorSnapshot } from "./mirror.wire.js";
import { assertNoVaultLeakCore } from "./privacy-leak.core.js";
import { assertBlobScopeAccessCore, assertBlobUploadPolicyCore, redactSecrets, synthesizePiiCore } from "./privacy.core.js";
import { newUuidAdapter, nowMsAdapter } from "./runtime.adapter.js";
import { s3PutObject } from "./s3.wire.js";
import {
  deleteArchivedJournalRows,
  readColdJournalRows,
  readDbInstanceId,
  restoreSnapshotFile,
  vacuumBackup,
} from "./sqlite-backup.wire.js";
import { attachBlobRefRow, detachBlobRefsRow, getBlobRow, putBlobRow, sweepLifecycleRows } from "./sqlite-blobs.wire.js";
import { buildJournalArchiveFilenameCore } from "./store.core.js";
import { openEngineStore, readActiveRegistryJson } from "./store.wire.js";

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
  return putBlobRow(store, bytes, mime, ref, nowMs);
}

export function getBlob(store: EngineStoreHandle, scopeKey: string, sha256: string, strictIsolation: boolean): BlobRow | null {
  const found = getBlobRow(store, sha256);
  if (found === null) return null;
  assertBlobScopeAccessCore(found.scopes, scopeKey, strictIsolation);
  return found.blob;
}

export function attachBlobRef(store: EngineStoreHandle, sha256: string, ref: BlobRefInput): void {
  attachBlobRefRow(store, sha256, ref);
}

export function detachBlobRefs(store: EngineStoreHandle, scopeKey: string, refKind: string, refId: string): number {
  return detachBlobRefsRow(store, scopeKey, refKind, refId);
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
    const hotDays =
      maxJournalHotDays ?? readActiveRegistryJson(store)?.limits.max_journal_hot_days ?? DEFAULT_SYSTEM_LIMITS.max_journal_hot_days;
    const coldRows = readColdJournalRows(store, nowMs, hotDays);
    if (coldRows.length > 0) {
      const seqs = coldRows.map((r) => r.seq);
      const archiveName = buildJournalArchiveFilenameCore(seqs[0] ?? 0, seqs[seqs.length - 1] ?? 0);
      const archiveBytes = compressBytesZstAdapter(new TextEncoder().encode(canonicalizeJcs(coldRows)));
      writeFileAtomicAdapter(`${journalArchiveDir}/${assertSafeRelativePath(archiveName)}`, archiveBytes, { mode: 0o600 });
      if (mirror !== undefined) {
        const url = buildMirrorArchiveKeyCore(mirror.config.uri, archiveName);
        const etag = await s3PutObject(url, {}, archiveBytes);
        if (etag === null || etag.length === 0)
          throw createCapcliError("E_MIRROR_IO", `mirror archive PUT missing etag ${archiveName}`, "engine");
      }
      archivedJournalRows = deleteArchivedJournalRows(store, seqs);
    }
  }
  const swept = sweepLifecycleRows(store, nowMs);
  return { ...swept, archivedJournalRows };
}

export function createBackupSnapshot(store: EngineStoreHandle, destDir: string): SnapshotBackupResult {
  const snapshotId = `snap_${nowMsAdapter()}_${newUuidAdapter().replaceAll("-", "").slice(0, 8)}`;
  return vacuumBackup(store, destDir, snapshotId);
}

export async function restoreFromSnapshot(dbPath: string, snapshotPath: string, mirrorConfig?: MirrorConfig): Promise<void> {
  restoreSnapshotFile(dbPath, snapshotPath);
  openEngineStore(dbPath).close();
  if (mirrorConfig !== undefined) {
    await pushRestoredMirrorSnapshot(mirrorConfig, dbPath, readDbInstanceId(dbPath));
  }
}
