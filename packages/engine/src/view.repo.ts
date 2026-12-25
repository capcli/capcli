import type { JcsObject, SqlScalar } from "@capcli/protocol";
import type { ReadonlyViewRows } from "./driver.types.js";
import { withEngineDb } from "./store-txn.core.js";
import type { EngineStore } from "./store.types.js";
import { positionalizeViewSqlCore, sanitizeViewRowCore } from "./view.core.js";

export function executeReadonlyViewQuery(input: {
  readonly store: EngineStore;
  readonly sql: string;
  readonly params: JcsObject;
  readonly limit: number;
  readonly afterKey?: string | undefined;
  readonly cutKey?: string | undefined;
}): ReadonlyViewRows {
  const { store, sql, params, limit, afterKey, cutKey } = input;
  return withEngineDb(store, "ro", (db) => {
    const readEpoch = db.get<{ write_seq: number }>("SELECT write_seq FROM runtime_meta WHERE id = 1")?.write_seq ?? 0;
    const positional = positionalizeViewSqlCore(sql, params, limit, afterKey, cutKey);
    const items = db.all<Record<string, SqlScalar>>(positional.sql, [...positional.binds]).map(sanitizeViewRowCore);
    return { items, readEpoch, staleSnapshot: false };
  });
}
