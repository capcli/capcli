import {
  DiagCode,
  type HashFn,
  type JcsObject,
  RESERVED_VIEW_PARAMS,
  type RegistryViewColumn,
  type RegistryViewParam,
  type ResolvedViewSpec,
  type SqlScalar,
  type ViewEnvelope,
  type ViewPagination,
  type ViewSpec,
  canonicalizeJcs,
  createCapcliError,
  encodeKeysetCursor,
  fromEntries,
  objectEntries,
  parseJcs,
  rewriteSqlParams,
} from "@capcli/protocol";

export function buildViewDefinitionCore(viewId: string, sql: string, entry: ViewSpec): ResolvedViewSpec {
  if (viewId.length === 0 || sql.length === 0 || entry.key_col.length === 0) {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `invalid view definition ${viewId}`, culprit: "engine" });
  }
  return {
    id: viewId,
    ...(entry.module !== undefined ? { module: entry.module } : {}),
    ...(entry.visibility !== undefined ? { visibility: entry.visibility } : {}),
    sql,
    key_col: entry.key_col,
    ...(entry.key_cell !== undefined ? { key_cell: entry.key_cell } : {}),
    ...(entry.priority_col !== undefined ? { priority_col: entry.priority_col } : {}),
    optional_params: entry.optional_params,
    ...(entry.params !== undefined ? { params: entry.params } : {}),
    fence_cols: entry.fence_cols,
    volatile_cols: entry.volatile_cols,
    secret_cols: entry.secret_cols,
    root_only: entry.root_only,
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
  if (value !== null && typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `view ${viewId} param ${key} must be primitive`,
      culprit: "caller",
    });
  }
  const spec = declared.find((p) => p.name === key);
  if (strict && spec === undefined && !RESERVED_VIEW_PARAMS.includes(key)) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `view ${viewId} unknown param ${key}; declared params: ${declared.map((p) => p.name).join(",") || "none"}`,
      culprit: "caller",
    });
  }
  if (spec !== undefined && !paramTypeOk(spec.type, value)) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `view ${viewId} param ${key} must be ${spec.type}`,
      culprit: "caller",
    });
  }
};

export function bindViewScopeParamsCore(
  sqlParams: JcsObject,
  scopeKey: string,
  optional_params: readonly string[],
  declaredParams?: readonly RegistryViewParam[],
  viewId = "view",
): JcsObject {
  if (Object.hasOwn(sqlParams, "__proto__"))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "forbidden __proto__ view param", culprit: "caller" });
  const declared = declaredParams ?? [];
  for (const [k, v] of objectEntries(sqlParams)) assertViewParam(viewId, declared, declaredParams !== undefined, k, v);
  for (const spec of declared) {
    if (!spec.optional && !Object.hasOwn(sqlParams, spec.name)) {
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `view ${viewId} missing required param ${spec.name}`,
        culprit: "caller",
      });
    }
  }
  return {
    ...fromEntries(optional_params.map((opt) => [opt, null])),
    ...sqlParams,
    scope_key: scopeKey,
  };
}

const parseJsonColumn = (value: JcsObject[string]): JcsObject[string] => {
  if (typeof value !== "string") return value;
  try {
    return parseJcs(value);
  } catch {
    return value;
  }
};

export function stripSecretColsCore(
  rows: readonly JcsObject[],
  secretCols: readonly string[],
  columns: readonly RegistryViewColumn[],
): readonly JcsObject[] {
  const secret = new Set<string>([...secretCols, ...columns.filter((c) => c.field_class === "secret").map((c) => c.name)]);
  if (secret.size === 0) return rows;
  return rows.map((row) => fromEntries(objectEntries(row).filter(([key]) => !secret.has(key))));
}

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
  if (!Number.isInteger(limit) || limit <= 0)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "view limit must be positive int", culprit: "caller" });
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

export function assembleViewEnvelopeCore(input: {
  readonly def: ResolvedViewSpec;
  readonly items: readonly JcsObject[];
  readonly pagination: ViewPagination;
  readonly result_sha256: string;
  readonly read_epoch: number;
  readonly stale_snapshot: boolean;
  readonly sha256Hex: HashFn;
}): ViewEnvelope {
  const { def, items, pagination, result_sha256, read_epoch, stale_snapshot, sha256Hex } = input;
  const view_sha256 = sha256Hex(canonicalizeJcs({ id: def.id, sql: def.sql, key_col: def.key_col, result_sha256 }));
  return {
    items,
    pagination,
    view_sha256,
    result_sha256,
    read_epoch,
    ...(stale_snapshot ? { stale_snapshot: true } : {}),
  };
}

export const sanitizeViewRowCore = (row: Readonly<Record<string, SqlScalar>>, encodeBase64: (bytes: Uint8Array) => string): JcsObject => {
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

const bindSqlParamValue = (name: string, params: JcsObject, limit: number, afterKey?: string, cutKey?: string): SqlScalar => {
  if (name === "cursor") return afterKey ?? null;
  if (name === "limit") return limit + 1;
  if (name === "cut_key") return cutKey ?? null;
  const v = params[name];
  if (typeof v === "boolean") return v ? 1 : 0;
  return typeof v === "string" || typeof v === "number" ? v : null;
};

export function positionalizeViewSqlCore(
  sql: string,
  params: JcsObject,
  limit: number,
  afterKey?: string,
  cutKey?: string,
): { readonly sql: string; readonly binds: readonly SqlScalar[] } {
  let marker = "\u0000";
  while (sql.includes(marker)) marker += "\u0000";
  const parts = rewriteSqlParams(sql, (name) => `${marker}${name}${marker}`).split(marker);
  const binds = parts.filter((_, i) => i % 2 === 1).map((name) => bindSqlParamValue(name, params, limit, afterKey, cutKey));
  return { sql: parts.filter((_, i) => i % 2 === 0).join("?"), binds };
}
