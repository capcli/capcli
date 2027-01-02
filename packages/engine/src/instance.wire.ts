import {
  type BundleRow,
  DiagCode,
  type HashFn,
  type InstanceConfig,
  type RegistryJson,
  type RuntimeEnv,
  type RuntimeMetaRow,
  assertSha256Hex,
  canonicalizeJcs,
  errorMessageOfCore,
  failCore,
  isDomainErrorLike,
} from "@capcli/protocol";
import {
  type FileLockHandle,
  type SqlScalar,
  type SqlitePair,
  acquireExclusiveFileLock,
  assertSqliteFileShape,
  assertSqliteQuickCheck,
  chmodPath,
  copyFile,
  ensureDir,
  fileExists,
  joinPath,
  openSqliteDatabase,
  openSqlitePair,
  parentDir,
  resolveCanonicalPath,
  resolvePath,
  sha256Hex,
  stat,
  unlinkFile,
  vacuumSqliteInto,
  writeAtomicBytes,
  writeStderrJsonLog,
} from "@capcli/runtime";
import { unpackBundleZst } from "./bundle.wire.js";
import type { BootPragmaSnapshot, EngineStore, OpenEngineStoreOptions } from "./engine.types.js";
import { assertRuntimeEnvConfig, assertWorkspaceSystemManifest, readInstanceFileConfig } from "./instance-config.wire.js";
import type { SchemaStateCore } from "./store-rows.types.js";
import {
  ENGINE_SCHEMA_VERSION,
  assertBootPragmaCore,
  assertEnvMatchCore,
  assertSafeDbPathCore,
  assertSchemaFingerprintCore,
  assertTopologySupportedCore,
  buildCellIndexDdlCore,
  buildCoreSchemaDdlCore,
  buildJournalIndexDdlCore,
  deriveStateDirFromDbPathCore,
  isLiveDbPathCore,
  liveDbLockPathCore,
  schemaBootKindCore,
} from "./store-schema.core.js";
import {
  assertMirrorNotFenced,
  bumpMutationSeq,
  cachedRegistry,
  countRows,
  createSealedEngineStore,
  inBootTxn,
  inImmediateTxn,
  readAppliedBundle,
  readInstanceConfig,
  readRuntimeMeta,
  withStoreDb,
  writeStoreConfig,
} from "./store.wire.js";

export function vacuumDbFileInto(dbPath: string, destPath: string): void {
  ensureDir(parentDir(destPath), { mode: 0o700 });
  const db = openSqliteDatabase(dbPath, { pragmas: { busyTimeoutMs: 500 } });
  try {
    vacuumSqliteInto(db.session, parentDir(destPath), destPath);
  } finally {
    db.close();
  }
}

export const readActiveRegistry = (store: EngineStore): RegistryJson | null => {
  const { bundle } = readActiveBundle(store);
  return cachedRegistry(store, bundle?.registry_json ?? null, bundle?.bundle_sha256);
};

export const initRuntimeMeta = (store: EngineStore, instanceId: string, instanceConfigJson: string): void =>
  seedRuntimeMeta(store, instanceId, instanceConfigJson, 0);

export function readActiveBundle(store: EngineStore): { readonly meta: RuntimeMetaRow; readonly bundle: BundleRow | null } {
  const meta = readRuntimeMeta(store);
  return { meta, bundle: meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null };
}

const withFileConfig = (
  store: EngineStore,
  stateDir: string,
  apply: (stored: InstanceConfig, fileConfig: InstanceConfig) => InstanceConfig,
): InstanceConfig => {
  const stored = readInstanceConfig(store);
  const fileConfig = readInstanceFileConfig(stateDir);
  return fileConfig === null ? stored : apply(stored, fileConfig);
};

export function assertInstanceConfigNoDrift(store: EngineStore, stateDir: string): InstanceConfig {
  return withFileConfig(store, stateDir, (stored, fileConfig) => {
    if (canonicalizeJcs(fileConfig) !== canonicalizeJcs(stored)) {
      failCore(
        DiagCode.E_ENV_MISMATCH,
        `instance.json drifted from pinned instance_config_json (env ${fileConfig.env} vs ${stored.env}); instance_config_json is authoritative at boot, run capcli init --refresh-surface to reload instance.json into instance_config_json`,
        "caller",
      );
    }
    return stored;
  });
}

