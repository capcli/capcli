import {
  DiagCode,
  canonicalizeJcs,
  extractErrCode,
  isArrayOf,
  isJcsObject,
  isTxnTimeoutError,
  parseJcs,
  stripUndefined,
} from "@capcli/protocol";
import {
  type FileLockHandle,
  type SqlScalar,
  type SqliteDatabase,
  type SqliteSession,
  acquireExclusiveFileLock,
  currentPlatform,
  ensureDir,
  hasSqliteMagic,
  hmacSha256Hex,
  lstat,
  mapSqliteError,
  openSqliteDatabase,
  parentDir,
  pathExists,
  quarantineCorruptDbFiles,
  randomBytes,
  readDirNames,
  readEnvVar,
  readTextFile,
  reqSqlNum,
  reqSqlStr,
  sha256Hex,
  sleepMs,
  stat,
  unlinkFile,
  writeNewFile,
} from "@capcli/runtime";
import { type CryptoProvider, type ScopeMetadata, findUniquePrefixHit } from "@dyffr/contracts";
import { fail } from "./policy.core.js";
import type {
  BaselineCandidateRow,
  CachedBaselineRecord,
  ScopeMetaCandidateRow,
  SurfaceSyncDbConfig,
  SyncDbHandle,
  SyncRebuildOutcome,
} from "./surface.types.js";
import { parseScopeMetadataCore } from "./sync.core.js";

export function assertHmacKeyPermissions(hmacKeyPath: string, mode: number, platform: string = currentPlatform()): void {
  if (platform === "win32") return;
  if ((mode & 0o077) !== 0)
    fail(DiagCode.E_CONTRACT_VIOLATION, `hmac key permissions too open: ${hmacKeyPath}; run: chmod 600 ${hmacKeyPath}`, {
      culprit: "engine",
    });
}

function readValidatedHmacKey(hmacKeyPath: string, platform: string): string {
  const st = lstat(hmacKeyPath);
  if (!st.isFile) fail(DiagCode.E_CONTRACT_VIOLATION, `hmac key must be regular file: ${hmacKeyPath}`, { culprit: "engine" });
  assertHmacKeyPermissions(hmacKeyPath, st.mode, platform);
  const key = readTextFile(hmacKeyPath).trim();
  if (key.length === 0) fail(DiagCode.E_CONTRACT_VIOLATION, `empty hmac key file: ${hmacKeyPath}`, { culprit: "engine" });
  return key;
}

async function readConcurrentlyCreatedKey(hmacKeyPath: string, platform: string): Promise<string> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return readValidatedHmacKey(hmacKeyPath, platform);
    } catch (err) {
      const remedy = err instanceof Error ? err.message : "";
      if (platform !== "win32" || !remedy.startsWith(`empty hmac key file: ${hmacKeyPath}`) || attempt >= 50) throw err;
      await sleepMs(100);
    }
  }
}

export async function loadOrCreateHmacKey(hmacKeyPath: string, platform: string = currentPlatform()): Promise<string> {
  try {
    return await readConcurrentlyCreatedKey(hmacKeyPath, platform);
  } catch (err) {
    if (extractErrCode(err) !== "ENOENT") throw err;
  }
  ensureDir(parentDir(hmacKeyPath), { mode: 0o700 });
  const generated = Array.from(randomBytes(32), (b) => b.toString(16).padStart(2, "0")).join("");
  try {
    writeNewFile(hmacKeyPath, generated, { mode: 0o600 });
    return readValidatedHmacKey(hmacKeyPath, platform);
  } catch (err) {
    if (extractErrCode(err) === "EEXIST") return await readConcurrentlyCreatedKey(hmacKeyPath, platform);
    throw err;
  }
}

const SYNC_SCHEMA_VER = 1;

type OpenAttempt = { readonly db: SqliteDatabase; readonly reason: null } | { readonly db: null; readonly reason: string };

