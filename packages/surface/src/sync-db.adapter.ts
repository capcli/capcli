import { Database } from "bun:sqlite";
import {
  constants,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { type SqlScalar, createCapcliError, extractErrCode } from "@capcli/protocol";
import type { CachedBaselineRecord, RawSyncDbHandle, SyncRebuildOutcome } from "./dyffr.types.js";
const SYNC_SCHEMA_VER = 1;
type SqlRecord = { readonly [columnName: string]: SqlScalar };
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
  for (const oldest of hmacKeyCache.keys()) if (hmacKeyCache.size > HMAC_KEY_CACHE_MAX) hmacKeyCache.delete(oldest);
}
const prefixUpper = (prefix: string): string => `${prefix}\u{10FFFF}`;
const isCorruptDbErr = (err: Error | null): boolean =>
  err !== null && /(?:SQLITE_CORRUPT|SQLITE_NOTADB|not a database|malformed)/i.test(err.message);
let quarantineSeq = 0;
const quarantineDbFiles = (dbPath: string): string => {
  quarantineSeq += 1;
  let quarantinePath = `${dbPath}.corrupt-${Date.now()}-${quarantineSeq}`;
  while (existsSync(quarantinePath)) quarantinePath = `${quarantinePath}-x`;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      renameSync(`${dbPath}${suffix}`, `${quarantinePath}${suffix}`);
    } catch (err) {
      if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err;
    }
  }
  return quarantinePath;
};
const sleepSyncMs = (ms: number): void => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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
  throw createCapcliError("E_TXN_TIMEOUT", `timed out acquiring cache rebuild lock ${lockPath}`, "engine");
};
function readBaselineCandidates(db: Database, scope: string, state: string): ReturnType<RawSyncDbHandle["findBaselineCandidates"]> {
  if (scope.length === 0 || state.length === 0) return [];
  return db
    .query<SqlRecord, string[]>(
      "SELECT scope, state_digest, cas, read_epoch, bundle_sha FROM baselines WHERE scope >= ? AND scope < ? AND state_digest >= ? AND state_digest < ?",
    )
    .all(scope, prefixUpper(scope), state, prefixUpper(state))
    .map((r) => ({
      scope: reqSqlStr(r, "scope"),
      stateDigest: reqSqlStr(r, "state_digest"),
      cas: reqSqlStr(r, "cas"),
      readEpoch: reqSqlNum(r, "read_epoch"),
      bundleSha: reqSqlStr(r, "bundle_sha"),
    }));
}
function readBaselineEntities(db: Database, scope: string, stateDigest: string): string | null {
  const row = db
    .query<SqlRecord, string[]>("SELECT entities_json FROM baselines WHERE scope = ? AND state_digest = ?")
    .get(scope, stateDigest);
  if (row === null || row === undefined) return null;
  return reqSqlStr(row, "entities_json");
}
function readScopeMetaCandidates(db: Database, scope: string): ReturnType<RawSyncDbHandle["findScopeMetaCandidates"]> {
  if (scope.length === 0) return [];
  return db
    .query<SqlRecord, string[]>("SELECT scope, meta_json FROM scope_meta WHERE scope >= ? AND scope < ?")
    .all(scope, prefixUpper(scope))
    .map((r) => ({ scope: reqSqlStr(r, "scope"), metaJson: reqSqlStr(r, "meta_json") }));
}
function writeStateAtomic(db: Database, scope: string, meta: string, record: CachedBaselineRecord, entities: string, maxPer: number): void {
  db.transaction(() => {
    db.run("INSERT OR REPLACE INTO scope_meta (scope, meta_json) VALUES (?, ?)", [scope, meta]);
    db.run("INSERT OR REPLACE INTO baselines (scope, state_digest, cas, read_epoch, bundle_sha, entities_json) VALUES (?, ?, ?, ?, ?, ?)", [
      record.scope,
      record.stateDigest,
      record.cas,
      record.readEpoch,
      record.bundleSha,
      entities,
    ]);
    db.run(
      "DELETE FROM baselines WHERE rowid IN (SELECT rowid FROM baselines WHERE scope = ? ORDER BY read_epoch DESC, rowid DESC LIMIT -1 OFFSET ?)",
      [record.scope, maxPer],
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
type OpenAttempt = { readonly db: Database; readonly reason: null } | { readonly db: null; readonly reason: string };
const SQLITE_MAGIC = "SQLite format 3\0";
function hasSqliteMagic(dbPath: string): boolean {
  try {
    const fd = openSync(dbPath, constants.O_RDONLY);
    try {
      const buf = new Uint8Array(16);
      const read = readSync(fd, buf, 0, 16, 0);
      if (read === 0) return true;
      return read === 16 && new TextDecoder().decode(buf) === SQLITE_MAGIC;
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) === "ENOENT") return true;
    throw err;
  }
}
function attemptOpenCacheDb(dbPath: string, ddl: string): OpenAttempt {
  if (!hasSqliteMagic(dbPath)) return { db: null, reason: "corrupt: bad sqlite header" };
  const db = openOrCreateDb(dbPath);
  try {
    const verRow = db.query<SqlRecord, string[]>("PRAGMA user_version").get();
    const ver = verRow !== null && verRow !== undefined ? reqSqlNum(verRow, "user_version") : 0;
    if (ver !== 0 && ver !== SYNC_SCHEMA_VER) {
      db.close();
      return { db: null, reason: `schema_version_${ver}` };
    }
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
    db.exec(ddl);
    if (ver === 0) db.exec(`PRAGMA user_version = ${SYNC_SCHEMA_VER};`);
    return { db, reason: null };
  } catch (err) {
    try {
      db.close();
    } catch {
      void 0;
    }
    if (isCorruptDbErr(err instanceof Error ? err : null)) {
      return { db: null, reason: `corrupt: ${err instanceof Error ? err.message : String(err)}` };
    }
    throw err;
  }
}
type OpenCacheResult = { readonly db: Database; readonly rebuiltFromCorruption: SyncRebuildOutcome | null };
function openCacheDb(dbPath: string, ddl: string, allowRebuild: boolean): OpenCacheResult {
  const first = attemptOpenCacheDb(dbPath, ddl);
  if (first.db !== null) return { db: first.db, rebuiltFromCorruption: null };
  if (!allowRebuild) throw createCapcliError("E_SCHEMA_DRIFT", `sync cache rebuild refused (${first.reason})`, "engine");
  return withRebuildLock(dbPath, () => {
    const retry = attemptOpenCacheDb(dbPath, ddl);
    if (retry.db !== null) return { db: retry.db, rebuiltFromCorruption: null };
    const quarantinePath = quarantineDbFiles(dbPath);
    const fresh = attemptOpenCacheDb(dbPath, ddl);
    if (fresh.db === null) throw createCapcliError("E_SCHEMA_DRIFT", `sync cache rebuild failed (${fresh.reason})`, "engine");
    return { db: fresh.db, rebuiltFromCorruption: { quarantinePath, reason: retry.reason } };
  });
}
export function openRawSyncCacheDbAdapter(dbPath: string, ddl: string, allowRebuild = true): RawSyncDbHandle {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const { db, rebuiltFromCorruption } = openCacheDb(dbPath, ddl, allowRebuild);
  return {
    rebuiltFromCorruption,
    findBaselineCandidates: (scope: string, state: string) => readBaselineCandidates(db, scope, state),
    readEntitiesJson: (scope: string, stateDigest: string) => readBaselineEntities(db, scope, stateDigest),
    findScopeMetaCandidates: (scope: string) => readScopeMetaCandidates(db, scope),
    putState: (scope, meta, record, entities, maxPer) => writeStateAtomic(db, scope, meta, record, entities, maxPer),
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
