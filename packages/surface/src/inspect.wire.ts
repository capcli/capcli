import {
  type EngineStore,
  type JournalRow,
  inspectPermitRow,
  narrowScopeKey,
  readActiveRegistry,
  readAmbiguousIoCountsByResource,
  readCellCountByType,
  readCommittedTransitionCounts,
  readJournalByCorrScoped,
  readJournalTurnById,
  readSessionJournalRows,
  readSignalsByCorrScoped,
} from "@capcli/engine";
import {
  type AuthenticatedPermit,
  DiagCode,
  type InspectCommandOptions,
  type InspectCorrSignal,
  type JcsObject,
  type RegistryJson,
  type SurfacePresentation,
  matchPermitRightCore,
  parseDurationMsCore,
  stripUndefined,
} from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import type { AxisFlags } from "@dyffr/contracts";
import { authorizePermitInspect } from "./bus.wire.js";
import {
  projectInspectCell,
  projectInspectCorr,
  projectInspectPermit,
  projectInspectResource,
  projectInspectTurn,
  projectSessionSummary,
  resolveInspectTargetCore,
  resolveStaticInspectTargetCore,
} from "./inspect.core.js";
import { assertInspectFlagApplicabilityCore, fail, normalizeTurnsLimitCore } from "./policy.core.js";
import { summarizeCoverage } from "./projection.core.js";
import { toCoveragePermit } from "./projection.wire.js";
import type { CoveragePermitInput, InspectProjectionDispatch } from "./surface.types.js";

function resolveForPermit(store: EngineStore, auth: AuthenticatedPermit, forPermitId: string | undefined): CoveragePermitInput {
  if (forPermitId === undefined || forPermitId === auth.id) return toCoveragePermit(auth);
  if (auth.principal !== "human") {
    fail(DiagCode.E_PERMISSION_DENIED, `--for ${forPermitId} requires human principal`);
  }
  const row = inspectPermitRow(store, forPermitId);
  if (row === null) fail(DiagCode.E_CONTRACT_VIOLATION, `permit ${forPermitId} not found`);
  if (auth.scope_key !== "*" && row.scope_key !== auth.scope_key) {
    fail(DiagCode.E_SCOPE_DENIED, `permit ${forPermitId} outside scope`);
  }
  return { id: row.id, principal: row.principal, taint: row.taint, scope_key: row.scope_key, rights: row.rights };
}

function assertInspectRight(auth: AuthenticatedPermit, right: string): void {
  if (!matchPermitRightCore(auth.rights, right)) fail(DiagCode.E_PERMISSION_DENIED, `missing right ${right}`);
}

function inspectResultDispatch<T extends Partial<Record<keyof T, unknown>>>(
  value: T,
  presentation: SurfacePresentation | undefined,
  next_command: string,
): InspectProjectionDispatch {
  return {
    kind: "result",
    result: {
      ok: true,
      verb: "inspect",
      state_modified: false,
      data: stripUndefined(value),
      ...(presentation !== undefined ? { presentation } : {}),
      next_command,
    },
  };
}

function parseWithinMs(raw: string): number {
  const match = /^([1-9]\d*)(ms|s|m|h|d)$/.exec(raw);
  const minutesPerUnit: Readonly<Record<string, number>> = { h: 60, d: 1440 };
  const factor = match === null ? undefined : minutesPerUnit[match[2] ?? ""];
  const normalized = factor === undefined ? raw : `${Number(match?.[1]) * factor}m`;
  const value = match === null ? null : parseDurationMsCore(normalized);
  if (value === null || !Number.isFinite(value) || value <= 0)
    fail(DiagCode.E_CONTRACT_VIOLATION, `invalid --within duration ${raw}; expected <N>(ms|s|m|h|d)`, { culprit: "caller" });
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
  assertInspectRight(auth, "view:turns");
  return { kind: "view", viewId: "turns", params: buildTurnsViewParams(base, opts), limit: normalizeTurnsLimitCore(opts.limit) };
}