export function syncInstanceConfigFromFile(store: EngineStore, stateDir: string): InstanceConfig {
  return withFileConfig(store, stateDir, (stored, fileConfig) => {
    if (fileConfig.env !== stored.env) {
      failCore(
        DiagCode.E_ENV_MISMATCH,
        `instance.json env ${fileConfig.env} does not match pinned instance env ${stored.env}; env is pinned at init`,
        "caller",
      );
    }
    assertTopologySupportedCore(fileConfig.topology_mode);
    const updated = canonicalizeJcs(fileConfig);
    if (updated === canonicalizeJcs(stored)) return stored;
    inImmediateTxn(store, (db) => {
      db.run("UPDATE runtime_meta SET instance_config_json = ? WHERE id = 1", [updated]);
      bumpMutationSeq(db, "meta");
    });
    writeStoreConfig(store, fileConfig);
    writeStderrJsonLog("instance_config_synced_from_file", { env: fileConfig.env, sim_mode: fileConfig.sim.mode });
    if (fileConfig.vault.backend !== stored.vault.backend)
      writeStderrJsonLog("vault_backend_synced_from_instance_file", { backend: fileConfig.vault.backend });
    return readInstanceConfig(store);
  });
}

export const assertEnvMatch = (store: EngineStore, requested_env?: RuntimeEnv): RuntimeEnv =>
  assertEnvMatchCore(readInstanceConfig(store).env, requested_env);

export function recordVerifiedBundleSha(store: EngineStore, bundleSha: string): void {
  const sha = assertSha256Hex(bundleSha, "engine");
  inImmediateTxn(store, (db) => {
    const res = db.run("UPDATE runtime_meta SET verified_bundle_sha = ? WHERE id = 1", [sha]);
    if (res.changes === 0) failCore(DiagCode.E_SCHEMA_DRIFT, "runtime_meta uninitialized", "engine");
  });
}
export function seedRuntimeMeta(store: EngineStore, instanceId: string, instanceConfigJson: string, nowMs: number): void {
  inBootTxn(store, (db) => {
    const existing = db.get<{ instance_id: string; instance_config_json: string }>(
      "SELECT instance_id, instance_config_json FROM runtime_meta WHERE id = 1",
    );
    if (existing !== null) {
      if (existing.instance_id !== instanceId || existing.instance_config_json !== instanceConfigJson)
        failCore(
          DiagCode.E_CAS_DRIFT,
          `runtime_meta already seeded for instance ${existing.instance_id}; refusing to re-seed as ${instanceId} with different config`,
          "caller",
        );
      return;
    }
    db.run(
      "INSERT INTO runtime_meta (id, instance_id, write_seq, active_bundle_sha, instance_config_json, mirror_epoch, mirror_gen, heartbeat_ts) VALUES (1, ?, 0, NULL, ?, 0, 0, ?)",
      [instanceId, instanceConfigJson, nowMs],
    );
  });
}

export function setCutoverLocked(store: EngineStore, locked: boolean, nowMs: number): void {
  inImmediateTxn(store, (db) => {
    db.run("UPDATE runtime_meta SET cutover_locked = ?, heartbeat_ts = ? WHERE id = 1", [locked ? 1 : 0, nowMs]);
    bumpMutationSeq(db, "meta");
  });
}
export function assertRuntimeMetaSeeded(store: EngineStore): void {
  const n = withStoreDb(store, "ro", (db) => countRows(db, "SELECT COUNT(*) AS cnt FROM runtime_meta WHERE id = 1"));
  if (n === 0) failCore(DiagCode.E_SCHEMA_DRIFT, "runtime_meta uninitialized; run capcli init", "engine");
}

export function reconcileCellIndexes(
  store: EngineStore,
  cellId: string,
  indexes: readonly (string | readonly string[])[],
  sha256: HashFn,
  maxIndexes?: number,
): readonly string[] {
  const statements = buildCellIndexDdlCore(cellId, indexes, sha256, maxIndexes);
  execSqliteDdl(store, statements);
  return statements;
}