function cacheIntegrityReason(session: SqliteSession, ddl: string): string | null {
  const quick = session.all<Record<string, SqlScalar>>("PRAGMA quick_check");
  if (quick.length !== 1 || quick[0]?.["quick_check"] !== "ok")
    return `corrupt: quick_check ${quick.map((r) => String(r["quick_check"])).join("; ")}`;
  const tables = session
    .all<Record<string, SqlScalar>>("SELECT name FROM sqlite_master WHERE type = 'table'")
    .map((r) => reqSqlStr(r["name"], "name"));
  const foreign = tables.filter((name) => name !== "baselines" && name !== "scope_meta" && name !== "sqlite_sequence");
  if (foreign.length > 0) return `foreign_schema: ${foreign.sort().join(",")}`;
  session.exec(ddl);
  for (const [table, cols] of [
    ["baselines", ["scope", "state_digest", "cas", "read_epoch", "bundle_sha", "entities_json"]],
    ["scope_meta", ["scope", "meta_json"]],
  ] as const) {
    const actual = session.all<Record<string, SqlScalar>>(`PRAGMA table_info(${table})`).map((r) => reqSqlStr(r["name"], "name"));
    if (actual.join(",") !== cols.join(",")) return `corrupt: ${table} columns ${actual.join(",")}`;
  }
  return null;
}

function openAttemptFailure(err: Error | null, db_path: string): OpenAttempt {
  const mapped = mapSqliteError(err, db_path, "sync cache database");
  if (mapped !== err && mapped.message.startsWith("corrupt ")) return { db: null, reason: `corrupt: ${err?.message ?? "unknown"}` };
  throw mapped;
}

function cachePrecheckReason(db_path: string): string | null {
  if (!pathExists(db_path) && pathExists(`${db_path}-wal`) && stat(`${db_path}-wal`).size > 0)
    return "corrupt: orphan WAL without database";
  if (pathExists(db_path) && stat(db_path).size === 0) return "empty_file";
  if (!hasSqliteMagic(db_path)) return "corrupt: bad sqlite header";
  return null;
}

function attemptOpenCacheDb(db_path: string, ddl: string): OpenAttempt {
  const precheck = cachePrecheckReason(db_path);
  if (precheck !== null) return { db: null, reason: precheck };
  const db = openSqliteDatabase(db_path, { create: true });
  try {
    const verRow = db.session.get<Record<string, SqlScalar>>("PRAGMA user_version");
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
    return openAttemptFailure(err instanceof Error ? err : null, db_path);
  }
}

type OpenCacheResult = { readonly db: SqliteDatabase; readonly rebuiltFromCorruption: SyncRebuildOutcome | null };

function pruneQuarantines(db_path: string): void {
  const dir = parentDir(db_path);
  const prefix = `${db_path.slice(dir.length + 1)}.corrupt-`;
  let names: readonly string[];
  try {
    names = readDirNames(dir).filter((n: string) => n.startsWith(prefix) && !n.endsWith("-wal") && !n.endsWith("-shm"));
  } catch {
    return;
  }
  const sorted = names.map((n) => ({ name: n, mtime: stat(`${dir}/${n}`).mtimeMs })).sort((a, b) => b.mtime - a.mtime);
  for (const old of sorted.slice(3)) {
    for (const suffix of ["", "-wal", "-shm"]) {
      try {
        unlinkFile(`${dir}/${old.name}${suffix}`);
      } catch (err) {
        if (extractErrCode(err) !== "ENOENT") throw err;
      }
    }
  }
}

async function withSqliteRebuildLock<T>(db_path: string, fn: () => T): Promise<T> {
  const lockPath = `${db_path}.rebuild.lock`;
  let backoffMs = 10;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    let lock: FileLockHandle;
    try {
      lock = acquireExclusiveFileLock(lockPath);
    } catch (err) {
      if (!isTxnTimeoutError(err)) throw err;
      await sleepMs(backoffMs);
      backoffMs = Math.min(200, backoffMs * 2);
      continue;
    }
    try {
      return fn();
    } finally {
      lock.release();
    }
  }
  fail(DiagCode.E_TXN_TIMEOUT, `sync cache rebuild lock ${lockPath} stayed contended; retry shortly`, {
    culprit: "engine",
    retryable: true,
  });
}

async function openCacheDb(db_path: string, ddl: string, allowRebuild: boolean): Promise<OpenCacheResult> {
  const first = attemptOpenCacheDb(db_path, ddl);
  if (first.db !== null) return { db: first.db, rebuiltFromCorruption: null };
  if (!allowRebuild) fail(DiagCode.E_SCHEMA_DRIFT, `sync cache rebuild refused (${first.reason})`, { culprit: "engine" });
  return withSqliteRebuildLock(db_path, () => {
    const retry = attemptOpenCacheDb(db_path, ddl);
    if (retry.db !== null) return { db: retry.db, rebuiltFromCorruption: null };
    const quarantinePath = quarantineCorruptDbFiles(db_path);
    pruneQuarantines(db_path);
    const fresh = attemptOpenCacheDb(db_path, ddl);
    if (fresh.db === null) fail(DiagCode.E_SCHEMA_DRIFT, `sync cache rebuild failed (${fresh.reason})`, { culprit: "engine" });
    return { db: fresh.db, rebuiltFromCorruption: { quarantinePath, reason: retry.reason } };
  });
}

