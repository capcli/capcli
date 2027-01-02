import {
  type EngineStore,
  type JournalRow,
  admitSignal,
  assertAgentIntentCore,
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
import { hydrateBundleDir } from "@capcli/engine";
import {
  type AdmissionEmitResult,
  type AuthenticatedPermit,
  CapcliDomainError,
  type CellFixtureTurn,
  type CellMessageManifest,
  DiagCode,
  type EmitCommandOptions,
  type JcsValue,
  type PermitCommandOptions,
  type RegistryCellEntry,
  type RegistryJson,
  type RuntimeEnv,
  type SchemaNode,
  type SimulateTurnInput,
  type VerbFailure,
  type VerbResult,
  type ViewFenceSpec,
  type WaitParkedFields,
  type WaitStatus,
  assertResolvedPayload,
  canonicalizeJcs,
  fromEntries,
  isJcsObject,
  mapWaitFailure,
  objectEntries,
  parseCellRef,
  parseJcs,
  parseSignalTarget,
  resolveCellPartitionKey,
  stripUndefined,
  toPrefetchedViewsMap,
} from "@capcli/protocol";
import { newTraceId, nowMs, resolveClientPayloadInput, sha256Hex } from "@capcli/runtime";
import { engineOptionsFor, resolveRequestPermit } from "./bus.wire.js";
import { uploadWorkspaceBlob } from "./data.wire.js";
import { projectDryRunMatch } from "./inspect.core.js";
import { assertExternalCellCallableCore, assertExternalResourceCallableCore, fail, verbOk } from "./policy.core.js";
import type { SurfaceContext } from "./surface.types.js";

interface ResolvedFixtureTarget {
  readonly effectiveTarget: string;
  readonly cellId: string;
  readonly cellEntry: RegistryCellEntry;
  readonly fixture: CellFixtureTurn;
}

export function resolveFixtureTarget(registry: RegistryJson, rawTarget: string, fixtureName: string): ResolvedFixtureTarget {
  let cellId: string;
  let msgHint: string;
  let explicitKey: string | undefined;
  try {
    const parsed = parseSignalTarget(rawTarget);
    if (parsed.kind !== "cell") fail(DiagCode.E_CONTRACT_VIOLATION, `invalid fixture target ${rawTarget}`);
    cellId = parsed.cell_id;
    msgHint = parsed.msg_name;
    explicitKey = parsed.partition_key;
  } catch (err) {
    if (!(err instanceof CapcliDomainError)) throw err;
    const ref = parseCellRef(rawTarget);
    cellId = ref.cell_id;
    msgHint = "";
    explicitKey = ref.partition_key;
  }
  const cellEntry = registry.cells[cellId];
  if (cellEntry === undefined) fail(DiagCode.E_NEEDS_INPUT, `unknown cell ${cellId}`);
  const fixture = cellEntry.fixtures.find((f) => f.name === fixtureName);
  if (fixture === undefined) fail(DiagCode.E_NEEDS_INPUT, `unknown fixture ${fixtureName} on ${cellId}`);
  if (msgHint.length > 0 && msgHint !== fixture.message) {
    fail(DiagCode.E_CONTRACT_VIOLATION, `target message ${msgHint} mismatches fixture ${fixture.message}`);
  }
  const partition_key = resolveCellPartitionKey(cellEntry.concurrency, isJcsObject(fixture.payload) ? fixture.payload : {}, explicitKey);
  const effectiveTarget =
    partition_key === "_stateless" || partition_key === "_singleton"
      ? `${cellId}.${fixture.message}`
      : `${cellId}:${partition_key}.${fixture.message}`;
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
      fail(DiagCode.E_CONTRACT_VIOLATION, "remote emit cannot reference server @file payloads", { culprit: "caller" });
    return assertResolvedPayload(parseJcs(rawInput));
  }
  return resolveClientPayloadInput(
    rawInput,
    ctx.workspace_dir,
    upload ? (bytes) => uploadWorkspaceBlob(store, scopeKey, bytes) : undefined,
    { excludePrefixes: [".capcli"] },
  );
}

