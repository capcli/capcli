import {
  admitSignal,
  assertAgentIntent,
  assertEnvMatch,
  cellWorkerPath,
  hydrateBundleArtifacts,
  narrowScopeKey,
  parseRegistryJson,
  readActiveBundle,
  replayDlqSignal,
  simulateTurn,
  upcastFixtureInput,
  waitCorrSettled,
} from "@capcli/engine";
import {
  type AuthenticatedPermit,
  DEFAULT_SYSTEM_LIMITS,
  type EngineStoreHandle,
  type JcsObject,
  type JcsValue,
  type RegistryCellEntry,
  type RegistryFixtureEntry,
  type RegistryJson,
  type RuntimeEnv,
  type SchemaNode,
  type TurnViewData,
  type ViewFenceSpec,
  createCapcliError,
  createNoActiveBundleError,
  extractPartitionKeyFromPayload,
  parseCellRef,
  parseSignalTarget,
} from "@capcli/protocol";
import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
import { assertResolvedPayloadCore } from "./archive.core";
import { resolveClientPayloadInput, uploadWorkspaceBlob } from "./archive.wire";
import { toJcsObjectCore } from "./caps-projection.core";
import { fileExistsAdapter } from "./fs.adapter";
import { projectDryRunMatch } from "./inspect-projection.core";
import { newTraceIdAdapter } from "./runtime.adapter";
import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
import { resolveRequestPermit } from "./views.wire";

const workerCellIdOf = (target: string): string => {
  const parsed = parseSignalTarget(target);
  return parsed.kind === "cell" ? parsed.cellId : "";
};

function resolveEmitTarget(
  registry: RegistryJson | null,
  target: string,
  env: string,
  confirm: boolean,
): { readonly schema: SchemaNode; readonly requireClean: boolean } {
  const parsed = parseSignalTarget(target);
  if (parsed.kind === "io") {
    if (env === "prod" && !confirm) throw createCapcliError("E_NEEDS_INPUT", "prod io probe requires --confirm");
    const opSpec = registry?.resources[parsed.resourceId]?.operations[parsed.op];
    if (opSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown io probe target ${target}`);
    return { schema: opSpec.req, requireClean: true };
  }
  const msgSpec = parsed.kind === "cell" ? registry?.cells[parsed.cellId]?.messages[parsed.msgName] : undefined;
  if (msgSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown emit target ${target}`);
  return { schema: msgSpec.schema, requireClean: msgSpec.require_clean };
}

async function runReplayDlq(store: EngineStoreHandle, auth: AuthenticatedPermit, opts: VerbCommandOptions): Promise<VerbResult> {
  if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "replay-dlq requires human principal");
  if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "replay-dlq requires root scope");
  if (opts.dryRun !== true && opts.confirm !== true) throw createCapcliError("E_NEEDS_INPUT", "replay-dlq requires --dry-run or --confirm");
  const signalOrTarget = (opts.replayDlq ?? "").length > 0 ? (opts.replayDlq ?? "") : (opts.target ?? "");
  const replayed = replayDlqSignal(store, signalOrTarget, Boolean(opts.dryRun));
  return {
    verb: "emit",
    stateModified: replayed.state_modified,
    data: { signal_id: replayed.signal_id, corr_id: replayed.corr_id },
    nextCommand: "capcli status",
  };
}

function resolveInputValue(rawInput: string, ctx: SurfaceContext, scopeKey: string, store: EngineStoreHandle, upload: boolean): JcsValue {
  if (ctx.remoteMode) {
    if (rawInput.startsWith("@"))
      throw createCapcliError("E_CONTRACT_VIOLATION", "remote emit cannot reference server @file payloads", "caller");
    return assertResolvedPayloadCore(parseJcs(rawInput));
  }
  return resolveClientPayloadInput(
    rawInput,
    ctx.workspaceDir,
    upload ? (bytes) => uploadWorkspaceBlob(store, ctx.workspaceDir, scopeKey, bytes) : undefined,
  );
}

