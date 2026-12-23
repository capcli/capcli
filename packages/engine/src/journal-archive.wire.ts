import {
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type EngineStoreHandle,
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
import { sweepLifecycleRows } from "./sqlite-blobs.wire.js";
import { deleteArchivedJournalRows, readColdJournalRows } from "./sqlite-journal.wire.js";
import { buildJournalArchiveFilenameCore } from "./store.core.js";
import { readActiveRegistryJson } from "./store.wire.js";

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
      archivedJournalRows = deleteArchivedJournalRows(store, seqs);
    }
  }
  const swept = sweepLifecycleRows(store, nowMs);
  return { ...swept, archivedJournalRows };
}
