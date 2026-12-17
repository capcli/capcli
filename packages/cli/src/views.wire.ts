import {
  authenticatePermit,
  buildViewDefinition,
  detectStoreIsolation,
  executeViewQuery,
  narrowScopeKey,
  readActiveBundle,
  readAttentionSnapshot,
} from "@capcli/engine";
import { listPendingApplies, parseRegistryJson } from "@capcli/governance";
import {
  type AuthenticatedPermit,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type JcsObject,
  type RegistryViewEntry,
  type ViewEnvelope,
  createCapcliError,
} from "@capcli/protocol";
import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";
import { getDefaultViewEntryCore, getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core";
import { assertTokenCageCore, formatControlResultCore, utf8ByteLenCore } from "./format.core";
import { readLatestBundleDirAdapter, readOptionalTextFileAdapter } from "./fs.adapter";
import { registerShutdownHookAdapter, startDispatchIntervalAdapter, stringWidthAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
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

function statusAttentionTelemetry(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  scopeKey: string,
  activeBundleSha: string | null,
  attention: boolean,
  receipt: boolean,
) {
  const pending = attention ? listPendingApplies(store, "pending") : [];
  const failures = attention
    ? executeWorkspaceView(
        store,
        ctx.stateDir,
        "primitive_failures",
        scopeKey,
        {},
        getDefaultViewEntryCore("primitive_failures"),
        undefined,
        activeBundleSha,
      ).items.length
    : 0;
  const lastTrace = receipt
    ? (executeWorkspaceView(
        store,
        ctx.stateDir,
        "diagnostic_trace",
        scopeKey,
        {},
        getDefaultViewEntryCore("diagnostic_trace"),
        undefined,
        activeBundleSha,
      ).items[0] ?? null)
    : null;
  return { pending, failures, lastTrace };
}

export async function runStatusVerb(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
  if (opts.watch && !ctx.isTty) throw createCapcliError("E_BANNED_FLAG", "--watch requires interactive TTY");
  const auth = resolveRequestPermit(store, ctx, opts);
  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
  const { meta } = readActiveBundle(store);
  if (opts.caps) {
    const capsPayload = { caps: auth.rights.slice(0, 5) };
    assertTokenCageCore("caps", utf8ByteLenCore(JSON.stringify(capsPayload)));
    return { verb: "status", stateModified: false, data: capsPayload, nextCommand: "capcli status" };
  }
  const snapshot = opts.attention === true ? readAttentionSnapshot(store, scopeKey) : null;
  const blockingReasons = statusBlockingReasons(auth.turn_budget, ctx.endpoint);
  const telemetry = statusAttentionTelemetry(store, ctx, scopeKey, meta.active_bundle_sha, opts.attention === true, opts.receipt === true);
  const latestStaged = opts.drift ? readLatestBundleDirAdapter(`${ctx.stateDir}/public/bundles`) : null;
  const drifted = meta.active_bundle_sha === null || (latestStaged !== null && latestStaged !== meta.active_bundle_sha);
  let nextCommand = ctx.endpoint === undefined ? "capcli up" : "capcli query overview";
  if (opts.drift && drifted) nextCommand = "capcli verify && capcli apply";
  const buildView = () => ({
    principal: auth.principal,
    taint: auth.taint,
    scope_key: scopeKey,
    isolation: detectStoreIsolation(store.dbPath),
    turn_budget: auth.turn_budget,
    tightest_constraint: `turn_budget: ${auth.turn_budget}`,
    can_invoke_now: blockingReasons.length === 0,
    blocking_reasons: blockingReasons,
    active_bundle_sha: meta.active_bundle_sha,
    write_seq: meta.write_seq,
    pending_applies: telemetry.pending.length,
    approval_gates: snapshot?.awaitingApproval ?? 0,
    quarantined: snapshot?.quarantined ?? 0,
    dlq: snapshot?.dlq ?? 0,
    ambiguous_io: snapshot?.ambiguousIo ?? 0,
    attention_failures: telemetry.failures,
    ...(opts.sliceCell !== undefined ? { slice: opts.sliceCell } : {}),
    ...(opts.drift ? { drift: drifted } : {}),
    ...(telemetry.lastTrace !== null ? { receipt: telemetry.lastTrace } : {}),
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

export function runInspectMetadata(
  store: EngineStoreHandle,
  kind: "view" | "resource_meta" | "view_meta" | "pending_applies",
  target: string,
  registryJson: string | null,
): VerbResult {
  if (kind === "pending_applies") {
    return {
      verb: "inspect",
      stateModified: false,
      data: { pending_applies: canonicalizeJcs(assertStrictJcs(listPendingApplies(store))) },
      nextCommand: "capcli status",
    };
  }
  const registry = registryJson !== null ? parseRegistryJson(registryJson) : null;
  if (kind === "resource_meta") {
    const spec = registry?.resources[target];
    if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${target}`);
    return {
      verb: "inspect",
      stateModified: false,
      data: { id: spec.id, operations: Object.keys(spec.operations), webhook: spec.webhook !== undefined },
      nextCommand: "capcli status",
    };
  }
  if (kind === "view_meta") {
    const entry = registry?.views[target];
    if (entry === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown view ${target}`);
    return {
      verb: "inspect",
      stateModified: false,
      data: {
        id: target,
        key_col: entry.key_col,
        ...(entry.key_cell !== undefined ? { key_cell: entry.key_cell } : {}),
        fence_cols: entry.fence_cols,
      },
      nextCommand: "capcli status",
    };
  }
  throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported inspect kind ${kind}`);
}
