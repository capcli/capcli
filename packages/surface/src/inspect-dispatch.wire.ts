import {
  inspectPermitRow,
  matchPermitRightCore,
  narrowScopeKey,
  readJournalByCorrScoped,
  readJournalTurnById,
  readSessionJournalRows,
  readSignalsByCorrScoped,
} from "@capcli/engine";
import { type AuthenticatedPermit, DiagCode, type JcsObject, type RegistryJson, createCapcliError } from "@capcli/protocol";
import type { AxisFlags } from "@dyffr/contracts";
import { projectInspectCorr, projectInspectTurn, projectSessionSummary } from "./inspect-projection.core.js";
import { resolveInspectTargetCore, resolveStaticInspectTargetCore } from "./inspect-target.core.js";
import { dispatchCellInspect, inspectMetaTarget, inspectPermitTarget } from "./inspect-targets.wire.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import { type SurfaceStore, readActiveRegistryJson } from "./store.wire.js";
import { assertInspectFlagApplicabilityCore } from "./surface-policy.core.js";
import type { InspectCommandOptions, InspectProjectionDispatch } from "./surface.types.js";

function dispatchViewInspect(auth: AuthenticatedPermit, viewId: string, params: JcsObject): InspectProjectionDispatch {
  if (!matchPermitRightCore(auth.rights, `view:${viewId}`)) {
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: `missing right view:${viewId}` });
  }
  return { kind: "view", viewId, params };
}

function dispatchSessionInspect(
  store: SurfaceStore,
  registry: RegistryJson | null,
  auth: AuthenticatedPermit,
  sessionId: string,
  scopeKey: string,
): InspectProjectionDispatch {
  if (!matchPermitRightCore(auth.rights, "view:turns"))
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "missing right view:turns" });
  const summary = projectSessionSummary(sessionId, readSessionJournalRows(store, sessionId, scopeKey), registry);
  const nextCommand = summary.last_turn_id ? `capcli inspect ${summary.last_turn_id}` : "capcli status --caps";
  return {
    kind: "result",
    result: {
      ok: true,
      verb: "inspect",
      stateModified: false,
      data: toJcsObjectCore(summary),
      presentation: { kind: "inspect_session", value: summary },
      nextCommand,
    },
  };
}

function dispatchTurnInspect(
  store: SurfaceStore,
  registry: RegistryJson | null,
  auth: AuthenticatedPermit,
  turnId: string,
  turnRow: ReturnType<typeof readJournalTurnById>,
): InspectProjectionDispatch {
  if (turnRow === null) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `turn ${turnId} not found` });
  if (
    !matchPermitRightCore(auth.rights, "view:turns") &&
    (turnRow.cell_type.length === 0 || !matchPermitRightCore(auth.rights, `view:${turnRow.cell_type}`))
  ) {
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "missing right view:turns" });
  }
  const targetPermit = turnRow.permit_id === auth.id || auth.scope_key === "*" ? inspectPermitRow(store, turnRow.permit_id) : null;
  const res = projectInspectTurn(turnRow, registry, targetPermit);
  return {
    kind: "result",
    result: {
      ok: true,
      verb: "inspect",
      stateModified: false,
      data: toJcsObjectCore(res),
      presentation: { kind: "inspect_turn", value: res },
      nextCommand: res.next_command,
    },
  };
}

function dispatchCorrInspect(
  registry: RegistryJson | null,
  auth: AuthenticatedPermit,
  corrId: string,
  corrRows: ReturnType<typeof readJournalByCorrScoped>,
  corrSignals: ReturnType<typeof readSignalsByCorrScoped>,
): InspectProjectionDispatch {
  if (!matchPermitRightCore(auth.rights, "view:turns"))
    throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "missing right view:turns" });
  const res = projectInspectCorr(corrId, corrRows, registry, corrSignals);
  return {
    kind: "result",
    result: {
      ok: true,
      verb: "inspect",
      stateModified: false,
      data: toJcsObjectCore(res),
      presentation: { kind: "inspect_corr", value: res },
      nextCommand: "capcli status --caps",
    },
  };
}

function readInspectRows(
  store: SurfaceStore,
  target: string,
  scopeKey: string,
  session: string | undefined,
  hasStaticHit: boolean,
): {
  readonly turnRow: ReturnType<typeof readJournalTurnById>;
  readonly corrRows: ReturnType<typeof readJournalByCorrScoped>;
  readonly corrSignals: ReturnType<typeof readSignalsByCorrScoped>;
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
  store: SurfaceStore,
  auth: AuthenticatedPermit,
  target: string,
  opts: InspectCommandOptions,
  sync?: AxisFlags,
): InspectProjectionDispatch {
  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
  const registry = readActiveRegistryJson(store);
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
      return dispatchCellInspect({ store, registry, auth, cellId: resolved.cellId, scopeKey, opts });
  }
}