export function readBootPragmas(store: EngineStore): BootPragmaSnapshot {
  return withStoreDb(store, "rw", (db) => {
    const jm = db.get<{ journal_mode: SqlScalar }>("PRAGMA journal_mode")?.journal_mode ?? null;
    const sync = db.get<{ synchronous: SqlScalar }>("PRAGMA synchronous")?.synchronous ?? null;
    const ver = db.get<{ user_version: SqlScalar }>("PRAGMA user_version")?.user_version ?? null;
    if (typeof jm !== "string" || typeof sync !== "number" || typeof ver !== "number") {
      failCore(DiagCode.E_SCHEMA_DRIFT, "corrupt sqlite boot pragmas", "engine");
    }
    return { journal_mode: jm, synchronous: sync, user_version: ver };
  });
}

export function readSchemaState(store: EngineStore): SchemaStateCore {
  return withStoreDb(store, "rw", (db) => {
    try {
      const ver = db.get<{ user_version: SqlScalar }>("PRAGMA user_version")?.user_version;
      if (typeof ver !== "number") failCore(DiagCode.E_SCHEMA_DRIFT, "corrupt sqlite user_version", "engine");
      const tables = db.all<{ sql: string | null }>(
        "SELECT sql FROM sqlite_master WHERE type IN ('table','index') AND name != 'sqlite_sequence' AND name NOT LIKE 'idx\\_cell\\_%' ESCAPE '\\'",
      );
      const table_count = db.get<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name != 'sqlite_sequence'",
      );
      return {
        user_version: ver,
        table_count: table_count?.cnt ?? 0,
        schema_sql: tables.flatMap((r) => (r.sql === null ? [] : [r.sql])),
      };
    } catch (err) {
      if (isDomainErrorLike(err)) throw err;
      failCore(DiagCode.E_SCHEMA_DRIFT, `unreadable database schema: ${errorMessageOfCore(err)}`, "engine");
    }
  });
}