interface RawSyncCacheDb {
  readonly connection: SqliteSession;
  readonly rebuiltFromCorruption: SyncRebuildOutcome | null;
  readonly close: () => void;
}

async function openRawSyncCacheDb(db_path: string, ddl: string, allowRebuild = true): Promise<RawSyncCacheDb> {
  ensureDir(parentDir(db_path), { mode: 0o700 });
  const { db, rebuiltFromCorruption } = await openCacheDb(db_path, ddl, allowRebuild);
  return { connection: db.session, rebuiltFromCorruption, close: () => db.close() };
}

const prefixUpper = (prefix: string): string => `${prefix}\u{10FFFF}`;

function readBaselineCandidates(db: SqliteSession, scope: string, state: string): readonly BaselineCandidateRow[] {
  if (scope.length === 0 || state.length === 0) return [];
  return db
    .all<Record<string, SqlScalar>>(
      "SELECT scope, state_digest, cas, read_epoch, bundle_sha FROM baselines WHERE scope >= ? AND scope < ? AND state_digest >= ? AND state_digest < ?",
      [scope, prefixUpper(scope), state, prefixUpper(state)],
    )
    .map((r) => ({
      scope: reqSqlStr(r["scope"], "scope"),
      state_digest: reqSqlStr(r["state_digest"], "state_digest"),
      cas: reqSqlStr(r["cas"], "cas"),
      read_epoch: reqSqlNum(r["read_epoch"], "read_epoch"),
      bundle_sha: reqSqlStr(r["bundle_sha"], "bundle_sha"),
    }));
}

function readBaselineEntities(db: SqliteSession, scope: string, stateDigest: string): string | null {
  const row = db.get<Record<string, SqlScalar>>("SELECT entities_json FROM baselines WHERE scope = ? AND state_digest = ?", [
    scope,
    stateDigest,
  ]);
  if (row === null) return null;
  return reqSqlStr(row["entities_json"], "entities_json");
}

function readScopeMetaCandidates(db: SqliteSession, scope: string): readonly ScopeMetaCandidateRow[] {
  if (scope.length === 0) return [];
  return db
    .all<Record<string, SqlScalar>>("SELECT scope, meta_json FROM scope_meta WHERE scope >= ? AND scope < ?", [scope, prefixUpper(scope)])
    .map((r) => ({ scope: reqSqlStr(r["scope"], "scope"), meta_json: reqSqlStr(r["meta_json"], "meta_json") }));
}

function writeStateAtomic(input: {
  readonly db: SqliteSession;
  readonly scope: string;
  readonly meta: string;
  readonly record: CachedBaselineRecord;
  readonly entities: string;
  readonly maxPer: number;
}): void {
  const { db, scope, meta, record, entities, maxPer } = input;
  db.transaction(() => {
    db.run("INSERT OR REPLACE INTO scope_meta (scope, meta_json) VALUES (?, ?)", [scope, meta]);
    db.run("INSERT OR REPLACE INTO baselines (scope, state_digest, cas, read_epoch, bundle_sha, entities_json) VALUES (?, ?, ?, ?, ?, ?)", [
      record.scope,
      record.state_digest,
      record.cas,
      record.read_epoch,
      record.bundle_sha,
      entities,
    ]);
    db.run(
      "DELETE FROM baselines WHERE rowid IN (SELECT rowid FROM baselines WHERE scope = ? ORDER BY read_epoch DESC, rowid DESC LIMIT -1 OFFSET ?)",
      [record.scope, maxPer],
    );
  });
}

const SYNC_CACHE_DDL = [
  "CREATE TABLE IF NOT EXISTS baselines (scope TEXT NOT NULL, state_digest TEXT NOT NULL, cas TEXT NOT NULL, read_epoch INTEGER NOT NULL, bundle_sha TEXT NOT NULL, entities_json TEXT NOT NULL, PRIMARY KEY (scope, state_digest))",
  "CREATE TABLE IF NOT EXISTS scope_meta (scope TEXT PRIMARY KEY, meta_json TEXT NOT NULL)",
].join("; ");

