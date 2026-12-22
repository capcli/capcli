import {
  assertRuntimeEnvConfig,
  assertWorkspaceSystemManifest,
  buildViewDefinition,
  detectStoreIsolation,
  executeViewQuery,
  hydrateBundleArtifacts,
  narrowScopeKey,
  readActiveRegistryJson,
  readAttentionSnapshot,
  readLastJournalRow,
  readRuntimeMeta,
  syncInstanceConfigForStore,
} from "@capcli/engine";
import { listPendingApplies } from "@capcli/governance";
import {
  type EngineStoreHandle,
  type JcsObject,
  RESERVED_VIEW_PARAMS,
  type RegistryViewEntry,
  type ViewEnvelope,
  createCapcliError,
} from "@capcli/protocol";
import { assertSafeId } from "@dyffr/contracts";
import { parseAfterCursorCore } from "./args.core.js";
import { resolveRequestPermit } from "./auth.wire.js";
import { getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core.js";
import { readOptionalTextFileAdapter } from "./fs.adapter.js";
import { runCapsProjection, runDriftProjection } from "./registry-projection.wire.js";
import { nowMsCliAdapter, registerShutdownHookAdapter, startDispatchIntervalAdapter } from "./runtime.adapter.js";
import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types.js";

const WATCH_INTERVAL_MS = 1_000;
const MAX_VIEW_SQL_CACHE = 256;
const viewSqlCacheByStore = new WeakMap<EngineStoreHandle, Map<string, string>>();

function viewSqlCacheFor(store: EngineStoreHandle): Map<string, string> {
  const existing = viewSqlCacheByStore.get(store);
  if (existing !== undefined) return existing;
  const fresh = new Map<string, string>();
  viewSqlCacheByStore.set(store, fresh);
  return fresh;
}

function resolveViewSql(store: EngineStoreHandle, stateDir: string, safeId: string, activeBundleSha: string | null): string | null {
  if (activeBundleSha !== null) {
    const cacheKey = `${stateDir}\0${activeBundleSha}\0${safeId}`;
    const viewSqlCache = viewSqlCacheFor(store);
    const hit = viewSqlCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const bundleDir = `${stateDir}/public/bundles/${activeBundleSha}`;
    const sqlPath = `${bundleDir}/views/${safeId}.sql`;
    hydrateBundleArtifacts(store, activeBundleSha, bundleDir);
    const overrideSql = readOptionalTextFileAdapter(sqlPath);
    if (overrideSql !== null && overrideSql.length > 0) {
      if (isDefaultViewIdCore(safeId)) {
        throw createCapcliError("E_CONTRACT_VIOLATION", `workspace view ${safeId}.sql shadows built-in default view`);
      }
      if (viewSqlCache.size >= MAX_VIEW_SQL_CACHE) {
        const oldest = viewSqlCache.keys().next().value;
        if (oldest !== undefined) viewSqlCache.delete(oldest);
      }
      viewSqlCache.set(cacheKey, overrideSql);
      return overrideSql;
    }
  }
  return isDefaultViewIdCore(safeId) ? getDefaultViewsSqlCore()[safeId] : null;
}

export function executeWorkspaceView(
  store: EngineStoreHandle,
  stateDir: string,
  viewId: string,
  scopeKey: string,
  params: JcsObject,
  entry: RegistryViewEntry,
  afterKey?: string,
  activeBundleSha?: string | null,
  limit?: number,
): { readonly items: readonly JcsObject[]; readonly readEpoch: number; readonly envelope: ViewEnvelope } {
  const safeId = assertSafeId(viewId, "view_id");
  const bundleSha = activeBundleSha !== undefined ? activeBundleSha : readRuntimeMeta(store).active_bundle_sha;
  const sql = resolveViewSql(store, stateDir, safeId, bundleSha);
  if (sql === null || sql.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `view ${safeId}.sql not found`);
  assertViewParams(viewId, params, entry, sql);
  const cursor = parseAfterCursorCore(viewId, entry, afterKey);
  const boundParams = cursor.priority !== undefined ? { ...params, cursor_priority: cursor.priority } : params;
  const def = buildViewDefinition(safeId, sql, safeId === "pending_applies" ? { ...entry, root_only: true } : entry);
  const res = executeViewQuery(store, def, { scopeKey, params: boundParams, afterKey: cursor.key, limit });
  return { items: res.items, readEpoch: res.read_epoch, envelope: res };
}

function statusBlockingReasons(turnBudget: number, endpoint: string | undefined, heartbeatTs = 0): readonly string[] {
  const blockingReasons: string[] = [];
  if (turnBudget <= 0) blockingReasons.push("turn_budget_exhausted");
  const heartbeatFresh = heartbeatTs > 0 && nowMsCliAdapter() - heartbeatTs < 15_000;
  if (endpoint === undefined && !heartbeatFresh) blockingReasons.push("dispatcher_offline");
  return blockingReasons;
}

export function assertKnownStatusSlice(store: EngineStoreHandle, sliceCell: string): void {
  const registry = readActiveRegistryJson(store);
  if (registry !== null && registry.cells[sliceCell] !== undefined) return;
  const known = registry === null ? "; no active bundle" : `; known cells: ${Object.keys(registry.cells).join(", ")}`;
  throw createCapcliError("E_CONTRACT_VIOLATION", `unknown --slice cell ${JSON.stringify(sliceCell)}${known}`, "caller");
}

export async function runStatusVerb(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
  if (opts.watch && !ctx.isTty) throw createCapcliError("E_CONTRACT_VIOLATION", "--watch requires interactive TTY");
  assertStatusCombos(opts);
  assertRuntimeEnvConfig();
  syncInstanceConfigForStore(store);
  assertWorkspaceSystemManifest(ctx.workspaceDir);
  if (opts.sliceCell !== undefined) assertKnownStatusSlice(store, opts.sliceCell);
  const auth = resolveRequestPermit(store, ctx, opts);
  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
  const session = opts.session;
  if (opts.caps || opts.attention) {
    return runCapsProjection(store, auth, scopeKey, opts);
  }
  if (opts.drift) {
    return runDriftProjection(store, ctx.stateDir, auth);
  }
  const meta = readRuntimeMeta(store);
  const snapshot = readAttentionSnapshot(store, scopeKey);
  const pending = auth.scope_key === "*" ? listPendingApplies(store, "pending") : [];
  const blockingReasons = statusBlockingReasons(auth.turn_budget, ctx.endpoint, meta.heartbeat_ts);
  const lastRow = opts.receipt === true ? readLastJournalRow(store, scopeKey) : null;
  const nextCommand = ctx.endpoint === undefined ? "capcli up" : "capcli status --caps";
  const buildView = () => ({
    principal: auth.principal,
    taint: auth.taint,
    scope_key: scopeKey,
    ...(session !== undefined ? { session } : {}),
    isolation: detectStoreIsolation(store.dbPath),
    turn_budget: auth.turn_budget,
    tightest_constraint: `turn_budget: ${auth.turn_budget}`,
    can_invoke_now: blockingReasons.length === 0,
    blocking_reasons: blockingReasons,
    active_bundle_sha: meta.active_bundle_sha,
    write_seq: meta.write_seq,
    heartbeat_ts: meta.heartbeat_ts,
    pending_applies: pending.length,
    approval_gates: snapshot.awaitingApproval,
    quarantined: snapshot.quarantined,
    dlq: snapshot.dlq,
    ambiguous_io: snapshot.ambiguousIo,
    ...(opts.sliceCell !== undefined ? { slice: opts.sliceCell } : {}),
    ...(lastRow !== null ? { receipt: { turn_id: lastRow.turn_id, outcome: lastRow.outcome, error_code: lastRow.error_code } } : {}),
  });
  const buildResult = (): VerbResult => {
    const view = buildView();
    return { verb: "status", stateModified: false, data: view, nextCommand };
  };
  if (opts.watch) {
    let stopWatch: () => void = () => undefined;
    let failWatch: (err: Error | null) => void = () => undefined;
    const stopped = new Promise<void>((resolve, reject) => {
      stopWatch = resolve;
      failWatch = reject;
    });
    const stopHook = registerShutdownHookAdapter(async () => {
      stopWatch();
    });
    const stopTimer = startDispatchIntervalAdapter(
      async () => {
        ctx.onWatchTick?.(buildResult());
      },
      WATCH_INTERVAL_MS,
      (err, message) => failWatch(err ?? createCapcliError("E_IO_UPSTREAM", message)),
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

function assertStatusCombos(opts: VerbCommandOptions): void {
  const selected = [opts.caps, opts.attention, opts.drift, opts.receipt, opts.watch].filter((flag) => flag === true);
  const combos: readonly (readonly [boolean, string])[] = [
    [opts.drift === true && selected.length > 1, "--drift cannot combine with --caps/--attention/--receipt/--watch"],
    [opts.watch === true && selected.length > 1, "--watch cannot combine with other status projections"],
    [opts.receipt === true && (opts.caps === true || opts.attention === true), "--receipt cannot combine with --caps/--attention"],
  ];
  for (const [bad, message] of combos) {
    if (bad) throw createCapcliError("E_CONTRACT_VIOLATION", message);
  }
}

function viewParamSets(
  entry: RegistryViewEntry,
  sql: string,
): { readonly allowed: ReadonlySet<string>; readonly required: readonly string[] } {
  const declared = entry.params;
  if (declared !== undefined && declared.length > 0) {
    return {
      allowed: new Set(declared.map((param) => param.name)),
      required: declared.filter((param) => !param.optional).map((param) => param.name),
    };
  }
  const allowed = [...entry.optional_params, ...sqlParamNames(sql)];
  return { allowed: new Set(allowed), required: allowed.filter((name) => !entry.optional_params.includes(name)) };
}

function assertViewParams(viewId: string, params: JcsObject, entry: RegistryViewEntry, sql: string): void {
  const { allowed, required } = viewParamSets(entry, sql);
  for (const key of Object.keys(params)) {
    if (!allowed.has(key))
      throw createCapcliError(
        "E_CONTRACT_VIOLATION",
        `unknown params key ${JSON.stringify(key)} for view ${viewId}; valid params: ${[...allowed].sort().join(", ") || "(none)"}, limit`,
        "caller",
      );
  }
  const missing = required.filter((name) => params[name] === undefined);
  if (missing.length > 0) throw createCapcliError("E_NEEDS_INPUT", `missing params for view ${viewId}: ${missing.join(", ")}`, "caller");
}

function sqlParamNames(sql: string): readonly string[] {
  const names = new Set<string>();
  for (const match of sql.matchAll(/:([a-z_][a-z0-9_]*)/g)) {
    const name = match[1];
    if (name !== undefined && !RESERVED_VIEW_PARAMS.includes(name)) names.add(name);
  }
  return [...names];
}