function resolveFixtureTarget(
  registry: RegistryJson,
  rawTarget: string,
  fixtureName: string,
): { readonly effectiveTarget: string; readonly cellEntry: RegistryCellEntry; readonly fixture: RegistryFixtureEntry } {
  const colon = rawTarget.indexOf(":");
  const headCell = parseCellRef(colon === -1 ? (rawTarget.split(".")[0] ?? rawTarget) : rawTarget.slice(0, colon)).cellId;
  const afterColon = colon === -1 ? rawTarget : rawTarget.slice(colon + 1);
  const dot = afterColon.lastIndexOf(".");
  const tailMsg = dot > 0 ? afterColon.slice(dot + 1) : "";
  const hasMsg = dot > 0 && tailMsg.length > 0 && tailMsg in (registry.cells[headCell]?.messages ?? {});
  const rawParsed = hasMsg ? parseSignalTarget(rawTarget) : undefined;
  if (rawParsed !== undefined && rawParsed.kind !== "cell")
    throw createCapcliError("E_CONTRACT_VIOLATION", `invalid fixture target ${rawTarget}`);
  const parsed = rawParsed ?? { ...parseCellRef(rawTarget), msgName: "" };
  const cellId = parsed.cellId;
  const cellEntry = registry.cells[cellId];
  if (cellEntry === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown cell ${cellId}`);
  const fixture = cellEntry.fixtures.find((f) => f.name === fixtureName);
  if (fixture === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown fixture ${fixtureName} on ${cellId}`);
  if (parsed.msgName.length > 0 && parsed.msgName !== fixture.message) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `target message ${parsed.msgName} mismatches fixture ${fixture.message}`);
  }
  let partitionKey = parsed.partitionKey;
  if (partitionKey === undefined) {
    partitionKey = isJcsObject(fixture.payload) ? extractPartitionKeyFromPayload(cellEntry.concurrency, fixture.payload) : undefined;
    if (partitionKey === undefined && cellEntry.concurrency.mode === "partitioned") {
      throw createCapcliError("E_NEEDS_INPUT", `fixture ${fixtureName} payload missing partition key for ${cellId}`);
    }
  }
  const effectiveTarget = partitionKey !== undefined ? `${cellId}:${partitionKey}.${fixture.message}` : `${cellId}.${fixture.message}`;
  return { effectiveTarget, cellEntry, fixture };
}

function toDryRunPrefetchedViews(
  prefetched: Readonly<Record<string, { readonly items: readonly JcsObject[] }>> | undefined,
): Readonly<Record<string, TurnViewData>> | undefined {
  if (prefetched === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(prefetched).map(([slot, val]) => [slot, { items: val.items, result_sha256: "", view_id: slot, params: {} }]),
  );
}

function ensureActiveBundleDir(store: EngineStoreHandle, stateDir: string, bundleSha: string): string {
  const bundleDir = `${stateDir}/public/bundles/${bundleSha}`;
  if (!fileExistsAdapter(`${bundleDir}/cells`)) hydrateBundleArtifacts(store, bundleSha, bundleDir);
  return bundleDir;
}