export function applyBootPragmas(store: EngineStore): void {
  withStoreDb(store, "rw", (db) => db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;"));
}

export function applyFreshSchema(store: EngineStore, statements: readonly string[], version: number): void {
  inBootTxn(store, (db) => {
    for (const stmt of statements) db.exec(stmt);
    db.exec(`PRAGMA user_version = ${version};`);
  });
}

export function touchHeartbeat(store: EngineStore, nowMs: number): void {
  assertMirrorNotFenced(store);
  withStoreDb(store, "rw", (db) => db.run("UPDATE runtime_meta SET heartbeat_ts = ? WHERE id = 1 AND heartbeat_ts < ?", [nowMs, nowMs]));
}

export function clearHeartbeat(store: EngineStore): void {
  withStoreDb(store, "rw", (db) => db.run("UPDATE runtime_meta SET heartbeat_ts = 0 WHERE id = 1"));
}

export function execSqliteDdl(store: EngineStore, statements: readonly string[]): void {
  inImmediateTxn(store, (db) => {
    for (const sql of statements) db.exec(sql);
    bumpMutationSeq(db, "meta");
  });
}

export function unlinkStaleWalSidecars(dbPath: string): void {
  for (const suffix of ["-wal", "-shm"]) unlinkFile(`${dbPath}${suffix}`);
}

const dbFileExists = (path: string): boolean => {
  try {
    return fileExists(path) && stat(path).size > 0;
  } catch {
    return false;
  }
};

export function stageVerifiedSnapshotCopy(snapshotPath: string, tmpPath: string): void {
  if (!fileExists(snapshotPath)) failCore(DiagCode.E_CONTRACT_VIOLATION, `snapshot not found ${snapshotPath}`, "caller");
  const check = openSqliteDatabase(snapshotPath, { readonly: true });
  try {
    const row = check.session.get<{ integrity_check: string }>("PRAGMA integrity_check");
    if (row === null || row.integrity_check !== "ok") failCore(DiagCode.E_SCHEMA_DRIFT, "snapshot failed integrity_check", "caller");
  } finally {
    check.close();
  }
  unlinkFile(tmpPath);
  unlinkStaleWalSidecars(tmpPath);
  copyFile(snapshotPath, tmpPath);
  chmodPath(tmpPath, 0o600);
}

export function verifyDbFile(dbPath: string): void {
  const db = openSqliteDatabase(dbPath, { readonly: true });
  try {
    const rows = db.session.all<{ integrity_check: string }>("PRAGMA integrity_check");
    if (rows.length !== 1 || rows[0]?.integrity_check !== "ok") {
      failCore(DiagCode.E_SCHEMA_DRIFT, `database failed integrity_check: ${rows.map((r) => r.integrity_check).join("; ")}`, "engine");
    }
  } finally {
    db.close();
  }
}

export function readDbInstanceId(dbPath: string): string {
  const db = openSqliteDatabase(dbPath, { readonly: true });
  try {
    const row = db.session.get<{ instance_id: string }>("SELECT instance_id FROM runtime_meta WHERE id = 1");
    if (row === null) failCore(DiagCode.E_SCHEMA_DRIFT, "missing runtime_meta", "engine");
    return row.instance_id;
  } finally {
    db.close();
  }
}

const DB_FILE_LOCK_OFFSET = 0x4000000000000000n;

function canonicalDbPath(dbPath: string): string {
  const abs = resolvePath(dbPath);
  let cursor = abs;
  const suffix: string[] = [];
  while (!fileExists(cursor)) {
    const parent = parentDir(cursor);
    if (parent === cursor) break;
    suffix.unshift(cursor.slice(parent.length).replace(/^[\\/]+/, ""));
    cursor = parent;
  }
  const real = resolveCanonicalPath(cursor);
  return suffix.length === 0 ? real : joinPath(real, ...suffix);
}

export const isLiveDbPath = (dbPath: string): boolean => isLiveDbPathCore(canonicalDbPath(dbPath));

const liveDbLockPathFor = (dbPath: string): string => liveDbLockPathCore(canonicalDbPath(dbPath));

const acquireDbFileLock = (dbPath: string): FileLockHandle =>
  acquireExclusiveFileLock(dbPath, { shareDelete: true, lockOffset: DB_FILE_LOCK_OFFSET });

export const acquireLiveDbPathLock = (dbPath: string): FileLockHandle | null =>
  isLiveDbPath(dbPath) ? acquireExclusiveFileLock(liveDbLockPathFor(dbPath), { noFollow: true }) : null;

interface DbReplacementLocks {
  readonly release: () => void;
}

export function acquireDbReplacementLocks(dbPath: string, tmpPath: string): DbReplacementLocks {
  const held: FileLockHandle[] = [];
  try {
    const pathLock = acquireLiveDbPathLock(dbPath);
    if (pathLock !== null) held.push(pathLock);
    held.push(acquireDbFileLock(dbPath));
    held.push(acquireDbFileLock(tmpPath));
  } catch (err) {
    for (const lock of held.reverse()) lock.release();
    throw err;
  }
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      for (const lock of held.reverse()) lock.release();
    },
  };
}

const openReadonlySession = (dbPath: string): SqlitePair => {
  const rw = openSqliteDatabase(dbPath, { readonly: true, pragmas: { busyTimeoutMs: 500, queryOnly: true } });
  try {
    const ro = openSqliteDatabase(dbPath, { readonly: true, pragmas: { busyTimeoutMs: 500, queryOnly: true } });
    rw.session.exec("PRAGMA synchronous = FULL;");
    return {
      rw: rw.session,
      ro: ro.session,
      close: () => {
        ro.close();
        rw.close();
      },
    };
  } catch (err) {
    rw.close();
    throw err;
  }
};

