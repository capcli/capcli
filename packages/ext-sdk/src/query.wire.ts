import {
  DiagCode,
  type JcsObject,
  type QueryRouteRequest,
  type QueryRouteResult,
  type Taint,
  contractFail,
  createCapcliError,
  isArrayOf,
  isJcsObject,
  registeredViewKeyCore,
  validateSchemaNode,
} from "@capcli/protocol";
import type { QueryCtx, QueryState, ResolvedLimits, ResolvedViewDef, ViewExtensionSpec, ViewQueryOutput } from "./ext.types.js";

const cursorFromRow = (def: ResolvedViewDef, row: JcsObject): string | undefined => {
  if (def.cursor_of !== undefined) {
    const cursor = def.cursor_of(row);
    return typeof cursor === "string" && cursor.length > 0 ? cursor : undefined;
  }
  if (def.key !== undefined) {
    const value = row[def.key];
    if (typeof value === "string" && value.length > 0) return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return undefined;
};

const taintOf = (declared: Taint | undefined, items: readonly JcsObject[]): Taint =>
  declared === "untrusted" || items.some((item) => item["taint"] === "untrusted") ? "untrusted" : "clean";

const isQueryOutput = (value: unknown): value is ViewQueryOutput<JcsObject> => isJcsObject(value) && isArrayOf(value["items"]);

const viewLabel = (req: QueryRouteRequest): string => registeredViewKeyCore(req.provider, req.view);

const resolveViewDef = (spec: ViewExtensionSpec<string, unknown>, state: QueryState, req: QueryRouteRequest): ResolvedViewDef => {
  if (state.rebuilding)
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `view ${spec.id} rebuilding`, culprit: "caller", retryable: true });
  if (req.provider !== spec.id)
    throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: `unknown view provider ${req.provider}`, culprit: "caller" });
  const def: ResolvedViewDef | undefined = Object.hasOwn(spec.views, req.view) ? spec.views[req.view] : undefined;
  if (def === undefined)
    throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: `unknown view ${viewLabel(req)}`, culprit: "caller" });
  if (spec.source.scopes.length > 0 && !spec.source.scopes.includes(req.scope_key))
    throw createCapcliError({
      code: DiagCode.E_SCOPE_DENIED,
      remedy: `scope ${req.scope_key} is not served by ${spec.id}`,
      culprit: "caller",
    });
  if (!isJcsObject(req.params)) contractFail(`view ${viewLabel(req)} params must be an object`);
  const paramErrs = validateSchemaNode(def.params, req.params);
  if (paramErrs.length > 0) contractFail(`view ${viewLabel(req)} params invalid: ${paramErrs.join("; ")}`);
  return def;
};

interface QueryWindow {
  readonly limit: number;
  readonly fetch_limit: number;
  readonly cursor?: string | undefined;
}

const resolveQueryWindow = (limits: ResolvedLimits, req: QueryRouteRequest): QueryWindow => {
  const declaredLimit = req.limit;
  if (declaredLimit !== undefined && (!Number.isSafeInteger(declaredLimit) || declaredLimit < 1))
    return contractFail("query limit must be a positive integer");
  const minCommitSeq = req.min_commit_seq;
  if (minCommitSeq !== undefined && (!Number.isSafeInteger(minCommitSeq) || Object.is(minCommitSeq, -0) || minCommitSeq < 0))
    return contractFail("query min_commit_seq must be a non-negative integer");
  const limit = Math.min(declaredLimit ?? limits.max_view_rows, limits.max_view_rows);
  const cursor = req.cursor ?? req.after_key;
  return { limit, fetch_limit: limit + 1, ...(cursor !== undefined ? { cursor } : {}) };
};

const queryCtxOf = (state: QueryState, req: QueryRouteRequest, window: QueryWindow): QueryCtx => ({
  provider: req.provider,
  view: req.view,
  scope_key: req.scope_key,
  ...(window.cursor !== undefined ? { cursor: window.cursor } : {}),
  limit: window.limit,
  fetch_limit: window.fetch_limit,
  ...(req.min_commit_seq !== undefined ? { min_commit_seq: req.min_commit_seq } : {}),
  ...(req.max_taint !== undefined ? { max_taint: req.max_taint } : {}),
  high_water_commit_seq: state.high_water_commit_seq,
});

