import { Database } from "bun:sqlite";
import { constants, closeSync, existsSync, lstatSync, mkdirSync, openSync, readSync, renameSync, statSync, unlinkSync } from "node:fs";
import { dirname } from "node:path";
import { DiagCode, type SqlScalar, createCapcliError, decodeUtf8Lossy, extractErrCode } from "@capcli/protocol";

const SQLITE_MAGIC = "SQLite format 3\0";

const ensureDbDir = (dir: string): void => {
  try {
    if (lstatSync(dir).isDirectory()) return;
  } catch (err) {
    if (extractErrCode(err) !== "ENOENT") throw err;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
};

export interface SqliteSession {
  readonly run: (sql: string, params?: readonly SqlScalar[]) => { readonly changes: number };
  readonly exec: (sql: string) => void;
  readonly get: <T>(sql: string, params?: readonly SqlScalar[]) => T | null;
  readonly all: <T>(sql: string, params?: readonly SqlScalar[]) => readonly T[];
  readonly transaction: <T>(fn: () => T) => T;
}

export interface SqlitePragmas {
  readonly foreignKeys?: boolean | undefined;
  readonly busyTimeoutMs?: number | undefined;
  readonly queryOnly?: boolean | undefined;
  readonly walJournal?: boolean | undefined;
  readonly synchronousNormal?: boolean | undefined;
}

const isCorruptDbErr = (err: Error | null): boolean =>
  err !== null && /(?:SQLITE_CORRUPT|SQLITE_NOTADB|not a database|malformed|file is encrypted)/i.test(err.message);

export function mapSqliteError(err: Error | null, dbPath: string, label = "database"): Error {
  if (err === null) return createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `unreadable ${label} ${dbPath}`, culprit: "engine" });
  if (err.name === "CapcliDomainError") return err;
  const msg = err.message;
  if (/SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(msg))
    return createCapcliError({
      code: DiagCode.E_TXN_TIMEOUT,
      remedy: `${label} locked at ${dbPath}; retry after the writer finishes`,
      culprit: "engine",
    });
  if (/SQLITE_READONLY|readonly database|attempt to write a readonly/i.test(msg))
    return createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `${label} at ${dbPath} is read-only; fix file permissions or restore a writable copy`,
      culprit: "engine",
    });
  if (isCorruptDbErr(err))
    return createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `corrupt ${label} at ${dbPath}: ${msg}; restore from backup or mirror`,
      culprit: "engine",
    });
  if (/duplicate column|already exists|no such table|no such column/i.test(msg))
    return createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `schema drift in ${label} at ${dbPath}: ${msg}`, culprit: "engine" });
  if (/SQLITE_CANTOPEN|unable to open database/i.test(msg))
    return createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `cannot open ${label} at ${dbPath}: ${msg}`, culprit: "engine" });
  return err;
}

function guardSqlite<T>(dbPath: string, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    throw mapSqliteError(err instanceof Error ? err : null, dbPath);
  }
}

function toSqliteSession(db: Database, dbPath: string): SqliteSession {
  return {
    run: (sql, params = []) => guardSqlite(dbPath, () => ({ changes: db.run(sql, [...params]).changes })),
    exec: (sql) => guardSqlite(dbPath, () => db.exec(sql)),
    get: <T>(sql: string, params: readonly SqlScalar[] = []): T | null =>
      guardSqlite(dbPath, () => db.query<T, SqlScalar[]>(sql).get(...params)),
    all: <T>(sql: string, params: readonly SqlScalar[] = []): readonly T[] =>
      guardSqlite(dbPath, () => db.query<T, SqlScalar[]>(sql).all(...params)),
    transaction: <T>(fn: () => T): T => guardSqlite(dbPath, () => db.transaction(fn).immediate()),
  };
}

export function hasSqliteMagic(dbPath: string): boolean {
  let fd: number;
  try {
    fd = openSync(dbPath, constants.O_RDONLY);
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) === "ENOENT") return true;
    throw err;
  }
  try {
    const buf = new Uint8Array(16);
    const read = readSync(fd, buf, 0, 16, 0);
    if (read === 0) return true;
    return read === 16 && decodeUtf8Lossy(buf) === SQLITE_MAGIC;
  } finally {
    closeSync(fd);
  }
}

export interface SqliteFileShapeOptions {
  readonly mustExist?: boolean | undefined;
  readonly missingRemedy?: string | undefined;
  readonly missingNextCommand?: string | undefined;
}

export function assertSqliteFileShape(dbPath: string, opts?: SqliteFileShapeOptions): void {
  const missing = (): Error =>
    createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: opts?.missingRemedy ?? `no database at ${dbPath}`,
      culprit: "caller",
      ...(opts?.missingNextCommand !== undefined ? { nextCommand: opts.missingNextCommand } : {}),
    });
  if (!existsSync(dbPath)) {
    const wal = `${dbPath}-wal`;
    if (existsSync(wal) && statSync(wal).size > 0) {
      const quarantine = quarantineCorruptDbFiles(dbPath);
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `orphan WAL without database at ${dbPath}; quarantined to ${quarantine}; restore the database file or re-initialize`,
        culprit: "engine",
      });
    }
    if (opts?.mustExist === true) throw missing();
    return;
  }
  if (statSync(dbPath).size === 0) {
    if (opts?.mustExist === true) throw missing();
    return;
  }
  if (!hasSqliteMagic(dbPath))
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `corrupt database at ${dbPath}: bad sqlite header; restore from backup or mirror`,
      culprit: "engine",
    });
}

