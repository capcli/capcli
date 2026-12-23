import { matchPermitRightCore, readCellSummaryByType, readCommittedTransitionCounts, readResourceAmbiguousCount } from "@capcli/engine";
import {
  type AuthenticatedPermit,
  DiagCode,
  type EngineStoreHandle,
  type JcsObject,
  type RegistryJson,
  createCapcliError,
  createNoActiveBundleError,
} from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import { authorizePermitInspect } from "./auth.wire.js";
import { summarizeCoverage } from "./caps-projection.core.js";
import { projectInspectCell, projectInspectPermit, projectInspectResource } from "./inspect-projection.core.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import { resolveForPermit } from "./registry-projection.wire.js";
import { normalizeTurnsLimitCore, parseWithinDurationMsCore } from "./surface-policy.core.js";
import type { InspectProjectionDispatch, VerbCommandOptions } from "./surface.types.js";

function buildTurnsViewParams(base: JcsObject, opts: VerbCommandOptions): JcsObject {
  const sinceTs = opts.within !== undefined ? nowMs() - parseWithinDurationMsCore(opts.within) : undefined;
  return {
    ...base,
    ...(sinceTs !== undefined ? { since_ts: sinceTs } : {}),
    ...(opts.outcome !== undefined ? { outcome: opts.outcome } : {}),
    ...(opts.session !== undefined ? { session_id: opts.session } : {}),
  };
}

export function dispatchCellInspect(input: {
  readonly store: EngineStoreHandle;
  readonly registry: RegistryJson | null;
  readonly auth: AuthenticatedPermit;
  readonly cellId: string;
  readonly scopeKey: string;
  readonly opts: VerbCommandOptions;
}): InspectProjectionDispatch {
  const { store, registry, auth, cellId, scopeKey, opts } = input;
  if (registry === null) throw createNoActiveBundleError(`inspect ${cellId}`);
  if (!matchPermitRightCore(auth.rights, `view:${cellId}`))
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: `missing right view:${cellId}` });
  if (opts.turns) {
    if (!matchPermitRightCore(auth.rights, "view:turns"))
      throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "missing right view:turns" });
    return {
      kind: "view",
      viewId: "turns",
      params: buildTurnsViewParams({ cell_type: cellId }, opts),
      limit: normalizeTurnsLimitCore(opts.limit),
    };
  }
  const permit = resolveForPermit(store, auth, opts.forPermit);
  const live = readCellSummaryByType(store, cellId, scopeKey);
  const observed = readCommittedTransitionCounts(store, cellId, scopeKey);
  const cellEntry = registry.cells[cellId];
  if (cellEntry === undefined) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unknown cell ${cellId}` });
  const cov = summarizeCoverage(permit, cellId, cellEntry, matchPermitRightCore, scopeKey);
  const res = projectInspectCell({ registry, cellId, permitId: permit.id, cov, live, observed });
  const nextCommand = res.fixtures[0]
    ? `capcli emit ${cellId} --fixture ${res.fixtures[0].name} --dry-run`
    : `capcli inspect ${cellId} --turns`;
  return {
    kind: "result",
    result: {
      verb: "inspect",
      stateModified: false,
      data: toJcsObjectCore(res),
      presentation: { kind: "inspect_cell", value: res },
      nextCommand,
    },
  };
}

export function inspectMetaTarget(
  store: EngineStoreHandle,
  registry: RegistryJson | null,
  auth: AuthenticatedPermit,
  resolved: { readonly kind: "view_meta"; readonly viewId: string } | { readonly kind: "resource_meta"; readonly resourceId: string },
  scopeKey: string,
): InspectProjectionDispatch {
  if (resolved.kind === "view_meta") {
    if (!matchPermitRightCore(auth.rights, `view:${resolved.viewId}`))
      throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: `missing right view:${resolved.viewId}` });
    const entry = registry?.views[resolved.viewId];
    if (entry === undefined) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unknown view ${resolved.viewId}` });
    const data = {
      id: resolved.viewId,
      key_col: entry.key_col,
      ...(entry.key_cell ? { key_cell: entry.key_cell } : {}),
      fence_cols: entry.fence_cols,
    };
    return { kind: "result", result: { verb: "inspect", stateModified: false, data, nextCommand: `capcli query ${resolved.viewId}` } };
  }
  if (!matchPermitRightCore(auth.rights, `view:resource:${resolved.resourceId}`))
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: `missing right view:resource:${resolved.resourceId}` });
  const spec = registry?.resources[resolved.resourceId];
  if (spec === undefined)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unknown resource ${resolved.resourceId}` });
  const ambiguous = readResourceAmbiguousCount(store, resolved.resourceId, scopeKey)[resolved.resourceId] ?? 0;
  const res = projectInspectResource(spec, ambiguous);
  return {
    kind: "result",
    result: {
      verb: "inspect",
      stateModified: false,
      data: toJcsObjectCore(res),
      presentation: { kind: "inspect_resource", value: res },
      nextCommand: "capcli status --caps",
    },
  };
}

export function inspectPermitTarget(
  store: EngineStoreHandle,
  auth: AuthenticatedPermit,
  permitId: string,
  opts: VerbCommandOptions,
): InspectProjectionDispatch {
  const found = authorizePermitInspect(store, auth, permitId);
  if (opts.turns) {
    if (!matchPermitRightCore(auth.rights, "view:turns"))
      throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "missing right view:turns" });
    return {
      kind: "view",
      viewId: "turns",
      params: buildTurnsViewParams({ permit_id: permitId }, opts),
      limit: normalizeTurnsLimitCore(opts.limit),
    };
  }
  const res = projectInspectPermit(found);
  return {
    kind: "result",
    result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), nextCommand: "capcli status --caps" },
  };
}