export function openEngineStore(dbPath: string, options: OpenEngineStoreOptions): EngineStore {
  const safePath = assertSafeDbPathCore(dbPath);
  const readonly = options.kind === "readonly";
  const must_exist = options.kind !== "bootstrap" || options.must_exist === true;
  assertRuntimeEnvConfig();
  if (must_exist && !dbFileExists(safePath))
    assertSqliteFileShape(safePath, {
      mustExist: must_exist,
      missingRemedy: `workspace not initialized: no database at ${safePath}; run capcli init`,
      missingNextCommand: "capcli init",
    });
  const pathLock = readonly ? null : acquireLiveDbPathLock(safePath);
  let fileLock: FileLockHandle | null = null;
  let session: SqlitePair;
  let existed = false;
  try {
    assertSqliteFileShape(safePath, {
      mustExist: must_exist,
      missingRemedy: `workspace not initialized: no database at ${safePath}; run capcli init`,
      missingNextCommand: "capcli init",
    });
    existed = dbFileExists(safePath);
    fileLock = readonly ? null : acquireDbFileLock(safePath);
    session = readonly ? openReadonlySession(safePath) : openSqlitePair(safePath, { mustExist: must_exist });
  } catch (err) {
    fileLock?.release();
    pathLock?.release();
    throw err;
  }
  const store = createSealedEngineStore(safePath, session, readonly, () => {
    fileLock?.release();
    pathLock?.release();
  });
  try {
    verifyBoot(store, options, safePath, session, existed, readonly);
    return store;
  } catch (err) {
    store.close();
    throw err;
  }
}

function verifyBoot(
  store: EngineStore,
  options: OpenEngineStoreOptions,
  safePath: string,
  session: SqlitePair,
  existed: boolean,
  readonly: boolean,
): void {
  if (existed) assertSqliteQuickCheck(safePath, session.rw);
  const bootKind = schemaBootKindCore(readSchemaState(store));
  if (!readonly) applyBootPragmas(store);
  if (bootKind === "fresh" && !readonly) {
    applyFreshSchema(store, [...buildCoreSchemaDdlCore(), ...buildJournalIndexDdlCore()], ENGINE_SCHEMA_VERSION);
  }
  const pragmas = readBootPragmas(store);
  assertBootPragmaCore(pragmas.journal_mode, pragmas.synchronous, pragmas.user_version, ENGINE_SCHEMA_VERSION);
  assertSchemaFingerprintCore(readSchemaState(store).schema_sql, sha256Hex);
  enforceBootPolicy(store, options);
}

function enforceBootPolicy(store: EngineStore, policy: OpenEngineStoreOptions): void {
  if (policy.kind === "bootstrap") {
    try {
      assertTopologySupportedCore(readInstanceConfig(store).topology_mode);
    } catch (err) {
      if (err instanceof Error && err.name === "UnimplementedError") throw err;
    }
    return;
  }
  assertRuntimeMetaSeeded(store);
  const stateDir = policy.state_dir ?? deriveStateDirFromDbPathCore(store.db_path);
  const config = policy.allow_drift === true ? readInstanceConfig(store) : assertInstanceConfigNoDrift(store, stateDir);
  writeStoreConfig(store, config);
  assertTopologySupportedCore(config.topology_mode);
  if (policy.requested_env !== undefined) assertEnvMatch(store, policy.requested_env);
  if (policy.workspace_dir !== undefined) assertWorkspaceSystemManifest(policy.workspace_dir);
}

interface HydratedBundleVerificationInput {
  readonly bundle: BundleRow;
  readonly files: ReadonlyMap<string, Uint8Array>;
  readonly storedEnv: RuntimeEnv | undefined;
  readonly fileEnv: RuntimeEnv | undefined;
  readonly stateDir: string;
}

export type HydratedBundleVerifier = (input: HydratedBundleVerificationInput) => void;

export function hydrateBundleArtifacts(store: EngineStore, bundleSha: string, destDir: string, verify: HydratedBundleVerifier): string {
  const bundle = readAppliedBundle(store, bundleSha);
  if (bundle === null) failCore(DiagCode.E_SCHEMA_DRIFT, `bundle ${bundleSha} not found in capcli.db`, "engine");
  const unpacked = unpackBundleZst(bundle.artifacts_zst, destDir);
  const stateDir = deriveStateDirFromDbPathCore(store.db_path);
  let storedEnv: RuntimeEnv | undefined;
  try {
    storedEnv = readInstanceConfig(store).env;
  } catch {
    storedEnv = undefined;
  }
  const fileEnv = readInstanceFileConfig(stateDir)?.env;
  verify({
    bundle,
    files: new Map(unpacked.files.map((f) => [f.entryPath, f.bytes])),
    storedEnv,
    fileEnv,
    stateDir,
  });
  for (const file of unpacked.files) writeAtomicBytes(file.filePath, file.bytes, { mode: 0o600 });
  return unpacked.root;
}
