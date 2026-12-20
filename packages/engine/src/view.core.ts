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
    fenceCols: entry.fence_cols,
    volatileCols: entry.columns.filter((c) => c.field_class === "volatile").map((c) => c.name),
  };
}

export function bindViewScopeParamsCore(sqlParams: JcsObject, scopeKey: string, optionalParams: readonly string[]): JcsObject {
  if (Object.hasOwn(sqlParams, "__proto__")) throw createCapcliError("E_CONTRACT_VIOLATION", "forbidden __proto__ view param", "caller");
  const out: Record<string, string | number | boolean | null> = {};
  for (const opt of optionalParams) out[opt] = null;
  for (const [k, v] of Object.entries(sqlParams)) {
    if (v !== null && typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
      throw createCapcliError("E_CONTRACT_VIOLATION", `view param ${k} must be primitive`, "caller");
    }
    out[k] = v;
  }
  out["scope_key"] = scopeKey;
  return out;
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
): { readonly items: readonly JcsObject[]; readonly pagination: ViewPagination } {
  if (!Number.isInteger(limit) || limit <= 0) throw createCapcliError("E_CONTRACT_VIOLATION", "view limit must be positive int", "caller");
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const raw = hasMore ? items[items.length - 1]?.[keyCol] : undefined;
  return { items, pagination: { has_more: hasMore, next_cursor: formatCursor(raw) } };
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
