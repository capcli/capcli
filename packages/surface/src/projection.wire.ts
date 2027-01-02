import {
  type EngineStore,
  type ServerSupervisor,
  assertRuntimeEnvConfig,
  assertWorkspaceSystemManifest,
  deriveStateDirFromDbPathCore,
  inspectPermitRow,
  matchPermitRightCore,
  narrowScopeKey,
  readActiveRegistry,
  readAmbiguousIoCountsByResource,
  readCellCountByType,
  readCellCounts,
  readCommittedTransitionCounts,
  readInstanceConfig,
  readJournalByCorrScoped,
  readJournalTurnById,
  readLastJournalRow,
  readRuntimeMeta,
  readSessionJournalRows,
  readSignalsByCorrScoped,
  resolveWorkerSandboxMode,
  withReadonlyViewDb,
} from "@capcli/engine";
import { getDefaultViewsSqlCore, hydrateBundleDir, isDefaultViewIdCore, loadStagedBundle } from "@capcli/governance";
import {
  type AuthenticatedPermit,
  CapcliDomainError,
  type CapsResult,
  DiagCode,
  type InspectCommandOptions,
  type JcsObject,
  type RegistryJson,
  type ServerProjection,
  type StatusCommandOptions,
  type SurfacePresentation,
  type VerbResult,
  type ViewEnvelope,
  type ViewSpec,
  assertSafeId,
  createCapcliError,
  extractErrCode,
  fromEntries,
  objectEntries,
  parseDurationMsCore,
  projectServerHealthCore,
} from "@capcli/protocol";
import { detectStoreIsolation, nowMs, probeWorkerSandbox, readOptionalTextFile, registerShutdownHook } from "@capcli/runtime";
import { buildViewDefinition, executeViewQuery } from "@capcli/sql-view-server";
import type { AxisFlags } from "@dyffr/contracts";
import { startDispatchInterval } from "./daemon-runtime.wire.js";
import { readLatestBundleSha } from "./data.wire.js";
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
import {
  assertInspectFlagApplicabilityCore,
  assertStatusModuleSliceCore,
  fail,
  normalizeTurnsLimitCore,
  parseAfterCursorCore,
  toJcsObjectCore,
  verbOk,
} from "./policy.core.js";
import { projectCaps, projectDrift, summarizeCoverage } from "./projection.core.js";
import {
  authorizePermitInspect,
  createSurfaceBusClient,
  listPendingAppliesForSurface,
  readAttentionForSurface,
  resolveScopedPermit,
  sqlViewQueryViaBus,
} from "./rpc.wire.js";
import type { CoveragePermitInput, InspectProjectionDispatch, SurfaceContext, SyncSnapshotPayload } from "./surface.types.js";

function toCoveragePermit(auth: AuthenticatedPermit): CoveragePermitInput {
  return { id: auth.id, principal: auth.principal, taint: auth.taint, scope_key: auth.scope_key, rights: auth.rights };
}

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

function healthErrorText(err: unknown): string {
  const code = err instanceof CapcliDomainError ? err.diagnostic.code : extractErrCode(err);
  return code ?? DiagCode.E_IO_UPSTREAM;
}

function degradedServerEntry(id: string, commitSeq: number, err: unknown): ServerProjection {
  return { id, status: "down", lag_commit_seq: commitSeq, quarantined_count: 0, degraded: true, health_error: healthErrorText(err) };
}

function configuredServerIds(store: EngineStore): { readonly ids: readonly string[]; readonly configError?: unknown } {
  try {
    const configured = readInstanceConfig(store).servers;
    return { ids: [...new Set(["io", "sql_view", ...configured.map((server) => server.id)])] };
  } catch (err) {
    return { ids: ["io", "sql_view"], configError: err };
  }
}

