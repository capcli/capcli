import {
  type HashFn,
  type JcsObject,
  type RegistryViewEntry,
  type ViewDefinition,
  type ViewEnvelope,
  type ViewPagination,
  canonicalizeJcs,
  createCapcliError,
} from "@capcli/protocol";

export function buildViewDefinitionCore(viewId: string, sql: string, entry: RegistryViewEntry): ViewDefinition {
  if (viewId.length === 0 || sql.length === 0 || entry.key_col.length === 0) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid view definition ${viewId}`, "engine");
  }
  return {
    id: viewId,
    sql,
    keyCol: entry.key_col,
    keyCell: entry.key_cell,
    priorityCol: entry.priority_col,
    optionalParams: entry.optional_params,
    ...(entry.params !== undefined ? { params: entry.params } : {}),
    columns: entry.columns,
    fenceCols: entry.fence_cols,
    volatileCols: entry.columns.filter((c) => c.field_class === "volatile").map((c) => c.name),
  };
}

const RESERVED_VIEW_PARAMS: readonly string[] = ["scope_key", "cursor", "cursor_priority", "cut_key", "limit"];

const paramTypeOk = (type: string, v: string | number | boolean | null): boolean => {
  if (v === null || type === "json") return true;
  if (type === "string") return typeof v === "string";
  if (type === "boolean") return typeof v === "boolean" || v === 0 || v === 1;
  if (type === "int") return typeof v === "number" && Number.isSafeInteger(v);
  return typeof v === "number" && Number.isFinite(v);
};

const assertViewParam = (
  viewId: string,
  declared: ReadonlyMap<string, NonNullable<ViewDefinition["params"]>[number]>,
  strict: boolean,
  key: string,
  value: JcsObject[string],
): void => {
  if (value !== null && typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
    throw createCapcliError("E_CONTRACT_VIOLATION", `view ${viewId} param ${key} must be primitive`, "caller");
  }
  const spec = declared.get(key);
  if (strict && spec === undefined && !RESERVED_VIEW_PARAMS.includes(key)) {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `view ${viewId} unknown param ${key}; declared params: ${[...declared.keys()].join(",") || "none"}`,
      "caller",
    );
  }
  if (spec !== undefined && !paramTypeOk(spec.type, value)) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `view ${viewId} param ${key} must be ${spec.type}`, "caller");
  }
};

export function bindViewScopeParamsCore(
  sqlParams: JcsObject,
  scopeKey: string,
  optionalParams: readonly string[],
  declaredParams?: ViewDefinition["params"],
  viewId = "view",
): JcsObject {
  if (Object.hasOwn(sqlParams, "__proto__")) throw createCapcliError("E_CONTRACT_VIOLATION", "forbidden __proto__ view param", "caller");
  const declared = new Map((declaredParams ?? []).map((p) => [p.name, p]));
  for (const [k, v] of Object.entries(sqlParams)) assertViewParam(viewId, declared, declaredParams !== undefined, k, v);
  for (const spec of declaredParams ?? []) {
    if (!spec.optional && !Object.hasOwn(sqlParams, spec.name)) {
      throw createCapcliError("E_CONTRACT_VIOLATION", `view ${viewId} missing required param ${spec.name}`, "caller");
    }
  }
  return {
    ...Object.fromEntries(optionalParams.map((opt) => [opt, null])),
    ...sqlParams,
    scope_key: scopeKey,
  };
}

export function convertViewRowTypesCore(rows: readonly JcsObject[], columns: ViewDefinition["columns"]): readonly JcsObject[] {
  const boolCols = (columns ?? []).filter((c) => c.type === "boolean").map((c) => c.name);
  if (boolCols.length === 0) return rows;
  return rows.map((row) => {
    const out: Record<string, JcsObject[string]> = { ...row };
    for (const col of boolCols) {
      if (out[col] === 0) out[col] = false;
      else if (out[col] === 1) out[col] = true;
    }
    return out;
  });
}

const formatCursor = (raw: JcsObject[string] | undefined): string | null => {
  if (typeof raw === "string") return raw;
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  return null;
};

export function buildViewPaginationCore(
  rows: readonly JcsObject[],
  limit: number,
  keyCol: string,
  priorityCol?: string,
): { readonly items: readonly JcsObject[]; readonly pagination: ViewPagination } {
  if (!Number.isInteger(limit) || limit <= 0) throw createCapcliError("E_CONTRACT_VIOLATION", "view limit must be positive int", "caller");
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const last = hasMore ? items[items.length - 1] : undefined;
  const key = formatCursor(last?.[keyCol]);
  const priority = priorityCol !== undefined ? formatCursor(last?.[priorityCol]) : null;
  const nextCursor = key === null || priority === null ? key : `${priority}:${key}`;
  return { items, pagination: { has_more: hasMore, next_cursor: nextCursor } };
}

export function computeViewResultHashCore(
  items: readonly JcsObject[],
  pagination: ViewPagination,
  volatileCols: readonly string[],
  sha256Hex: HashFn,
): string {
  const vol = new Set(volatileCols);
  const scrubbed = items.map((row) => Object.fromEntries(Object.entries(row).filter(([k]) => !vol.has(k))));
  return sha256Hex(
    canonicalizeJcs({ items: scrubbed, pagination: { has_more: pagination.has_more, next_cursor: pagination.next_cursor } }),
  );
}

export function assembleViewEnvelopeCore(
  def: ViewDefinition,
  items: readonly JcsObject[],
  pagination: ViewPagination,
  resultSha256: string,
  readEpoch: number,
  staleSnapshot: boolean,
  sha256Hex: HashFn,
): ViewEnvelope {
  const view_sha256 = sha256Hex(canonicalizeJcs({ id: def.id, sql: def.sql, key_col: def.keyCol, result_sha256: resultSha256 }));
  return {
    items,
    pagination,
    view_sha256,
    result_sha256: resultSha256,
    read_epoch: readEpoch,
    ...(staleSnapshot ? { stale_snapshot: true } : {}),
  };
}
