import {
  DiagCode,
  type SqlScalar,
  canonicalizeJcs,
  createCapcliError,
  extractErrCode,
  isArrayOf,
  isJcsObject,
  parseJcs,
  reqSqlNum,
  reqSqlStr,
  stripUndefined,
} from "@capcli/protocol";
import {
  type SqliteDatabase,
  type SqliteSession,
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
  sha256Hex,
  sleepSyncMs,
  stat,
  unlinkFile,
  withSqliteRebuildLock,
  writeNewFile,
} from "@capcli/runtime";
import { type CryptoProvider, type ScopeMetadata, findUniquePrefixHit } from "@dyffr/contracts";
import { parseScopeMetadataCore } from "./sync.core.js";
import type {
  BaselineCandidateRow,
  CachedBaselineRecord,
  ScopeMetaCandidateRow,
  SurfaceSyncDbConfig,
  SyncDbHandle,
  SyncRebuildOutcome,
} from "./transport.types.js";

export function assertHmacKeyPermissions(hmacKeyPath: string, mode: number, platform: string = currentPlatform()): void {
  if (platform === "win32") return;
  if ((mode & 0o077) !== 0)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `hmac key permissions too open: ${hmacKeyPath}; run: chmod 600 ${hmacKeyPath}`,
      culprit: "engine",
    });
}

function readValidatedHmacKey(hmacKeyPath: string, platform: string): string {
  const st = lstat(hmacKeyPath);
  if (!st.isFile)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `hmac key must be regular file: ${hmacKeyPath}`,
      culprit: "engine",
    });
  assertHmacKeyPermissions(hmacKeyPath, st.mode, platform);
  const key = readTextFile(hmacKeyPath).trim();
  if (key.length === 0)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `empty hmac key file: ${hmacKeyPath}`, culprit: "engine" });
  return key;
}

function readConcurrentlyCreatedKey(hmacKeyPath: string, platform: string): string {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return readValidatedHmacKey(hmacKeyPath, platform);
    } catch (err) {
      const remedy = err instanceof Error ? err.message : "";
      if (platform !== "win32" || !remedy.startsWith(`empty hmac key file: ${hmacKeyPath}`) || attempt >= 50) throw err;
      sleepSyncMs(100);
    }
  }
}

export function loadOrCreateHmacKey(hmacKeyPath: string, platform: string = currentPlatform()): string {
  try {
    return readConcurrentlyCreatedKey(hmacKeyPath, platform);
  } catch (err) {
    if (extractErrCode(err) !== "ENOENT") throw err;
  }
  ensureDir(parentDir(hmacKeyPath), { mode: 0o700 });
  const generated = Array.from(randomBytes(32), (b) => b.toString(16).padStart(2, "0")).join("");
  try {
    writeNewFile(hmacKeyPath, generated, { mode: 0o600 });
    return readValidatedHmacKey(hmacKeyPath, platform);
  } catch (err) {
    if (extractErrCode(err) === "EEXIST") return readConcurrentlyCreatedKey(hmacKeyPath, platform);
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
    return openAttemptFailure(err instanceof Error ? err : null, dbPath);
  }
}

type OpenCacheResult = { readonly db: SqliteDatabase; readonly rebuiltFromCorruption: SyncRebuildOutcome | null };

