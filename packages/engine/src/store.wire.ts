import {
  type BundleRow,
  CapcliDomainError,
  DiagCode,
  type InstanceConfig,
  type MirrorLease,
  type RegistryJson,
  type RuntimeMetaRow,
  errorMessageOfCore,
  failCore,
} from "@capcli/protocol";
import { type SqlScalar, type SqlitePair, type SqliteSession, sha256Hex, writeStderrJsonLog } from "@capcli/runtime";
import type { EngineStore } from "./engine.types.js";
import { parseRuntimeInstanceConfigCore } from "./instance-config.wire.js";
import { parseRegistryJsonCore } from "./registry.core.js";
import type { RuntimeMetaSqlRow } from "./store-rows.types.js";
import { assertMirrorNotFencedCore, assertMirrorWriteGateCore } from "./store-schema.core.js";

export function latchMirrorFenceOnError(store: EngineStore, err: unknown): void {
  if (err instanceof CapcliDomainError && err.diagnostic.code === DiagCode.E_MIRROR_FENCED) markMirrorFenced(store);
}

const SEALED = Symbol("sealedEngineStore");

class SealedEngineStore implements EngineStore {
  readonly db_path: string;
  readonly #session: SqlitePair;
  readonly #readonly: boolean;
  readonly #releaseLocks: () => void;
  #mirrorLease: MirrorLease | null = null;
  #config: InstanceConfig | null = null;
  readonly #registryCache = new Map<string, RegistryJson>();
  readonly #parsablePayloadShaBySignalId = new Map<string, string>();
  readonly #commitListeners = new Set<() => void>();
  #inFlightTurns = 0;
  #mirrorFenced = false;
  #mirrorFencePersistPending = false;
  #closed = false;

