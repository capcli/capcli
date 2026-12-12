import {
  type AuthenticatedPermit,
  type EngineStoreHandle,
  authenticatePermit,
  authorizeRight,
  executeViewQuery,
  listPendingApplies,
  readAppliedBundle,
  readRuntimeMeta,
} from "@capcli/engine";
import { type JcsObject, type RegistryViewEntry, createCapcliError } from "@capcli/protocol";
import { parseJcs } from "@capcli/sdk";
import { getDefaultViewEntryCore, getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
import { assertJcsObjectCore } from "./dyffr.core";
import { assertTokenCageCore, utf8ByteLenCore } from "./format.core";
import { readOptionalTextFileAdapter } from "./fs.adapter";
import type { CapcliVerb, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
import { assertSafeViewIdCore, extractRegistryViewEntryCore, resolveViewVolatileColsCore } from "./sync-cache.core";

export function executeWorkspaceView(
  store: EngineStoreHandle,
  workspaceDir: string,
  viewId: string,
  scopeKey: string,
  params: JcsObject,
  entry: RegistryViewEntry,
  afterKey?: string,
): { readonly items: readonly JcsObject[]; readonly readEpoch: number } {
  const safeId = assertSafeViewIdCore(viewId);
  const sql = isDefaultViewIdCore(safeId)
    ? getDefaultViewsSqlCore()[safeId]
    : readOptionalTextFileAdapter(`${workspaceDir}/views/${safeId}.sql`);
  if (sql === null || sql.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `view ${safeId}.sql not found`);
  const def = {
    id: safeId,
    sql,
    keyCol: entry.key_col,
    keyCell: entry.key_cell,
    priorityCol: entry.priority_col,
    optionalParams: entry.optional_params,
    fenceCols: entry.fence_cols,
    volatileCols: resolveViewVolatileColsCore(entry.columns),
  };
  const res = executeViewQuery(store, def, { scopeKey, params, afterKey });
  return { items: res.items, readEpoch: res.read_epoch };
}

export function runStatusVerb(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): VerbResult {
  if (opts.watch && !ctx.isTty) throw createCapcliError("E_BANNED_FLAG", "--watch requires interactive TTY");
  const auth: AuthenticatedPermit = authenticatePermit(store, {
    bearerToken: opts.permit ?? ctx.permitToken,
    peerUid: ctx.peerUid,
    hostUid: ctx.hostUid,
  });
  const meta = readRuntimeMeta(store);
  const blockingReasons: string[] = [];
  if (auth.turn_budget <= 0) blockingReasons.push("turn_budget_exhausted");
  if (ctx.endpoint === undefined) blockingReasons.push("dispatcher_offline");
  const pending = opts.attention ? listPendingApplies(store, "pending") : [];
  const failures = opts.attention
    ? executeWorkspaceView(store, ctx.workspaceDir, "primitive_failures", auth.scope_key, {}, getDefaultViewEntryCore("primitive_failures"))
        .items.length
    : 0;
  const lastTrace = opts.receipt
    ? (executeWorkspaceView(store, ctx.workspaceDir, "diagnostic_trace", auth.scope_key, {}, getDefaultViewEntryCore("diagnostic_trace"))
        .items[0] ?? null)
    : null;
  const view = {
    principal: auth.principal,
    taint: auth.taint,
    scope_key: auth.scope_key,
    turn_budget: auth.turn_budget,
    tightest_constraint: `turn_budget: ${auth.turn_budget}`,
    can_invoke_now: blockingReasons.length === 0,
    blocking_reasons: blockingReasons,
    active_bundle_sha: meta.active_bundle_sha,
    write_seq: meta.write_seq,
    caps: opts.caps ? auth.rights.slice(0, 5) : undefined,
    pending_applies: pending.length,
    attention_failures: failures,
    drift: opts.drift ? meta.active_bundle_sha === null : undefined,
    receipt: lastTrace,
  };
  assertTokenCageCore(opts.caps ? "caps" : "status", utf8ByteLenCore(JSON.stringify(view)));
  return { verb: "status", stateModified: false, data: view as JcsObject, nextCommand: "capcli query overview" };
}

export function runViewVerb(
  store: EngineStoreHandle,
  verb: CapcliVerb,
  target: string,
  rawParams: string,
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
  entry?: RegistryViewEntry,
): VerbResult {
  const auth = authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, peerUid: ctx.peerUid, hostUid: ctx.hostUid });
  const viewId = verb === "inspect" && target.includes(":") ? "overview" : target;
  if (!authorizeRight(auth.rights, `view:${viewId}`)) throw createCapcliError("E_CONTRACT_VIOLATION", `missing right view:${viewId}`);
  const meta = readRuntimeMeta(store);
  const bundle = meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null;
  const resolvedEntry =
    entry ??
    (isDefaultViewIdCore(viewId) ? getDefaultViewEntryCore(viewId) : extractRegistryViewEntryCore(bundle?.registry_json ?? null, viewId));
  const params = rawParams.length > 0 ? assertJcsObjectCore(parseJcs(rawParams)) : {};
  const res = executeWorkspaceView(store, ctx.workspaceDir, viewId, opts.scopeKey ?? auth.scope_key, params, resolvedEntry);
  return {
    verb,
    stateModified: false,
    data: { view: viewId, rows: res.items.length },
    entities: res.items,
    keyField: resolvedEntry.key_col,
    viewColumns: resolvedEntry.columns,
    readEpoch: res.readEpoch,
    nextCommand: "capcli status",
  };
}
