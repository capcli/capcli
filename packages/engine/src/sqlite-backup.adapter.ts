import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import { type EngineStoreHandle, type SnapshotBackupResult, createCapcliError } from "@capcli/protocol";
import { unlinkStaleWalSidecarsAdapter } from "./wal-file.adapter";
import { withEngineDb } from "./sqlite-pool.adapter";
import type { JournalSqlRow } from "./sqlite-row.core";
import { decodeJournalRow, reqSqlStr } from "./sqlite-row.core";
import type { JournalRow } from "./store.types";
import { DEFAULT_SYSTEM_LIMITS } from "@capcli/protocol";

const DAY_MS = 86_400_000;

export function vacuumBackupAdapter(store: EngineStoreHandle, destDir: string, snapshotId: string): SnapshotBackupResult {
  if (destDir.includes("\0") || destDir.includes("'") || destDir.trim() !== destDir || destDir.length === 0) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe backup destDir ${destDir}`, "caller");
  }
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  const filePath = resolve(destDir, `${assertSafeSnapshotId(snapshotId)}.db`);
  withEngineDb(store, "rw", (db) => db.exec(`VACUUM INTO '${filePath.replace(/'/g, "''")}'`));
  return { snapshotId, filePath };
}

const assertSafeSnapshotId = (snapshotId: string): string => {
  if (!/^snap_[0-9]+_[0-9a-f]{8}$/.test(snapshotId)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `unsafe snapshot id ${snapshotId}`, "engine");
  }
  return snapshotId;
};

export function restoreSnapshotFileAdapter(dbPath: string, snapshotPath: string): void {
  if (!existsSync(snapshotPath)) throw createCapcliError("E_CONTRACT_VIOLATION", `snapshot not found ${snapshotPath}`, "caller");
  const check = new Database(snapshotPath, { readonly: true });
  try {
    const row = check.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get();
    if (row === null || row.integrity_check !== "ok") throw createCapcliError("E_SCHEMA_DRIFT", "snapshot failed integrity_check", "caller");
  } finally {
    check.close();
  }
  const tmp = `${dbPath}.restore.tmp`;
  copyFileSync(snapshotPath, tmp);
  unlinkStaleWalSidecarsAdapter(dbPath);
  renameSync(tmp, dbPath);
}

export function checkpointSqliteTruncateAdapter(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA wal_checkpoint(TRUNCATE);");
  } finally {
    db.close();
  }
}

export function readDbInstanceIdAdapter(dbPath: string): string {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.query<{ instance_id: string }, []>("SELECT instance_id FROM runtime_meta WHERE id = 1").get();
    if (row === null) throw createCapcliError("E_SCHEMA_DRIFT", "missing runtime_meta", "engine");
    return row.instance_id;
  } finally {
    db.close();
  }
}

export function readColdJournalRowsAdapter(store: EngineStoreHandle, cutoffTs: number): readonly JournalRow[] {
  const hotCutoff = cutoffTs - DEFAULT_SYSTEM_LIMITS.max_journal_hot_days * DAY_MS;
  return withEngineDb(store, "ro", (db) =>
    db
      .query<JournalSqlRow, [number]>("SELECT * FROM journal WHERE ingest_ts < ? ORDER BY seq ASC LIMIT 1000")
      .all(hotCutoff)
      .map(decodeJournalRow),
  );
}

export function deleteArchivedJournalRowsAdapter(store: EngineStoreHandle, seqs: readonly number[]): number {
  if (seqs.length === 0) return 0;
  return inDeleteTxn(store, seqs);
}
const inDeleteTxn = (store: EngineStoreHandle, seqs: readonly number[]): number =>
  withEngineDb(store, "immediate", (db) => {
    const placeholders = seqs.map(() => "?").join(", ");
    return db.run(`DELETE FROM journal WHERE seq IN (${placeholders})`, [...seqs]).changes;
  });

export function assertSnapshotIntegritySqlAdapter(row: { readonly integrity_check: string } | null): string {
  if (row === null) throw createCapcliError("E_SCHEMA_DRIFT", "missing integrity row", "engine");
  return reqSqlStr(row.integrity_check);
}