  constructor(dbPath: string, session: SqlitePair, readonly: boolean, releaseLocks: () => void) {
    this.db_path = dbPath;
    this.#session = session;
    this.#readonly = readonly;
    this.#releaseLocks = releaseLocks;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#session.close();
    } finally {
      this.#releaseLocks();
    }
  }

  #sessionPair = (): SqlitePair => this.#session;

  #lease = (): MirrorLease | null => this.#mirrorLease;

  #setMirrorLease = (lease: MirrorLease | null): void => {
    this.#mirrorLease = lease;
  };

  #readConfig = (): InstanceConfig | null => this.#config;

  #writeConfig = (config: InstanceConfig): void => {
    this.#config = config;
  };

  #cachedRegistryEntry = (key: string): RegistryJson | undefined => this.#registryCache.get(key);

  #cacheBounded<V>(cache: Map<string, V>, max: number, key: string, value: V): void {
    if (cache.size >= max) cache.clear();
    cache.set(key, value);
  }

  #cacheRegistry = (key: string, parsed: RegistryJson): void => this.#cacheBounded(this.#registryCache, 4, key, parsed);

  #parsablePayloadSha = (signal_id: string): string | undefined => this.#parsablePayloadShaBySignalId.get(signal_id);

  #cacheParsablePayloadSha = (signal_id: string, sha: string): void =>
    this.#cacheBounded(this.#parsablePayloadShaBySignalId, 4096, signal_id, sha);

  #subscribeCommit(listener: () => void): () => void {
    this.#commitListeners.add(listener);
    return () => {
      this.#commitListeners.delete(listener);
    };
  }

  #notifyCommit(): void {
    for (const listener of [...this.#commitListeners]) {
      try {
        listener();
      } catch (err) {
        writeStderrJsonLog("store_commit_listener_fault", { error: errorMessageOfCore(err) });
      }
    }
  }

  #beginInFlightTurn(): void {
    this.#inFlightTurns += 1;
  }

  #endInFlightTurn(): void {
    this.#inFlightTurns = Math.max(0, this.#inFlightTurns - 1);
    this.#notifyCommit();
  }

  #readInFlightTurns = (): number => this.#inFlightTurns;

  #fenced(): boolean {
    if (this.#mirrorFenced) {
      this.#persistMirrorFence();
      return true;
    }
    try {
      const columns = this.#session.ro.all<{ name: string }>("PRAGMA table_info(runtime_meta)");
      if (columns.length === 0) return false;
      if (!columns.some((column) => column.name === "mirror_fenced")) {
        this.#mirrorFenced = true;
        return true;
      }
      const row = this.#session.ro.get<{ mirror_fenced: number }>("SELECT mirror_fenced FROM runtime_meta WHERE id = 1");
      if (row !== null && row.mirror_fenced !== 0) this.#mirrorFenced = true;
    } catch {
      this.#mirrorFenced = true;
    }
    return this.#mirrorFenced;
  }

  #persistMirrorFence(): void {
    if (this.#readonly || !this.#mirrorFencePersistPending) return;
    try {
      const result = this.#session.rw.run("UPDATE runtime_meta SET mirror_fenced = 1 WHERE id = 1");
      if (result.changes > 0) this.#mirrorFencePersistPending = false;
    } catch {
      return;
    }
  }

  #markMirrorFenced(): void {
    this.#mirrorFenced = true;
    this.#mirrorFencePersistPending = true;
    this.#persistMirrorFence();
  }

  [SEALED]() {
    return {
      session: () => this.#sessionPair(),
      mirrorLease: () => this.#lease(),
      setMirrorLease: (lease: MirrorLease | null) => this.#setMirrorLease(lease),
      readConfig: () => this.#readConfig(),
      writeConfig: (config: InstanceConfig) => this.#writeConfig(config),
      cachedRegistryEntry: (key: string) => this.#cachedRegistryEntry(key),
      cacheRegistry: (key: string, parsed: RegistryJson) => this.#cacheRegistry(key, parsed),
      parsablePayloadSha: (signal_id: string) => this.#parsablePayloadSha(signal_id),
      cacheParsablePayloadSha: (signal_id: string, sha: string) => this.#cacheParsablePayloadSha(signal_id, sha),
      subscribeCommit: (listener: () => void) => this.#subscribeCommit(listener),
      notifyCommit: () => this.#notifyCommit(),
      beginInFlightTurn: () => this.#beginInFlightTurn(),
      endInFlightTurn: () => this.#endInFlightTurn(),
      readInFlightTurns: () => this.#readInFlightTurns(),
      mirrorFenced: () => this.#fenced(),
      markMirrorFenced: () => this.#markMirrorFenced(),
    };
  }
}

const sealed = (store: EngineStore) => {
  if (store instanceof SealedEngineStore) return store[SEALED]();
  failCore(DiagCode.E_SCHEMA_DRIFT, "engine store was not opened by openEngineStore", "engine");
};

export const mirrorFenced = (store: EngineStore): boolean => sealed(store).mirrorFenced();

export const markMirrorFenced = (store: EngineStore): void => sealed(store).markMirrorFenced();

export const readStoreConfig = (store: EngineStore): InstanceConfig | null => sealed(store).readConfig();

export const writeStoreConfig = (store: EngineStore, config: InstanceConfig): void => sealed(store).writeConfig(config);

export function assertMirrorNotFenced(store: EngineStore): void {
  assertMirrorNotFencedCore(mirrorFenced(store));
}

export function mirrorSyncEnabledForStore(store: EngineStore): boolean {
  assertMirrorNotFencedCore(mirrorFenced(store));
  try {
    const row = sealed(store)
      .session()
      .ro.get<{ instance_config_json: string }>("SELECT instance_config_json FROM runtime_meta WHERE id = 1");
    if (row === null) failCore(DiagCode.E_MIRROR_FENCED, "runtime_meta uninitialized", "engine");
    return parseRuntimeInstanceConfigCore(row.instance_config_json).mirror_sync;
  } catch (err) {
    markMirrorFenced(store);
    failCore(
      DiagCode.E_MIRROR_FENCED,
      `instance config unreadable (${errorMessageOfCore(err)}); mirror_sync is unverifiable, refusing to write`,
      "engine",
    );
  }
}

