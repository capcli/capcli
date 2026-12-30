import {
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  FROZEN_LIMITS,
  type LifecycleSweepResult,
  assertSafeRelativePath,
  canonicalizeJcs,
  createCapcliError,
  utf8Bytes,
} from "@capcli/protocol";
import { writeAtomicBytes, zstdCompressBytes } from "@capcli/runtime";
import type { MirrorBinding } from "./driver.types.js";
import { deleteArchivedJournalRows, readColdJournalRows } from "./journal.wire.js";
import { buildMirrorArchiveKeyCore } from "./mirror.core.js";
import { assertMirrorFreshForWrite, shipMirrorForWrite } from "./mirror.wire.js";
import { s3PutObject } from "./s3.wire.js";
import { mirrorSyncEnabledForStore } from "./store-policy.core.js";
import { buildJournalArchiveFilenameCore } from "./store-policy.core.js";
import { bumpMutationSeq, inImmediateTxn, readWriteSeq } from "./store-txn.wire.js";
import type { EngineStore } from "./store.types.js";
import { latchMirrorFenceOnError, readActiveRegistry } from "./store.wire.js";

export async function runLifecycleSweep(
  store: EngineStore,
  nowMs: number,
  journalArchiveDir: string | null,
  mirror?: MirrorBinding,
  maxJournalHotDays?: number,
): Promise<LifecycleSweepResult> {
  const lease = await assertMirrorFreshForWrite(store, mirror, nowMs);
  const writeSeqBefore = readWriteSeq(store);
  const archived_journal_rows =
    journalArchiveDir === null ? 0 : await archiveColdJournal(store, nowMs, journalArchiveDir, mirror, maxJournalHotDays);
  const swept = sweepLifecycleRows(store, nowMs);
  if (mirrorSyncEnabledForStore(store) && readWriteSeq(store) !== writeSeqBefore) await shipMirrorForWrite(store, mirror, nowMs, lease);
  return { ...swept, archived_journal_rows };
}

async function archiveColdJournal(
  store: EngineStore,
  nowMs: number,
  journalArchiveDir: string,
  mirror: MirrorBinding | undefined,
  maxJournalHotDays: number | undefined,
): Promise<number> {
  const hotDays = maxJournalHotDays ?? readActiveRegistry(store)?.limits.max_journal_hot_days ?? DEFAULT_SYSTEM_LIMITS.max_journal_hot_days;
  const coldRows = readColdJournalRows(store, nowMs, hotDays);
  if (coldRows.length === 0) return 0;
  const seqs = coldRows.map((r) => r.seq);
  const archiveName = buildJournalArchiveFilenameCore(seqs[0] ?? 0, seqs[seqs.length - 1] ?? 0);
  const archiveBytes = zstdCompressBytes(utf8Bytes(canonicalizeJcs(coldRows)));
  writeAtomicBytes(`${journalArchiveDir}/${assertSafeRelativePath(archiveName)}`, archiveBytes, { mode: 0o600 });
  if (mirror !== undefined) await shipArchiveToMirror(store, mirror, archiveName, archiveBytes);
  return deleteArchivedJournalRows(store, seqs, true);
}

async function shipArchiveToMirror(
  store: EngineStore,
  mirror: MirrorBinding,
  archiveName: string,
  archiveBytes: Uint8Array,
): Promise<void> {
  const url = buildMirrorArchiveKeyCore(mirror.config.uri, archiveName);
  let etag: string | null;
  try {
    etag = await s3PutObject(url, {}, archiveBytes, mirror.s3);
  } catch (err) {
    latchMirrorFenceOnError(store, err);
    throw err;
  }
  if (etag === null || etag.length === 0)
    throw createCapcliError({
      code: DiagCode.E_MIRROR_IO,
      remedy: `mirror archive PUT missing etag ${archiveName}`,
      culprit: "engine",
    });
}

function sweepLifecycleRows(store: EngineStore, nowMs: number): { readonly tombstones_deleted: number; readonly blobs_deleted: number } {
  return inImmediateTxn(store, (db) => {
    const tombstones_deleted = db.run("DELETE FROM cells WHERE deleted_at IS NOT NULL AND deleted_at <= ?", [
      nowMs - FROZEN_LIMITS.TOMBSTONE_GRACE_MS,
    ]).changes;
    const blobs_deleted = db.run("DELETE FROM blobs WHERE created_at <= ? AND sha256 NOT IN (SELECT sha256 FROM blob_refs)", [
      nowMs - FROZEN_LIMITS.BLOB_GC_GRACE_MS,
    ]).changes;
    if (tombstones_deleted + blobs_deleted > 0) bumpMutationSeq(db, "meta");
    return { tombstones_deleted, blobs_deleted };
  });
}
