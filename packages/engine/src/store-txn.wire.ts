import { DiagCode, type MirrorLease, type SqlScalar, createCapcliError, errorMessageOfCore } from "@capcli/protocol";
import type { SqlitePair, SqliteSession } from "@capcli/runtime";
import { parseRuntimeInstanceConfigCore } from "./instance-config.core.js";
import { assertMirrorNotFencedCore, assertMirrorWriteGateCore } from "./store-policy.core.js";
import type { EngineCaches, EngineStore, EngineTxn, StoreSessionMode, StoreTableOwner } from "./store.types.js";

interface StoreInternals {
  readonly session: SqlitePair;
  mirrorLease: MirrorLease | null;
}

const internalsByStore = new WeakMap<EngineStore, StoreInternals>();

export function createStoreInternals(session: SqlitePair): StoreInternals {
  return { session, mirrorLease: null };
}

export function registerStoreInternals(store: EngineStore, internals: StoreInternals): void {
  internalsByStore.set(store, internals);
}

function internalsOf(store: EngineStore): StoreInternals {
  const internals = internalsByStore.get(store);
  if (internals === undefined)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "engine store was not opened by openEngineStore", culprit: "engine" });
  return internals;
}

export function assertMirrorNotFenced(store: EngineStore): void {
  assertMirrorNotFencedCore(store.caches.mirrorFenced());
}

function mirrorSyncEnabled(internals: StoreInternals, caches: EngineCaches): boolean {
  assertMirrorNotFencedCore(caches.mirrorFenced());
  try {
    const row = internals.session.ro.get<{ instance_config_json: string }>("SELECT instance_config_json FROM runtime_meta WHERE id = 1");
    if (row === null) throw createCapcliError({ code: DiagCode.E_MIRROR_FENCED, remedy: "runtime_meta uninitialized", culprit: "engine" });
    return parseRuntimeInstanceConfigCore(row.instance_config_json).mirror_sync;
  } catch (err) {
    caches.markMirrorFenced();
    throw createCapcliError({
      code: DiagCode.E_MIRROR_FENCED,
      remedy: `instance config unreadable (${errorMessageOfCore(err)}); mirror_sync is unverifiable, refusing to write`,
      culprit: "engine",
    });
  }
}

export function mirrorSyncEnabledForStore(store: EngineStore): boolean {
  return mirrorSyncEnabled(internalsOf(store), store.caches);
}

function assertMirrorWriteGate(internals: StoreInternals, caches: EngineCaches): void {
  const fenced = caches.mirrorFenced();
  assertMirrorNotFencedCore(fenced);
  if (internals.mirrorLease !== null) return;
  const mirrorSync = mirrorSyncEnabled(internals, caches);
  if (mirrorSync) caches.markMirrorFenced();
  assertMirrorWriteGateCore(fenced, mirrorSync, false);
}

export function armMirrorWriteLease(store: EngineStore, lease: MirrorLease): void {
  internalsOf(store).mirrorLease = lease;
}

export function disarmMirrorWriteLease(store: EngineStore): void {
  internalsOf(store).mirrorLease = null;
}

function countRows(db: SqliteSession, sql: string, params: readonly SqlScalar[] = []): number {
  const row = db.get<{ readonly cnt: number }>(sql, params);
  return row?.cnt ?? 0;
}

export function readWriteSeq(store: EngineStore): number {
  return internalsOf(store).session.ro.get<{ write_seq: number }>("SELECT write_seq FROM runtime_meta WHERE id = 1")?.write_seq ?? 0;
}

export function bumpMutationSeq(db: SqliteSession, kind: "meta" | "state"): number {
  if (kind === "meta") {
    db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
    return db.get<{ write_seq: number }>("SELECT write_seq FROM runtime_meta WHERE id = 1")?.write_seq ?? 0;
  }
  db.run("UPDATE runtime_meta SET write_seq = write_seq + 1, commit_seq = commit_seq + 1 WHERE id = 1");
  return db.get<{ commit_seq: number }>("SELECT commit_seq FROM runtime_meta WHERE id = 1")?.commit_seq ?? 0;
}

function activeRegistryJson(db: SqliteSession): string | null {
  const row = db.get<{ readonly registry_json: string | null }>(
    "SELECT b.registry_json AS registry_json FROM runtime_meta m LEFT JOIN applied_bundles b ON b.bundle_sha256 = m.active_bundle_sha WHERE m.id = 1",
  );
  return row?.registry_json ?? null;
}

export function createEngineTxn(internals: StoreInternals, caches: EngineCaches): EngineTxn {
  const inImmediate = <T>(fn: (db: SqliteSession) => T): T => {
    assertMirrorWriteGate(internals, caches);
    const result = internals.session.rw.transaction(() => fn(internals.session.rw));
    caches.notifyCommit();
    return result;
  };
  return {
    inImmediate,
    countRows,
    bumpSeq: bumpMutationSeq,
    activeRegistryJson,
    bumpedMutation: (fn) =>
      inImmediate((db) => {
        const { changes, value } = fn(db);
        if (changes > 0) bumpMutationSeq(db, "meta");
        return value;
      }),
    bumpedCount: (fn) =>
      inImmediate((db) => {
        const changes = fn(db);
        if (changes > 0) bumpMutationSeq(db, "meta");
        return changes;
      }),
  };
}

export function withStoreDb<T>(store: EngineStore, mode: StoreSessionMode, fn: (db: SqliteSession) => T): T {
  if (mode === "immediate") return store.txn.inImmediate(fn);
  const internals = internalsOf(store);
  return fn(mode === "ro" ? internals.session.ro : internals.session.rw);
}

export function inBootTxn<T>(store: EngineStore, fn: (db: SqliteSession) => T): T {
  assertMirrorNotFencedCore(store.caches.mirrorFenced());
  const internals = internalsOf(store);
  const result = internals.session.rw.transaction(() => fn(internals.session.rw));
  store.caches.notifyCommit();
  return result;
}

export function withReadonlyViewDb<T>(store: EngineStore, fn: (db: SqliteSession) => T): T {
  return fn(internalsOf(store).session.ro);
}

export function withTableOwnerDb<T>(store: EngineStore, owner: StoreTableOwner, mode: StoreSessionMode, fn: (db: SqliteSession) => T): T {
  if (owner !== "pending_applies")
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unknown table owner ${owner}`, culprit: "caller" });
  if (mode === "ro") return fn(internalsOf(store).session.ro);
  return store.txn.inImmediate(fn);
}

export const inImmediateTxn = <T>(store: EngineStore, fn: (db: SqliteSession) => T): T => store.txn.inImmediate(fn);

export function subscribeStoreCommit(store: EngineStore, listener: () => void): () => void {
  return store.caches.subscribeCommit(listener);
}

export function beginInFlightTurn(store: EngineStore): void {
  store.caches.beginInFlightTurn();
}

export function endInFlightTurn(store: EngineStore): void {
  store.caches.endInFlightTurn();
}

export const readInFlightTurnCount = (store: EngineStore): number => store.caches.readInFlightTurns();

export function disableWalAutocheckpoint(store: EngineStore): void {
  internalsOf(store).session.rw.exec("PRAGMA wal_autocheckpoint = 0");
}

export function inReadTxn<T>(store: EngineStore, fn: (db: SqliteSession) => T): T {
  const db = internalsOf(store).session.ro;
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
