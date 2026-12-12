import { type AuthenticatedPermit, type EngineStoreHandle, authenticatePermit, executeViewQuery, readRuntimeMeta } from "@capcli/engine";
import type { RegistryViewEntry } from "@capcli/protocol";
import { getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
import { assertTokenCageCore } from "./format.core";
import { readOptionalTextFileAdapter } from "./fs.adapter";
import { utf8ByteLenAdapter } from "./stdio.adapter";
import type { CapcliVerb, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
import { assertSafeViewIdCore, resolveViewVolatileColsCore } from "./sync-cache.core";

export function runStatusVerb(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): VerbResult {
  const auth: AuthenticatedPermit = authenticatePermit(store, {
    bearerToken: opts.permit ?? ctx.permitToken,
    peerUid: ctx.peerUid,
    hostUid: ctx.hostUid,
  });
  const meta = readRuntimeMeta(store);
  const blockingReasons: string[] = [];
  if (auth.turn_budget <= 0) blockingReasons.push("turn_budget_exhausted");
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
    caps: opts.caps ?? false,
    attention: opts.attention ?? false,
    drift: opts.drift ?? false,
    receipt: opts.receipt ?? false,
    watch: opts.watch ?? false,
  };
  assertTokenCageCore(opts.caps ? "caps" : "status", utf8ByteLenAdapter(JSON.stringify(view)));
  return { verb: "status", stateModified: false, data: view, nextCommand: "capcli query overview" };
}

export function runViewVerb(
  store: EngineStoreHandle,
  verb: CapcliVerb,
  target: string,
  opts: VerbCommandOptions,
  workspaceDir = ".",
  entry?: RegistryViewEntry,
): VerbResult {
  const safeTarget = assertSafeViewIdCore(target);
  const sql = isDefaultViewIdCore(safeTarget)
    ? getDefaultViewsSqlCore()[safeTarget]
    : (readOptionalTextFileAdapter(`${workspaceDir}/views/${safeTarget}.sql`) ?? "");
  const keyCol = entry?.key_col ?? "id";
  const res = executeViewQuery(
    store,
    {
      id: safeTarget,
      sql,
      keyCol,
      keyCell: entry?.key_cell,
      priorityCol: entry?.priority_col,
      optionalParams: entry?.optional_params ?? [],
      fenceCols: entry?.fence_cols ?? [],
      volatileCols: resolveViewVolatileColsCore(entry?.columns ?? []),
    },
    { scopeKey: opts.scopeKey ?? "*", params: {} },
  );
  return {
    verb,
    stateModified: false,
    data: { view: safeTarget },
    entities: res.items,
    keyField: keyCol,
    viewColumns: entry?.columns,
    readEpoch: res.read_epoch,
    nextCommand: "capcli status",
  };
}
