import {
  type EngineStore,
  type JournalRow,
  admitSignal,
  assertAgentIntent,
  assertEnvMatch,
  cellWorkerPath,
  narrowScopeKey,
  readActiveBundle,
  readActiveRegistry,
  readInstanceConfig,
  readJournalByCorrScoped,
  replayDlqSignal,
  simulateTurn,
  upcastFixtureInput,
  waitCorrSettled,
} from "@capcli/engine";
import {
  type AdmissionEmitResult,
  type AuthenticatedPermit,
  CapcliDomainError,
  DiagCode,
  type EmitCommandOptions,
  type JcsValue,
  type RegistryCellEntry,
  type RegistryFixtureEntry,
  type RegistryJson,
  type RuntimeEnv,
  type SchemaNode,
  type VerbFailure,
  type VerbResult,
  type ViewFenceSpec,
  type WaitParkedFields,
  type WaitStatus,
  assertResolvedPayload,
  canonicalizeJcs,
  createCapcliError,
  fromEntries,
  isJcsObject,
  mapWaitFailure,
  objectEntries,
  parseCellRef,
  parseJcs,
  parseSignalTarget,
  resolveCellPartitionKey,
  toPrefetchedViewsMap,
} from "@capcli/protocol";
import { newTraceId, nowMs, resolveClientPayloadInput, sha256Hex } from "@capcli/runtime";
import { uploadWorkspaceBlob } from "./archive.wire.js";
import { resolveRequestPermit } from "./auth.wire.js";
import { engineOptionsFor } from "./engine-options.wire.js";
import { projectDryRunMatch } from "./inspect.core.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import { hydrateBundleDir } from "./store.wire.js";
import { assertExternalCellCallableCore, assertExternalResourceCallableCore } from "./surface-policy.core.js";
import type { SurfaceContext } from "./surface.types.js";

interface ResolvedFixtureTarget {
  readonly effectiveTarget: string;
  readonly cellId: string;
  readonly cellEntry: RegistryCellEntry;
  readonly fixture: RegistryFixtureEntry;
}

export function resolveFixtureTarget(registry: RegistryJson, rawTarget: string, fixtureName: string): ResolvedFixtureTarget {
  let cellId: string;
  let msgHint: string;
  let explicitKey: string | undefined;
  try {
    const parsed = parseSignalTarget(rawTarget);
    if (parsed.kind !== "cell")
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `invalid fixture target ${rawTarget}` });
    cellId = parsed.cellId;
    msgHint = parsed.msgName;
    explicitKey = parsed.partitionKey;
  } catch (err) {
    if (!(err instanceof CapcliDomainError)) throw err;
    const ref = parseCellRef(rawTarget);
    cellId = ref.cellId;
    msgHint = "";
    explicitKey = ref.partitionKey;
  }
  const cellEntry = registry.cells[cellId];
  if (cellEntry === undefined) throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `unknown cell ${cellId}` });
  const fixture = cellEntry.fixtures.find((f) => f.name === fixtureName);
  if (fixture === undefined)
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `unknown fixture ${fixtureName} on ${cellId}` });
  if (msgHint.length > 0 && msgHint !== fixture.message) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `target message ${msgHint} mismatches fixture ${fixture.message}`,
    });
  }
  const partitionKey = resolveCellPartitionKey(cellEntry.concurrency, isJcsObject(fixture.payload) ? fixture.payload : {}, explicitKey);
  const effectiveTarget =
    partitionKey === "_stateless" || partitionKey === "_singleton"
      ? `${cellId}.${fixture.message}`
      : `${cellId}:${partitionKey}.${fixture.message}`;
  return { effectiveTarget, cellId, cellEntry, fixture };
}

export function fixtureViewIds(fixResolved: ResolvedFixtureTarget): Readonly<Record<string, string>> {
  const bindings = {
    ...(fixResolved.cellEntry.prefetch ?? {}),
    ...(fixResolved.cellEntry.messages[fixResolved.fixture.message]?.prefetch ?? {}),
  };
  return fromEntries(objectEntries(bindings).map(([slot, binding]) => [slot, binding.view_id]));
}

