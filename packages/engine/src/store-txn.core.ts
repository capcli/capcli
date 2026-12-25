import type { SqlScalar } from "@capcli/protocol";
import type { EngineStore, StoreSession, StoreSessionMode } from "./store.types.js";

/**
 * Session access over the explicit EngineStore. "immediate" runs fn inside
 * BEGIN IMMEDIATE and notifies commit listeners only after the transaction
 * commits, so waiters never observe a rolled-back write. Listener faults are
 * swallowed: a waiter must never break the committer (waiters also re-check
 * on a safety timer for cross-process commits).
 */
export function withEngineDb<T>(store: EngineStore, mode: StoreSessionMode, fn: (db: StoreSession) => T): T {
  if (mode === "ro") return fn(store.session.ro);
  if (mode === "rw") return fn(store.session.rw);
  const result = store.session.rw.transaction(() => fn(store.session.rw));
  notifyStoreCommit(store);
  return result;
}

export const inImmediateTxn = <T>(store: EngineStore, fn: (db: StoreSession) => T): T => withEngineDb(store, "immediate", fn);

export function notifyStoreCommit(store: EngineStore): void {
  store.caches.notifyCommit();
}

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

export function countRows(db: StoreSession, sql: string, params: readonly SqlScalar[] = []): number {
  const row = db.get<{ readonly cnt: number }>(sql, params);
  return row?.cnt ?? 0;
}

export function bumpWriteSeq(db: StoreSession): void {
  db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
}

export function activeRegistryJson(db: StoreSession): string | null {
  const row = db.get<{ readonly registry_json: string | null }>(
    "SELECT b.registry_json AS registry_json FROM runtime_meta m LEFT JOIN applied_bundles b ON b.bundle_sha256 = m.active_bundle_sha WHERE m.id = 1",
  );
  return row?.registry_json ?? null;
}
