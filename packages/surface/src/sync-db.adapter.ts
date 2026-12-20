import { Database } from "bun:sqlite";
import { constants, closeSync, lstatSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createCapcliError, extractErrCode } from "@capcli/protocol";
import type { CachedBaselineRecord, RawSyncDbHandle } from "./dyffr.types";

const SYNC_SCHEMA_VER = 1;

type SqlScalar = string | number | bigint | Uint8Array | null;
type SqlRecord = { readonly [columnName: string]: SqlScalar };

const asSqlRecord = (row: SqlRecord): SqlRecord => row;
const reqSqlStr = (rec: SqlRecord, key: string): string => {
  const v = rec[key];
  if (typeof v !== "string") throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sqlite text column ${key}`, "engine");
  return v;
};
const reqSqlNum = (rec: SqlRecord, key: string): number => {
  const v = rec[key];
  if (typeof v !== "number" || !Number.isFinite(v))
    throw createCapcliError("E_SCHEMA_DRIFT", `corrupt sqlite numeric column ${key}`, "engine");
  return v;
};
const HMAC_KEY_CACHE_MAX = 8;
const hmacKeyCache = new Map<string, { readonly ino: bigint; readonly mtimeNs: bigint; readonly key: string }>();

function cacheHmacKey(hmacKeyPath: string, entry: { readonly ino: bigint; readonly mtimeNs: bigint; readonly key: string }): void {
  hmacKeyCache.delete(hmacKeyPath);
  hmacKeyCache.set(hmacKeyPath, entry);
  for (const oldest of hmacKeyCache.keys()) {
    if (hmacKeyCache.size <= HMAC_KEY_CACHE_MAX) break;
    hmacKeyCache.delete(oldest);
  }
}
const prefixUpper = (prefix: string): string => `${prefix}\u{10FFFF}`;
const isCorruptDbErr = (err: Error | null): boolean =>
  err !== null && /(?:SQLITE_CORRUPT|SQLITE_NOTADB|not a database|malformed)/i.test(err.message);
const unlinkDbFiles = (dbPath: string): void => {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      unlinkSync(`${dbPath}${suffix}`);
    } catch (err) {
      if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err;
    }
  }
};
const LOCK_STALE_MS = 10_000;
const removeRebuildLock = (lockPath: string): void => {
  try {
    unlinkSync(lockPath);
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err;
  }
};
const withRebuildLock = <T>(dbPath: string, fn: () => T): T => {
  const lockPath = `${dbPath}.rebuild.lock`;
  for (let attempt = 0; attempt < 20; attempt += 1) {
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
    }
  }
  throw createCapcliError("E_TXN_TIMEOUT", `timed out acquiring cache rebuild lock ${lockPath}`, "engine");
};

function readBaselineCandidates(
  db: Database,
  scopeOrPrefix: string,
  stateOrPrefix: string,
): ReturnType<RawSyncDbHandle["findBaselineCandidates"]> {
  if (scopeOrPrefix.length === 0 || stateOrPrefix.length === 0) return [];
  return db
    .query<SqlRecord, string[]>(
      "SELECT scope, state_digest, cas, read_epoch, bundle_sha FROM baselines WHERE scope >= ? AND scope < ? AND state_digest >= ? AND state_digest < ?",
    )
    .all(scopeOrPrefix, prefixUpper(scopeOrPrefix), stateOrPrefix, prefixUpper(stateOrPrefix))
    .map((row) => {
      const r = asSqlRecord(row);
      return {
        scope: reqSqlStr(r, "scope"),
        stateDigest: reqSqlStr(r, "state_digest"),
        cas: reqSqlStr(r, "cas"),
        readEpoch: reqSqlNum(r, "read_epoch"),
        bundleSha: reqSqlStr(r, "bundle_sha"),
      };
    });
}

function readBaselineEntities(db: Database, scope: string, stateDigest: string): string | null {
  const row = db
    .query<SqlRecord, string[]>("SELECT entities_json FROM baselines WHERE scope = ? AND state_digest = ?")
    .get(scope, stateDigest);
  if (row === null || row === undefined) return null;
  return reqSqlStr(asSqlRecord(row), "entities_json");
}

function readScopeMetaCandidates(db: Database, scopeOrPrefix: string): ReturnType<RawSyncDbHandle["findScopeMetaCandidates"]> {
  if (scopeOrPrefix.length === 0) return [];
  return db
    .query<SqlRecord, string[]>("SELECT scope, meta_json FROM scope_meta WHERE scope >= ? AND scope < ?")
    .all(scopeOrPrefix, prefixUpper(scopeOrPrefix))
    .map((row) => {
      const r = asSqlRecord(row);
      return { scope: reqSqlStr(r, "scope"), metaJson: reqSqlStr(r, "meta_json") };
    });
}

function writeStateAtomic(
  db: Database,
  scope: string,
  metaJson: string,
  record: CachedBaselineRecord,
  entitiesJson: string,
  maxBaselinesPerScope: number,
): void {
  db.transaction(() => {
    db.run("INSERT OR REPLACE INTO scope_meta (scope, meta_json) VALUES (?, ?)", [scope, metaJson]);
    db.run("INSERT OR REPLACE INTO baselines (scope, state_digest, cas, read_epoch, bundle_sha, entities_json) VALUES (?, ?, ?, ?, ?, ?)", [
      record.scope,
      record.stateDigest,
      record.cas,
      record.readEpoch,
      record.bundleSha,
      entitiesJson,
    ]);
    db.run(
      "DELETE FROM baselines WHERE rowid IN (SELECT rowid FROM baselines WHERE scope = ? ORDER BY read_epoch DESC, rowid DESC LIMIT -1 OFFSET ?)",
      [record.scope, maxBaselinesPerScope],
    );
  })();
}

function openOrCreateDb(dbPath: string): Database {
  try {
    return new Database(dbPath);
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err;
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    return new Database(dbPath);
  }
}

function openCacheDb(dbPath: string, ddl: string, allowRebuild: boolean): Database {
  const db = openOrCreateDb(dbPath);
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
    const verRow = db.query<SqlRecord, string[]>("PRAGMA user_version").get();
    const ver = verRow !== null && verRow !== undefined ? reqSqlNum(asSqlRecord(verRow), "user_version") : 0;
    if (ver !== 0 && ver !== SYNC_SCHEMA_VER) {
      if (!allowRebuild) throw createCapcliError("E_SCHEMA_DRIFT", `sync cache schema version ${ver} != ${SYNC_SCHEMA_VER}`, "engine");
      db.close();
      return withRebuildLock(dbPath, () => {
        unlinkDbFiles(dbPath);
        return openCacheDb(dbPath, ddl, false);
      });
    }
    db.exec(ddl);
    if (ver === 0) db.exec(`PRAGMA user_version = ${SYNC_SCHEMA_VER};`);
    return db;
  } catch (err) {
    db.close();
    if (allowRebuild && isCorruptDbErr(err instanceof Error ? err : null)) {
      return withRebuildLock(dbPath, () => {
        unlinkDbFiles(dbPath);
        return openCacheDb(dbPath, ddl, false);
      });
    }
    throw err;
  }
}

export function openRawSyncCacheDbAdapter(dbPath: string, ddl: string): RawSyncDbHandle {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = openCacheDb(dbPath, ddl, true);
  return {
    findBaselineCandidates: (scopeOrPrefix: string, stateOrPrefix: string) => readBaselineCandidates(db, scopeOrPrefix, stateOrPrefix),
    readEntitiesJson: (scope: string, stateDigest: string) => readBaselineEntities(db, scope, stateDigest),
    findScopeMetaCandidates: (scopeOrPrefix: string) => readScopeMetaCandidates(db, scopeOrPrefix),
    putState: (scope, metaJson, record, entitiesJson, maxBaselinesPerScope) =>
      writeStateAtomic(db, scope, metaJson, record, entitiesJson, maxBaselinesPerScope),
    close: () => db.close(),
  };
}

const readValidatedHmacKey = (hmacKeyPath: string): string => {
  const st = lstatSync(hmacKeyPath, { bigint: true });
  if (!st.isFile()) throw createCapcliError("E_CONTRACT_VIOLATION", `hmac key must be regular file: ${hmacKeyPath}`, "engine");
  if ((st.mode & 0o077n) !== 0n) throw createCapcliError("E_CONTRACT_VIOLATION", `hmac key permissions too open: ${hmacKeyPath}`, "engine");
  const cached = hmacKeyCache.get(hmacKeyPath);
  if (cached !== undefined && cached.ino === st.ino && cached.mtimeNs === st.mtimeNs) return cached.key;
  const key = readFileSync(hmacKeyPath, { encoding: "utf8" }).trim();
  if (key.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `empty hmac key file: ${hmacKeyPath}`, "engine");
  cacheHmacKey(hmacKeyPath, { ino: st.ino, mtimeNs: st.mtimeNs, key });
  return key;
};

export function loadOrCreateHmacKeyAdapter(hmacKeyPath: string): string {
  try {
    return readValidatedHmacKey(hmacKeyPath);
  } catch (err) {
    hmacKeyCache.delete(hmacKeyPath);
    if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err;
  }
  mkdirSync(dirname(hmacKeyPath), { recursive: true, mode: 0o700 });
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const generated = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  try {
    writeFileSync(hmacKeyPath, generated, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return readValidatedHmacKey(hmacKeyPath);
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) === "EEXIST") return readValidatedHmacKey(hmacKeyPath);
    throw err;
  }
}