function resolveInputValue(rawInput: string, ctx: SurfaceContext, scopeKey: string, store: EngineStore, upload: boolean): JcsValue {
  if (ctx.mode === "remote") {
    if (rawInput.startsWith("@"))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: "remote emit cannot reference server @file payloads",
        culprit: "caller",
      });
    return assertResolvedPayload(parseJcs(rawInput));
  }
  return resolveClientPayloadInput(rawInput, ctx.workspaceDir, upload ? (bytes) => uploadWorkspaceBlob(store, scopeKey, bytes) : undefined);
}

function ensureActiveBundleDir(store: EngineStore, stateDir: string, bundleSha: string): string {
  const bundleDir = `${stateDir}/public/bundles/${bundleSha}`;
  hydrateBundleDir(store, bundleSha, bundleDir);
  return bundleDir;
}

interface EmitContext {
  readonly store: EngineStore;
  readonly ctx: SurfaceContext;
  readonly auth: AuthenticatedPermit;
  readonly bundleSha: string;
  readonly scopeKey: string;
  readonly effectiveTarget: string;
  readonly payload: JcsValue;
  readonly fixResolved: ResolvedFixtureTarget | null;
  readonly opts: EmitCommandOptions;
}

async function runDryRunEmit(emit: EmitContext): Promise<VerbResult> {
  const { store, ctx, auth, bundleSha, scopeKey, effectiveTarget, payload, fixResolved, opts } = emit;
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
  const sim = await simulateTurn(
    store,
    bundleDir,
    {
      target: effectiveTarget,
      payload,
      permit_id: auth.id,
      scope_key: scopeKey,
      taint: fixResolved?.fixture.taint ?? auth.taint,
      pre_state_override: preStateOverride,
      pre_state_source: preStateSource,
      prefetched_override:
        fixResolved !== null ? toPrefetchedViewsMap(fixResolved.fixture.prefetched, sha256Hex, fixtureViewIds(fixResolved)) : undefined,
      source_schema_ver: fixResolved?.fixture.schema_ver,
      expected_epoch: opts.expected_epoch,
      ts_override: fixResolved?.fixture.ts,
    },
    nowMs(),
    undefined,
    engineOptionsFor(store, ctx.stateDir, ctx.supervisor),
  );
  const outcome = fixResolved !== null ? projectDryRunMatch(fixResolved.fixture, sim) : sim;
  return {
    ok: true,
    verb: "emit",
    stateModified: false,
    data: toJcsObjectCore(outcome),
    presentation: { kind: "dry_run", value: outcome },
    nextCommand: `capcli emit ${effectiveTarget}${opts.fixture !== undefined ? ` --fixture ${opts.fixture}` : ""}`,
  };
}

interface AdmitOptions {
  readonly wait?: boolean | undefined;
  readonly intent?: string | undefined;
  readonly session?: string | undefined;
}

export const admitOptionsOf = (opts: AdmitOptions): AdmitOptions => ({ wait: opts.wait, intent: opts.intent, session: opts.session });

interface AdmitSignalInput {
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
  readonly timeoutMs: number;
}

interface AdmitSignalResult extends AdmissionEmitResult, WaitParkedFields {
  readonly commit_seq?: number | undefined;
  readonly state_epoch?: number | undefined;
  readonly wait_status?: WaitStatus | undefined;
  readonly error_code?: string | undefined;
  readonly wait_reason?: string | undefined;
  readonly failure?: VerbFailure | undefined;
}

const buildAuditMetaJson = (opts: AdmitOptions, ctx: SurfaceContext, note?: string): string | undefined => {
  const auditObj = {
    ...(opts.intent !== undefined ? { intent: opts.intent } : {}),
    ...(opts.session !== undefined ? { session_id: opts.session } : {}),
    ...(ctx.traceId !== undefined && ctx.traceId.length > 0 ? { trace_id: ctx.traceId } : {}),
    ...(note !== undefined ? { note } : {}),
  };
  return Object.keys(auditObj).length > 0 ? canonicalizeJcs(auditObj) : undefined;
};

const buildPrecondition = (input: AdmitSignalInput) =>
  input.expectedEpoch !== undefined || input.viewFence !== undefined
    ? {
        ...(input.expectedEpoch !== undefined ? { expected_epoch: input.expectedEpoch } : {}),
        ...(input.viewFence !== undefined ? { view_fence: input.viewFence } : {}),
      }
    : undefined;