export async function openSyncCacheDb(config: SurfaceSyncDbConfig, options?: { readonly allow_rebuild?: boolean }): Promise<SyncDbHandle> {
  const allowRebuild = options?.allow_rebuild ?? config.allow_rebuild ?? true;
  let opened: RawSyncCacheDb | undefined;
  let openError: Error | undefined;
  if (pathExists(config.db_path) || pathExists(`${config.db_path}-wal`)) {
    try {
      opened = await openRawSyncCacheDb(config.db_path, SYNC_CACHE_DDL, allowRebuild);
    } catch (err) {
      openError = err instanceof Error ? err : new Error(String(err));
    }
  }
  let hmacKey: string | undefined;
  let rebuildReported = false;
  const raw = (): RawSyncCacheDb => {
    if (opened !== undefined) return opened;
    if (openError !== undefined) throw openError;
    ensureDir(parentDir(config.db_path), { mode: 0o700 });
    const attempt = attemptOpenCacheDb(config.db_path, SYNC_CACHE_DDL);
    const db = attempt.db;
    if (db === null)
      fail(
        DiagCode.E_SCHEMA_DRIFT,
        `sync cache rebuild required (${attempt.reason}); reopen the sync cache to rebuild under the async rebuild lock`,
        { culprit: "engine" },
      );
    opened = { connection: db.session, rebuiltFromCorruption: null, close: () => db.close() };
    return opened;
  };
  return {
    consumeRebuildOutcome: (): SyncRebuildOutcome | null => {
      if (rebuildReported || opened === undefined) return null;
      rebuildReported = true;
      return opened.rebuiltFromCorruption;
    },
    hmacKey: async (): Promise<string> => {
      if (hmacKey === undefined) hmacKey = await loadOrCreateHmacKey(config.hmac_key_path);
      return hmacKey;
    },
    getBaseline: (scope: string, stateDigest: string): CachedBaselineRecord | null => {
      const rows = readBaselineCandidates(raw().connection, scope, stateDigest);
      const scopeHit = findUniquePrefixHit([...new Set(rows.map((r) => r.scope))], scope);
      if (scopeHit === "miss") return null;
      if (scopeHit === "ambiguous") fail(DiagCode.E_CONTRACT_VIOLATION, `ambiguous baseline scope prefix ${scope}`);
      const scopedRows = rows.filter((r) => r.scope === scopeHit);
      const stateHit = findUniquePrefixHit(
        scopedRows.map((r) => r.state_digest),
        stateDigest,
      );
      if (stateHit === "miss") return null;
      if (stateHit === "ambiguous") fail(DiagCode.E_CONTRACT_VIOLATION, `ambiguous baseline state prefix ${stateDigest}`);
      const row = scopedRows.find((r) => r.state_digest === stateHit);
      if (row === undefined) return null;
      const entitiesJson = readBaselineEntities(raw().connection, row.scope, row.state_digest);
      if (entitiesJson === null) return null;
      const parsed = parseJcs(entitiesJson);
      if (!isArrayOf(parsed) || !parsed.every(isJcsObject)) {
        fail(DiagCode.E_SCHEMA_DRIFT, "corrupt baseline entities_json", { culprit: "engine" });
      }
      return { ...row, entities: parsed };
    },
    getScopeMeta: (scopeOrPrefix: string): ScopeMetadata | null => {
      const rows = readScopeMetaCandidates(raw().connection, scopeOrPrefix);
      const hit = findUniquePrefixHit(
        rows.map((r) => r.scope),
        scopeOrPrefix,
      );
      if (hit === "miss") return null;
      if (hit === "ambiguous") fail(DiagCode.E_CONTRACT_VIOLATION, `ambiguous scope prefix ${scopeOrPrefix}`);
      return parseScopeMetadataCore(rows.find((r) => r.scope === hit)?.meta_json ?? null);
    },
    putState: (meta: ScopeMetadata, record: CachedBaselineRecord): void =>
      writeStateAtomic({
        db: raw().connection,
        scope: meta.scope,
        meta: canonicalizeJcs(stripUndefined(meta)),
        record,
        entities: canonicalizeJcs(record.entities),
        maxPer: config.max_baselines_per_scope,
      }),
    close: () => opened?.close(),
  };
}

export async function buildSyncCryptoProvider(db: SyncDbHandle): Promise<CryptoProvider> {
  const masterKey = readEnvVar("CAPCLI_MASTER_KEY");
  const key = masterKey !== undefined && masterKey.length > 0 ? sha256Hex(`capcli:sync_hmac:${masterKey}`) : await db.hmacKey();
  return {
    hmac: (value: string, fieldPath?: string): string => hmacSha256Hex(key, fieldPath !== undefined ? `${fieldPath}\0${value}` : value),
  };
}
