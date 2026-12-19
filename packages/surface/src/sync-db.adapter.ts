import { Database } from "bun:sqlite";
import { lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { asSqlRecord, reqSqlNum, reqSqlStr } from "@capcli/engine";
import { createCapcliError } from "@capcli/protocol";
import type { CachedBaselineRecord, RawSyncDbHandle } from "./dyffr.types";

const SYNC_SCHEMA_VER = 1;
const hmacKeyCache = new Map<string, { readonly ino: bigint; readonly mtimeNs: bigint; readonly key: string }>();
const prefixUpper = (prefix: string): string => `${prefix}\u{10FFFF}`;
const isCorruptDbErr = (err: unknown): boolean =>
  /(?:SQLITE_CORRUPT|SQLITE_NOTADB|not a database|malformed)/i.test(err instanceof Error ? err.message : String(err));
const unlinkDbFiles = (dbPath: string): void => {
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      unlinkSync(`${dbPath}${suffix}`);
    } catch {
      /* absent */
    }
  }
};

function readBaselineCandidates(
  db: Database,
  scopeOrPrefix: string,
  stateOrPrefix: string,
): ReturnType<RawSyncDbHandle["findBaselineCandidates"]> {
  if (scopeOrPrefix.length === 0 || stateOrPrefix.length === 0) return [];
  return db
    .query(
      "SELECT scope, state_digest, cas, read_epoch, bundle_sha FROM baselines WHERE scope >= ? AND scope < ? AND state_digest >= ? AND state_digest < ?",
    )
    .all(scopeOrPrefix, prefixUpper(scopeOrPrefix), stateOrPrefix, prefixUpper(stateOrPrefix))
    .map((row) => {
      const r = asSqlRecord(row, "sync_db");
      return {
        scope: reqSqlStr(r, "scope", "sync_db"),
        stateDigest: reqSqlStr(r, "state_digest", "sync_db"),
        cas: reqSqlStr(r, "cas", "sync_db"),
        readEpoch: reqSqlNum(r, "read_epoch", "sync_db"),
        bundleSha: reqSqlStr(r, "bundle_sha", "sync_db"),
      };
    });
}

function readBaselineEntities(db: Database, scope: string, stateDigest: string): string | null {
  const row = db.query("SELECT entities_json FROM baselines WHERE scope = ? AND state_digest = ?").get(scope, stateDigest);
  if (row === null || row === undefined) return null;
  return reqSqlStr(asSqlRecord(row, "sync_db"), "entities_json", "sync_db");
}

function readScopeMetaCandidates(db: Database, scopeOrPrefix: string): ReturnType<RawSyncDbHandle["findScopeMetaCandidates"]> {
  if (scopeOrPrefix.length === 0) return [];
  return db
    .query("SELECT scope, meta_json FROM scope_meta WHERE scope >= ? AND scope < ?")
    .all(scopeOrPrefix, prefixUpper(scopeOrPrefix))
    .map((row) => {
      const r = asSqlRecord(row, "sync_db");
      return { scope: reqSqlStr(r, "scope", "sync_db"), metaJson: reqSqlStr(r, "meta_json", "sync_db") };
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

function openCacheDb(dbPath: string, ddl: string, allowRebuild: boolean): Database {
  const prevUmask = process.umask(0o177);
  let db: Database;
  try {
    db = new Database(dbPath);
  } finally {
    process.umask(prevUmask);
  }
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;");
    const verRow = db.query("PRAGMA user_version").get();
    const ver = verRow !== null && verRow !== undefined ? reqSqlNum(asSqlRecord(verRow, "sync_db"), "user_version", "sync_db") : 0;
    if (ver !== 0 && ver !== SYNC_SCHEMA_VER) {
      if (!allowRebuild) throw createCapcliError("E_SCHEMA_DRIFT", `sync cache schema version ${ver} != ${SYNC_SCHEMA_VER}`, "engine");
      db.close();
      unlinkDbFiles(dbPath);
      return openCacheDb(dbPath, ddl, false);
    }
    db.exec(ddl);
    if (ver === 0) db.exec(`PRAGMA user_version = ${SYNC_SCHEMA_VER};`);
    return db;
  } catch (err) {
    db.close();
    if (allowRebuild && isCorruptDbErr(err)) {
      unlinkDbFiles(dbPath);
      return openCacheDb(dbPath, ddl, false);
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
  hmacKeyCache.set(hmacKeyPath, { ino: st.ino, mtimeNs: st.mtimeNs, key });
  return key;
};

export function loadOrCreateHmacKeyAdapter(hmacKeyPath: string): string {
  try {
    return readValidatedHmacKey(hmacKeyPath);
  } catch (err) {
    if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) throw err;
  }
  mkdirSync(dirname(hmacKeyPath), { recursive: true, mode: 0o700 });
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const generated = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  try {
    writeFileSync(hmacKeyPath, generated, { encoding: "utf8", mode: 0o600, flag: "wx" });
    return readValidatedHmacKey(hmacKeyPath);
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "EEXIST") return readValidatedHmacKey(hmacKeyPath);
    throw err;
  }
}