function projectAdmitData(
  res: AdmitSignalResult,
  extra: { readonly state_modified?: boolean | undefined; readonly gate_id?: string | undefined },
): Record<string, string | number | boolean> {
  return {
    signal_id: res.signal_id,
    corr_id: res.corr_id,
    ...(extra.state_modified !== undefined ? { state_modified: extra.state_modified } : {}),
    ...(extra.gate_id !== undefined ? { gate_id: extra.gate_id } : {}),
    deduplicated: res.deduplicated,
    ...(res.commit_seq !== undefined ? { commit_seq: res.commit_seq } : {}),
    ...(res.state_epoch !== undefined ? { state_epoch: res.state_epoch } : {}),
    ...waitFieldsOf(res),
    ...(res.error_code !== undefined ? { error_code: res.error_code } : {}),
    ...(res.reason !== undefined ? { reason: res.reason } : {}),
  };
}

const waitFieldsOf = (res: AdmitSignalResult): Record<string, string | number> => ({
  ...(res.wait_status !== undefined ? { wait_status: res.wait_status } : {}),
  ...(res.wait_reason !== undefined ? { wait_reason: res.wait_reason } : {}),
  ...(res.retry_after_ms !== undefined ? { retry_after_ms: res.retry_after_ms } : {}),
  ...(res.lease_expires_at !== undefined ? { lease_expires_at: res.lease_expires_at } : {}),
  ...(res.next_deliver_at !== undefined ? { next_deliver_at: res.next_deliver_at } : {}),
});

const rowTargetsInput = (row: JournalRow, target: string): boolean => {
  if (row.target === target) return true;
  try {
    const input = parseSignalTarget(target);
    const journal = parseSignalTarget(row.target);
    return (
      input.kind === "cell" &&
      journal.kind === "cell" &&
      input.cellId === journal.cellId &&
      input.msgName === journal.msgName &&
      (input.partitionKey === undefined || input.partitionKey === row.partition_key)
    );
  } catch {
    return false;
  }
};

const settledCommitRow = (rows: readonly JournalRow[], target: string): JournalRow | undefined => {
  const committed = rows.filter((row) => row.outcome === "committed" && row.commit_seq !== null);
  const matching = committed.filter((row) => rowTargetsInput(row, target));
  const pool = matching.length > 0 ? matching : committed;
  return pool.reduce<JournalRow | undefined>(
    (best, row) => (best === undefined || (row.commit_seq ?? 0) > (best.commit_seq ?? 0) ? row : best),
    undefined,
  );
};

const settledCommitFields = (
  store: EngineStore,
  input: AdmitSignalInput,
  emitted: { readonly corr_id: string; readonly deduplicated: boolean },
  waitStatus: WaitStatus | undefined,
): { readonly commit_seq?: number; readonly state_epoch?: number } => {
  if (waitStatus !== "settled" || emitted.deduplicated) return {};
  const row = settledCommitRow(readJournalByCorrScoped(store, emitted.corr_id, input.scopeKey), input.target);
  return row?.commit_seq === null || row?.commit_seq === undefined ? {} : { commit_seq: row.commit_seq, state_epoch: row.state_epoch };
};

async function admitAndMaybeWait(
  store: EngineStore,
  ctx: SurfaceContext,
  opts: AdmitOptions,
  input: AdmitSignalInput,
): Promise<AdmitSignalResult> {
  if (opts.wait && ctx.endpoint === undefined) {
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: input.offlineMsg, culprit: "caller", nextCommand: "capcli up" });
  }
  const emitted = await admitSignal(
    store,
    {
      target: input.target,
      payload: input.payload,
      schema: input.schema,
      permit_id: input.permitId,
      signal_id: newTraceId(),
      corr_id: input.corrId,
      taint: input.taint,
      require_clean: input.requireClean,
      scope_key: input.scopeKey,
      dedup_key: input.dedupKey,
      precondition: buildPrecondition(input),
      audit_meta_json: buildAuditMetaJson(opts, ctx, input.note),
    },
    nowMs(),
    engineOptionsFor(store, ctx.stateDir, ctx.supervisor, ctx.mirror),
  );
  const timeoutMs = input.timeoutMs;
  const outcome = opts.wait ? await waitCorrSettled(store, emitted.corr_id, input.scopeKey, timeoutMs) : undefined;
  const projection = outcome !== undefined ? mapWaitFailure(outcome, emitted.signal_id, emitted.corr_id) : {};
  const commitFields = settledCommitFields(store, input, emitted, outcome?.status);
  return {
    signal_id: emitted.signal_id,
    corr_id: emitted.corr_id,
    state_modified: emitted.state_modified,
    deduplicated: emitted.deduplicated,
    ...commitFields,
    ...(outcome !== undefined ? { wait_status: outcome.status } : {}),
    ...(outcome?.reason !== undefined ? { wait_reason: outcome.reason } : {}),
    ...(outcome?.retry_after_ms !== undefined ? { retry_after_ms: outcome.retry_after_ms } : {}),
    ...(outcome?.lease_expires_at !== undefined ? { lease_expires_at: outcome.lease_expires_at } : {}),
    ...(outcome?.next_deliver_at !== undefined ? { next_deliver_at: outcome.next_deliver_at } : {}),
    ...projection,
  };
}