function dispatchCellInspect(input: {
  readonly store: EngineStore;
  readonly registry: RegistryJson | null;
  readonly auth: AuthenticatedPermit;
  readonly cellId: string;
  readonly scope_key: string;
  readonly opts: InspectCommandOptions;
}): InspectProjectionDispatch {
  const { store, registry, auth, cellId, scope_key: scopeKey, opts } = input;
  if (registry === null)
    fail(DiagCode.E_NEEDS_INPUT, `no active bundle for inspect ${cellId}; run capcli verify && capcli apply`, { culprit: "caller" });
  assertInspectRight(auth, `view:${cellId}`);
  if (opts.turns) return turnsViewDispatch(auth, { cell_type: cellId }, opts);
  const permit = resolveForPermit(store, auth, opts.for_permit);
  const live = readCellCountByType(store, cellId, scopeKey);
  const observed = readCommittedTransitionCounts(store, cellId, scopeKey);
  const cellEntry = registry.cells[cellId];
  if (cellEntry === undefined) fail(DiagCode.E_CONTRACT_VIOLATION, `unknown cell ${cellId}`);
  const cov = summarizeCoverage(permit, cellId, cellEntry, matchPermitRightCore, scopeKey);
  const res = projectInspectCell({ registry, cellId, permitId: permit.id, cov, live, observed });
  const next_command = res.fixtures[0]
    ? `capcli emit ${cellId} --fixture ${res.fixtures[0].name} --dry-run`
    : `capcli inspect ${cellId} --turns`;
  return inspectResultDispatch(res, { kind: "inspect_cell", value: res }, next_command);
}

function inspectMetaTarget(
  store: EngineStore,
  registry: RegistryJson | null,
  auth: AuthenticatedPermit,
  resolved: { readonly kind: "view_meta"; readonly viewId: string } | { readonly kind: "resource_meta"; readonly resourceId: string },
  scopeKey: string,
): InspectProjectionDispatch {
  if (resolved.kind === "view_meta") {
    assertInspectRight(auth, `view:${resolved.viewId}`);
    const entry = registry?.views[resolved.viewId];
    if (entry === undefined) fail(DiagCode.E_CONTRACT_VIOLATION, `unknown view ${resolved.viewId}`);
    const data = {
      id: resolved.viewId,
      key_col: entry.key_col,
      ...(entry.key_cell ? { key_cell: entry.key_cell } : {}),
      fence_cols: entry.fence_cols,
    };
    return inspectResultDispatch(data, undefined, `capcli query ${resolved.viewId}`);
  }
  assertInspectRight(auth, `view:resource:${resolved.resourceId}`);
  const spec = registry?.resources[resolved.resourceId];
  if (spec === undefined) fail(DiagCode.E_CONTRACT_VIOLATION, `unknown resource ${resolved.resourceId}`);
  const ambiguous = readAmbiguousIoCountsByResource(store, resolved.resourceId, scopeKey)[resolved.resourceId] ?? 0;
  const res = projectInspectResource(spec, ambiguous);
  return inspectResultDispatch(res, { kind: "inspect_resource", value: res }, "capcli status --caps");
}

function inspectPermitTarget(
  store: EngineStore,
  auth: AuthenticatedPermit,
  permitId: string,
  opts: InspectCommandOptions,
): InspectProjectionDispatch {
  const found = authorizePermitInspect(store, auth, permitId);
  if (opts.turns) return turnsViewDispatch(auth, { permit_id: permitId }, opts);
  const res = projectInspectPermit(found);
  return inspectResultDispatch(res, undefined, "capcli status --caps");
}

function dispatchViewInspect(auth: AuthenticatedPermit, viewId: string, params: JcsObject): InspectProjectionDispatch {
  assertInspectRight(auth, `view:${viewId}`);
  return { kind: "view", viewId, params };
}

function dispatchSessionInspect(
  store: EngineStore,
  registry: RegistryJson | null,
  auth: AuthenticatedPermit,
  sessionId: string,
  scopeKey: string,
): InspectProjectionDispatch {
  assertInspectRight(auth, "view:turns");
  const summary = projectSessionSummary(sessionId, readSessionJournalRows(store, sessionId, scopeKey), registry);
  const next_command = summary.last_turn_id ? `capcli inspect ${summary.last_turn_id}` : "capcli status --caps";
  return inspectResultDispatch(summary, { kind: "inspect_session", value: summary }, next_command);
}