async function runDryRunEmit(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  auth: AuthenticatedPermit,
  bundleSha: string,
  scopeKey: string,
  effectiveTarget: string,
  payload: JcsValue,
  fixResolved: ReturnType<typeof resolveFixtureTarget> | null,
  opts: VerbCommandOptions,
): Promise<VerbResult> {
  const bundleDir = ensureActiveBundleDir(store, ctx.stateDir, bundleSha);
  let preStateOverride: JcsValue | undefined;
  let preStateSource: "override" | "fixture" | undefined;
  if (opts.state !== undefined) {
    preStateOverride = resolveInputValue(opts.state, ctx, scopeKey, store, false);
    preStateSource = "override";
  } else if (fixResolved !== null) {
    preStateOverride = fixResolved.fixture.state;
    preStateSource = "fixture";
  }
  const sim = await simulateTurn(store, bundleDir, {
    target: effectiveTarget,
    payload,
    permitId: auth.id,
    scopeKey,
    taint: fixResolved?.fixture.taint ?? auth.taint,
    preStateOverride,
    preStateSource,
    prefetchedOverride: fixResolved !== null ? toDryRunPrefetchedViews(fixResolved.fixture.prefetched ?? {}) : undefined,
    sourceSchemaVer: fixResolved?.fixture.schema_ver,
    expectedEpoch: opts.expectedEpoch,
    tsOverride: fixResolved?.fixture.ts,
  });
  const outcome = fixResolved !== null ? projectDryRunMatch(fixResolved.fixture, sim) : sim;
  return {
    verb: "emit",
    stateModified: false,
    data: toJcsObjectCore(outcome),
    presentation: { kind: "dry_run", value: outcome },
    nextCommand: `capcli emit ${effectiveTarget}${opts.fixture !== undefined ? ` --fixture ${opts.fixture}` : ""}`,
  };
}

export async function admitAndMaybeWait(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
  input: {
    readonly target: string;
    readonly payload: JcsValue;
    readonly schema: SchemaNode;
    readonly permitId: string;
    readonly taint: AuthenticatedPermit["taint"];
    readonly requireClean: boolean;
    readonly scopeKey: string;
    readonly expectedEpoch?: number | undefined;
    readonly viewFence?: ViewFenceSpec | undefined;
    readonly corrId?: string | undefined;
    readonly dedupKey?: string | undefined;
    readonly note?: string | undefined;
    readonly offlineMsg: string;
  },
): Promise<{
  readonly signal_id: string;
  readonly corr_id: string;
  readonly state_modified: boolean;
  readonly wait_status?: string | undefined;
}> {
  if (opts.wait && ctx.endpoint === undefined) {
    throw createCapcliError("E_NEEDS_INPUT", input.offlineMsg, "caller", undefined, undefined, "capcli up");
  }
  const auditObj = {
    ...(opts.intent !== undefined ? { intent: opts.intent } : {}),
    ...(opts.session !== undefined ? { session_id: opts.session } : {}),
    ...(ctx.traceId !== undefined && ctx.traceId.length > 0 ? { trace_id: ctx.traceId } : {}),
    ...(input.note !== undefined ? { note: input.note } : {}),
  };
  const precondition =
    input.expectedEpoch !== undefined || input.viewFence !== undefined
      ? {
          ...(input.expectedEpoch !== undefined ? { expected_epoch: input.expectedEpoch } : {}),
          ...(input.viewFence !== undefined ? { view_fence: input.viewFence } : {}),
        }
      : undefined;
  const emitted = admitSignal(store, {
    target: input.target,
    payload: input.payload,
    schema: input.schema,
    permitId: input.permitId,
    signalId: newTraceIdAdapter(),
    corrId: input.corrId,
    taint: input.taint,
    requireClean: input.requireClean,
    scopeKey: input.scopeKey,
    dedupKey: input.dedupKey,
    precondition,
    auditMetaJson: Object.keys(auditObj).length > 0 ? canonicalizeJcs(auditObj) : undefined,
  });
  const waitStatus = opts.wait ? await waitCorrSettled(store, emitted.corr_id, DEFAULT_SYSTEM_LIMITS.timeout_ms) : undefined;
  return {
    signal_id: emitted.signal_id,
    corr_id: emitted.corr_id,
    state_modified: emitted.state_modified,
    ...(waitStatus !== undefined ? { wait_status: waitStatus } : {}),
  };
}