export interface SqliteDatabase {
  readonly session: SqliteSession;
  readonly close: () => void;
}

export function openSqliteDatabase(
  dbPath: string,
  opts?: { readonly create?: boolean | undefined; readonly readonly?: boolean | undefined; readonly pragmas?: SqlitePragmas | undefined },
): SqliteDatabase {
  const db = guardSqlite(dbPath, () => new Database(dbPath, { create: opts?.create === true, readonly: opts?.readonly === true }));
  const pragmas = opts?.pragmas;
  if (pragmas !== undefined) {
    const statements: string[] = [];
    if (pragmas.foreignKeys === true) statements.push("PRAGMA foreign_keys = ON;");
    if (pragmas.busyTimeoutMs !== undefined) statements.push(`PRAGMA busy_timeout = ${pragmas.busyTimeoutMs};`);
    if (pragmas.queryOnly === true) statements.push("PRAGMA query_only = ON;");
    if (pragmas.walJournal === true) statements.push("PRAGMA journal_mode = WAL;");
    if (pragmas.synchronousNormal === true) statements.push("PRAGMA synchronous = NORMAL;");
    if (statements.length > 0) guardSqlite(dbPath, () => db.exec(statements.join(" ")));
  }
  return {
    session: toSqliteSession(db, dbPath),
    close: () => {
      db.close();
    },
  };
}

export interface SqlitePair {
  readonly rw: SqliteSession;
  readonly ro: SqliteSession;
  readonly close: () => void;
}

export function openSqlitePair(dbPath: string, opts?: { readonly mustExist?: boolean | undefined }): SqlitePair {
  assertSqliteFileShape(dbPath, { mustExist: opts?.mustExist === true });
  if (opts?.mustExist !== true) ensureDbDir(dirname(dbPath));
  let rw: SqliteDatabase | undefined;
  try {
    rw = openSqliteDatabase(dbPath, {
      create: opts?.mustExist !== true,
      pragmas: { foreignKeys: true, busyTimeoutMs: 500 },
    });
    const ro = openSqliteDatabase(dbPath, { readonly: true, pragmas: { busyTimeoutMs: 500, queryOnly: true } });
    const rwHandle = rw;
    return {
      rw: rwHandle.session,
      ro: ro.session,
      close: () => {
        ro.close();
        rwHandle.close();
      },
    };
  } catch (err) {
    try {
      rw?.close();
    } catch {
      void 0;
    }
    throw err;
  }
}

export function assertSqliteQuickCheck(dbPath: string, session: SqliteSession): void {
  const rows = session.all<{ quick_check: string }>("PRAGMA quick_check");
  if (rows.length !== 1 || rows[0]?.quick_check !== "ok")
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `corrupt database at ${dbPath}: quick_check ${rows.map((r) => r.quick_check).join("; ")}; restore from backup or mirror`,
      culprit: "engine",
    });
}

const PRAGMA_NAME_RE = /^[a-z_][a-z0-9_]*$/i;

export function readPragma<T>(session: SqliteSession, pragma: string): T | null {
  if (!PRAGMA_NAME_RE.test(pragma))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `invalid pragma name: ${pragma}`, culprit: "caller" });
  return session.get<T>(`PRAGMA ${pragma}`);
}

export function vacuumSqliteInto(session: SqliteSession, destDir: string, filePath: string): void {
  ensureDbDir(destDir);
  session.exec(`VACUUM INTO '${filePath.replace(/'/g, "''")}'`);
}

export function quarantineCorruptDbFiles(dbPath: string): string {
  let quarantinePath = `${dbPath}.corrupt-${Date.now()}`;
  while (existsSync(quarantinePath)) quarantinePath = `${quarantinePath}-x`;
  for (const suffix of ["", "-wal", "-shm"]) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(`${dbPath}${suffix}`, `${quarantinePath}${suffix}`);
        break;
      } catch (err) {
        const code = extractErrCode(err instanceof Error ? err : null);
        if (code === "ENOENT") break;
        if (process.platform !== "win32" || attempt >= 10 || (code !== "EBUSY" && code !== "EPERM" && code !== "EACCES")) throw err;
        sleepSyncMs(25);
      }
    }
  }
  return quarantinePath;
}

const sleepSyncMs = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const LOCK_STALE_MS = 10_000;

const removeRebuildLock = (lockPath: string): void => {
  try {
    unlinkSync(lockPath);
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err;
  }
};

export function withSqliteRebuildLock<T>(dbPath: string, fn: () => T): T {
  const lockPath = `${dbPath}.rebuild.lock`;
  let backoffMs = 10;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      try {
        return fn();
      } finally {
        closeSync(fd);
        removeRebuildLock(lockPath);
      }
    } catch (err) {
      if (extractErrCode(err instanceof Error ? err : null) !== "EEXIST") throw err;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) unlinkSync(lockPath);
      } catch (raceErr) {
        if (extractErrCode(raceErr instanceof Error ? raceErr : null) !== "ENOENT") throw raceErr;
      }
      sleepSyncMs(backoffMs);
      backoffMs = Math.min(backoffMs * 2, 200);
    }
  }
  throw createCapcliError({
    code: DiagCode.E_TXN_TIMEOUT,
    remedy: `timed out acquiring rebuild lock ${lockPath}`,
    culprit: "engine",
  });
}