function assertMirrorWriteGate(store: EngineStore): void {
  const fenced = mirrorFenced(store);
  assertMirrorNotFencedCore(fenced);
  if (sealed(store).mirrorLease() !== null) return;
  const mirrorSync = mirrorSyncEnabledForStore(store);
  if (mirrorSync) markMirrorFenced(store);
  assertMirrorWriteGateCore(fenced, mirrorSync, false);
}

export const armMirrorWriteLease = (store: EngineStore, lease: MirrorLease): void => sealed(store).setMirrorLease(lease);

export const disarmMirrorWriteLease = (store: EngineStore): void => sealed(store).setMirrorLease(null);

export function countRows(db: SqliteSession, sql: string, params: readonly SqlScalar[] = []): number {
  return db.get<{ readonly cnt: number }>(sql, params)?.cnt ?? 0;
}

export const readWriteSeq = (store: EngineStore): number =>
  sealed(store).session().ro.get<{ write_seq: number }>("SELECT write_seq FROM runtime_meta WHERE id = 1")?.write_seq ?? 0;

export function bumpMutationSeq(db: SqliteSession, kind: "meta" | "state"): number {
  if (kind === "meta") {
    db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
    return db.get<{ write_seq: number }>("SELECT write_seq FROM runtime_meta WHERE id = 1")?.write_seq ?? 0;
  }
  db.run("UPDATE runtime_meta SET write_seq = write_seq + 1, commit_seq = commit_seq + 1 WHERE id = 1");
  return db.get<{ commit_seq: number }>("SELECT commit_seq FROM runtime_meta WHERE id = 1")?.commit_seq ?? 0;
}

export function activeRegistryJson(db: SqliteSession): string | null {
  const row = db.get<{ readonly registry_json: string | null }>(
    "SELECT b.registry_json AS registry_json FROM runtime_meta m LEFT JOIN applied_bundles b ON b.bundle_sha256 = m.active_bundle_sha WHERE m.id = 1",
  );
  return row?.registry_json ?? null;
}

const runWriteTxn = <T>(store: EngineStore, gate: (store: EngineStore) => void, fn: (db: SqliteSession) => T): T => {
  gate(store);
  const session = sealed(store).session();
  const result = session.rw.transaction(() => fn(session.rw));
  sealed(store).notifyCommit();
  return result;
};

export const inImmediateTxn = <T>(store: EngineStore, fn: (db: SqliteSession) => T): T => runWriteTxn(store, assertMirrorWriteGate, fn);

export function inMetaBumpedTxn<T>(store: EngineStore, fn: (db: SqliteSession) => T): T {
  return inImmediateTxn(store, (db) => {
    const result = fn(db);
    bumpMutationSeq(db, "meta");
    return result;
  });
}

export function bumpedMutation<T>(store: EngineStore, fn: (db: SqliteSession) => { readonly changes: number; readonly value: T }): T {
  return inImmediateTxn(store, (db) => {
    const { changes, value } = fn(db);
    if (changes > 0) bumpMutationSeq(db, "meta");
    return value;
  });
}

export function bumpedCount(store: EngineStore, fn: (db: SqliteSession) => number): number {
  return inImmediateTxn(store, (db) => {
    const changes = fn(db);
    if (changes > 0) bumpMutationSeq(db, "meta");
    return changes;
  });
}

export function withStoreDb<T>(store: EngineStore, mode: "ro" | "rw" | "immediate", fn: (db: SqliteSession) => T): T {
  if (mode === "immediate") return inImmediateTxn(store, fn);
  const session = sealed(store).session();
  return fn(mode === "ro" ? session.ro : session.rw);
}

export const inBootTxn = <T>(store: EngineStore, fn: (db: SqliteSession) => T): T =>
  runWriteTxn(store, (s) => assertMirrorNotFencedCore(mirrorFenced(s)), fn);

export const withReadonlyViewDb = <T>(store: EngineStore, fn: (db: SqliteSession) => T): T => fn(sealed(store).session().ro);

export const subscribeStoreCommit = (store: EngineStore, listener: () => void): (() => void) => sealed(store).subscribeCommit(listener);