async function runLiveEmit(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  auth: AuthenticatedPermit,
  env: RuntimeEnv,
  registry: RegistryJson,
  bundleSha: string,
  scopeKey: string,
  effectiveTarget: string,
  payload: JcsValue,
  fixResolved: ReturnType<typeof resolveFixtureTarget> | null,
  opts: VerbCommandOptions,
): Promise<VerbResult> {
  assertAgentIntent(auth.principal, env, opts.intent, effectiveTarget.startsWith("io."));
  const targetSpec = resolveEmitTarget(registry, effectiveTarget, env, opts.confirm === true);
  let admittedPayload = payload;
  if (fixResolved?.fixture.schema_ver !== undefined && fixResolved.fixture.schema_ver < fixResolved.cellEntry.schema_ver) {
    const bundleDir = ensureActiveBundleDir(store, ctx.stateDir, bundleSha);
    const upcasted = await upcastFixtureInput(
      cellWorkerPath(bundleDir, workerCellIdOf(effectiveTarget)),
      fixResolved.fixture.schema_ver,
      fixResolved.cellEntry.schema_ver,
      fixResolved.fixture.message,
      null,
      payload,
      DEFAULT_SYSTEM_LIMITS.timeout_ms,
    );
    admittedPayload = upcasted.payload;
  }
  const res = await admitAndMaybeWait(store, ctx, opts, {
    target: effectiveTarget,
    payload: admittedPayload,
    schema: targetSpec.schema,
    permitId: auth.id,
    taint: auth.taint,
    requireClean: targetSpec.requireClean,
    scopeKey,
    expectedEpoch: opts.expectedEpoch,
    viewFence: ctx.viewFence,
    corrId: opts.corrId,
    dedupKey: opts.dedupKey,
    offlineMsg: "daemon offline; start capcli up before emit --wait",
  });
  return {
    verb: "emit",
    stateModified: res.state_modified,
    data:
      res.wait_status !== undefined
        ? { signal_id: res.signal_id, corr_id: res.corr_id, wait_status: res.wait_status }
        : { signal_id: res.signal_id, corr_id: res.corr_id },
    nextCommand: "capcli status --caps",
  };
}

export async function runEmitVerb(
  store: EngineStoreHandle,
  target: string,
  rawPayload: string,
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
): Promise<VerbResult> {
  const auth = resolveRequestPermit(store, ctx, opts);
  const env = assertEnvMatch(store, opts.env);
  if (opts.replayDlq !== undefined) return runReplayDlq(store, auth, opts);
  if (opts.state !== undefined && !opts.dryRun) throw createCapcliError("E_BANNED_FLAG", "--state requires --dry-run");
  const { bundle: activeBundle } = readActiveBundle(store);
  if (activeBundle === null) throw createNoActiveBundleError("emit");
  const registry = parseRegistryJson(activeBundle.registry_json);
  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
  const rawTarget = target.length > 0 ? target : (opts.target ?? "");
  if (rawTarget.length === 0) throw createCapcliError("E_NEEDS_INPUT", "emit requires a target");
  const fixResolved = opts.fixture !== undefined ? resolveFixtureTarget(registry, rawTarget, opts.fixture) : null;
  if (fixResolved !== null && rawPayload.length > 0) {
    throw createCapcliError("E_BANNED_FLAG", "cannot supply both explicit payload and --fixture");
  }
  const effectiveTarget = fixResolved !== null ? fixResolved.effectiveTarget : rawTarget;
  const payload =
    fixResolved !== null
      ? fixResolved.fixture.payload
      : resolveInputValue(rawPayload.length > 0 ? rawPayload : "{}", ctx, scopeKey, store, !opts.dryRun);
  if (opts.dryRun) {
    return runDryRunEmit(store, ctx, auth, activeBundle.bundle_sha256, scopeKey, effectiveTarget, payload, fixResolved, opts);
  }
  return runLiveEmit(store, ctx, auth, env, registry, activeBundle.bundle_sha256, scopeKey, effectiveTarget, payload, fixResolved, opts);
}