export async function readServerProjections(store: EngineStore, supervisor?: ServerSupervisor): Promise<readonly ServerProjection[]> {
  const meta = readRuntimeMeta(store);
  if (supervisor !== undefined) {
    try {
      return await supervisor.projections();
    } catch (err) {
      return configuredServerIds(store).ids.map((id) => degradedServerEntry(id, meta.commit_seq, err));
    }
  }
  const { ids, configError } = configuredServerIds(store);
  let bus: ReturnType<typeof createSurfaceBusClient>;
  try {
    bus = createSurfaceBusClient(deriveStateDirFromDbPathCore(store.dbPath), 500);
  } catch (err) {
    return ids.map((id) => degradedServerEntry(id, meta.commit_seq, err));
  }
  return Promise.all(
    ids.map(async (id): Promise<ServerProjection> => {
      try {
        const health = await bus.health({ server_id: id });
        return {
          ...projectServerHealthCore(id, health, meta.commit_seq),
          ...(configError !== undefined ? { health_error: healthErrorText(configError) } : {}),
        };
      } catch (err) {
        return degradedServerEntry(id, meta.commit_seq, err);
      }
    }),
  );
}

export async function buildCapsSnapshot(
  store: EngineStore,
  auth: AuthenticatedPermit,
  scopeKey: string,
  opts: StatusCommandOptions,
  supervisor?: ServerSupervisor,
  limit?: number,
): Promise<{ readonly caps: CapsResult; readonly writeSeq: number; readonly activeBundleSha: string }> {
  const meta = readRuntimeMeta(store);
  const registry = readActiveRegistry(store);
  const liveCells = readCellCounts(store, scopeKey);
  const ambiguousByRes = readAmbiguousIoCountsByResource(store, null, scopeKey);
  const pending = auth.scope_key === "*" ? listPendingAppliesForSurface(store) : [];
  const servers = await readServerProjections(store, supervisor);
  const caps = projectCaps({
    registry,
    permit: toCoveragePermit(auth),
    liveCells,
    ambiguousByResource: ambiguousByRes,
    pendingApplies: pending,
    servers,
    opts: { attentionOnly: Boolean(opts.attention), slice: opts.slice, module: opts.module, sessionId: opts.session, scopeKey, limit },
    matchRight: matchPermitRightCore,
  });
  return { caps, writeSeq: meta.write_seq, activeBundleSha: meta.active_bundle_sha ?? "" };
}

async function runCapsProjection(
  store: EngineStore,
  auth: AuthenticatedPermit,
  scopeKey: string,
  opts: StatusCommandOptions,
  supervisor?: ServerSupervisor,
): Promise<VerbResult> {
  const { caps } = await buildCapsSnapshot(store, auth, scopeKey, opts, supervisor);
  const next_command = caps.cells[0] !== undefined ? `capcli inspect ${caps.cells[0].id}` : "capcli verify";
  return verbOk("status", toJcsObjectCore(caps), next_command, { presentation: { kind: "caps", value: caps } });
}

function runDriftProjection(store: EngineStore, stateDir: string, auth: AuthenticatedPermit): VerbResult {
  if (!matchPermitRightCore(auth.rights, "view:drift") && !matchPermitRightCore(auth.rights, "verify"))
    fail(DiagCode.E_PERMISSION_DENIED, "missing right view:drift");
  const active = readActiveRegistry(store);
  const bundlesDir = `${stateDir}/public/bundles`;
  const pendingSha =
    listPendingAppliesForSurface(store)[0]?.bundle_sha256 ?? readRuntimeMeta(store).verified_bundle_sha ?? readLatestBundleSha(bundlesDir);
  const candidate = pendingSha !== null ? loadStagedBundle(bundlesDir, pendingSha, readInstanceConfig(store).env).registry : null;
  const entries = projectDrift(candidate, active);
  return verbOk("status", toJcsObjectCore({ entries }), entries.length > 0 ? "capcli verify && capcli apply" : "capcli status --caps", {
    presentation: { kind: "drift", value: entries },
  });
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
      data: toJcsObjectCore(value),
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
  readonly scopeKey: string;
  readonly opts: InspectCommandOptions;
}): InspectProjectionDispatch {
  const { store, registry, auth, cellId, scopeKey, opts } = input;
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
  turnRow: ReturnType<typeof readJournalTurnById>,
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
      return dispatchCellInspect({ store, registry, auth, cellId: resolved.cellId, scopeKey, opts });
  }
}