function dispatchTurnInspect(
  store: EngineStore,
  registry: RegistryJson | null,
  auth: AuthenticatedPermit,
  turnId: string,
  turnRow: JournalRow | null,
): InspectProjectionDispatch {
  if (turnRow === null) fail(DiagCode.E_CONTRACT_VIOLATION, `turn ${turnId} not found`);
  if (
    !matchPermitRightCore(auth.rights, "view:turns") &&
    (turnRow.cell_type.length === 0 || !matchPermitRightCore(auth.rights, `view:${turnRow.cell_type}`))
  ) {
    fail(DiagCode.E_PERMISSION_DENIED, "missing right view:turns");
  }
  const targetPermit = turnRow.permit_id === auth.id || auth.scope_key === "*" ? inspectPermitRow(store, turnRow.permit_id) : null;
  const res = projectInspectTurn(turnRow, registry, targetPermit);
  return inspectResultDispatch(res, { kind: "inspect_turn", value: res }, res.next_command);
}

function dispatchCorrInspect(
  registry: RegistryJson | null,
  auth: AuthenticatedPermit,
  corrId: string,
  corrRows: readonly JournalRow[],
  corrSignals: readonly InspectCorrSignal[],
): InspectProjectionDispatch {
  assertInspectRight(auth, "view:turns");
  const res = projectInspectCorr(corrId, corrRows, registry, corrSignals);
  return inspectResultDispatch(res, { kind: "inspect_corr", value: res }, "capcli status --caps");
}

function readInspectRows(
  store: EngineStore,
  target: string,
  scopeKey: string,
  session: string | undefined,
  hasStaticHit: boolean,
): {
  readonly turnRow: JournalRow | null;
  readonly corrRows: readonly JournalRow[];
  readonly corrSignals: readonly InspectCorrSignal[];
} {
  const turnRow = hasStaticHit ? null : readJournalTurnById(store, target, scopeKey);
  const isCorr = !hasStaticHit && turnRow === null;
  return {
    turnRow,
    corrRows: isCorr ? readJournalByCorrScoped(store, target, scopeKey, session) : [],
    corrSignals: isCorr ? readSignalsByCorrScoped(store, target, scopeKey) : [],
  };
}

export function runInspectTargetProjection(
  store: EngineStore,
  auth: AuthenticatedPermit,
  target: string,
  opts: InspectCommandOptions,
  sync?: AxisFlags,
): InspectProjectionDispatch {
  const scopeKey = narrowScopeKey(auth.scope_key, opts.scope_key);
  const registry = readActiveRegistry(store);
  const staticHit = resolveStaticInspectTargetCore(target, registry);
  const { turnRow, corrRows, corrSignals } = readInspectRows(store, target, scopeKey, opts.session, staticHit !== null);
  const resolved = resolveInspectTargetCore(target, registry, turnRow !== null, corrRows.length > 0 || corrSignals.length > 0, staticHit);
  assertInspectFlagApplicabilityCore(resolved.kind, opts, sync);
  switch (resolved.kind) {
    case "view":
      return dispatchViewInspect(auth, resolved.viewId, resolved.params);
    case "view_meta":
    case "resource_meta":
      return inspectMetaTarget(store, registry, auth, resolved, scopeKey);
    case "permit":
      return inspectPermitTarget(store, auth, resolved.permitId, opts);
    case "session":
      return dispatchSessionInspect(store, registry, auth, resolved.sessionId, scopeKey);
    case "turn":
      return dispatchTurnInspect(store, registry, auth, resolved.turnId, turnRow);
    case "corr":
      return dispatchCorrInspect(registry, auth, resolved.corrId, corrRows, corrSignals);
    case "cell":
      return dispatchCellInspect({ store, registry, auth, cellId: resolved.cellId, scope_key: scopeKey, opts });
  }
}
