import { matchPermitRightCore, readAmbiguousIoCountsByResource, readCellCountByType, readCommittedTransitionCounts } from "@capcli/engine";
import {
  type AuthenticatedPermit,
  DiagCode,
  type JcsObject,
  type RegistryJson,
  createCapcliError,
  createNoActiveBundleError,
} from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import { parseDurationMs } from "@dyffr/contracts";
import { authorizePermitInspect } from "./auth.wire.js";
import { summarizeCoverage } from "./caps-projection.core.js";
import { projectInspectCell, projectInspectPermit, projectInspectResource } from "./inspect-projection.core.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import { resolveForPermit } from "./registry-projection.wire.js";
import type { SurfaceStore } from "./store.wire.js";
import { normalizeTurnsLimitCore } from "./surface-policy.core.js";
import type { InspectCommandOptions, InspectProjectionDispatch } from "./surface.types.js";

/** --within accepts h/d on top of the dyffr duration grammar (ms|s|m). */
function parseWithinMs(raw: string): number {
  const match = /^([1-9]\d*)(ms|s|m|h|d)$/.exec(raw);
  const minutesPerUnit: Readonly<Record<string, number>> = { h: 60, d: 1440 };
  const factor = match === null ? undefined : minutesPerUnit[match[2] ?? ""];
  const normalized = factor === undefined ? raw : `${Number(match?.[1]) * factor}m`;
  const value = match === null ? null : parseDurationMs(normalized);
  if (value === null || !Number.isFinite(value) || value <= 0)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `invalid --within duration ${raw}; expected <N>(ms|s|m|h|d)`,
      culprit: "caller",
    });
  return value;
}

function buildTurnsViewParams(base: JcsObject, opts: InspectCommandOptions): JcsObject {
  const sinceTs = opts.within !== undefined ? nowMs() - parseWithinMs(opts.within) : undefined;
  return {
    ...base,
    ...(sinceTs !== undefined ? { since_ts: sinceTs } : {}),
    ...(opts.outcome !== undefined ? { outcome: opts.outcome } : {}),
    ...(opts.session !== undefined ? { session_id: opts.session } : {}),
  };
}

function turnsViewDispatch(auth: AuthenticatedPermit, base: JcsObject, opts: InspectCommandOptions): InspectProjectionDispatch {
  if (!matchPermitRightCore(auth.rights, "view:turns"))
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "missing right view:turns" });
  return { kind: "view", viewId: "turns", params: buildTurnsViewParams(base, opts), limit: normalizeTurnsLimitCore(opts.limit) };
}

export function dispatchCellInspect(input: {
  readonly store: SurfaceStore;
  readonly registry: RegistryJson | null;
  readonly auth: AuthenticatedPermit;
  readonly cellId: string;
  readonly scopeKey: string;
  readonly opts: InspectCommandOptions;
}): InspectProjectionDispatch {
  const { store, registry, auth, cellId, scopeKey, opts } = input;
  if (registry === null) throw createNoActiveBundleError(`inspect ${cellId}`);
  if (!matchPermitRightCore(auth.rights, `view:${cellId}`))
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: `missing right view:${cellId}` });
  if (opts.turns) return turnsViewDispatch(auth, { cell_type: cellId }, opts);
  const permit = resolveForPermit(store, auth, opts.forPermit);
  const live = readCellCountByType(store, cellId, scopeKey);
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
      ok: true,
      verb: "inspect",
      stateModified: false,
      data: toJcsObjectCore(res),
      presentation: { kind: "inspect_cell", value: res },
      nextCommand,
    },
  };
}

export function inspectMetaTarget(
  store: SurfaceStore,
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
    return {
      kind: "result",
      result: { ok: true, verb: "inspect", stateModified: false, data, nextCommand: `capcli query ${resolved.viewId}` },
    };
  }
  if (!matchPermitRightCore(auth.rights, `view:resource:${resolved.resourceId}`))
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: `missing right view:resource:${resolved.resourceId}` });
  const spec = registry?.resources[resolved.resourceId];
  if (spec === undefined)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unknown resource ${resolved.resourceId}` });
  const ambiguous = readAmbiguousIoCountsByResource(store, resolved.resourceId, scopeKey)[resolved.resourceId] ?? 0;
  const res = projectInspectResource(spec, ambiguous);
  return {
    kind: "result",
    result: {
      ok: true,
      verb: "inspect",
      stateModified: false,
      data: toJcsObjectCore(res),
      presentation: { kind: "inspect_resource", value: res },
      nextCommand: "capcli status --caps",
    },
  };
}

export function inspectPermitTarget(
  store: SurfaceStore,
  auth: AuthenticatedPermit,
  permitId: string,
  opts: InspectCommandOptions,
): InspectProjectionDispatch {
  const found = authorizePermitInspect(store, auth, permitId);
  if (opts.turns) return turnsViewDispatch(auth, { permit_id: permitId }, opts);
  const res = projectInspectPermit(found);
  return {
    kind: "result",
    result: { ok: true, verb: "inspect", stateModified: false, data: toJcsObjectCore(res), nextCommand: "capcli status --caps" },
  };
}