function ensureActiveBundleDir(store: EngineStore, state_dir: string, bundleSha: string): string {
  const bundleDir = `${state_dir}/public/bundles/${bundleSha}`;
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
  const bundleDir = ensureActiveBundleDir(store, ctx.state_dir, bundleSha);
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
    engineOptionsFor(store, ctx.state_dir, ctx.supervisor),
  );
  const outcome = fixResolved !== null ? projectDryRunMatch(fixResolved.fixture, sim) : sim;
  return verbOk(
    "emit",
    stripUndefined(outcome),
    `capcli emit ${effectiveTarget}${opts.fixture !== undefined ? ` --fixture ${opts.fixture}` : ""}`,
    { presentation: { kind: "dry_run", value: outcome } },
  );
}

type AdmitOptions = Pick<PermitCommandOptions, "wait" | "intent" | "session" | "dedup_key" | "corr" | "note">;

type AdmitTargetSpec = Pick<CellMessageManifest, "schema" | "require_clean">;

type AdmitSignalDescriptor = Pick<SimulateTurnInput, "target" | "payload" | "scope_key" | "expected_epoch">;

interface AdmitVerbRequest {
  readonly auth: AuthenticatedPermit;
  readonly opts: AdmitOptions;
  readonly registry: RegistryJson;
  readonly spec: AdmitTargetSpec;
  readonly signal: AdmitSignalDescriptor;
  readonly view_fence?: ViewFenceSpec | undefined;
  readonly presentation: {
    readonly verb: "emit" | "permit";
    readonly extra: { readonly state_modified?: boolean | undefined; readonly gate_id?: string | undefined };
    readonly next_command: string;
    readonly includeStateModified?: boolean | undefined;
  };
}

interface AdmitSignalInput {
  readonly target: string;
  readonly payload: JcsValue;
  readonly schema: SchemaNode;
  readonly permitId: string;
  readonly taint: AuthenticatedPermit["taint"];
  readonly requireClean: boolean;
  readonly scopeKey: string;
  readonly expectedEpoch?: number | undefined;
  readonly view_fence?: ViewFenceSpec | undefined;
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
    ...(ctx.trace_id !== undefined && ctx.trace_id.length > 0 ? { trace_id: ctx.trace_id } : {}),
    ...(note !== undefined ? { note } : {}),
  };
  return Object.keys(auditObj).length > 0 ? canonicalizeJcs(auditObj) : undefined;
};

