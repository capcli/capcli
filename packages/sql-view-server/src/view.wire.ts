import {
  DiagCode,
  FROZEN_LIMITS,
  type JcsObject,
  RESERVED_VIEW_PARAMS,
  type ReadonlyViewRows,
  type RegistryViewColumn,
  type RegistryViewParam,
  type ResolvedViewSpec,
  type ViewEnvelope,
  type ViewPagination,
  type ViewQueryInput,
  type ViewSpec,
  canonicalizeJcs,
  computeViewResultHashCore,
  createCapcliError,
  encodeKeysetCursor,
  fromEntries,
  objectEntries,
  parseJcs,
  rewriteSqlParams,
  stripSqlLiteralsAndComments,
} from "@capcli/protocol";
import { type SqlScalar, type SqliteSession, encodeBase64, reqSqlNum, sha256Hex } from "@capcli/runtime";

const viewFail = (remedy: string, culprit: "caller" | "engine" = "caller"): Error =>
  createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy, culprit });

export const commitSeqOf = (db: SqliteSession): number => {
  const row = db.get<Record<string, SqlScalar>>("SELECT commit_seq FROM runtime_meta WHERE id = 1");
  return row === null ? 0 : reqSqlNum(row["commit_seq"], "commit_seq");
};

export const sanitizeViewRow = (row: Readonly<Record<string, SqlScalar>>): JcsObject => {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of objectEntries(row)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) out[k] = v;
    else if (v instanceof Uint8Array) out[k] = encodeBase64(v);
    else if (typeof v === "bigint")
      out[k] = v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : v.toString();
    else out[k] = null;
  }
  return out;
};

export function executeReadonlyViewQuery(input: {
  readonly db: SqliteSession;
  readonly sql: string;
  readonly params: JcsObject;
  readonly limit: number;
  readonly after_key?: string | undefined;
  readonly cut_key?: string | undefined;
}): ReadonlyViewRows {
  const { db, sql, params, limit, after_key, cut_key } = input;
  const positional = positionalizeViewSqlCore(sql, params, limit, after_key, cut_key);
  const priorQueryOnly = reqSqlNum(db.get<Record<string, SqlScalar>>("PRAGMA query_only")?.["query_only"] ?? 0, "query_only");
  db.exec("PRAGMA query_only = ON");
  let inTxn = false;
  try {
    db.exec("BEGIN");
    inTxn = true;
    const read_epoch = commitSeqOf(db);
    const items = db.all<Record<string, SqlScalar>>(positional.sql, [...positional.binds]).map((row) => sanitizeViewRow(row));
    db.exec("ROLLBACK");
    inTxn = false;
    return { items, read_epoch, stale_snapshot: false };
  } catch (err) {
    if (inTxn) {
      try {
        db.exec("ROLLBACK");
      } catch {
        void 0;
      }
    }
    throw err;
  } finally {
    db.exec(priorQueryOnly === 1 ? "PRAGMA query_only = ON" : "PRAGMA query_only = OFF");
  }
}

const WRITE_SQL_RE =
  /\b(insert|update|delete|replace|create|drop|alter|pragma|attach|detach|vacuum|reindex|analyze|truncate|grant|revoke|load_extension)\b/i;

function assertReadonlyViewSql(sql: string): void {
  const stripped = stripSqlLiteralsAndComments(sql)
    .trim()
    .replace(/;+\s*$/, "");
  if (!/^(select|with)\b/i.test(stripped) || stripped.includes(";") || WRITE_SQL_RE.test(stripped))
    throw viewFail("view sql must be a single readonly SELECT statement");
}

const cappedLimit = (def: ResolvedViewSpec, limit: number | undefined): number => {
  const raw = limit ?? FROZEN_LIMITS.MAX_VIEW_ROWS;
  if (!Number.isInteger(raw) || raw <= 0) throw viewFail(`view ${def.id} limit must be a positive integer`);
  return Math.min(raw, FROZEN_LIMITS.MAX_VIEW_ROWS);
};

export function executeViewQuery(db: SqliteSession, def: ResolvedViewSpec, input: ViewQueryInput): ViewEnvelope {
  if ((def.root_only || viewSqlIsRootOnly(def.sql)) && input.scope_key !== "*")
    throw createCapcliError({
      code: DiagCode.E_SCOPE_DENIED,
      remedy: `view ${def.id} is root-only and requires root scope`,
      culprit: "caller",
    });
  assertReadonlyViewSql(def.sql);
  const bound = bindViewScopeParamsCore(input.params, input.scope_key, def.optional_params, def.params, def.id);
  const limit = cappedLimit(def, input.limit);
  const queried = executeReadonlyViewQuery({ db, sql: def.sql, params: bound, limit, after_key: input.after_key, cut_key: input.cut_key });
  const visible: readonly JcsObject[] = stripSecretColsCore(
    convertViewRowTypesCore(queried.items, def.columns),
    def.secret_cols,
    def.columns,
  );
  const paged = buildViewPaginationCore(visible, limit, def.key_col, def.priority_col);
  const result_sha256 = computeViewResultHashCore(paged.items, paged.pagination, def.volatile_cols, sha256Hex);
  return {
    items: paged.items,
    pagination: paged.pagination,
    view_sha256: sha256Hex(canonicalizeJcs({ id: def.id, sql: def.sql, key_col: def.key_col, result_sha256 })),
    result_sha256,
    read_epoch: queried.read_epoch,
    ...(queried.stale_snapshot ? { stale_snapshot: true } : {}),
  };
}

const ROOT_ONLY_TABLE_RE = /\bpending_applies\b/i;

const viewSqlIsRootOnly = (sql: string): boolean => ROOT_ONLY_TABLE_RE.test(stripSqlLiteralsAndComments(sql));