export const beginInFlightTurn = (store: EngineStore): void => sealed(store).beginInFlightTurn();

export const endInFlightTurn = (store: EngineStore): void => sealed(store).endInFlightTurn();

export const readInFlightTurnCount = (store: EngineStore): number => sealed(store).readInFlightTurns();

export const disableWalAutocheckpoint = (store: EngineStore): void => sealed(store).session().rw.exec("PRAGMA wal_autocheckpoint = 0");

export function inReadTxn<T>(store: EngineStore, fn: (db: SqliteSession) => T): T {
  const db = sealed(store).session().ro;
  db.exec("BEGIN");
  try {
    const result = fn(db);
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      void 0;
    }
    throw err;
  }
}

export const createSealedEngineStore = (dbPath: string, session: SqlitePair, readonly: boolean, releaseLocks: () => void): EngineStore =>
  new SealedEngineStore(dbPath, session, readonly, releaseLocks);

export function readRuntimeMeta(store: EngineStore): RuntimeMetaRow {
  const row = withStoreDb(store, "ro", (db) => db.get<RuntimeMetaSqlRow>("SELECT * FROM runtime_meta WHERE id = 1"));
  if (row === null) failCore(DiagCode.E_SCHEMA_DRIFT, "runtime_meta uninitialized", "engine");
  return {
    id: 1,
    instance_id: row.instance_id,
    write_seq: row.write_seq,
    commit_seq: row.commit_seq,
    active_bundle_sha: row.active_bundle_sha,
    verified_bundle_sha: row.verified_bundle_sha,
    instance_config_json: row.instance_config_json,
    mirror_epoch: row.mirror_epoch,
    mirror_gen: row.mirror_gen,
    heartbeat_ts: row.heartbeat_ts,
  };
}

export function readAppliedBundle(store: EngineStore, bundleSha: string): BundleRow | null {
  const row = withStoreDb(store, "ro", (db) => db.get<BundleRow>("SELECT * FROM applied_bundles WHERE bundle_sha256 = ?", [bundleSha]));
  return row === null
    ? null
    : {
        bundle_sha256: row.bundle_sha256,
        registry_json: row.registry_json,
        contracts_dts: row.contracts_dts,
        artifacts_zst: row.artifacts_zst,
        created_at: row.created_at,
      };
}

export const readInstanceConfig = (store: EngineStore): InstanceConfig =>
  parseRuntimeInstanceConfigCore(readRuntimeMeta(store).instance_config_json);

export const readStoreCommitSeq = (store: EngineStore): number => readRuntimeMeta(store).commit_seq;

export function parseStagedRegistryJson(rawJson: string, expectedBundleSha: string): RegistryJson {
  const registry = parseRegistryJsonCore(rawJson);
  if (registry.bundle_sha256 !== expectedBundleSha)
    failCore(DiagCode.E_SCHEMA_DRIFT, `bundle sha mismatch for ${expectedBundleSha}`, "engine");
  return registry;
}

export const parsablePayloadSha = (store: EngineStore, signal_id: string): string | undefined =>
  sealed(store).parsablePayloadSha(signal_id);

export const cacheParsablePayloadSha = (store: EngineStore, signal_id: string, sha: string): void =>
  sealed(store).cacheParsablePayloadSha(signal_id, sha);

export function cachedRegistry(store: EngineStore, registry_json: string | null, expectedBundleSha?: string | null): RegistryJson | null {
  if (registry_json === null) return null;
  const cacheKey = sha256Hex(registry_json);
  const hit = sealed(store).cachedRegistryEntry(cacheKey);
  const parsed = hit ?? parseRegistryJsonCore(registry_json);
  if (expectedBundleSha !== undefined && expectedBundleSha !== null && parsed.bundle_sha256 !== expectedBundleSha)
    failCore(
      DiagCode.E_SCHEMA_DRIFT,
      `registry bundle sha mismatch: registry declares ${parsed.bundle_sha256}, active bundle is ${expectedBundleSha}`,
      "engine",
    );
  if (hit === undefined) sealed(store).cacheRegistry(cacheKey, parsed);
  return parsed;
}
