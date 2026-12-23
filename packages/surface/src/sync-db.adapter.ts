import { Database } from "bun:sqlite";
import { basename, dirname } from "node:path";
import { reqSqlNum, reqSqlStr } from "@capcli/engine";
import { DiagCode, type SqlScalar, createCapcliError, decodeUtf8Lossy, extractErrCode } from "@capcli/protocol";
import {
  constants,
  closeSync,
  ensureDirSync,
  existsSync,
  lstatSync,
  nowMs,
  openSync,
  readDirNamesSync,
  readFileSync,
  readSync,
  renamePathSync,
  statSync,
  unlinkSync,
  writeBytesFileSync,
} from "@capcli/runtime";
import type { RawSyncCacheConnection, SyncRebuildOutcome } from "./dyffr.types.js";
const SYNC_SCHEMA_VER = 1;
type SqlRecord = { readonly [columnName: string]: SqlScalar };
const isCorruptDbErr = (err: Error | null): boolean =>
  err !== null && /(?:SQLITE_CORRUPT|SQLITE_NOTADB|not a database|malformed)/i.test(err.message);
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
        if (nowMs() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) unlinkSync(lockPath);
      } catch (raceErr) {
        if (extractErrCode(raceErr instanceof Error ? raceErr : null) !== "ENOENT") throw raceErr;
      }
      sleepSyncMs(backoffMs);
      backoffMs = Math.min(backoffMs * 2, 200);
    }
  }
  throw createCapcliError({
    code: DiagCode.E_TXN_TIMEOUT,
    remedy: `timed out acquiring cache rebuild lock ${lockPath}`,
    culprit: "engine",
  });
};
function openOrCreateDb(dbPath: string): Database {
  try {
    return new Database(dbPath);
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err;
    ensureDirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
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
      return read === 16 && decodeUtf8Lossy(buf) === SQLITE_MAGIC;
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) === "ENOENT") return true;
    throw err;
  }
}
function cacheIntegrityReason(db: Database, ddl: string): string | null {
  const quick = db.query<SqlRecord, string[]>("PRAGMA quick_check").all();
  if (quick.length !== 1 || quick[0]?.["quick_check"] !== "ok")
    return `corrupt: quick_check ${quick.map((r) => String(r["quick_check"])).join("; ")}`;
  const tables = db
    .query<SqlRecord, string[]>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((r) => reqSqlStr(r["name"], "name"));
  const foreign = tables.filter((name) => name !== "baselines" && name !== "scope_meta" && name !== "sqlite_sequence");
  if (foreign.length > 0) return `foreign_schema: ${foreign.sort().join(",")}`;
  db.exec(ddl);
  for (const [table, cols] of [
    ["baselines", ["scope", "state_digest", "cas", "read_epoch", "bundle_sha", "entities_json"]],
    ["scope_meta", ["scope", "meta_json"]],
  ] as const) {
    const actual = db
      .query<SqlRecord, string[]>(`PRAGMA table_info(${table})`)
      .all()
      .map((r) => reqSqlStr(r["name"], "name"));
    if (actual.join(",") !== cols.join(",")) return `corrupt: ${table} columns ${actual.join(",")}`;
  }
  return null;
}
function openAttemptFailure(err: Error | null, dbPath: string): OpenAttempt {
  if (isCorruptDbErr(err)) return { db: null, reason: `corrupt: ${err?.message ?? "unknown"}` };
  const msg = err?.message ?? "unknown";
  if (/SQLITE_BUSY|SQLITE_LOCKED|database is locked/i.test(msg))
    throw createCapcliError({ code: DiagCode.E_TXN_TIMEOUT, remedy: `sync cache database locked at ${dbPath}; retry`, culprit: "engine" });
  if (/SQLITE_READONLY|readonly database/i.test(msg))
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: `sync cache database at ${dbPath} is read-only; fix permissions`,
      culprit: "engine",
    });
  throw err ?? createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `sync cache open failed at ${dbPath}`, culprit: "engine" });
}
function cachePrecheckReason(dbPath: string): string | null {
  if (!existsSync(dbPath) && existsSync(`${dbPath}-wal`) && statSync(`${dbPath}-wal`).size > 0)
    return "corrupt: orphan WAL without database";
  if (existsSync(dbPath) && statSync(dbPath).size === 0) return "empty_file";
  if (!hasSqliteMagic(dbPath)) return "corrupt: bad sqlite header";
  return null;
}
function attemptOpenCacheDb(dbPath: string, ddl: string): OpenAttempt {
  const precheck = cachePrecheckReason(dbPath);
  if (precheck !== null) return { db: null, reason: precheck };
  const db = openOrCreateDb(dbPath);
  try {
    const verRow = db.query<SqlRecord, string[]>("PRAGMA user_version").get();
    const ver = verRow !== null && verRow !== undefined ? reqSqlNum(verRow["user_version"], "user_version") : 0;
    if (ver !== 0 && ver !== SYNC_SCHEMA_VER) {
      db.close();
      return { db: null, reason: `schema_version_${ver}` };
    }
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 500;");
    const corruptReason = cacheIntegrityReason(db, ddl);
    if (corruptReason !== null) {
      db.close();
      return { db: null, reason: corruptReason };
    }
    if (ver === 0) db.exec(`PRAGMA user_version = ${SYNC_SCHEMA_VER};`);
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
type OpenCacheResult = { readonly db: Database; readonly rebuiltFromCorruption: SyncRebuildOutcome | null };
function openCacheDb(dbPath: string, ddl: string, allowRebuild: boolean): OpenCacheResult {
  const first = attemptOpenCacheDb(dbPath, ddl);
  if (first.db !== null) return { db: first.db, rebuiltFromCorruption: null };
  if (!allowRebuild)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `sync cache rebuild refused (${first.reason})`, culprit: "engine" });
  return withRebuildLock(dbPath, () => {
    const retry = attemptOpenCacheDb(dbPath, ddl);
    if (retry.db !== null) return { db: retry.db, rebuiltFromCorruption: null };
    const quarantinePath = quarantineDbFilesAdapter(dbPath);
    const fresh = attemptOpenCacheDb(dbPath, ddl);
    if (fresh.db === null)
      throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `sync cache rebuild failed (${fresh.reason})`, culprit: "engine" });
    return { db: fresh.db, rebuiltFromCorruption: { quarantinePath, reason: retry.reason } };
  });
}
export function openRawSyncCacheDbAdapter(dbPath: string, ddl: string, allowRebuild = true): RawSyncCacheConnection {
  ensureDirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const { db, rebuiltFromCorruption } = openCacheDb(dbPath, ddl, allowRebuild);
  return { connection: db, rebuiltFromCorruption, close: () => db.close() };
}

