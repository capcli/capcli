import {
  authenticatePermit,
  buildViewDefinition,
  detectStoreIsolation,
  executeViewQuery,
  narrowScopeKey,
  readActiveBundle,
  readAttentionSnapshot,
} from "@capcli/engine";
import { listPendingApplies } from "@capcli/governance";
import {
  type AuthenticatedPermit,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type JcsObject,
  type RegistryViewEntry,
  type ViewEnvelope,
  createCapcliError,
} from "@capcli/protocol";
import { getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
import { resolveSessionIdCore } from "./flags.core";
import { assertTokenCageCore, formatControlResultCore, utf8ByteLenCore } from "./format.core";
import { readOptionalTextFileAdapter } from "./fs.adapter";
import { runCapsProjection, runDriftProjection } from "./registry-projection.wire";
import { readLastJournalRowAdapter } from "./sqlite.adapter";
import { readEnvMapAdapter, registerShutdownHookAdapter, startDispatchIntervalAdapter, stringWidthAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
import { assertSafeIdentifierCore } from "./sync-cache.core";

export function resolveRequestPermit(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): AuthenticatedPermit {
  if (ctx.preAuth !== undefined) return ctx.preAuth;
  return authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, peerUid: ctx.peerUid, hostUid: ctx.hostUid });
}

function resolveViewSql(stateDir: string, safeId: string, activeBundleSha: string | null): string | null {
  if (isDefaultViewIdCore(safeId)) return getDefaultViewsSqlCore()[safeId];
  if (activeBundleSha === null) return null;
  return readOptionalTextFileAdapter(`${stateDir}/public/bundles/${activeBundleSha}/views/${safeId}.sql`);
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
  const safeId = assertSafeIdentifierCore(viewId);
  const bundleSha = activeBundleSha !== undefined ? activeBundleSha : readActiveBundle(store).meta.active_bundle_sha;
  const sql = resolveViewSql(stateDir, safeId, bundleSha);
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
  const session = resolveSessionIdCore(opts.session, ctx.remoteMode ? {} : readEnvMapAdapter());
  if (opts.caps || opts.attention) {
    return runCapsProjection(store, ctx.stateDir, auth, scopeKey, { ...opts, session });
  }
  if (opts.drift) {
    return runDriftProjection(store, ctx.stateDir);
  }
  const { meta } = readActiveBundle(store);
  const snapshot = readAttentionSnapshot(store, scopeKey);
  const pending = listPendingApplies(store, "pending");
  const blockingReasons = statusBlockingReasons(auth.turn_budget, ctx.endpoint);
  const lastRow = opts.receipt === true ? readLastJournalRowAdapter(store.dbPath, scopeKey) : null;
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
    assertTokenCageCore("status", utf8ByteLenCore(JSON.stringify(view)));
    return { verb: "status", stateModified: false, data: view, nextCommand };
  };
  if (opts.watch) {
    let stopWatch: () => void = () => undefined;
    const stopped = new Promise<void>((resolve) => {
      stopWatch = resolve;
    });
    const stopHook = registerShutdownHookAdapter(async () => {
      stopWatch();
    });
    const stopTimer = startDispatchIntervalAdapter(
      async () => {
        writeStdoutFrameAdapter(formatControlResultCore({ ...buildResult(), data: buildView() }, true, stringWidthAdapter));
      },
      FROZEN_LIMITS.DISPATCH_INTERVAL_MS,
      () => undefined,
    );
    await stopped;
    stopTimer();
    stopHook();
  }
  return buildResult();
}

