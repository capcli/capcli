import {
  authorizeRight,
  inspectPermit,
  narrowScopeKey,
  readActiveBundle,
  readCellSummariesAdapter,
  readCellSummaryByTypeAdapter,
  readCommittedTransitionCountsAdapter,
  readJournalByCorrScopedAdapter,
  readJournalTurnByIdAdapter,
  readJournalTurnsAdapter,
  readResourceAmbiguousCountAdapter,
  readSessionJournalRowsAdapter,
} from "@capcli/engine";
import { listPendingApplies, loadStagedBundle } from "@capcli/governance";
import {
  type AuthenticatedPermit,
  type EngineStoreHandle,
  type JcsObject,
  type RegistryJson,
  createCapcliError,
  createNoActiveBundleError,
} from "@capcli/protocol";
import type { AxisFlags } from "@dyffr/contracts";
import { projectCaps, projectDrift, summarizeCoverage } from "./caps-projection.core";
import { toJcsObjectCore } from "./jcs-payload.core";
import { toTurnSyncEntitiesCore } from "./caps-sync.core";
import { readLatestBundleDirAdapter } from "./fs.adapter";
import { parseRegistryWireJsonCore } from "./registry-wire.core";
import {
  projectInspectCell,
  projectInspectCellTurns,
  projectInspectCorr,
  projectInspectPermit,
  projectInspectResource,
  projectInspectTurn,
  projectSessionSummary,
  resolveInspectTargetCore,
  resolveStaticInspectTargetCore,
} from "./inspect-projection.core";
import type { CapsResult, CoveragePermitInput } from "./projection.types";
import { nowMsCliAdapter } from "./runtime.adapter";
import { assertInspectFlagApplicabilityCore, normalizeTurnsLimitCore, parseWithinDurationMsCore } from "./surface-policy.core";
import type { VerbCommandOptions, VerbResult } from "./surface.types";

function toCoveragePermit(auth: AuthenticatedPermit): CoveragePermitInput {
  return { id: auth.id, principal: auth.principal, taint: auth.taint, scope_key: auth.scope_key, rights: auth.rights };
}

function readActiveRegistryWireJson(store: EngineStoreHandle): RegistryJson | null {
  const { bundle } = readActiveBundle(store);
  return bundle !== null ? parseRegistryWireJsonCore(bundle.registry_json) : null;
}