const buildPrecondition = (input: AdmitSignalInput) =>
  input.expectedEpoch !== undefined || input.view_fence !== undefined
    ? {
        ...(input.expectedEpoch !== undefined ? { expected_epoch: input.expectedEpoch } : {}),
        ...(input.view_fence !== undefined ? { view_fence: input.view_fence } : {}),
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
      input.cell_id === journal.cell_id &&
      input.msg_name === journal.msg_name &&
      (input.partition_key === undefined || input.partition_key === row.partition_key)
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
    fail(DiagCode.E_NEEDS_INPUT, input.offlineMsg, { culprit: "caller", next_command: "capcli up" });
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
    engineOptionsFor(store, ctx.state_dir, ctx.supervisor, ctx.mirror),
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

export async function runAdmitVerb(store: EngineStore, ctx: SurfaceContext, request: AdmitVerbRequest): Promise<VerbResult> {
  const { auth, opts, registry, spec, signal, presentation } = request;
  const input: AdmitSignalInput = {
    target: signal.target,
    payload: signal.payload,
    schema: spec.schema,
    permitId: auth.id,
    taint: auth.taint,
    requireClean: spec.require_clean,
    scopeKey: signal.scope_key,
    expectedEpoch: signal.expected_epoch,
    view_fence: request.view_fence,
    corrId: opts.corr,
    dedupKey: opts.dedup_key,
    note: opts.note,
    offlineMsg: `daemon offline; start capcli up before ${presentation.verb === "emit" ? "emit" : "permit approve"} --wait`,
    timeoutMs: registry.limits.timeout_ms,
  };
  const res = await admitAndMaybeWait(store, ctx, opts, input);
  const base = {
    verb: presentation.verb,
    state_modified: res.state_modified,
    data: projectAdmitData(res, {
      ...presentation.extra,
      ...(presentation.includeStateModified === true ? { state_modified: res.state_modified } : {}),
    }),
    next_command: res.failure?.next_command ?? presentation.next_command,
  };
  return res.failure !== undefined ? { ...base, ok: false, failure: res.failure } : { ...base, ok: true };
}

function resolveEmitTarget(registry: RegistryJson | null, target: string, env: string, confirm: boolean): AdmitTargetSpec {
  const parsed = parseSignalTarget(target);
  if (parsed.kind === "topic") {
    fail(DiagCode.E_CONTRACT_VIOLATION, `topic targets are internal fan-out; emit a cell message instead: ${target}`);
  }
  if (parsed.kind === "io") {
    if (env === "prod" && !confirm) fail(DiagCode.E_NEEDS_INPUT, "prod io probe requires --confirm");
    const opSpec = registry?.resources[parsed.resource_id]?.operations[parsed.op];
    if (opSpec === undefined) fail(DiagCode.E_CONTRACT_VIOLATION, `unknown io probe target ${target}`);
    return { schema: opSpec.req, require_clean: true };
  }
  const msgSpec = parsed.kind === "cell" ? registry?.cells[parsed.cell_id]?.messages[parsed.msg_name] : undefined;
  if (msgSpec === undefined) fail(DiagCode.E_CONTRACT_VIOLATION, `unknown emit target ${target}`);
  return { schema: msgSpec.schema, require_clean: msgSpec.require_clean };
}

interface LiveEmitContext extends EmitContext {
  readonly env: RuntimeEnv;
  readonly registry: RegistryJson;
}

async function runLiveEmit(emit: LiveEmitContext): Promise<VerbResult> {
  const { store, ctx, auth, env, registry, bundleSha, scopeKey, effectiveTarget, payload, fixResolved, opts } = emit;
  assertAgentIntentCore(auth.principal, env, opts.intent, effectiveTarget.startsWith("io."));
  const targetSpec = resolveEmitTarget(registry, effectiveTarget, env, opts.confirm === true);
  let admittedPayload = payload;
  if (fixResolved?.fixture.schema_ver !== undefined && fixResolved.fixture.schema_ver < fixResolved.cellEntry.schema_ver) {
    const bundleDir = ensureActiveBundleDir(store, ctx.state_dir, bundleSha);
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
  return runAdmitVerb(store, ctx, {
    auth,
    opts,
    registry,
    spec: targetSpec,
    signal: { target: effectiveTarget, payload: admittedPayload, scope_key: scopeKey, expected_epoch: opts.expected_epoch },
    view_fence: ctx.view_fence,
    presentation: { verb: "emit", extra: {}, next_command: "capcli status --caps", includeStateModified: true },
  });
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
    fail(DiagCode.E_CONTRACT_VIOLATION, "cannot supply both explicit payload and --fixture; payload comes from the fixture", {
      culprit: "caller",
    });
  if (rawTarget.length === 0)
    fail(DiagCode.E_NEEDS_INPUT, "missing <target>; usage: capcli emit <target> [payload-json]", {
      culprit: "caller",
      next_command: "capcli emit <target> [payload-json]",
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
  if (value === null) fail(DiagCode.E_NEEDS_INPUT, "no active bundle for emit; run capcli verify && capcli apply", { culprit: "caller" });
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
  if (parsedTarget.kind === "cell") assertExternalCellCallableCore(registry, parsedTarget.cell_id);
  if (parsedTarget.kind === "io") assertExternalResourceCallableCore(registry, parsedTarget.resource_id);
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
  if (auth.principal !== "human") fail(DiagCode.E_SCOPE_DENIED, "replay-dlq requires human principal");
  if (auth.scope_key !== "*") fail(DiagCode.E_SCOPE_DENIED, "replay-dlq requires root scope");
  if (opts.dry_run !== true && opts.confirm !== true) fail(DiagCode.E_NEEDS_INPUT, "replay-dlq requires --dry-run or --confirm");
  const signalOrTarget = (opts.replay_dlq ?? "").length > 0 ? (opts.replay_dlq ?? "") : (opts.target ?? "");
  const replayed = replayDlqSignal(store, signalOrTarget, Boolean(opts.dry_run), nowMs());
  return verbOk("emit", { signal_id: replayed.signal_id, corr_id: replayed.corr_id }, "capcli status", {
    state_modified: replayed.state_modified,
  });
}
