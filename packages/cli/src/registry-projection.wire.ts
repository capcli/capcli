import { inspectPermit, narrowScopeKey, readActiveBundle } from "@capcli/engine";
import { listPendingApplies, loadStagedBundle, parseRegistryJson } from "@capcli/governance";
import { type AuthenticatedPermit, type EngineStoreHandle, type JcsObject, type RegistryJson, createCapcliError } from "@capcli/protocol";
import { parseJcs } from "@capcli/sdk";
import type { AxisFlags } from "@dyffr/contracts";
import { toTurnSyncEntitiesCore } from "./default-views.core";
import { assertInspectFlagApplicabilityCore, normalizeTurnsLimitCore, parseWithinDurationMsCore } from "./flags.core";
import {
  formatCapsResultCore,
  formatDriftCore,
  formatInspectCellCore,
  formatInspectCorrCore,
  formatInspectResourceCore,
  formatInspectSessionCore,
  formatInspectTurnCore,
} from "./format.core";
import { readLatestBundleDirAdapter } from "./fs.adapter";
import {
  type CoveragePermitInput,
  projectCaps,
  projectDrift,
  projectInspectCell,
  projectInspectCellTurns,
  projectInspectCorr,
  projectInspectPermit,
  projectInspectResource,
  projectInspectTurn,
  projectSessionSummary,
  resolveInspectTargetCore,
  resolveStaticInspectTargetCore,
  toJcsObjectCore,
} from "./registry-projection.core";
import {
  readCellSummariesAdapter,
  readCommittedCellJournalRowsAdapter,
  readJournalByCorrScopedAdapter,
  readJournalTurnByIdAdapter,
  readJournalTurnsAdapter,
  readPermitForCoverageAdapter,
  readResourceAmbiguousCountAdapter,
  readSessionJournalRowsAdapter,
} from "./sqlite.adapter";
import { nowMsCliAdapter, stringWidthAdapter } from "./stdio.adapter";
import type { CapsResult, VerbCommandOptions, VerbResult } from "./surface.types";

function readActiveRegistry(store: EngineStoreHandle): RegistryJson | null {
  const { bundle } = readActiveBundle(store);
  return bundle !== null ? parseRegistryJson(bundle.registry_json) : null;
}

function toCoveragePermit(auth: AuthenticatedPermit): CoveragePermitInput {
  return { id: auth.id, principal: auth.principal, taint: auth.taint, scope_key: auth.scope_key, rights: auth.rights };
}

