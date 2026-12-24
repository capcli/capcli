import {
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type LifecycleSweepResult,
  type MirrorConfig,
  type MirrorLease,
  assertSafeRelativePath,
  canonicalizeJcs,
  createCapcliError,
  utf8Bytes,
} from "@capcli/protocol";
import { writeAtomicBytes, zstdCompressBytes } from "@capcli/runtime";
import { buildMirrorArchiveKeyCore } from "./mirror.core.js";
import { s3PutObject } from "./s3.wire.js";
import { deleteArchivedJournalRows, readColdJournalRows } from "./sqlite-journal.wire.js";
import { bumpWriteSeq, inImmediateTxn } from "./sqlite-pool.adapter.js";
import { buildJournalArchiveFilenameCore } from "./store-policy.core.js";
import { readActiveRegistryJson } from "./store.wire.js";

export async function runLifecycleSweep(
  store: EngineStoreHandle,
  nowMs: number,
  journalArchiveDir: string | null,
  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
  maxJournalHotDays?: number,
): Promise<LifecycleSweepResult> {
  let archived_journal_rows = 0;
  if (journalArchiveDir !== null) {
    const hotDays =
      maxJournalHotDays ?? readActiveRegistryJson(store)?.limits.max_journal_hot_days ?? DEFAULT_SYSTEM_LIMITS.max_journal_hot_days;
    const coldRows = readColdJournalRows(store, nowMs, hotDays);
    if (coldRows.length > 0) {
      const seqs = coldRows.map((r) => r.seq);
      const archiveName = buildJournalArchiveFilenameCore(seqs[0] ?? 0, seqs[seqs.length - 1] ?? 0);
      const archiveBytes = zstdCompressBytes(utf8Bytes(canonicalizeJcs(coldRows)));
      writeAtomicBytes(`${journalArchiveDir}/${assertSafeRelativePath(archiveName)}`, archiveBytes, { mode: 0o600 });
      if (mirror !== undefined) {
        const url = buildMirrorArchiveKeyCore(mirror.config.uri, archiveName);
        const etag = await s3PutObject(url, {}, archiveBytes);
        if (etag === null || etag.length === 0)
          throw createCapcliError({
            code: DiagCode.E_MIRROR_IO,
            remedy: `mirror archive PUT missing etag ${archiveName}`,
            culprit: "engine",
          });
      }
      archived_journal_rows = deleteArchivedJournalRows(store, seqs);
    }
  }
  const swept = sweepLifecycleRows(store, nowMs);
  return { ...swept, archived_journal_rows };
}

function sweepLifecycleRows(
  store: EngineStoreHandle,
  nowMs: number,
): { readonly tombstones_deleted: number; readonly blobs_deleted: number } {
  return inImmediateTxn(store, (db) => {
    const tombstones_deleted = db.run("DELETE FROM cells WHERE deleted_at IS NOT NULL AND deleted_at <= ?", [
      nowMs - FROZEN_LIMITS.TOMBSTONE_GRACE_MS,
    ]).changes;
    const blobs_deleted = db.run("DELETE FROM blobs WHERE created_at <= ? AND sha256 NOT IN (SELECT sha256 FROM blob_refs)", [
      nowMs - FROZEN_LIMITS.BLOB_GC_GRACE_MS,
    ]).changes;
    if (tombstones_deleted + blobs_deleted > 0) bumpWriteSeq(db);
    return { tombstones_deleted, blobs_deleted };
  });
}