export function buildViewDefinition(viewId: string, sql: string, entry: ViewSpec): ResolvedViewSpec {
  if (viewId.length === 0 || sql.length === 0 || entry.key_col.length === 0) throw viewFail(`invalid view definition ${viewId}`, "engine");
  return {
    id: viewId,
    sql,
    key_col: entry.key_col,
    ...(entry.key_cell !== undefined ? { key_cell: entry.key_cell } : {}),
    ...(entry.priority_col !== undefined ? { priority_col: entry.priority_col } : {}),
    optional_params: entry.optional_params,
    ...(entry.params !== undefined ? { params: entry.params } : {}),
    fence_cols: entry.fence_cols,
    volatile_cols: entry.volatile_cols,
    secret_cols: entry.secret_cols,
    root_only: entry.root_only || viewSqlIsRootOnly(sql),
    columns: entry.columns,
  };
}

const paramTypeOk = (type: string, v: string | number | boolean | null): boolean => {
  if (v === null || type === "json") return true;
  if (type === "string") return typeof v === "string";
  if (type === "boolean") return typeof v === "boolean" || v === 0 || v === 1;
  if (type === "int") return typeof v === "number" && Number.isSafeInteger(v);
  return typeof v === "number" && Number.isFinite(v);
};

const assertViewParam = (
  viewId: string,
  declared: readonly RegistryViewParam[],
  strict: boolean,
  key: string,
  value: JcsObject[string],
): void => {
  if (value !== null && typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean")
    throw viewFail(`view ${viewId} param ${key} must be primitive`);
  const spec = declared.find((p) => p.name === key);
  if (strict && spec === undefined && !RESERVED_VIEW_PARAMS.includes(key))
    throw viewFail(`view ${viewId} unknown param ${key}; declared params: ${declared.map((p) => p.name).join(",") || "none"}`);
  if (spec !== undefined && !paramTypeOk(spec.type, value)) throw viewFail(`view ${viewId} param ${key} must be ${spec.type}`);
};

export function bindViewScopeParamsCore(
  sqlParams: JcsObject,
  scopeKey: string,
  optional_params: readonly string[],
  declaredParams?: readonly RegistryViewParam[],
  viewId = "view",
): JcsObject {
  if (Object.hasOwn(sqlParams, "__proto__")) throw viewFail("forbidden __proto__ view param");
  const declared = declaredParams ?? [];
  for (const [k, v] of objectEntries(sqlParams)) assertViewParam(viewId, declared, declaredParams !== undefined, k, v);
  for (const spec of declared)
    if (!spec.optional && !Object.hasOwn(sqlParams, spec.name)) throw viewFail(`view ${viewId} missing required param ${spec.name}`);
  return {
    ...fromEntries(optional_params.map((opt) => [opt, null])),
    ...sqlParams,
    scope_key: scopeKey,
  };
}

function stripSecretColsCore(
  rows: readonly JcsObject[],
  secretCols: readonly string[],
  columns: readonly RegistryViewColumn[],
): readonly JcsObject[] {
  const secret = new Set<string>([...secretCols, ...columns.filter((c) => c.field_class === "secret").map((c) => c.name)]);
  if (secret.size === 0) return rows;
  return rows.map((row) => fromEntries(objectEntries(row).filter(([key]) => !secret.has(key))));
}

const parseJsonColumn = (value: JcsObject[string]): JcsObject[string] => {
  if (typeof value !== "string") return value;
  try {
    return parseJcs(value);
  } catch {
    return value;
  }
};

export function convertViewRowTypesCore(rows: readonly JcsObject[], columns: readonly RegistryViewColumn[]): readonly JcsObject[] {
  const boolCols = columns.filter((c) => c.type === "boolean").map((c) => c.name);
  const jsonCols = columns.filter((c) => c.type === "json").map((c) => c.name);
  if (boolCols.length === 0 && jsonCols.length === 0) return rows;
  return rows.map((row) => {
    const out: Record<string, JcsObject[string]> = { ...row };
    for (const col of boolCols) {
      if (out[col] === 0) out[col] = false;
      else if (out[col] === 1) out[col] = true;
    }
    for (const col of jsonCols) out[col] = parseJsonColumn(out[col] ?? null);
    return out;
  });
}

export function buildViewPaginationCore(
  rows: readonly JcsObject[],
  limit: number,
  key_col: string,
  priority_col?: string,
): { readonly items: readonly JcsObject[]; readonly pagination: ViewPagination } {
  if (!Number.isInteger(limit) || limit <= 0) throw viewFail("view limit must be positive int");
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = hasMore ? items[items.length - 1] : undefined;
  const key = last?.[key_col];
  const priority = priority_col !== undefined ? last?.[priority_col] : undefined;
  const nextCursor = encodeKeysetCursor(
    typeof key === "string" || typeof key === "number" ? key : undefined,
    typeof priority === "string" || typeof priority === "number" ? priority : undefined,
  );
  return { items, pagination: { has_more: hasMore, next_cursor: nextCursor } };
}

export function positionalizeViewSqlCore(
  sql: string,
  params: JcsObject,
  limit: number,
  afterKey?: string,
  cutKey?: string,
): { readonly sql: string; readonly binds: readonly (string | number | null)[] } {
  const binds: (string | number | null)[] = [];
  const positional = rewriteSqlParams(sql, (lowerName) => {
    if (lowerName === "cursor") binds.push(afterKey ?? null);
    else if (lowerName === "limit") binds.push(limit + 1);
    else if (lowerName === "cut_key") binds.push(cutKey ?? null);
    else {
      const v = params[lowerName];
      binds.push(typeof v === "boolean" ? (v ? 1 : 0) : typeof v === "string" || typeof v === "number" ? v : null);
    }
    return "?";
  });
  return { sql: positional, binds };
}
