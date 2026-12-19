import {
  buildViewDefinition,
  detectStoreIsolation,
  executeViewQuery,
  hydrateBundleArtifacts,
  narrowScopeKey,
  readActiveBundle,
  readAttentionSnapshotAdapter,
  readLastJournalRowAdapter,
} from "@capcli/engine";
import { listPendingApplies } from "@capcli/governance";
import {
  type EngineStoreHandle,
  type JcsObject,
  type RegistryViewEntry,
  type ViewEnvelope,
  createCapcliError,
} from "@capcli/protocol";
import { assertSafeId, encodeUtf8 } from "@dyffr/contracts";
import { resolveRequestPermit } from "./auth.wire";
import { getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
import { fileExistsAdapter, readOptionalTextFileAdapter } from "./fs.adapter";
import { runCapsProjection, runDriftProjection } from "./registry-projection.wire";
import { registerShutdownHookAdapter, startDispatchIntervalAdapter } from "./runtime.adapter";
import { assertTokenCageCore } from "./surface-policy.core";
import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";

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
    let overrideSql = readOptionalTextFileAdapter(sqlPath);
    if (overrideSql === null && !fileExistsAdapter(`${bundleDir}/cells`)) {
      hydrateBundleArtifacts(store, activeBundleSha, bundleDir);
      overrideSql = readOptionalTextFileAdapter(sqlPath);
    }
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
): { readonly items: readonly JcsObject[]; readonly readEpoch: number; readonly envelope: ViewEnvelope } {
  const safeId = assertSafeId(viewId, "view_id");
  const bundleSha = activeBundleSha !== undefined ? activeBundleSha : readActiveBundle(store).meta.active_bundle_sha;
  const sql = resolveViewSql(store, stateDir, safeId, bundleSha);
  if (sql === null || sql.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `view ${safeId}.sql not found`);
  const def = buildViewDefinition(safeId, sql, entry);
  const res = executeViewQuery(store, def, { scopeKey, params, afterKey });
  return { items: res.items, readEpoch: res.read_epoch, envelope: res };
}

function statusBlockingReasons(turnBudget: number, endpoint: string | undefined): readonly string[] {
  const blockingReasons: string[] = [];
  if (turnBudget <= 0) blockingReasons.push("turn_budget_exhausted");
  if (endpoint === undefined) blockingReasons.push("dispatcher_offline");
  return blockingReasons;
}

export async function runStatusVerb(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
  if (opts.watch && !ctx.isTty) throw createCapcliError("E_BANNED_FLAG", "--watch requires interactive TTY");
  const auth = resolveRequestPermit(store, ctx, opts);
  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
  const session = opts.session;
  if (opts.caps || opts.attention) {
    return runCapsProjection(store, auth, scopeKey, opts);
  }
  if (opts.drift) {
    return runDriftProjection(store, ctx.stateDir, auth);
  }
  const { meta } = readActiveBundle(store);
  const snapshot = readAttentionSnapshotAdapter(store, scopeKey);
  const pending = auth.scope_key === "*" ? listPendingApplies(store, "pending") : [];
  const blockingReasons = statusBlockingReasons(auth.turn_budget, ctx.endpoint);
  const lastRow = opts.receipt === true ? readLastJournalRowAdapter(store, scopeKey) : null;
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
    assertTokenCageCore("status", encodeUtf8(JSON.stringify(view)).byteLength);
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