const validateRows = (def: ResolvedViewDef, req: QueryRouteRequest, fetched: readonly JcsObject[]): void => {
  for (const [index, item] of fetched.entries()) {
    if (!isJcsObject(item)) contractFail(`view ${viewLabel(req)} row ${index} must be an object`);
    const rowErrs = validateSchemaNode(def.row, item);
    if (rowErrs.length > 0) contractFail(`view ${viewLabel(req)} row ${index} invalid: ${rowErrs.join("; ")}`);
  }
};

const nextCursorOf = (
  def: ResolvedViewDef,
  req: QueryRouteRequest,
  output: ViewQueryOutput<JcsObject>,
  items: readonly JcsObject[],
  hasMore: boolean,
): string | null => {
  if (!hasMore) return null;
  const declared: unknown = output.next_cursor;
  if (typeof declared === "string" && declared.length > 0) return declared;
  const last: JcsObject | undefined = items[items.length - 1];
  const derived = last === undefined ? undefined : cursorFromRow(def, last);
  if (derived === undefined) contractFail(`view ${viewLabel(req)} cannot derive next_cursor from key/cursor_of/next_cursor`);
  return derived;
};

const assertTaintAllowed = (def: ResolvedViewDef, req: QueryRouteRequest, taint: Taint): void => {
  if (taint === "untrusted" && def.taint_policy === "clean_only")
    throw createCapcliError({
      code: DiagCode.E_TAINT_REJECTED,
      remedy: `view ${viewLabel(req)} is clean_only and result taint is untrusted`,
      culprit: "caller",
    });
  if (taint === "untrusted" && req.max_taint === "clean")
    throw createCapcliError({
      code: DiagCode.E_TAINT_REJECTED,
      remedy: `view ${viewLabel(req)} result taint untrusted exceeds max_taint clean`,
      culprit: "caller",
    });
};

export async function executeQuery(
  spec: ViewExtensionSpec<string, unknown>,
  state: QueryState,
  handle: unknown,
  req: QueryRouteRequest,
  now: () => number,
): Promise<QueryRouteResult> {
  const def = resolveViewDef(spec, state, req);
  const window = resolveQueryWindow(spec.limits, req);
  const startedAt = now();
  const output: unknown = await def.query({ handle, params: req.params, ctx: queryCtxOf(state, req, window) });
  if (now() - startedAt > spec.limits.max_query_ms)
    throw createCapcliError({
      code: DiagCode.E_WORKER_TIMEOUT,
      remedy: `view ${viewLabel(req)} query exceeded max_query_ms ${spec.limits.max_query_ms}`,
      culprit: "caller",
      retryable: true,
    });
  if (!isQueryOutput(output)) contractFail(`view ${viewLabel(req)} query must return { items }`);
  const fetched: readonly JcsObject[] = output.items.slice(0, window.fetch_limit);
  validateRows(def, req, fetched);
  const hasMore = fetched.length > window.limit;
  const items: readonly JcsObject[] = hasMore ? fetched.slice(0, window.limit) : fetched;
  const nextCursor = nextCursorOf(def, req, output, items, hasMore);
  const taint = taintOf(output.taint, items);
  assertTaintAllowed(def, req, taint);
  const stale = state.stale_snapshot || (req.min_commit_seq !== undefined && state.high_water_commit_seq < req.min_commit_seq);
  return Object.freeze({
    items: Object.freeze(items),
    pagination: Object.freeze({ has_more: hasMore, next_cursor: nextCursor }),
    read_epoch: state.high_water_commit_seq,
    taint,
    ...(stale ? { stale_snapshot: true } : {}),
    ...(state.degraded || stale ? { degraded: true } : {}),
    ...(state.quarantined_count > 0 ? { quarantined_count: state.quarantined_count } : {}),
  });
}