const WATCH_INTERVAL_MS = 1_000;
const HEARTBEAT_FRESH_MS = 2_500;
export function statusBlockingReasons(
  turnBudget: number,
  endpoint: string | undefined,
  heartbeatTs: number,
  sandboxUnavailable: boolean,
  nowMs: number,
): readonly string[] {
  const blockingReasons: string[] = [];
  if (turnBudget <= 0) blockingReasons.push("turn_budget_exhausted");
  const heartbeatFresh = heartbeatTs > 0 && nowMs - heartbeatTs < HEARTBEAT_FRESH_MS;
  if (endpoint === undefined && !heartbeatFresh) blockingReasons.push("dispatcher_offline");
  if (sandboxUnavailable) blockingReasons.push("sandbox_unavailable");
  return blockingReasons;
}
export async function runStatusVerb(store: EngineStore, ctx: SurfaceContext, opts: StatusCommandOptions): Promise<VerbResult> {
  if (opts.watch && !ctx.isTty) fail(DiagCode.E_CONTRACT_VIOLATION, "--watch requires interactive TTY");
  assertRuntimeEnvConfig();
  const config = readInstanceConfig(store);
  assertWorkspaceSystemManifest(ctx.workspaceDir);
  assertStatusModuleSliceCore(readActiveRegistry(store), opts);
  const { auth, scopeKey } = resolveScopedPermit(store, ctx, opts);
  const session = opts.session;
  if (opts.caps || opts.attention) {
    return runCapsProjection(store, auth, scopeKey, opts, ctx.supervisor);
  }
  if (opts.drift) {
    return runDriftProjection(store, ctx.stateDir, auth);
  }
  const sandboxMode = resolveWorkerSandboxMode(config.worker?.sandbox, config.env);
  const sandboxUnavailable = sandboxMode === "required" && !(await probeWorkerSandbox());
  const lastRow = opts.receipt === true ? readLastJournalRow(store, scopeKey) : null;
  const next_command = ctx.endpoint === undefined ? "capcli up" : "capcli status --caps";
  const buildView = () => {
    const meta = readRuntimeMeta(store);
    const snapshot = readAttentionForSurface(store, scopeKey);
    const pending = auth.scope_key === "*" ? listPendingAppliesForSurface(store) : [];
    const blockingReasons = statusBlockingReasons(auth.turn_budget, ctx.endpoint, meta.heartbeat_ts, sandboxUnavailable, nowMs());
    return {
      principal: auth.principal,
      taint: auth.taint,
      scope_key: scopeKey,
      ...(session !== undefined ? { session } : {}),
      isolation: sandboxMode === "required" ? "required" : detectStoreIsolation(store.dbPath),
      sandbox: sandboxMode,
      turn_budget: auth.turn_budget,
      tightest_constraint: `turn_budget: ${auth.turn_budget}`,
      can_invoke_now: blockingReasons.length === 0,
      blocking_reasons: blockingReasons,
      active_bundle_sha: meta.active_bundle_sha,
      write_seq: meta.write_seq,
      heartbeat_ts: meta.heartbeat_ts,
      pending_applies: pending.length,
      approval_gates: snapshot.awaiting_approval,
      quarantined: snapshot.quarantined,
      dlq: snapshot.dlq,
      ambiguous_io: snapshot.ambiguous_io,
      ...(opts.slice !== undefined ? { slice: opts.slice } : {}),
      ...(lastRow !== null ? { receipt: { turn_id: lastRow.turn_id, outcome: lastRow.outcome, error_code: lastRow.error_code } } : {}),
    };
  };
  const buildResult = (): VerbResult => {
    const view = buildView();
    return verbOk("status", view, next_command);
  };
  if (opts.watch) {
    let stopWatch: () => void = () => undefined;
    let failWatch: (err: Error | null) => void = () => undefined;
    const stopped = new Promise<void>((resolve, reject) => {
      stopWatch = resolve;
      failWatch = reject;
    });
    const stopHook = registerShutdownHook(async () => {
      stopWatch();
    });
    const stopTimer = startDispatchInterval(
      async () => {
        ctx.onWatchTick?.(buildResult());
      },
      WATCH_INTERVAL_MS,
      (failure) =>
        failWatch(
          createCapcliError({
            code: failure.kind === "capcli" ? failure.diagnostic.code : DiagCode.E_IO_UPSTREAM,
            remedy: failure.kind === "capcli" ? failure.diagnostic.remedy : failure.message,
          }),
        ),
    );
    try {
      await stopped;
    } finally {
      stopTimer();
      stopHook();
    }
  }
  return buildResult();
}

