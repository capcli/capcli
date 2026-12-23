import { Database } from "bun:sqlite";
import { dirname } from "node:path";
import { DiagCode, createCapcliError } from "@capcli/protocol";
import { chmodSync, copyFileSync, ensureDirSync, existsSync, readDirNamesSync, statSync, unlinkSync } from "@capcli/runtime";

export function pruneMigrationBackupsAdapter(dir: string, keepPath: string): void {
  let names: string[];
  try {
    names = readDirNamesSync(dir);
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
  if (!existsSync(snapshotPath))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `snapshot not found ${snapshotPath}`, culprit: "caller" });
  const check = new Database(snapshotPath, { readonly: true });
  try {
    const row = check.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get();
    if (row === null || row.integrity_check !== "ok")
      throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "snapshot failed integrity_check", culprit: "caller" });
  } finally {
    check.close();
  }
  copyFileSync(snapshotPath, tmpPath);
}

interface CheckpointRow {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

const assertCheckpointDone = (row: CheckpointRow | null, mode: string): void => {
  if (row === null)
    throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: `wal_checkpoint(${mode}) returned no row`, culprit: "engine" });
  if (row.busy !== 0) throw createCapcliError({ code: DiagCode.E_MIRROR_IO, remedy: `wal_checkpoint(${mode}) busy`, culprit: "engine" });
  if (row.log >= 0 && row.log !== row.checkpointed) {
    throw createCapcliError({
      code: DiagCode.E_MIRROR_IO,
      remedy: `wal_checkpoint(${mode}) checkpointed ${row.checkpointed} of ${row.log} frames`,
      culprit: "engine",
    });
  }
};

export function checkpointSqliteTruncate(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 500;");
    assertCheckpointDone(db.query<CheckpointRow, []>("PRAGMA wal_checkpoint(FULL)").get(), "FULL");
    assertCheckpointDone(db.query<CheckpointRow, []>("PRAGMA wal_checkpoint(TRUNCATE)").get(), "TRUNCATE");
  } finally {
    db.close();
  }
}

export function vacuumDbFileInto(dbPath: string, destPath: string): void {
  ensureDirSync(dirname(destPath), { recursive: true, mode: 0o700 });
  const db = new Database(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 500;");
    db.exec(`VACUUM INTO '${destPath.replace(/'/g, "''")}'`);
  } finally {
    db.close();
  }
}

export function verifyDbFile(dbPath: string): void {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
    if (rows.length !== 1 || rows[0]?.integrity_check !== "ok") {
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `database failed integrity_check: ${rows.map((r) => r.integrity_check).join("; ")}`,
        culprit: "engine",
      });
    }
  } finally {
    db.close();
  }
}

export function readDbInstanceId(dbPath: string): string {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.query<{ instance_id: string }, []>("SELECT instance_id FROM runtime_meta WHERE id = 1").get();
    if (row === null) throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "missing runtime_meta", culprit: "engine" });
    return row.instance_id;
  } finally {
    db.close();
  }
}