function resolveForPermit(store: EngineStoreHandle, auth: AuthenticatedPermit, forPermitId: string | undefined): CoveragePermitInput {
  if (forPermitId === undefined || forPermitId === auth.id) return toCoveragePermit(auth);
  if (auth.principal !== "human") {
    throw createCapcliError("E_SCOPE_DENIED", `--for ${forPermitId} requires human principal`);
  }
  const row = readPermitForCoverageAdapter(store.dbPath, forPermitId);
  if (row === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${forPermitId} not found`);
  const parsed = parseJcs(row.rights_json);
  const rights = Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  return { id: row.id, principal: row.principal, taint: row.taint, scope_key: row.scope_key, rights };
}

function snapshotFrame(text: string, data: object) {
  return { kind: "snapshot" as const, token: null, text, json: JSON.stringify(data) };
}

export function buildCapsSnapshot(
  store: EngineStoreHandle,
  auth: AuthenticatedPermit,
  scopeKey: string,
  opts: VerbCommandOptions,
): { readonly caps: CapsResult; readonly writeSeq: number; readonly activeBundleSha: string } {
  const { meta, bundle } = readActiveBundle(store);
  const registry = bundle !== null ? parseRegistryJson(bundle.registry_json) : null;
  const liveCells = readCellSummariesAdapter(store.dbPath, scopeKey);
  const ambiguousByRes = readResourceAmbiguousCountAdapter(store.dbPath, null, scopeKey);
  const pending = listPendingApplies(store, "pending");
  const caps = projectCaps(registry, toCoveragePermit(auth), liveCells, ambiguousByRes, pending, {
    attentionOnly: Boolean(opts.attention),
    sliceCell: opts.sliceCell,
    sessionId: opts.session,
    scopeKey,
  });
  return { caps, writeSeq: meta.write_seq, activeBundleSha: meta.active_bundle_sha ?? "" };
}

export function runCapsProjection(
  store: EngineStoreHandle,
  _stateDir: string,
  auth: AuthenticatedPermit,
  scopeKey: string,
  opts: VerbCommandOptions,
): VerbResult {
  const { caps } = buildCapsSnapshot(store, auth, scopeKey, opts);
  const text = formatCapsResultCore(caps, stringWidthAdapter);
  const nextCommand = caps.cells[0] !== undefined ? `capcli inspect ${caps.cells[0].id}` : "capcli verify";
  return { verb: "status", stateModified: false, data: toJcsObjectCore(caps), syncFrame: snapshotFrame(text, caps), nextCommand };
}

export function runDriftProjection(store: EngineStoreHandle, stateDir: string): VerbResult {
  const active = readActiveRegistry(store);
  const bundlesDir = `${stateDir}/public/bundles`;
  const latestSha = readLatestBundleDirAdapter(bundlesDir);
  const candidate = latestSha !== null ? loadStagedBundle(bundlesDir, latestSha).registry : null;
  const entries = projectDrift(candidate, active);
  const text = formatDriftCore(entries, stringWidthAdapter);
  const data = toJcsObjectCore({ entries });
  return {
    verb: "status",
    stateModified: false,
    data,
    syncFrame: snapshotFrame(text, data),
    nextCommand: entries.length > 0 ? "capcli verify && capcli apply" : "capcli status --caps",
  };
}

export type InspectProjectionDispatch =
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
  return {
    ...extra,
    scopeKey,
    sinceTs,
    outcome: opts.outcome,
    sessionId: opts.session,
    limit: normalizeTurnsLimitCore(opts.limit),
  };
}

function buildTurnsScopeParams(base: JcsObject, query: ReturnType<typeof buildTurnsQuery>, opts: VerbCommandOptions): JcsObject {
  return {
    ...base,
    limit: query.limit,
    ...(opts.within !== undefined ? { within: opts.within } : {}),
    ...(opts.outcome !== undefined ? { outcome: opts.outcome } : {}),
    ...(opts.session !== undefined ? { session: opts.session } : {}),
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
  if (registry === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
  if (opts.turns) {
    const query = buildTurnsQuery(opts, scopeKey, { cellType: cellId });
    const turns = projectInspectCellTurns(cellId, readJournalTurnsAdapter(store.dbPath, query));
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
  const live = readCellSummariesAdapter(store.dbPath, scopeKey).find((c) => c.cell_type === cellId);
  const committed = readCommittedCellJournalRowsAdapter(store.dbPath, cellId, scopeKey);
  const res = projectInspectCell(registry, cellId, permit, live, committed, scopeKey);
  const text = formatInspectCellCore(res, stringWidthAdapter);
  return {
    kind: "result",
    result: {
      verb: "inspect",
      stateModified: false,
      data: toJcsObjectCore(res),
      syncFrame: snapshotFrame(text, res),
      nextCommand: res.fixtures[0]
        ? `capcli emit ${cellId} --fixture ${res.fixtures[0].name} --dry-run`
        : `capcli inspect ${cellId} --turns`,
    },
  };
}

export function runInspectTargetProjection(
  store: EngineStoreHandle,
  _stateDir: string,
  auth: AuthenticatedPermit,
  target: string,
  opts: VerbCommandOptions,
  sync?: AxisFlags,
): InspectProjectionDispatch {
  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
  const registry = readActiveRegistry(store);
  const staticHit = resolveStaticInspectTargetCore(target, registry);
  const turnRow = staticHit === null ? readJournalTurnByIdAdapter(store.dbPath, target, scopeKey) : null;
  const corrRows =
    staticHit === null && turnRow === null ? readJournalByCorrScopedAdapter(store.dbPath, target, scopeKey, opts.session) : [];
  const resolved = staticHit ?? resolveInspectTargetCore(target, registry, turnRow !== null, corrRows.length > 0);
  assertInspectFlagApplicabilityCore(resolved.kind, opts, sync);
  if (resolved.kind === "view") return { kind: "view", viewId: resolved.viewId, params: resolved.params };
  if (resolved.kind === "view_meta") {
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
  if (resolved.kind === "resource_meta") {
    const spec = registry?.resources[resolved.resourceId];
    if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${resolved.resourceId}`);
    const ambiguous = readResourceAmbiguousCountAdapter(store.dbPath, resolved.resourceId, scopeKey)[resolved.resourceId] ?? 0;
    const res = projectInspectResource(spec, ambiguous);
    const text = formatInspectResourceCore(res, stringWidthAdapter);
    return {
      kind: "result",
      result: {
        verb: "inspect",
        stateModified: false,
        data: toJcsObjectCore(res),
        syncFrame: snapshotFrame(text, res),
        nextCommand: "capcli status --caps",
      },
    };
  }
  if (resolved.kind === "session") {
    const rows = readSessionJournalRowsAdapter(store.dbPath, resolved.sessionId, scopeKey);
    const summary = projectSessionSummary(resolved.sessionId, rows, registry);
    const text = formatInspectSessionCore(summary, stringWidthAdapter);
    return {
      kind: "result",
      result: {
        verb: "inspect",
        stateModified: false,
        data: toJcsObjectCore(summary),
        syncFrame: snapshotFrame(text, summary),
        nextCommand: summary.last_turn_id ? `capcli inspect ${summary.last_turn_id}` : "capcli status --caps",
      },
    };
  }
  if (resolved.kind === "permit") {
    if (resolved.permitId !== auth.id && auth.principal !== "human")
      throw createCapcliError("E_SCOPE_DENIED", `permit ${resolved.permitId} inspection requires human principal`);
    const found = inspectPermit(store, resolved.permitId);
    if (found === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${resolved.permitId} not found`);
    const query = opts.turns ? buildTurnsQuery(opts, scopeKey, { permitId: resolved.permitId }) : undefined;
    const turns =
      query !== undefined ? projectInspectCellTurns(resolved.permitId, readJournalTurnsAdapter(store.dbPath, query)) : undefined;
    const res = projectInspectPermit(found, turns);
    if (turns !== undefined && query !== undefined) {
      return {
        kind: "sync_entities",
        viewId: "turns",
        params: buildTurnsScopeParams({ permit_id: resolved.permitId }, query, opts),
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
  if (resolved.kind === "turn" && turnRow !== null) {
    const res = projectInspectTurn(turnRow, registry);
    const text = formatInspectTurnCore(res, stringWidthAdapter);
    return {
      kind: "result",
      result: {
        verb: "inspect",
        stateModified: false,
        data: toJcsObjectCore(res),
        syncFrame: snapshotFrame(text, res),
        nextCommand: res.next_command,
      },
    };
  }
  if (resolved.kind === "corr") {
    const res = projectInspectCorr(resolved.corrId, corrRows, registry);
    const text = formatInspectCorrCore(res, stringWidthAdapter);
    return {
      kind: "result",
      result: {
        verb: "inspect",
        stateModified: false,
        data: toJcsObjectCore(res),
        syncFrame: snapshotFrame(text, res),
        nextCommand: "capcli status --caps",
      },
    };
  }
  const cellId = resolved.kind === "cell" ? resolved.cellId : target;
  return dispatchCellInspect(store, registry, auth, cellId, scopeKey, opts);
}