export async function runAdmitVerb(
  store: EngineStore,
  ctx: SurfaceContext,
  opts: AdmitOptions,
  input: AdmitSignalInput,
  presentation: {
    readonly verb: "emit" | "permit";
    readonly extra: { readonly state_modified?: boolean | undefined; readonly gate_id?: string | undefined };
    readonly nextCommand: string;
    readonly includeStateModified?: boolean | undefined;
  },
): Promise<VerbResult> {
  const res = await admitAndMaybeWait(store, ctx, opts, input);
  const base = {
    verb: presentation.verb,
    stateModified: res.state_modified,
    data: projectAdmitData(res, {
      ...presentation.extra,
      ...(presentation.includeStateModified === true ? { state_modified: res.state_modified } : {}),
    }),
    nextCommand: res.failure?.nextCommand ?? presentation.nextCommand,
  };
  return res.failure !== undefined ? { ...base, ok: false, failure: res.failure } : { ...base, ok: true };
}

function resolveEmitTarget(
  registry: RegistryJson | null,
  target: string,
  env: string,
  confirm: boolean,
): { readonly schema: SchemaNode; readonly requireClean: boolean } {
  const parsed = parseSignalTarget(target);
  if (parsed.kind === "topic") {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `topic targets are internal fan-out; emit a cell message instead: ${target}`,
    });
  }
  if (parsed.kind === "io") {
    if (env === "prod" && !confirm) throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: "prod io probe requires --confirm" });
    const opSpec = registry?.resources[parsed.resourceId]?.operations[parsed.op];
    if (opSpec === undefined) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unknown io probe target ${target}` });
    return { schema: opSpec.req, requireClean: true };
  }
  const msgSpec = parsed.kind === "cell" ? registry?.cells[parsed.cellId]?.messages[parsed.msgName] : undefined;
  if (msgSpec === undefined) throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unknown emit target ${target}` });
  return { schema: msgSpec.schema, requireClean: msgSpec.require_clean };
}

interface LiveEmitContext extends EmitContext {
  readonly env: RuntimeEnv;
  readonly registry: RegistryJson;
}

async function runLiveEmit(emit: LiveEmitContext): Promise<VerbResult> {
  const { store, ctx, auth, env, registry, bundleSha, scopeKey, effectiveTarget, payload, fixResolved, opts } = emit;
  assertAgentIntent(auth.principal, env, opts.intent, effectiveTarget.startsWith("io."));
  const targetSpec = resolveEmitTarget(registry, effectiveTarget, env, opts.confirm === true);
  let admittedPayload = payload;
  if (fixResolved?.fixture.schema_ver !== undefined && fixResolved.fixture.schema_ver < fixResolved.cellEntry.schema_ver) {
    const bundleDir = ensureActiveBundleDir(store, ctx.stateDir, bundleSha);
    const config = readInstanceConfig(store);
    const upcasted = await upcastFixtureInput({
      workerFile: cellWorkerPath(bundleDir, fixResolved.cellId),
      fromVer: fixResolved.fixture.schema_ver,
      toVer: fixResolved.cellEntry.schema_ver,
      message: fixResolved.fixture.message,
      state: fixResolved.fixture.state,
      payload,
      timeoutMs: registry.limits.timeout_ms,
      opts: { sandbox: config.worker?.sandbox, env: config.env },
    });
    admittedPayload = upcasted.payload;
  }
  return runAdmitVerb(
    store,
    ctx,
    admitOptionsOf(opts),
    {
      target: effectiveTarget,
      payload: admittedPayload,
      schema: targetSpec.schema,
      permitId: auth.id,
      taint: auth.taint,
      requireClean: targetSpec.requireClean,
      scopeKey,
      expectedEpoch: opts.expected_epoch,
      viewFence: ctx.viewFence,
      corrId: opts.corr,
      dedupKey: opts.dedup_key,
      offlineMsg: "daemon offline; start capcli up before emit --wait",
      timeoutMs: registry.limits.timeout_ms,
    },
    { verb: "emit", extra: {}, nextCommand: "capcli status --caps", includeStateModified: true },
  );
}