function resolveViewSql(store: EngineStore, stateDir: string, safeId: string, activeBundleSha: string | null): string | null {
  if (activeBundleSha !== null) {
    const bundleDir = `${stateDir}/public/bundles/${activeBundleSha}`;
    const sqlPath = `${bundleDir}/views/${safeId}.sql`;
    hydrateBundleDir(store, activeBundleSha, bundleDir);
    const overrideSql = readOptionalTextFile(sqlPath);
    if (overrideSql !== null && overrideSql.length > 0) {
      if (isDefaultViewIdCore(safeId)) {
        fail(DiagCode.E_CONTRACT_VIOLATION, `workspace view ${safeId}.sql shadows built-in default view`);
      }
      return overrideSql;
    }
  }
  return isDefaultViewIdCore(safeId) ? getDefaultViewsSqlCore()[safeId] : null;
}
interface WorkspaceViewRequest {
  readonly store: EngineStore;
  readonly stateDir: string;
  readonly viewId: string;
  readonly scopeKey: string;
  readonly params: JcsObject;
  readonly entry: ViewSpec;
  readonly afterKey?: string | undefined;
  readonly activeBundleSha?: string | null | undefined;
  readonly limit?: number | undefined;
  readonly supervisor?: ServerSupervisor | undefined;
}

async function executeWorkspaceView(
  req: WorkspaceViewRequest,
): Promise<{ readonly items: readonly JcsObject[]; readonly read_epoch: number; readonly envelope: ViewEnvelope }> {
  const { store, stateDir, viewId, scopeKey, params, entry, afterKey, activeBundleSha, limit, supervisor } = req;
  const safeId = assertSafeId(viewId, "view_id");
  const bundleSha = activeBundleSha !== undefined ? activeBundleSha : readRuntimeMeta(store).active_bundle_sha;
  const sql = resolveViewSql(store, stateDir, safeId, bundleSha);
  if (sql === null || sql.length === 0) fail(DiagCode.E_CONTRACT_VIOLATION, `view ${safeId}.sql not found`);
  const cursor = parseAfterCursorCore(viewId, entry, afterKey);
  const definedParams = fromEntries(objectEntries(params).filter(([, value]) => value !== undefined));
  const boundParams = cursor.priority !== undefined ? { ...definedParams, cursor_priority: cursor.priority } : definedParams;
  const def = buildViewDefinition(safeId, sql, safeId === "pending_applies" ? { ...entry, root_only: true } : entry);
  const profile = supervisor?.profile ?? readInstanceConfig(store).profile;
  const query = { def, scope_key: scopeKey, params: boundParams, after_key: cursor.key, limit };
  let res: ViewEnvelope;
  if (profile !== "isolated") {
    res = withReadonlyViewDb(store, (db) =>
      executeViewQuery(db, def, { scope_key: scopeKey, params: boundParams, after_key: cursor.key, limit }),
    );
  } else if (supervisor !== undefined) {
    res = await supervisor.sqlViewQuery(query);
  } else {
    res = await sqlViewQueryViaBus(stateDir, query);
  }
  return { items: res.items, read_epoch: res.read_epoch, envelope: res };
}

const workspaceSnapshotPayload = (snap: {
  readonly items: readonly JcsObject[];
  readonly read_epoch: number;
  readonly envelope: ViewEnvelope;
}): SyncSnapshotPayload => ({
  items: snap.items,
  read_epoch: snap.read_epoch,
  view_sha256: snap.envelope.view_sha256,
  result_sha256: snap.envelope.result_sha256,
  pagination: snap.envelope.pagination,
  ...(snap.envelope.taint !== undefined ? { taint: snap.envelope.taint } : {}),
  ...(snap.envelope.degraded !== undefined ? { degraded: snap.envelope.degraded } : {}),
  ...(snap.envelope.quarantined_count !== undefined ? { quarantined_count: snap.envelope.quarantined_count } : {}),
  ...(snap.envelope.stale_snapshot !== undefined ? { stale_snapshot: snap.envelope.stale_snapshot } : {}),
});

export async function loadWorkspaceSnapshot(req: WorkspaceViewRequest): Promise<SyncSnapshotPayload> {
  return workspaceSnapshotPayload(await executeWorkspaceView(req));
}