let quarantineSeq = 0;

const quarantineDbFilesAdapter = (dbPath: string): string => {
  quarantineSeq += 1;
  let quarantinePath = `${dbPath}.corrupt-${nowMs()}-${quarantineSeq}`;
  while (existsSync(quarantinePath)) quarantinePath = `${quarantinePath}-x`;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      renamePathSync(`${dbPath}${suffix}`, `${quarantinePath}${suffix}`);
    } catch (err) {
      if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err;
    }
  }
  pruneQuarantines(dbPath);
  return quarantinePath;
};
const pruneQuarantines = (dbPath: string): void => {
  const dir = dirname(dbPath);
  const prefix = `${basename(dbPath)}.corrupt-`;
  let names: string[];
  try {
    names = readDirNamesSync(dir).filter((n) => n.startsWith(prefix) && !n.endsWith("-wal") && !n.endsWith("-shm"));
  } catch {
    return;
  }
  const sorted = names.map((n) => ({ name: n, mtime: statSync(`${dir}/${n}`).mtimeMs })).sort((a, b) => b.mtime - a.mtime);
  for (const old of sorted.slice(3)) {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        unlinkSync(`${dir}/${old.name}${suffix}`);
      } catch (err) {
        if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err;
      }
    }
  }
};

const HMAC_KEY_CACHE_MAX = 8;
const hmacKeyCache = new Map<string, { readonly ino: bigint; readonly mtimeNs: bigint; readonly key: string }>();
function cacheHmacKey(hmacKeyPath: string, entry: { readonly ino: bigint; readonly mtimeNs: bigint; readonly key: string }): void {
  hmacKeyCache.delete(hmacKeyPath);
  hmacKeyCache.set(hmacKeyPath, entry);
  for (const oldest of hmacKeyCache.keys()) if (hmacKeyCache.size > HMAC_KEY_CACHE_MAX) hmacKeyCache.delete(oldest);
}
const readValidatedHmacKey = (hmacKeyPath: string): string => {
  const st = lstatSync(hmacKeyPath, { bigint: true });
  if (!st.isFile())
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `hmac key must be regular file: ${hmacKeyPath}`,
      culprit: "engine",
    });
  if ((st.mode & 0o077n) !== 0n)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `hmac key permissions too open: ${hmacKeyPath}`,
      culprit: "engine",
    });
  const cached = hmacKeyCache.get(hmacKeyPath);
  if (cached !== undefined && cached.ino === st.ino && cached.mtimeNs === st.mtimeNs) return cached.key;
  const key = readFileSync(hmacKeyPath, { encoding: "utf8" }).trim();
  if (key.length === 0)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `empty hmac key file: ${hmacKeyPath}`, culprit: "engine" });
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
  ensureDirSync(dirname(hmacKeyPath), { recursive: true, mode: 0o700 });
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const generated = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  try {
    writeBytesFileSync(hmacKeyPath, generated, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return readValidatedHmacKey(hmacKeyPath);
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) === "EEXIST") return readValidatedHmacKey(hmacKeyPath);
    throw err;
  }
}
