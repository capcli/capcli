import { authenticatePermit, executeViewQuery, readActiveBundle } from "@capcli/engine";
import { listPendingApplies } from "@capcli/governance";
import {
  type AuthenticatedPermit,
  type EngineStoreHandle,
  type JcsObject,
  type RegistryViewEntry,
  createCapcliError,
} from "@capcli/protocol";
import { getDefaultViewEntryCore, getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
import { assertTokenCageCore, utf8ByteLenCore } from "./format.core";
import { readOptionalTextFileAdapter } from "./fs.adapter";
import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
import { assertSafeViewIdCore, resolveViewVolatileColsCore } from "./sync-cache.core";

export function resolveRequestPermit(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): AuthenticatedPermit {
  if (ctx.preAuth !== undefined && opts.permit === undefined) return ctx.preAuth;
  return authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, peerUid: ctx.peerUid, hostUid: ctx.hostUid });
}

function resolveViewSql(stateDir: string, safeId: string, activeBundleSha: string | null): string | null {
  if (isDefaultViewIdCore(safeId)) return getDefaultViewsSqlCore()[safeId];
  if (activeBundleSha === null) return null;
  return readOptionalTextFileAdapter(`${stateDir}/public/bundles/${activeBundleSha}/views/${safeId}.sql`);
}

export function executeWorkspaceView(
  store: EngineStoreHandle,
  stateDir: string,
  viewId: string,
  scopeKey: string,
  params: JcsObject,
  entry: RegistryViewEntry,
  afterKey?: string,
): { readonly items: readonly JcsObject[]; readonly readEpoch: number } {
  const safeId = assertSafeViewIdCore(viewId);
  const { meta } = readActiveBundle(store);
  const sql = resolveViewSql(stateDir, safeId, meta.active_bundle_sha);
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

function statusBlockingReasons(turnBudget: number, endpoint: string | undefined): readonly string[] {
  const blockingReasons: string[] = [];
  if (turnBudget <= 0) blockingReasons.push("turn_budget_exhausted");
  if (endpoint === undefined) blockingReasons.push("dispatcher_offline");
  return blockingReasons;
}

function statusAttentionTelemetry(store: EngineStoreHandle, ctx: SurfaceContext, scopeKey: string, attention: boolean, receipt: boolean) {
  const pending = attention ? listPendingApplies(store, "pending") : [];
  const failures = attention
    ? executeWorkspaceView(store, ctx.stateDir, "primitive_failures", scopeKey, {}, getDefaultViewEntryCore("primitive_failures")).items
        .length
    : 0;
  const lastTrace = receipt
    ? (executeWorkspaceView(store, ctx.stateDir, "diagnostic_trace", scopeKey, {}, getDefaultViewEntryCore("diagnostic_trace")).items[0] ??
      null)
    : null;
  return { pending, failures, lastTrace };
}

export function runStatusVerb(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): VerbResult {
  if (opts.watch && !ctx.isTty) throw createCapcliError("E_BANNED_FLAG", "--watch requires interactive TTY");
  const auth = resolveRequestPermit(store, ctx, opts);
  const { meta } = readActiveBundle(store);
  const blockingReasons = statusBlockingReasons(auth.turn_budget, ctx.endpoint);
  const telemetry = statusAttentionTelemetry(store, ctx, auth.scope_key, opts.attention === true, opts.receipt === true);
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
    pending_applies: telemetry.pending.length,
    attention_failures: telemetry.failures,
    ...(opts.caps ? { caps: auth.rights.slice(0, 5) } : {}),
    ...(opts.drift ? { drift: meta.active_bundle_sha === null } : {}),
    ...(telemetry.lastTrace !== null ? { receipt: telemetry.lastTrace } : {}),
  };
  assertTokenCageCore(opts.caps ? "caps" : "status", utf8ByteLenCore(JSON.stringify(view)));
  return { verb: "status", stateModified: false, data: view, nextCommand: "capcli query overview" };
}