function resolveForPermit(store: EngineStoreHandle, auth: AuthenticatedPermit, forPermitId: string | undefined): CoveragePermitInput {
  if (forPermitId === undefined || forPermitId === auth.id) return toCoveragePermit(auth);
  if (auth.principal !== "human") {
    throw createCapcliError("E_SCOPE_DENIED", `--for ${forPermitId} requires human principal`);
  }
  const row = inspectPermit(store, forPermitId);
  if (row === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${forPermitId} not found`);
  if (auth.scope_key !== "*" && row.scope_key !== auth.scope_key) {
    throw createCapcliError("E_SCOPE_DENIED", `permit ${forPermitId} outside scope`);
  }
  return { id: row.id, principal: row.principal, taint: row.taint, scope_key: row.scope_key, rights: row.rights };
}

export function buildCapsSnapshot(
  store: EngineStoreHandle,
  auth: AuthenticatedPermit,
  scopeKey: string,
  opts: VerbCommandOptions,
): { readonly caps: CapsResult; readonly writeSeq: number; readonly activeBundleSha: string } {
  const { meta } = readActiveBundle(store);
  const registry = readActiveRegistryWireJson(store);
  const liveCells = readCellSummariesAdapter(store, scopeKey);
  const ambiguousByRes = readResourceAmbiguousCountAdapter(store, null, scopeKey);
  const pending = auth.scope_key === "*" ? listPendingApplies(store, "pending") : [];
  const caps = projectCaps(
    registry,
    toCoveragePermit(auth),
    liveCells,
    ambiguousByRes,
    pending,
    { attentionOnly: Boolean(opts.attention), sliceCell: opts.sliceCell, sessionId: opts.session, scopeKey },
    authorizeRight,
  );
  return { caps, writeSeq: meta.write_seq, activeBundleSha: meta.active_bundle_sha ?? "" };
}

export function runCapsProjection(
  store: EngineStoreHandle,
  auth: AuthenticatedPermit,
  scopeKey: string,
  opts: VerbCommandOptions,
): VerbResult {
  const { caps } = buildCapsSnapshot(store, auth, scopeKey, opts);
  const nextCommand = caps.cells[0] !== undefined ? `capcli inspect ${caps.cells[0].id}` : "capcli verify";
  return { verb: "status", stateModified: false, data: toJcsObjectCore(caps), presentation: { kind: "caps", value: caps }, nextCommand };
}

export function runDriftProjection(store: EngineStoreHandle, stateDir: string, auth: AuthenticatedPermit): VerbResult {
  if (!authorizeRight(auth.rights, "view:drift") && !authorizeRight(auth.rights, "verify"))
    throw createCapcliError("E_PERMISSION_DENIED", "missing right view:drift");
  const active = readActiveRegistryWireJson(store);
  const bundlesDir = `${stateDir}/public/bundles`;
  const latestSha = readLatestBundleDirAdapter(bundlesDir);
  const candidate = latestSha !== null ? loadStagedBundle(bundlesDir, latestSha).registry : null;
  const entries = projectDrift(candidate, active);
  return {
    verb: "status",
    stateModified: false,
    data: toJcsObjectCore({ entries }),
    presentation: { kind: "drift", value: entries },
    nextCommand: entries.length > 0 ? "capcli verify && capcli apply" : "capcli status --caps",
  };
}

type InspectProjectionDispatch =
  | { readonly kind: "result"; readonly result: VerbResult }
  | { readonly kind: "view"; readonly viewId: string; readonly params: JcsObject }
  | {
      readonly kind: "sync_entities";
      readonly viewId: "turns";
      readonly params: JcsObject;
      readonly data: JcsObject;
      readonly items: readonly JcsObject[];
      readonly nextCommand: string;
    };

function buildTurnsQuery(opts: VerbCommandOptions, scopeKey: string, extra: { readonly cellType?: string; readonly permitId?: string }) {
  const sinceTs = opts.within !== undefined ? nowMsCliAdapter() - parseWithinDurationMsCore(opts.within) : undefined;
  return { ...extra, scopeKey, sinceTs, outcome: opts.outcome, sessionId: opts.session, limit: normalizeTurnsLimitCore(opts.limit) };
}

function buildTurnsScopeParams(base: JcsObject, query: ReturnType<typeof buildTurnsQuery>, opts: VerbCommandOptions): JcsObject {
  return {
    ...base,
    ...(query.sinceTs !== undefined ? { since_ts: query.sinceTs } : {}),
    ...(opts.outcome !== undefined ? { outcome: opts.outcome } : {}),
    ...(opts.session !== undefined ? { session_id: opts.session } : {}),
  };
}

function dispatchCellInspect(
  store: EngineStoreHandle,
  registry: RegistryJson | null,
  auth: AuthenticatedPermit,
  cellId: string,
  scopeKey: string,
  opts: VerbCommandOptions,
): InspectProjectionDispatch {
  if (registry === null) throw createNoActiveBundleError(`inspect ${cellId}`);
  if (!authorizeRight(auth.rights, `view:${cellId}`)) throw createCapcliError("E_PERMISSION_DENIED", `missing right view:${cellId}`);
  if (opts.turns) {
    if (!authorizeRight(auth.rights, "view:turns")) throw createCapcliError("E_PERMISSION_DENIED", "missing right view:turns");
    const query = buildTurnsQuery(opts, scopeKey, { cellType: cellId });
    const turns = projectInspectCellTurns(cellId, readJournalTurnsAdapter(store, query));
    const nextCommand = turns.turns[0] ? `capcli inspect ${turns.turns[0].turn_id}` : `capcli inspect ${cellId}`;
    return {
      kind: "sync_entities",
      viewId: "turns",
      params: buildTurnsScopeParams({ cell_type: cellId }, query, opts),
      data: toJcsObjectCore(turns),
      items: toTurnSyncEntitiesCore(turns),
      nextCommand,
    };
  }
  const permit = resolveForPermit(store, auth, opts.forPermit);
  const live = readCellSummaryByTypeAdapter(store, cellId, scopeKey);
  const observed = readCommittedTransitionCountsAdapter(store, cellId, scopeKey);
  const cellEntry = registry.cells[cellId];
  if (cellEntry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown cell ${cellId}`);
  const cov = summarizeCoverage(permit, cellId, cellEntry, authorizeRight, scopeKey);
  const res = projectInspectCell(registry, cellId, permit.id, cov, live, observed);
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

function inspectMetaTarget(
  store: EngineStoreHandle,
  registry: RegistryJson | null,
  auth: AuthenticatedPermit,
  resolved: { readonly kind: "view_meta"; readonly viewId: string } | { readonly kind: "resource_meta"; readonly resourceId: string },
  scopeKey: string,
): InspectProjectionDispatch {
  if (resolved.kind === "view_meta") {
    if (!authorizeRight(auth.rights, `view:${resolved.viewId}`))
      throw createCapcliError("E_PERMISSION_DENIED", `missing right view:${resolved.viewId}`);
    const entry = registry?.views[resolved.viewId];
    if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view ${resolved.viewId}`);
    const data = {
      id: resolved.viewId,
      key_col: entry.key_col,
      ...(entry.key_cell ? { key_cell: entry.key_cell } : {}),
      fence_cols: entry.fence_cols,
    };
    return { kind: "result", result: { verb: "inspect", stateModified: false, data, nextCommand: `capcli query ${resolved.viewId}` } };
  }
  if (!authorizeRight(auth.rights, `view:resource:${resolved.resourceId}`))
    throw createCapcliError("E_PERMISSION_DENIED", `missing right view:resource:${resolved.resourceId}`);
  const spec = registry?.resources[resolved.resourceId];
  if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${resolved.resourceId}`);
  const ambiguous = readResourceAmbiguousCountAdapter(store, resolved.resourceId, scopeKey)[resolved.resourceId] ?? 0;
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

function inspectPermitTarget(
  store: EngineStoreHandle,
  auth: AuthenticatedPermit,
  permitId: string,
  scopeKey: string,
  opts: VerbCommandOptions,
): InspectProjectionDispatch {
  if (permitId !== auth.id && auth.principal !== "human") {
    throw createCapcliError("E_SCOPE_DENIED", `permit ${permitId} inspection requires human principal`);
  }
  const found = inspectPermit(store, permitId);
  if (found === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${permitId} not found`);
  if (permitId !== auth.id && auth.scope_key !== "*" && found.scope_key !== auth.scope_key) {
    throw createCapcliError("E_SCOPE_DENIED", `permit ${permitId} outside scope`);
  }
  const query = opts.turns ? buildTurnsQuery(opts, scopeKey, { permitId }) : undefined;
  const turns = query !== undefined ? projectInspectCellTurns(permitId, readJournalTurnsAdapter(store, query)) : undefined;
  if (turns !== undefined && !authorizeRight(auth.rights, "view:turns"))
    throw createCapcliError("E_PERMISSION_DENIED", "missing right view:turns");
  const res = projectInspectPermit(found, turns);
  if (turns !== undefined && query !== undefined) {
    return {
      kind: "sync_entities",
      viewId: "turns",
      params: buildTurnsScopeParams({ permit_id: permitId }, query, opts),
      data: toJcsObjectCore(res),
      items: toTurnSyncEntitiesCore(turns),
      nextCommand: "capcli status --caps",
    };
  }
  return {
    kind: "result",
    result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), nextCommand: "capcli status --caps" },
  };
}

export function runInspectTargetProjection(
  store: EngineStoreHandle,
  auth: AuthenticatedPermit,
  target: string,
  opts: VerbCommandOptions,
  sync?: AxisFlags,
): InspectProjectionDispatch {
  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
  const registry = readActiveRegistryWireJson(store);
  const staticHit = resolveStaticInspectTargetCore(target, registry);
  const turnRow = staticHit === null ? readJournalTurnByIdAdapter(store, target, scopeKey) : null;
  const corrRows = staticHit === null && turnRow === null ? readJournalByCorrScopedAdapter(store, target, scopeKey, opts.session) : [];
  const resolved = resolveInspectTargetCore(target, registry, turnRow !== null, corrRows.length > 0, staticHit);
  assertInspectFlagApplicabilityCore(resolved.kind, opts, sync);
  switch (resolved.kind) {
    case "view":
      if (!authorizeRight(auth.rights, `view:${resolved.viewId}`)) {
        throw createCapcliError("E_PERMISSION_DENIED", `missing right view:${resolved.viewId}`);
      }
      return { kind: "view", viewId: resolved.viewId, params: resolved.params };
    case "view_meta":
    case "resource_meta":
      return inspectMetaTarget(store, registry, auth, resolved, scopeKey);
    case "permit":
      return inspectPermitTarget(store, auth, resolved.permitId, scopeKey, opts);
    case "session": {
      if (!authorizeRight(auth.rights, "view:turns")) throw createCapcliError("E_PERMISSION_DENIED", "missing right view:turns");
      const summary = projectSessionSummary(resolved.sessionId, readSessionJournalRowsAdapter(store, resolved.sessionId, scopeKey), registry);
      const nextCommand = summary.last_turn_id ? `capcli inspect ${summary.last_turn_id}` : "capcli status --caps";
      return {
        kind: "result",
        result: {
          verb: "inspect",
          stateModified: false,
          data: toJcsObjectCore(summary),
          presentation: { kind: "inspect_session", value: summary },
          nextCommand,
        },
      };
    }
    case "turn": {
      if (turnRow === null) throw createCapcliError("E_CONTRACT_VIOLATION", `turn ${resolved.turnId} not found`);
      if (
        !authorizeRight(auth.rights, "view:turns") &&
        (turnRow.cell_type.length === 0 || !authorizeRight(auth.rights, `view:${turnRow.cell_type}`))
      ) {
        throw createCapcliError("E_PERMISSION_DENIED", "missing right view:turns");
      }
      const targetPermit = turnRow.permit_id === auth.id || auth.scope_key === "*" ? inspectPermit(store, turnRow.permit_id) : null;
      const res = projectInspectTurn(turnRow, registry, targetPermit);
      return {
        kind: "result",
        result: {
          verb: "inspect",
          stateModified: false,
          data: toJcsObjectCore(res),
          presentation: { kind: "inspect_turn", value: res },
          nextCommand: res.next_command,
        },
      };
    }
    case "corr": {
      if (!authorizeRight(auth.rights, "view:turns")) throw createCapcliError("E_PERMISSION_DENIED", "missing right view:turns");
      const res = projectInspectCorr(resolved.corrId, corrRows, registry);
      return {
        kind: "result",
        result: {
          verb: "inspect",
          stateModified: false,
          data: toJcsObjectCore(res),
          presentation: { kind: "inspect_corr", value: res },
          nextCommand: "capcli status --caps",
        },
      };
    }
    case "cell":
      return dispatchCellInspect(store, registry, auth, resolved.cellId, scopeKey, opts);
  }
}
