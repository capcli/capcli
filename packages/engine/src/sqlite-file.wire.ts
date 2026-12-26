import { DiagCode, createCapcliError } from "@capcli/protocol";
import {
  chmodPath,
  copyFile,
  dirname,
  ensureDir,
  openSqliteDatabase,
  pathExists,
  readDirNames,
  stat,
  unlinkFile,
  vacuumSqliteInto,
} from "@capcli/runtime";

/** Remove stale WAL/SHM sidecars next to a db file being replaced or restored. */
export function unlinkStaleWalSidecars(dbPath: string): void {
  for (const suffix of ["-wal", "-shm"]) unlinkFile(`${dbPath}${suffix}`);
}

export function pruneMigrationBackups(dir: string, keepPath: string): void {
  let names: readonly string[];
  try {
    names = readDirNames(dir);
  } catch {
    return;
  }
  const backups = names
    .filter((n) => /^pre-migration-v\d+-to-v\d+.*\.db$/.test(n))
    .map((n) => ({ path: `${dir}/${n}`, mtime: stat(`${dir}/${n}`).mtimeMs }))
    .sort((a, b) => b.mtime - a.mtime);
  let keptOther = 0;
  for (const backup of backups) {
    if (backup.path === keepPath) continue;
    keptOther += 1;
    if (keptOther > 1) unlinkFile(backup.path);
  }
}

/** POSIX mode 0600; on Windows the file ACL governs and no POSIX mode is claimed. */
export const chmodPrivateFile = (path: string): void => chmodPath(path, 0o600);

export const dbFileExists = (path: string): boolean => {
  try {
    return pathExists(path) && stat(path).size > 0;
  } catch {
    return false;
  }
};

export function stageVerifiedSnapshotCopy(snapshotPath: string, tmpPath: string): void {
  if (!pathExists(snapshotPath))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `snapshot not found ${snapshotPath}`, culprit: "caller" });
  const check = openSqliteDatabase(snapshotPath, { readonly: true });
  try {
    const row = check.session.get<{ integrity_check: string }>("PRAGMA integrity_check");
    if (row === null || row.integrity_check !== "ok")
      throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "snapshot failed integrity_check", culprit: "caller" });
  } finally {
    check.close();
  }
  copyFile(snapshotPath, tmpPath);
  chmodPath(tmpPath, 0o600);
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
  const db = openSqliteDatabase(dbPath, { pragmas: { busyTimeoutMs: 500 } });
  try {
    assertCheckpointDone(db.session.get<CheckpointRow>("PRAGMA wal_checkpoint(FULL)"), "FULL");
    assertCheckpointDone(db.session.get<CheckpointRow>("PRAGMA wal_checkpoint(TRUNCATE)"), "TRUNCATE");
  } finally {
    db.close();
  }
}

export function vacuumDbFileInto(dbPath: string, destPath: string): void {
  ensureDir(dirname(destPath), { mode: 0o700 });
  const db = openSqliteDatabase(dbPath, { pragmas: { busyTimeoutMs: 500 } });
  try {
    vacuumSqliteInto(db.session, dirname(destPath), destPath);
  } finally {
    db.close();
  }
}

export function verifyDbFile(dbPath: string): void {
  const db = openSqliteDatabase(dbPath, { readonly: true });
  try {
    const rows = db.session.all<{ integrity_check: string }>("PRAGMA integrity_check");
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
  const db = openSqliteDatabase(dbPath, { readonly: true });
  try {
    const row = db.session.get<{ instance_id: string }>("SELECT instance_id FROM runtime_meta WHERE id = 1");
    if (row === null) throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "missing runtime_meta", culprit: "engine" });
    return row.instance_id;
  } finally {
    db.close();
  }
}
