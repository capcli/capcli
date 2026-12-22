import {
  DAY_MS,
  DEFAULT_SYSTEM_LIMITS,
  type EngineStoreHandle,
  type SnapshotBackupResult,
  assertSnapshotId,
  createCapcliError,
} from "@capcli/protocol";
import { unlinkFileAdapter } from "./fs-safe.adapter.js";
import {
  checkpointSqliteTruncateAdapter,
  readDbInstanceIdAdapter,
  renameSnapshotFileAdapter,
  stageVerifiedSnapshotCopyAdapter,
  vacuumDbFileIntoAdapter,
  verifyDbFileAdapter,
} from "./sqlite-file.adapter.js";
import { withEngineDbAdapter } from "./sqlite-pool.adapter.js";
import { vacuumIntoFileAdapter } from "./sqlite-pool.adapter.js";
import { decodeJournalRow } from "./sqlite-row.core.js";
import type { JournalSqlRow } from "./sqlite-row.types.js";
import type { JournalRow } from "./store.types.js";

export function unlinkStaleWalSidecars(dbPath: string): void {
  for (const suffix of ["-wal", "-shm"]) unlinkFileAdapter(`${dbPath}${suffix}`);
}

export function vacuumBackup(store: EngineStoreHandle, destDir: string, snapshotId: string): SnapshotBackupResult {
  if (destDir.includes("\0") || destDir.includes("'") || destDir.trim() !== destDir || destDir.length === 0) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe backup destDir ${destDir}`, "caller");
  }
  const filePath = `${destDir}/${assertSnapshotId(snapshotId)}.db`;
  vacuumIntoFileAdapter(store, destDir, filePath);
  return { snapshotId, filePath };
}

export function restoreSnapshotFile(dbPath: string, snapshotPath: string): void {
  const tmp = `${dbPath}.restore.tmp`;
  stageVerifiedSnapshotCopyAdapter(snapshotPath, tmp);
  unlinkStaleWalSidecars(dbPath);
  renameSnapshotFileAdapter(tmp, dbPath);
}

export const checkpointSqliteTruncate = (dbPath: string): void => checkpointSqliteTruncateAdapter(dbPath);
export const readDbInstanceId = (dbPath: string): string => readDbInstanceIdAdapter(dbPath);
export const verifyDbFile = (dbPath: string): void => verifyDbFileAdapter(dbPath);
export const vacuumDbFileInto = (dbPath: string, destPath: string): void => vacuumDbFileIntoAdapter(dbPath, destPath);
export const renameDbFile = (tmpPath: string, dbPath: string): void => renameSnapshotFileAdapter(tmpPath, dbPath);

export function readColdJournalRows(
  store: EngineStoreHandle,
  cutoffTs: number,
  maxJournalHotDays: number = DEFAULT_SYSTEM_LIMITS.max_journal_hot_days,
): readonly JournalRow[] {
  return withEngineDbAdapter(store, "ro", (db) =>
    db
      .all<JournalSqlRow>("SELECT * FROM journal WHERE ingest_ts < ? ORDER BY seq ASC LIMIT 1000", [cutoffTs - maxJournalHotDays * DAY_MS])
      .map(decodeJournalRow),
  );
}

export function deleteArchivedJournalRows(store: EngineStoreHandle, seqs: readonly number[]): number {
  if (seqs.length === 0) return 0;
  return withEngineDbAdapter(store, "immediate", (db) => {
    let total = 0;
    for (let i = 0; i < seqs.length; i += 500) {
      const chunk = seqs.slice(i, i + 500);
      total += db.run(`DELETE FROM journal WHERE seq IN (${chunk.map(() => "?").join(", ")})`, chunk).changes;
    }
    return total;
  });
}