function resolveEmitRequest(input: {
  readonly store: EngineStore;
  readonly ctx: SurfaceContext;
  readonly registry: RegistryJson;
  readonly target: string;
  readonly rawPayload: string;
  readonly scopeKey: string;
  readonly opts: EmitCommandOptions;
}): { readonly fixResolved: ResolvedFixtureTarget | null; readonly effectiveTarget: string; readonly payload: JcsValue } {
  const { store, ctx, registry, target, rawPayload, scopeKey, opts } = input;
  const rawTarget = target.length > 0 ? target : (opts.target ?? "");
  if (opts.fixture !== undefined && rawPayload.length > 0)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "cannot supply both explicit payload and --fixture; payload comes from the fixture",
      culprit: "caller",
    });
  if (rawTarget.length === 0)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: "missing <target>; usage: capcli emit <target> [payload-json]",
      culprit: "caller",
      nextCommand: "capcli emit <target> [payload-json]",
    });
  const fixResolved = opts.fixture !== undefined ? resolveFixtureTarget(registry, rawTarget, opts.fixture) : null;
  const effectiveTarget = fixResolved !== null ? fixResolved.effectiveTarget : rawTarget;
  const payload =
    fixResolved !== null
      ? fixResolved.fixture.payload
      : resolveInputValue(rawPayload.length > 0 ? rawPayload : "{}", ctx, scopeKey, store, !opts.dry_run);
  return { fixResolved, effectiveTarget, payload };
}

const requireActiveBundle = <T>(value: T | null): T => {
  if (value === null)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: "no active bundle for emit; run capcli verify && capcli apply",
      culprit: "caller",
    });
  return value;
};

export async function runEmitVerb(
  store: EngineStore,
  target: string,
  rawPayload: string,
  ctx: SurfaceContext,
  opts: EmitCommandOptions,
): Promise<VerbResult> {
  const auth = resolveRequestPermit(store, ctx, opts);
  const env = assertEnvMatch(store, opts.env);
  if (opts.replay_dlq !== undefined) return runReplayDlq(store, auth, opts);
  const activeBundle = requireActiveBundle(readActiveBundle(store).bundle);
  const registry = requireActiveBundle(readActiveRegistry(store));
  const scopeKey = narrowScopeKey(auth.scope_key, opts.scope_key);
  const { fixResolved, effectiveTarget, payload } = resolveEmitRequest({ store, ctx, registry, target, rawPayload, scopeKey, opts });
  const parsedTarget = parseSignalTarget(effectiveTarget);
  if (parsedTarget.kind === "cell") assertExternalCellCallableCore(registry, parsedTarget.cellId);
  if (parsedTarget.kind === "io") assertExternalResourceCallableCore(registry, parsedTarget.resourceId);
  const emit: EmitContext = {
    store,
    ctx,
    auth,
    bundleSha: activeBundle.bundle_sha256,
    scopeKey,
    effectiveTarget,
    payload,
    fixResolved,
    opts,
  };
  if (opts.dry_run) return runDryRunEmit(emit);
  return runLiveEmit({ ...emit, env, registry });
}

export async function runReplayDlq(store: EngineStore, auth: AuthenticatedPermit, opts: EmitCommandOptions): Promise<VerbResult> {
  if (auth.principal !== "human") throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "replay-dlq requires human principal" });
  if (auth.scope_key !== "*") throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "replay-dlq requires root scope" });
  if (opts.dry_run !== true && opts.confirm !== true)
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: "replay-dlq requires --dry-run or --confirm" });
  const signalOrTarget = (opts.replay_dlq ?? "").length > 0 ? (opts.replay_dlq ?? "") : (opts.target ?? "");
  const replayed = replayDlqSignal(store, signalOrTarget, Boolean(opts.dry_run), nowMs());
  return {
    ok: true,
    verb: "emit",
    stateModified: replayed.state_modified,
    data: { signal_id: replayed.signal_id, corr_id: replayed.corr_id },
    nextCommand: "capcli status",
  };
}
