import { DiagCode, createCapcliError, extractErrCode, reqSqlNum, reqSqlStr } from "@capcli/protocol";
import {
  type SqliteDatabase,
  type SqliteSession,
  dirname,
  ensureDir,
  hasSqliteMagic,
  mapSqliteError,
  openSqliteDatabase,
  pathExists,
  quarantineCorruptDbFiles,
  readDirNames,
  stat,
  unlinkFile,
  withSqliteRebuildLock,
} from "@capcli/runtime";
import type { SqlRowRecord, SyncRebuildOutcome } from "./transport.types.js";

const SYNC_SCHEMA_VER = 1;

type OpenAttempt = { readonly db: SqliteDatabase; readonly reason: null } | { readonly db: null; readonly reason: string };

function cacheIntegrityReason(session: SqliteSession, ddl: string): string | null {
  const quick = session.all<SqlRowRecord>("PRAGMA quick_check");
  if (quick.length !== 1 || quick[0]?.["quick_check"] !== "ok")
    return `corrupt: quick_check ${quick.map((r) => String(r["quick_check"])).join("; ")}`;
  const tables = session.all<SqlRowRecord>("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => reqSqlStr(r["name"], "name"));
  const foreign = tables.filter((name) => name !== "baselines" && name !== "scope_meta" && name !== "sqlite_sequence");
  if (foreign.length > 0) return `foreign_schema: ${foreign.sort().join(",")}`;
  session.exec(ddl);
  for (const [table, cols] of [
    ["baselines", ["scope", "state_digest", "cas", "read_epoch", "bundle_sha", "entities_json"]],
    ["scope_meta", ["scope", "meta_json"]],
  ] as const) {
    const actual = session.all<SqlRowRecord>(`PRAGMA table_info(${table})`).map((r) => reqSqlStr(r["name"], "name"));
    if (actual.join(",") !== cols.join(",")) return `corrupt: ${table} columns ${actual.join(",")}`;
  }
  return null;
}

function openAttemptFailure(err: Error | null, dbPath: string): OpenAttempt {
  const mapped = mapSqliteError(err, dbPath, "sync cache database");
  if (mapped !== err && mapped.message.startsWith("corrupt ")) return { db: null, reason: `corrupt: ${err?.message ?? "unknown"}` };
  throw mapped;
}

function cachePrecheckReason(dbPath: string): string | null {
  if (!pathExists(dbPath) && pathExists(`${dbPath}-wal`) && stat(`${dbPath}-wal`).size > 0) return "corrupt: orphan WAL without database";
  if (pathExists(dbPath) && stat(dbPath).size === 0) return "empty_file";
  if (!hasSqliteMagic(dbPath)) return "corrupt: bad sqlite header";
  return null;
}

function attemptOpenCacheDb(dbPath: string, ddl: string): OpenAttempt {
  const precheck = cachePrecheckReason(dbPath);
  if (precheck !== null) return { db: null, reason: precheck };
  const db = openSqliteDatabase(dbPath, { create: true });
  try {
    const verRow = db.session.get<SqlRowRecord>("PRAGMA user_version");
    const ver = verRow !== null ? reqSqlNum(verRow["user_version"], "user_version") : 0;
    if (ver !== 0 && ver !== SYNC_SCHEMA_VER) {
      db.close();
      return { db: null, reason: `schema_version_${ver}` };
    }
    db.session.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 500;");
    const corruptReason = cacheIntegrityReason(db.session, ddl);
    if (corruptReason !== null) {
      db.close();
      return { db: null, reason: corruptReason };
    }
    if (ver === 0) db.session.exec(`PRAGMA user_version = ${SYNC_SCHEMA_VER};`);
    return { db, reason: null };
  } catch (err) {
    try {
      db.close();
    } catch {
      void 0;
    }
    return openAttemptFailure(err instanceof Error ? err : null, dbPath);
  }
}

type OpenCacheResult = { readonly db: SqliteDatabase; readonly rebuiltFromCorruption: SyncRebuildOutcome | null };

function pruneQuarantines(dbPath: string): void {
  const dir = dirname(dbPath);
  const prefix = `${dbPath.slice(dir.length + 1)}.corrupt-`;
  let names: readonly string[];
  try {
    names = readDirNames(dir).filter((n) => n.startsWith(prefix) && !n.endsWith("-wal") && !n.endsWith("-shm"));
  } catch {
    return;
  }
  const sorted = names.map((n) => ({ name: n, mtime: stat(`${dir}/${n}`).mtimeMs })).sort((a, b) => b.mtime - a.mtime);
  for (const old of sorted.slice(3)) {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        unlinkFile(`${dir}/${old.name}${suffix}`);
      } catch (err) {
        if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err;
      }
    }
  }
}

function openCacheDb(dbPath: string, ddl: string, allowRebuild: boolean): OpenCacheResult {
  const first = attemptOpenCacheDb(dbPath, ddl);
  if (first.db !== null) return { db: first.db, rebuiltFromCorruption: null };
  if (!allowRebuild)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `sync cache rebuild refused (${first.reason})`, culprit: "engine" });
  return withSqliteRebuildLock(dbPath, () => {
    const retry = attemptOpenCacheDb(dbPath, ddl);
    if (retry.db !== null) return { db: retry.db, rebuiltFromCorruption: null };
    const quarantinePath = quarantineCorruptDbFiles(dbPath);
    pruneQuarantines(dbPath);
    const fresh = attemptOpenCacheDb(dbPath, ddl);
    if (fresh.db === null)
      throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `sync cache rebuild failed (${fresh.reason})`, culprit: "engine" });
    return { db: fresh.db, rebuiltFromCorruption: { quarantinePath, reason: retry.reason } };
  });
}

export function openRawSyncCacheDb(
  dbPath: string,
  ddl: string,
  allowRebuild = true,
): { readonly connection: SqliteSession; readonly rebuiltFromCorruption: SyncRebuildOutcome | null; readonly close: () => void } {
  ensureDir(dirname(dbPath), { mode: 0o700 });
  const { db, rebuiltFromCorruption } = openCacheDb(dbPath, ddl, allowRebuild);
  return { connection: db.session, rebuiltFromCorruption, close: () => db.close() };
}
