import { inspectPermit, narrowScopeKey, readActiveBundle } from "@capcli/engine";
import { listPendingApplies, loadStagedBundle, parseRegistryJson } from "@capcli/governance";
import { type AuthenticatedPermit, type EngineStoreHandle, type JcsObject, type RegistryJson, createCapcliError } from "@capcli/protocol";
import { parseJcs } from "@capcli/sdk";
import { assertInspectFlagApplicabilityCore, normalizeTurnsLimitCore, parseWithinDurationMsCore } from "./flags.core";
import {
  formatCapsResultCore,
  formatDriftCore,
  formatInspectCellCore,
  formatInspectCellTurnsCore,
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
import type { InspectTargetResolution, VerbCommandOptions, VerbResult } from "./surface.types";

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

export function runCapsProjection(
  store: EngineStoreHandle,
  _stateDir: string,
  auth: AuthenticatedPermit,
  scopeKey: string,
  opts: VerbCommandOptions,
): VerbResult {
  const registry = readActiveRegistry(store);
  const liveCells = readCellSummariesAdapter(store.dbPath, scopeKey);
  const ambiguousByRes = readResourceAmbiguousCountAdapter(store.dbPath, null, scopeKey);
  const pending = listPendingApplies(store, "pending");
  const caps = projectCaps(registry, toCoveragePermit(auth), liveCells, ambiguousByRes, pending, {
    attentionOnly: Boolean(opts.attention),
    sliceCell: opts.sliceCell,
    sessionId: opts.session,
    scopeKey,
  });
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
  | { readonly kind: "view"; readonly viewId: string; readonly params: Record<string, never> | ReturnType<typeof resolveInspectViewParams> };

function resolveInspectViewParams(res: Extract<InspectTargetResolution, { readonly kind: "view" }>): JcsObject {
  return res.params;
}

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

export function runInspectTargetProjection(
  store: EngineStoreHandle,
  _stateDir: string,
  auth: AuthenticatedPermit,
  target: string,
  opts: VerbCommandOptions,
): InspectProjectionDispatch {
  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
  const registry = readActiveRegistry(store);
  const staticHit = resolveStaticInspectTargetCore(target, registry);
  const turnRow = staticHit === null ? readJournalTurnByIdAdapter(store.dbPath, target, scopeKey) : null;
  const corrRows = staticHit === null && turnRow === null ? readJournalByCorrScopedAdapter(store.dbPath, target, scopeKey, opts.session) : [];
  const resolved = staticHit ?? resolveInspectTargetCore(target, registry, turnRow !== null, corrRows.length > 0);
  assertInspectFlagApplicabilityCore(resolved.kind, opts);
  if (resolved.kind === "view") return { kind: "view", viewId: resolved.viewId, params: resolved.params };
  if (resolved.kind === "pending_applies") {
    const pending = listPendingApplies(store);
    return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore({ pending_applies: pending }), nextCommand: "capcli status" } };
  }
  if (resolved.kind === "view_meta") {
    const entry = registry?.views[resolved.viewId];
    if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view ${resolved.viewId}`);
    const data = { id: resolved.viewId, key_col: entry.key_col, ...(entry.key_cell ? { key_cell: entry.key_cell } : {}), fence_cols: entry.fence_cols };
    return { kind: "result", result: { verb: "inspect", stateModified: false, data, nextCommand: `capcli query ${resolved.viewId}` } };
  }
  if (resolved.kind === "resource_meta") {
    const spec = registry?.resources[resolved.resourceId];
    if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${resolved.resourceId}`);
    const ambiguous = readResourceAmbiguousCountAdapter(store.dbPath, resolved.resourceId, scopeKey)[resolved.resourceId] ?? 0;
    const res = projectInspectResource(spec, ambiguous);
    const text = formatInspectResourceCore(res, stringWidthAdapter);
    return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), syncFrame: snapshotFrame(text, res), nextCommand: "capcli status --caps" } };
  }
  if (resolved.kind === "session") {
    const rows = readSessionJournalRowsAdapter(store.dbPath, resolved.sessionId, scopeKey);
    const summary = projectSessionSummary(resolved.sessionId, rows, registry);
    const text = formatInspectSessionCore(summary, stringWidthAdapter);
    return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(summary), syncFrame: snapshotFrame(text, summary), nextCommand: summary.last_turn_id ? `capcli inspect ${summary.last_turn_id}` : "capcli status --caps" } };
  }
  if (resolved.kind === "permit") {
    if (resolved.permitId !== auth.id && auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `permit ${resolved.permitId} inspection requires human principal`);
    const found = inspectPermit(store, resolved.permitId);
    if (found === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${resolved.permitId} not found`);
    const turns = opts.turns ? projectInspectCellTurns(resolved.permitId, readJournalTurnsAdapter(store.dbPath, buildTurnsQuery(opts, scopeKey, { permitId: resolved.permitId }))) : undefined;
    const res = projectInspectPermit(found, turns);
    const text = turns !== undefined ? formatInspectCellTurnsCore(turns, stringWidthAdapter) : undefined;
    return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), ...(text !== undefined ? { syncFrame: snapshotFrame(text, res) } : {}), nextCommand: "capcli status --caps" } };
  }
  if (resolved.kind === "turn" && turnRow !== null) {
    const res = projectInspectTurn(turnRow, registry);
    const text = formatInspectTurnCore(res, stringWidthAdapter);
    return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), syncFrame: snapshotFrame(text, res), nextCommand: res.next_command } };
  }
  if (resolved.kind === "corr") {
    const res = projectInspectCorr(resolved.corrId, corrRows, registry);
    const text = formatInspectCorrCore(res, stringWidthAdapter);
    return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), syncFrame: snapshotFrame(text, res), nextCommand: "capcli status --caps" } };
  }
  if (registry === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
  const cellId = resolved.kind === "cell" ? resolved.cellId : target;
  if (opts.turns) {
    const turns = projectInspectCellTurns(cellId, readJournalTurnsAdapter(store.dbPath, buildTurnsQuery(opts, scopeKey, { cellType: cellId })));
    const text = formatInspectCellTurnsCore(turns, stringWidthAdapter);
    return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(turns), syncFrame: snapshotFrame(text, turns), nextCommand: turns.turns[0] ? `capcli inspect ${turns.turns[0].turn_id}` : `capcli inspect ${cellId}` } };
  }
  const permit = resolveForPermit(store, auth, opts.forPermit);
  const live = readCellSummariesAdapter(store.dbPath, scopeKey).find((c) => c.cell_type === cellId);
  const committed = readCommittedCellJournalRowsAdapter(store.dbPath, cellId, scopeKey);
  const res = projectInspectCell(registry, cellId, permit, live, committed, scopeKey);
  const text = formatInspectCellCore(res, stringWidthAdapter);
  return { kind: "result", result: { verb: "inspect", stateModified: false, data: toJcsObjectCore(res), syncFrame: snapshotFrame(text, res), nextCommand: res.fixtures[0] ? `capcli emit ${cellId} --fixture ${res.fixtures[0].name} --dry-run` : `capcli inspect ${cellId} --turns` } };
}
