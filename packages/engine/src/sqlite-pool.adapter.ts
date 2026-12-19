import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { type EngineStoreHandle, FROZEN_LIMITS, createCapcliError } from "@capcli/protocol";
import type { BootPragmaSnapshot } from "./driver.types";
import type { SqlParams, SqlScalar } from "./sqlite-row.core";
import { reqSqlNum, reqSqlStr } from "./sqlite-row.core";

interface DbPair {
  readonly rw: Database;
  readonly ro: Database;
}

const POOLS = new WeakMap<EngineStoreHandle, DbPair>();

const getPair = (store: EngineStoreHandle): DbPair => {
  const pair = POOLS.get(store);
  if (pair === undefined) throw createCapcliError("E_SCHEMA_DRIFT", "unregistered or closed store handle", "engine");
  return pair;
};

export function withEngineDb<T>(store: EngineStoreHandle, mode: "ro" | "rw" | "immediate", fn: (db: Database) => T): T {
  const pair = getPair(store);
  if (mode === "ro") return fn(pair.ro);
  if (mode === "rw") return fn(pair.rw);
  return pair.rw.transaction(() => fn(pair.rw)).immediate();
}

export function inImmediateTxn<T>(store: EngineStoreHandle, fn: (db: Database) => T): T {
  return withEngineDb(store, "immediate", fn);
}

export function countRows(db: Database, sql: string, params: readonly SqlParams[]): number {
  const row = db.query<{ cnt: number }, SqlParams[]>(sql).get(...params);
  if (row === null) throw createCapcliError("E_SCHEMA_DRIFT", `count query returned no row: ${sql}`, "engine");
  return row.cnt;
}

export function readBootPragmasAdapter(store: EngineStoreHandle): BootPragmaSnapshot {
  return withEngineDb(store, "rw", (db) => {
    const journalMode = db.query<{ journal_mode: SqlScalar }, []>("PRAGMA journal_mode").get();
    const synchronous = db.query<{ synchronous: SqlScalar }, []>("PRAGMA synchronous").get();
    const userVersion = db.query<{ user_version: SqlScalar }, []>("PRAGMA user_version").get();
    return {
      journalMode: reqSqlStr(journalMode === null ? null : journalMode.journal_mode),
      synchronous: reqSqlNum(synchronous === null ? null : synchronous.synchronous),
      userVersion: reqSqlNum(userVersion === null ? null : userVersion.user_version),
    };
  });
}

export function bumpWriteSeq(db: Database): void {
  db.run("UPDATE runtime_meta SET write_seq = write_seq + 1 WHERE id = 1");
}

export function activeRegistryJson(db: Database): string | null {
  const row = db
    .query<{ registry_json: string | null }, []>(
      "SELECT b.registry_json FROM runtime_meta m LEFT JOIN applied_bundles b ON b.bundle_sha256 = m.active_bundle_sha WHERE m.id = 1",
    )
    .get();
  return row === null ? null : row.registry_json;
}

export function openEngineDbAdapter(dbPath: string): EngineStoreHandle {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  const rw = new Database(dbPath, { create: true });
  rw.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  const ver = rw.query<{ user_version: SqlScalar }, []>("PRAGMA user_version").get();
  if (ver !== null && ver.user_version === 0) rw.exec(`PRAGMA user_version = ${FROZEN_LIMITS.DB_SCHEMA_VERSION};`);
  const ro = new Database(dbPath, { readonly: true });
  ro.exec("PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;");
  const handle: EngineStoreHandle = {
    dbPath,
    close: () => {
      const pair = POOLS.get(handle);
      if (pair === undefined) return;
      POOLS.delete(handle);
      pair.ro.close();
      pair.rw.close();
    },
  };
  POOLS.set(handle, { rw, ro });
  return handle;
}
