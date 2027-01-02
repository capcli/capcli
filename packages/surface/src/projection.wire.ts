import {
  type EngineStore,
  type ServerSupervisor,
  aggregateCellCounts,
  assertRuntimeEnvConfig,
  assertWorkspaceSystemManifest,
  deriveStateDirFromDbPathCore,
  loadStagedBundle,
  pendingApplies,
  readActiveRegistry,
  readAmbiguousIoCountsByResource,
  readEngineScopedCounts,
  readInstanceConfig,
  readLastJournalRow,
  readRuntimeMeta,
  resolveWorkerSandboxMode,
} from "@capcli/engine";
import {
  type AuthenticatedPermit,
  CapcliDomainError,
  type CapsResult,
  DiagCode,
  type ServerProjection,
  type StatusCommandOptions,
  type VerbResult,
  createCapcliError,
  extractErrCode,
  matchPermitRightCore,
  projectServerHealthCore,
  stripUndefined,
} from "@capcli/protocol";
import { detectStoreIsolation, nowMs, probeWorkerSandbox, registerShutdownHook } from "@capcli/runtime";
import type { WireClient } from "@capcli/wire";
import { readLatestBundleSha } from "./bundle-export.wire.js";
import { createSurfaceBusClient, resolveScopedPermit } from "./bus.wire.js";
import { startDispatchInterval } from "./daemon-runtime.wire.js";
import { assertStatusModuleSliceCore, fail, verbOk } from "./policy.core.js";
import { AWAITING_APPROVAL, projectAttentionSnapshot, projectCaps, projectDrift } from "./projection.core.js";
import type { CoveragePermitInput, SurfaceContext } from "./surface.types.js";

export function toCoveragePermit(auth: AuthenticatedPermit): CoveragePermitInput {
  return { id: auth.id, principal: auth.principal, taint: auth.taint, scope_key: auth.scope_key, rights: auth.rights };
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
  let bus: WireClient;
  try {
    bus = createSurfaceBusClient(deriveStateDirFromDbPathCore(store.db_path), 500);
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
  const liveCells = aggregateCellCounts(store, scopeKey);
  const ambiguousByRes = readAmbiguousIoCountsByResource(store, null, scopeKey);
  const pending = auth.scope_key === "*" ? pendingApplies(store).list("pending") : [];
  const servers = await readServerProjections(store, supervisor);
  const caps = projectCaps({
    registry,
    permit: toCoveragePermit(auth),
    live_cells: liveCells,
    ambiguous_by_resource: ambiguousByRes,
    pending_applies: pending,
    servers,
    opts: {
      attention_only: Boolean(opts.attention),
      slice: opts.slice,
      module: opts.module,
      session_id: opts.session,
      scope_key: scopeKey,
      limit,
    },
    match_right: matchPermitRightCore,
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
  return verbOk("status", stripUndefined(caps), next_command, { presentation: { kind: "caps", value: caps } });
}

function runDriftProjection(store: EngineStore, state_dir: string, auth: AuthenticatedPermit): VerbResult {
  if (!matchPermitRightCore(auth.rights, "view:drift") && !matchPermitRightCore(auth.rights, "verify"))
    fail(DiagCode.E_PERMISSION_DENIED, "missing right view:drift");
  const active = readActiveRegistry(store);
  const bundlesDir = `${state_dir}/public/bundles`;
  const pendingSha =
    pendingApplies(store).list("pending")[0]?.bundle_sha256 ??
    readRuntimeMeta(store).verified_bundle_sha ??
    readLatestBundleSha(bundlesDir);
  const candidate = pendingSha !== null ? loadStagedBundle(bundlesDir, pendingSha, readInstanceConfig(store).env).registry : null;
  const entries = projectDrift(candidate, active);
  return verbOk("status", stripUndefined({ entries }), entries.length > 0 ? "capcli verify && capcli apply" : "capcli status --caps", {
    presentation: { kind: "drift", value: entries },
  });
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
  if (opts.watch && !ctx.is_tty) fail(DiagCode.E_CONTRACT_VIOLATION, "--watch requires interactive TTY");
  assertRuntimeEnvConfig();
  const config = readInstanceConfig(store);
  assertWorkspaceSystemManifest(ctx.workspace_dir);
  assertStatusModuleSliceCore(readActiveRegistry(store), opts);
  const { auth, scope_key: scopeKey } = resolveScopedPermit(store, ctx, opts);
  const session = opts.session;
  if (opts.caps || opts.attention) {
    return runCapsProjection(store, auth, scopeKey, opts, ctx.supervisor);
  }
  if (opts.drift) {
    return runDriftProjection(store, ctx.state_dir, auth);
  }
  const sandboxMode = resolveWorkerSandboxMode(config.worker?.sandbox, config.env);
  const sandboxUnavailable = sandboxMode === "required" && !(await probeWorkerSandbox());
  const lastRow = opts.receipt === true ? readLastJournalRow(store, scopeKey) : null;
  const next_command = ctx.endpoint === undefined ? "capcli up" : "capcli status --caps";
  const buildView = () => {
    const meta = readRuntimeMeta(store);
    const snapshot = projectAttentionSnapshot(readEngineScopedCounts(store, scopeKey, AWAITING_APPROVAL));
    const pending = auth.scope_key === "*" ? pendingApplies(store).list("pending") : [];
    const blockingReasons = statusBlockingReasons(auth.turn_budget, ctx.endpoint, meta.heartbeat_ts, sandboxUnavailable, nowMs());
    return {
      principal: auth.principal,
      taint: auth.taint,
      scope_key: scopeKey,
      ...(session !== undefined ? { session } : {}),
      isolation: sandboxMode === "required" ? "required" : detectStoreIsolation(store.db_path),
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
    const { promise: stopped, resolve: stopWatch, reject: failWatch } = Promise.withResolvers<void>();
    const stopHook = registerShutdownHook(async () => {
      stopWatch();
    });
    const stopTimer = startDispatchInterval(
      async () => {
        ctx.on_watch_tick?.(buildResult());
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