function pruneQuarantines(dbPath: string): void {
  const dir = parentDir(dbPath);
  const prefix = `${dbPath.slice(dir.length + 1)}.corrupt-`;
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

async function openCacheDb(dbPath: string, ddl: string, allowRebuild: boolean): Promise<OpenCacheResult> {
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

export async function openRawSyncCacheDb(
  dbPath: string,
  ddl: string,
  allowRebuild = true,
): Promise<{ readonly connection: SqliteSession; readonly rebuiltFromCorruption: SyncRebuildOutcome | null; readonly close: () => void }> {
  ensureDir(parentDir(dbPath), { mode: 0o700 });
  const { db, rebuiltFromCorruption } = await openCacheDb(dbPath, ddl, allowRebuild);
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

export async function openSyncCacheDb(config: SurfaceSyncDbConfig, options?: { readonly allowRebuild?: boolean }): Promise<SyncDbHandle> {
  const allowRebuild = options?.allowRebuild ?? config.allowRebuild ?? true;
  let opened: Awaited<ReturnType<typeof openRawSyncCacheDb>> | undefined;
  let openError: Error | undefined;
  if (pathExists(config.dbPath) || pathExists(`${config.dbPath}-wal`)) {
    try {
      opened = await openRawSyncCacheDb(config.dbPath, SYNC_CACHE_DDL, allowRebuild);
    } catch (err) {
      openError = err instanceof Error ? err : new Error(String(err));
    }
  }
  let hmacKey: string | undefined;
  let rebuildReported = false;
  const raw = (): Awaited<ReturnType<typeof openRawSyncCacheDb>> => {
    if (opened !== undefined) return opened;
    if (openError !== undefined) throw openError;
    ensureDir(parentDir(config.dbPath), { mode: 0o700 });
    const attempt = attemptOpenCacheDb(config.dbPath, SYNC_CACHE_DDL);
    const db = attempt.db;
    if (db === null)
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `sync cache rebuild required (${attempt.reason}); reopen the sync cache to rebuild under the async rebuild lock`,
        culprit: "engine",
      });
    opened = { connection: db.session, rebuiltFromCorruption: null, close: () => db.close() };
    return opened;
  };
  return {
    consumeRebuildOutcome: (): SyncRebuildOutcome | null => {
      if (rebuildReported || opened === undefined) return null;
      rebuildReported = true;
      return opened.rebuiltFromCorruption;
    },
    hmacKey: (): string => {
      if (hmacKey === undefined) hmacKey = loadOrCreateHmacKey(config.hmacKeyPath);
      return hmacKey;
    },
    getBaseline: (scope: string, stateDigest: string): CachedBaselineRecord | null => {
      const rows = readBaselineCandidates(raw().connection, scope, stateDigest);
      const scopeHit = findUniquePrefixHit([...new Set(rows.map((r) => r.scope))], scope);
      if (scopeHit === "miss") return null;
      if (scopeHit === "ambiguous")
        throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `ambiguous baseline scope prefix ${scope}` });
      const scopedRows = rows.filter((r) => r.scope === scopeHit);
      const stateHit = findUniquePrefixHit(
        scopedRows.map((r) => r.state_digest),
        stateDigest,
      );
      if (stateHit === "miss") return null;
      if (stateHit === "ambiguous")
        throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `ambiguous baseline state prefix ${stateDigest}` });
      const row = scopedRows.find((r) => r.state_digest === stateHit);
      if (row === undefined) return null;
      const entitiesJson = readBaselineEntities(raw().connection, row.scope, row.state_digest);
      if (entitiesJson === null) return null;
      const parsed = parseJcs(entitiesJson);
      if (!isArrayOf(parsed) || !parsed.every(isJcsObject)) {
        throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "corrupt baseline entities_json", culprit: "engine" });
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
      if (hit === "ambiguous")
        throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `ambiguous scope prefix ${scopeOrPrefix}` });
      return parseScopeMetadataCore(rows.find((r) => r.scope === hit)?.meta_json ?? null);
    },
    putState: (meta: ScopeMetadata, record: CachedBaselineRecord): void =>
      writeStateAtomic({
        db: raw().connection,
        scope: meta.scope,
        meta: canonicalizeJcs(stripUndefined(meta)),
        record,
        entities: canonicalizeJcs(record.entities),
        maxPer: config.maxBaselinesPerScope,
      }),
    close: () => opened?.close(),
  };
}

export function buildSyncCryptoProvider(db: SyncDbHandle): CryptoProvider {
  const masterKey = readEnvVar("CAPCLI_MASTER_KEY");
  const key = masterKey !== undefined && masterKey.length > 0 ? sha256Hex(`capcli:sync_hmac:${masterKey}`) : db.hmacKey();
  return {
    hmac: (value: string, fieldPath?: string): string => hmacSha256Hex(key, fieldPath !== undefined ? `${fieldPath}\0${value}` : value),
  };
}
