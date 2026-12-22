import { Database } from "bun:sqlite";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { createCapcliError } from "@capcli/protocol";

export function pruneMigrationBackupsAdapter(dir: string, keepPath: string): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const backups = names
    .filter((n) => /^pre-migration-v\d+-to-v\d+.*\.db$/.test(n))
    .map((n) => ({ path: `${dir}/${n}`, mtime: statSync(`${dir}/${n}`).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  let keptOther = 0;
  for (const backup of backups) {
    if (backup.path === keepPath) continue;
    keptOther += 1;
    if (keptOther > 1) unlinkSync(backup.path);
  }
}

export const chmodPrivateFileAdapter = (path: string): void => chmodSync(path, 0o600);
export const dbFileExistsAdapter = (path: string): boolean => existsSync(path) && statSync(path).size > 0;

export function stageVerifiedSnapshotCopyAdapter(snapshotPath: string, tmpPath: string): void {
  if (!existsSync(snapshotPath)) throw createCapcliError("E_CONTRACT_VIOLATION", `snapshot not found ${snapshotPath}`, "caller");
  const check = new Database(snapshotPath, { readonly: true });
  try {
    const row = check.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get();
    if (row === null || row.integrity_check !== "ok")
      throw createCapcliError("E_SCHEMA_DRIFT", "snapshot failed integrity_check", "caller");
  } finally {
    check.close();
  }
  copyFileSync(snapshotPath, tmpPath);
}

export function renameSnapshotFileAdapter(tmpPath: string, dbPath: string): void {
  renameSync(tmpPath, dbPath);
}

interface CheckpointRow {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

const assertCheckpointDone = (row: CheckpointRow | null, mode: string): void => {
  if (row === null) throw createCapcliError("E_MIRROR_IO", `wal_checkpoint(${mode}) returned no row`, "engine");
  if (row.busy !== 0) throw createCapcliError("E_MIRROR_IO", `wal_checkpoint(${mode}) busy`, "engine");
  if (row.log >= 0 && row.log !== row.checkpointed) {
    throw createCapcliError("E_MIRROR_IO", `wal_checkpoint(${mode}) checkpointed ${row.checkpointed} of ${row.log} frames`, "engine");
  }
};

export function checkpointSqliteTruncateAdapter(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    assertCheckpointDone(db.query<CheckpointRow, []>("PRAGMA wal_checkpoint(FULL)").get(), "FULL");
    assertCheckpointDone(db.query<CheckpointRow, []>("PRAGMA wal_checkpoint(TRUNCATE)").get(), "TRUNCATE");
  } finally {
    db.close();
  }
}

export function vacuumDbFileIntoAdapter(dbPath: string, destPath: string): void {
  mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 });
  const db = new Database(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec(`VACUUM INTO '${destPath.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
}

export function verifyDbFileAdapter(dbPath: string): void {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
    if (rows.length !== 1 || rows[0]?.integrity_check !== "ok") {
      throw createCapcliError(
        "E_SCHEMA_DRIFT",
        `database failed integrity_check: ${rows.map((r) => r.integrity_check).join("; ")}`,
        "engine",
      );
    }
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
