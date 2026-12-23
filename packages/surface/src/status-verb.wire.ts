import type { VerbResult } from "@capcli/client";
import {
  assertRuntimeEnvConfig,
  assertWorkspaceSystemManifest,
  detectStoreIsolation,
  narrowScopeKey,
  probeWorkerSandboxAdapter,
  readActiveRegistryJson,
  readAttentionSnapshot,
  readLastJournalRow,
  readRuntimeMeta,
  resolveWorkerSandboxModeAdapter,
  syncInstanceConfigForStore,
} from "@capcli/engine";
import { listQueuedApplies } from "@capcli/governance";
import { DiagCode } from "@capcli/protocol";
import { type EngineStoreHandle, assertCombosCore, createCapcliError } from "@capcli/protocol";
import { registerShutdownHook } from "@capcli/runtime";
import { nowMs } from "@capcli/runtime";
import { resolveRequestPermit } from "./auth.wire.js";
import { runCapsProjection, runDriftProjection } from "./registry-projection.wire.js";
import { startDispatchIntervalAdapter } from "./runtime.adapter.js";
import type { SurfaceContext, VerbCommandOptions } from "./surface.types.js";

const WATCH_INTERVAL_MS = 1_000;
const HEARTBEAT_FRESH_MS = 2_500;
export function statusBlockingReasons(
  turnBudget: number,
  endpoint: string | undefined,
  heartbeatTs = 0,
  sandboxUnavailable = false,
  now: number = nowMs(),
): readonly string[] {
  const blockingReasons: string[] = [];
  if (turnBudget <= 0) blockingReasons.push("turn_budget_exhausted");
  const heartbeatFresh = heartbeatTs > 0 && now - heartbeatTs < HEARTBEAT_FRESH_MS;
  if (endpoint === undefined && !heartbeatFresh) blockingReasons.push("dispatcher_offline");
  if (sandboxUnavailable) blockingReasons.push("sandbox_unavailable");
  return blockingReasons;
}
export function assertKnownStatusSlice(store: EngineStoreHandle, sliceCell: string): void {
  const registry = readActiveRegistryJson(store);
  if (registry !== null && registry.cells[sliceCell] !== undefined) return;
  const known = registry === null ? "; no active bundle" : `; known cells: ${Object.keys(registry.cells).join(", ")}`;
  throw createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy: `unknown --slice cell ${JSON.stringify(sliceCell)}${known}`,
    culprit: "caller",
  });
}
export async function runStatusVerb(store: EngineStoreHandle, ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
  if (opts.watch && !ctx.isTty)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "--watch requires interactive TTY" });
  assertStatusCombos(opts);
  assertRuntimeEnvConfig();
  const config = syncInstanceConfigForStore(store);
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
  const sandboxMode = resolveWorkerSandboxModeAdapter(config.worker?.sandbox, config.env);
  const sandboxUnavailable = sandboxMode === "required" && !(await probeWorkerSandboxAdapter());
  const lastRow = opts.receipt === true ? readLastJournalRow(store, scopeKey) : null;
  const nextCommand = ctx.endpoint === undefined ? "capcli up" : "capcli status --caps";
  const buildView = () => {
    const meta = readRuntimeMeta(store);
    const snapshot = readAttentionSnapshot(store, scopeKey);
    const pending = auth.scope_key === "*" ? listQueuedApplies(store, "pending") : [];
    const blockingReasons = statusBlockingReasons(auth.turn_budget, ctx.endpoint, meta.heartbeat_ts, sandboxUnavailable);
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
      approval_gates: snapshot.awaitingApproval,
      quarantined: snapshot.quarantined,
      dlq: snapshot.dlq,
      ambiguous_io: snapshot.ambiguousIo,
      ...(opts.sliceCell !== undefined ? { slice: opts.sliceCell } : {}),
      ...(lastRow !== null ? { receipt: { turn_id: lastRow.turn_id, outcome: lastRow.outcome, error_code: lastRow.error_code } } : {}),
    };
  };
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
    const stopHook = registerShutdownHook(async () => {
      stopWatch();
    });
    const stopTimer = startDispatchIntervalAdapter(
      async () => {
        ctx.onWatchTick?.(buildResult());
      },
      WATCH_INTERVAL_MS,
      (err, message) => failWatch(err ?? createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: message })),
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
  assertCombosCore(combos);
}
