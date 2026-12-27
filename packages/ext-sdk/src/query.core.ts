import {
  DiagCode,
  type JcsObject,
  type QueryRouteRequest,
  type QueryRouteResult,
  type Taint,
  createCapcliError,
  isJcsObject,
  validateSchemaNode,
} from "@capcli/protocol";
import type { QueryCtx, QueryState, ResolvedLimits, ResolvedViewDef, ViewExtensionSpec, ViewQueryOutput } from "./ext.types.js";

const fail = (
  code:
    | typeof DiagCode.E_SCOPE_DENIED
    | typeof DiagCode.E_CONTRACT_VIOLATION
    | typeof DiagCode.E_TAINT_REJECTED
    | typeof DiagCode.E_IO_UPSTREAM,
  remedy: string,
  retryable = false,
): never => {
  throw createCapcliError({ code, remedy, culprit: "caller", retryable });
};

export const registeredViewKeyCore = (provider: string, view: string): string => `${provider}.${view}`;

const cursorOfRow = (def: ResolvedViewDef, row: JcsObject): string | undefined => {
  if (def.cursorOf !== undefined) {
    const cursor = def.cursorOf(row);
    return typeof cursor === "string" && cursor.length > 0 ? cursor : undefined;
  }
  if (def.key !== undefined) {
    const value = row[def.key];
    if (typeof value === "string" && value.length > 0) return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return undefined;
};

const taintOf = (declared: Taint | undefined, items: readonly JcsObject[]): Taint => {
  if (declared === "untrusted" || declared === "clean") return declared;
  return items.some((item) => item["taint"] === "untrusted") ? "untrusted" : "clean";
};

const isQueryOutput = (value: unknown): value is ViewQueryOutput<JcsObject> =>
  typeof value === "object" && value !== null && "items" in value && Array.isArray(value.items);

const viewLabel = (req: QueryRouteRequest): string => registeredViewKeyCore(req.provider, req.view);

const resolveViewDef = (spec: ViewExtensionSpec<string, unknown>, state: QueryState, req: QueryRouteRequest): ResolvedViewDef => {
  if (state.rebuilding) return fail(DiagCode.E_IO_UPSTREAM, `view ${spec.id} rebuilding`, true);
  if (req.provider !== spec.id) return fail(DiagCode.E_SCOPE_DENIED, `unknown view provider ${req.provider}`);
  const def: ResolvedViewDef | undefined = spec.views[req.view];
  if (def === undefined) return fail(DiagCode.E_SCOPE_DENIED, `unknown view ${viewLabel(req)}`);
  if (spec.source.scopes.length > 0 && !spec.source.scopes.includes(req.scope_key))
    return fail(DiagCode.E_SCOPE_DENIED, `scope ${req.scope_key} is not served by ${spec.id}`);
  if (!isJcsObject(req.params)) return fail(DiagCode.E_CONTRACT_VIOLATION, `view ${viewLabel(req)} params must be an object`);
  const paramErrs = validateSchemaNode(def.params, req.params);
  if (paramErrs.length > 0) return fail(DiagCode.E_CONTRACT_VIOLATION, `view ${viewLabel(req)} params invalid: ${paramErrs.join("; ")}`);
  return def;
};

interface QueryWindow {
  readonly limit: number;
  readonly fetchLimit: number;
  readonly cursor?: string | undefined;
}

const resolveQueryWindow = (limits: ResolvedLimits, req: QueryRouteRequest): QueryWindow => {
  if (req.limit !== undefined && (!Number.isSafeInteger(req.limit) || req.limit <= 0))
    return fail(DiagCode.E_CONTRACT_VIOLATION, "query limit must be a positive integer");
  if (req.min_commit_seq !== undefined && (!Number.isSafeInteger(req.min_commit_seq) || req.min_commit_seq < 0))
    return fail(DiagCode.E_CONTRACT_VIOLATION, "query min_commit_seq must be a non-negative integer");
  const limit = Math.min(req.limit ?? limits.maxViewRows, limits.maxViewRows);
  const cursor = req.cursor ?? req.after_key;
  return { limit, fetchLimit: limit + 1, ...(cursor !== undefined ? { cursor } : {}) };
};

const queryCtxOf = (state: QueryState, req: QueryRouteRequest, window: QueryWindow): QueryCtx => ({
  provider: req.provider,
  view: req.view,
  scopeKey: req.scope_key,
  ...(window.cursor !== undefined ? { cursor: window.cursor } : {}),
  limit: window.limit,
  fetchLimit: window.fetchLimit,
  ...(req.min_commit_seq !== undefined ? { minCommitSeq: req.min_commit_seq } : {}),
  ...(req.max_taint !== undefined ? { maxTaint: req.max_taint } : {}),
  highWaterCommitSeq: state.highWaterCommitSeq,
});

const validateRows = (def: ResolvedViewDef, req: QueryRouteRequest, fetched: readonly JcsObject[]): void => {
  for (const [index, item] of fetched.entries()) {
    if (!isJcsObject(item)) fail(DiagCode.E_CONTRACT_VIOLATION, `view ${viewLabel(req)} row ${index} must be an object`);
    const rowErrs = validateSchemaNode(def.row, item);
    if (rowErrs.length > 0) fail(DiagCode.E_CONTRACT_VIOLATION, `view ${viewLabel(req)} row ${index} invalid: ${rowErrs.join("; ")}`);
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
  const declared: unknown = output.nextCursor;
  if (typeof declared === "string" && declared.length > 0) return declared;
  const last: JcsObject | undefined = items[items.length - 1];
  const derived = last === undefined ? undefined : cursorOfRow(def, last);
  if (derived === undefined)
    return fail(DiagCode.E_CONTRACT_VIOLATION, `view ${viewLabel(req)} cannot derive next_cursor from key/cursorOf/nextCursor`);
  return derived;
};

const assertTaintAllowed = (def: ResolvedViewDef, req: QueryRouteRequest, taint: Taint): void => {
  if (taint === "untrusted" && def.taintPolicy === "clean_only")
    fail(DiagCode.E_TAINT_REJECTED, `view ${viewLabel(req)} is clean_only and result taint is untrusted`);
  if (taint === "untrusted" && req.max_taint === "clean")
    fail(DiagCode.E_TAINT_REJECTED, `view ${viewLabel(req)} result taint untrusted exceeds max_taint clean`);
};

export async function executeQueryCore(
  spec: ViewExtensionSpec<string, unknown>,
  state: QueryState,
  handle: unknown,
  req: QueryRouteRequest,
): Promise<QueryRouteResult> {
  const def = resolveViewDef(spec, state, req);
  const window = resolveQueryWindow(spec.limits, req);
  const output: unknown = await def.query({ handle, params: req.params, ctx: queryCtxOf(state, req, window) });
  if (!isQueryOutput(output)) return fail(DiagCode.E_CONTRACT_VIOLATION, `view ${viewLabel(req)} query must return { items }`);
  const fetched: readonly JcsObject[] = output.items.slice(0, window.fetchLimit);
  validateRows(def, req, fetched);
  const hasMore = fetched.length > window.limit;
  const items: readonly JcsObject[] = hasMore ? fetched.slice(0, window.limit) : fetched;
  const nextCursor = nextCursorOf(def, req, output, items, hasMore);
  const taint = taintOf(output.taint, items);
  assertTaintAllowed(def, req, taint);
  const stale = state.staleSnapshot || (req.min_commit_seq !== undefined && state.highWaterCommitSeq < req.min_commit_seq);
  return Object.freeze({
    items: Object.freeze(items),
    pagination: Object.freeze({ has_more: hasMore, next_cursor: nextCursor }),
    read_epoch: state.highWaterCommitSeq,
    taint,
    ...(stale ? { stale_snapshot: true } : {}),
    ...(state.degraded || stale ? { degraded: true } : {}),
    ...(state.quarantinedCount > 0 ? { quarantined_count: state.quarantinedCount } : {}),
  });
}
