import {
  type EngineStoreHandle,
  type JcsObject,
  type SqlScalar,
  encodeBase64Pure,
  objectEntries,
  rewriteSqlParams,
} from "@capcli/protocol";
import type { ReadonlyViewRows } from "./driver.types.js";
import { withEngineDb } from "./sqlite-pool.adapter.js";

const sanitizeRow = (row: Readonly<Record<string, SqlScalar>>): JcsObject => {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of objectEntries(row)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
    else if (v instanceof Uint8Array) out[k] = encodeBase64Pure(v);
    else if (typeof v === "bigint")
      out[k] = v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
    else out[k] = null;
  }
  return out;
};

const bindSqlParamValue = (name: string, params: JcsObject, limit: number, afterKey?: string, cutKey?: string): SqlScalar => {
  if (name === "cursor") return afterKey ?? null;
  if (name === "limit") return limit + 1;
  if (name === "cut_key") return cutKey ?? null;
  const v = params[name];
  if (typeof v === "boolean") return v ? 1 : 0;
  return typeof v === "string" || typeof v === "number" ? v : null;
};

function positionalizeViewSql(
  sql: string,
  params: JcsObject,
  limit: number,
  afterKey?: string,
  cutKey?: string,
): { readonly sql: string; readonly binds: readonly SqlScalar[] } {
  const binds: SqlScalar[] = [];
  const out = rewriteSqlParams(sql, (name) => {
    binds.push(bindSqlParamValue(name, params, limit, afterKey, cutKey));
    return "?";
  });
  return { sql: out, binds };
}

export function executeReadonlyViewQuery(input: {
  readonly store: EngineStoreHandle;
  readonly sql: string;
  readonly params: JcsObject;
  readonly limit: number;
  readonly afterKey?: string | undefined;
  readonly cutKey?: string | undefined;
}): ReadonlyViewRows {
  const { store, sql, params, limit, afterKey, cutKey } = input;
  return withEngineDb(store, "ro", (db) => {
    const readEpoch = db.get<{ write_seq: number }>("SELECT write_seq FROM runtime_meta WHERE id = 1")?.write_seq ?? 0;
    const positional = positionalizeViewSql(sql, params, limit, afterKey, cutKey);
    const items = db.all<Record<string, SqlScalar>>(positional.sql, [...positional.binds]).map(sanitizeRow);
    return { items, readEpoch, staleSnapshot: false };
  });
}
