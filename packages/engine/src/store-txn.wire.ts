import type { SqlScalar } from "@capcli/protocol";
import type { SqlitePair, SqliteSession } from "@capcli/runtime";
import { assertMirrorNotFencedCore } from "./store-policy.core.js";
import type { EngineCaches, EngineStore, EngineTxn, StoreSessionMode } from "./store.types.js";

function countRows(db: SqliteSession, sql: string, params: readonly SqlScalar[] = []): number {
  const row = db.get<{ readonly cnt: number }>(sql, params);
  return row?.cnt ?? 0;
}

export function readWriteSeq(store: EngineStore): number {
  return store.txn.withDb("ro", (db) => db.get<{ write_seq: number }>("SELECT write_seq FROM runtime_meta WHERE id = 1")?.write_seq ?? 0);
}

export function bumpMutationSeq(db: SqliteSession, kind: "meta" | "state"): number {
  if (kind === "meta") {
    db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
    return db.get<{ write_seq: number }>("SELECT write_seq FROM runtime_meta WHERE id = 1")?.write_seq ?? 0;
  }
  db.run("UPDATE runtime_meta SET write_seq = write_seq + 1, commit_seq = commit_seq + 1 WHERE id = 1");
  return db.get<{ commit_seq: number }>("SELECT commit_seq FROM runtime_meta WHERE id = 1")?.commit_seq ?? 0;
}

export function createEngineTxn(session: SqlitePair, caches: EngineCaches): EngineTxn {
  const withDb = <T>(mode: StoreSessionMode, fn: (db: SqliteSession) => T): T => {
    if (mode === "ro") return fn(session.ro);
    if (mode === "rw") return fn(session.rw);
    assertMirrorNotFencedCore(caches.mirrorFenced());
    const result = session.rw.transaction(() => fn(session.rw));
    caches.notifyCommit();
    return result;
  };
  return {
    withDb,
    inImmediate: (fn) => withDb("immediate", fn),
    countRows,
    bumpSeq: bumpMutationSeq,
    activeRegistryJson,
    bumpedMutation: (fn) =>
      withDb("immediate", (db) => {
        const { changes, value } = fn(db);
        if (changes > 0) bumpMutationSeq(db, "meta");
        return value;
      }),
    bumpedCount: (fn) =>
      withDb("immediate", (db) => {
        const changes = fn(db);
        if (changes > 0) bumpMutationSeq(db, "meta");
        return changes;
      }),
  };
}

export function withEngineDb<T>(store: EngineStore, mode: StoreSessionMode, fn: (db: SqliteSession) => T): T {
  return store.txn.withDb(mode, fn);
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
  store.session.rw.exec("PRAGMA wal_autocheckpoint = 0");
}

function activeRegistryJson(db: SqliteSession): string | null {
  const row = db.get<{ readonly registry_json: string | null }>(
    "SELECT b.registry_json AS registry_json FROM runtime_meta m LEFT JOIN applied_bundles b ON b.bundle_sha256 = m.active_bundle_sha WHERE m.id = 1",
  );
  return row?.registry_json ?? null;
}

export function inReadTxn<T>(store: EngineStore, fn: (db: SqliteSession) => T): T {
  const db = store.session.ro;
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
