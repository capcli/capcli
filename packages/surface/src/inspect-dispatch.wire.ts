import type { EngineStore } from "@capcli/engine";
import { readActiveRegistry } from "@capcli/engine";
import {
  inspectPermitRow,
  matchPermitRightCore,
  narrowScopeKey,
  readJournalByCorrScoped,
  readJournalTurnById,
  readSessionJournalRows,
  readSignalsByCorrScoped,
} from "@capcli/engine";
import type { InspectCommandOptions } from "@capcli/protocol";
import { type AuthenticatedPermit, DiagCode, type JcsObject, type RegistryJson, createCapcliError } from "@capcli/protocol";
import type { AxisFlags } from "@dyffr/contracts";
import { projectInspectCorr, projectInspectTurn, projectSessionSummary } from "./inspect-projection.core.js";
import { resolveInspectTargetCore, resolveStaticInspectTargetCore } from "./inspect-target.core.js";
import {
  assertInspectRight,
  dispatchCellInspect,
  inspectMetaTarget,
  inspectPermitTarget,
  inspectResultDispatch,
} from "./inspect-targets.wire.js";

import { assertInspectFlagApplicabilityCore } from "./surface-policy.core.js";
import type { InspectProjectionDispatch } from "./surface.types.js";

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
  const nextCommand = summary.last_turn_id ? `capcli inspect ${summary.last_turn_id}` : "capcli status --caps";
  return inspectResultDispatch(summary, { kind: "inspect_session", value: summary }, nextCommand);
}

function dispatchTurnInspect(
  store: EngineStore,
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
  return inspectResultDispatch(res, { kind: "inspect_turn", value: res }, res.next_command);
}

function dispatchCorrInspect(
  registry: RegistryJson | null,
  auth: AuthenticatedPermit,
  corrId: string,
  corrRows: ReturnType<typeof readJournalByCorrScoped>,
  corrSignals: ReturnType<typeof readSignalsByCorrScoped>,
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
  store: EngineStore,
  auth: AuthenticatedPermit,
  target: string,
  opts: InspectCommandOptions,
  sync?: AxisFlags,
): InspectProjectionDispatch {
  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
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
      return dispatchCellInspect({ store, registry, auth, cellId: resolved.cellId, scopeKey, opts });
  }
}
