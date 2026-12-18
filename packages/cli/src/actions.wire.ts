import {
  admitSignal,
  assertAgentIntent,
  assertEnvMatch,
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
  createCapcliError,
  extractPartitionBy,
  parseCellRef,
  parseSignalTarget,
} from "@capcli/protocol";
import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
import { assertResolvedPayloadCore } from "./archive.core";
import { resolveClientPayloadInput, uploadWorkspaceBlob } from "./archive.wire";
import { toJcsObjectCore } from "./caps-projection.core";
import { formatDryRunCore } from "./format.core";
import { fileExistsAdapter } from "./fs.adapter";
import { projectDryRunMatch } from "./inspect-projection.core";
import { newTraceIdAdapter, stringWidthAdapter } from "./stdio.adapter";
import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
import { resolveRequestPermit } from "./views.wire";

function resolveEmitTarget(
  registry: RegistryJson | null,
  target: string,
  env: string,
  confirm: boolean,
): { readonly schema: SchemaNode; readonly requireClean: boolean } {
  const parsed = parseSignalTarget(target);
  if (parsed.kind === "io") {
    if (env === "prod" && !confirm) throw createCapcliError("E_NEEDS_INPUT", "prod io probe requires --confirm");
    const opSpec =
      parsed.resourceId !== undefined && parsed.op !== undefined
        ? registry?.resources[parsed.resourceId]?.operations[parsed.op]
        : undefined;
    if (opSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown io probe target ${target}`);
    return { schema: opSpec.req, requireClean: true };
  }
  const msgSpec = parsed.kind === "cell" ? registry?.cells[parsed.cellId]?.messages[parsed.msgName] : undefined;
  if (msgSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown emit target ${target}`);
  return { schema: msgSpec.schema, requireClean: msgSpec.require_clean };
}

async function runReplayDlq(
  store: EngineStoreHandle,
  auth: AuthenticatedPermit,
  env: RuntimeEnv,
  opts: VerbCommandOptions,
): Promise<VerbResult> {
  if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "replay-dlq requires human principal");
  assertAgentIntent(auth.principal, env, opts.intent, false);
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

function resolveInputValue(rawInput: string, ctx: SurfaceContext, scopeKey: string, store: EngineStoreHandle): JcsValue {
  if (ctx.remoteMode) return assertResolvedPayloadCore(parseJcs(rawInput));
  return resolveClientPayloadInput(rawInput, ctx.workspaceDir, (bytes) => uploadWorkspaceBlob(store, ctx.workspaceDir, scopeKey, bytes));
}

function resolveFixtureTarget(
  registry: RegistryJson,
  rawTarget: string,
  fixtureName: string,
): { readonly effectiveTarget: string; readonly cellEntry: RegistryCellEntry; readonly fixture: RegistryFixtureEntry } {
  const colon = rawTarget.indexOf(":");
  const dot = rawTarget.lastIndexOf(".");
  const headRef = parseCellRef(rawTarget.split(".")[0] ?? rawTarget);
  const tailMsg = dot > 0 ? rawTarget.slice(dot + 1) : "";
  const hasMsg = dot > 0 && (colon === -1 || (tailMsg.length > 0 && tailMsg in (registry.cells[headRef.cellId]?.messages ?? {})));
  const parsed = hasMsg ? parseSignalTarget(rawTarget) : { ...parseCellRef(rawTarget), msgName: "" };
  const cellId = parsed.cellId;
  const cellEntry = registry.cells[cellId];
  if (cellEntry === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown cell ${cellId}`);
  const fixture = cellEntry.fixtures.find((f) => f.name === fixtureName);
  if (fixture === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown fixture ${fixtureName} on ${cellId}`);
  if (parsed.msgName.length > 0 && parsed.msgName !== fixture.message) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `target message ${parsed.msgName} mismatches fixture ${fixture.message}`);
  }
  const partitionBy = extractPartitionBy(cellEntry.concurrency);
  let partitionKey = parsed.partitionKey;
  if (partitionKey === undefined && partitionBy !== null) {
    const fromPayload = isJcsObject(fixture.payload) ? fixture.payload[partitionBy] : undefined;
    if (typeof fromPayload !== "string" || fromPayload.length === 0) {
      throw createCapcliError("E_NEEDS_INPUT", `fixture ${fixtureName} payload missing partition key ${partitionBy}`);
    }
    partitionKey = fromPayload;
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
    preStateOverride = resolveInputValue(opts.state, ctx, scopeKey, store);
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
  const text = formatDryRunCore(outcome, stringWidthAdapter);
  return {
    verb: "emit",
    stateModified: false,
    data: toJcsObjectCore(outcome),
    syncFrame: { kind: "snapshot", token: null, text, json: JSON.stringify(outcome) },
    nextCommand: `capcli emit ${effectiveTarget}${opts.fixture !== undefined ? ` --fixture ${opts.fixture}` : ""}`,
  };
}

function buildEmitAuditMeta(opts: VerbCommandOptions): string | undefined {
  const auditObj = {
    ...(opts.intent !== undefined ? { intent: opts.intent } : {}),
    ...(opts.session !== undefined ? { session_id: opts.session } : {}),
  };
  return Object.keys(auditObj).length > 0 ? canonicalizeJcs(auditObj) : undefined;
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
  if (opts.wait && ctx.endpoint === undefined) {
    throw createCapcliError(
      "E_NEEDS_INPUT",
      "daemon offline; start capcli up before emit --wait",
      "caller",
      undefined,
      undefined,
      "capcli up",
    );
  }
  assertAgentIntent(auth.principal, env, opts.intent, effectiveTarget.startsWith("io."));
  const targetSpec = resolveEmitTarget(registry, effectiveTarget, env, opts.confirm === true);
  let admittedPayload = payload;
  if (fixResolved?.fixture.schema_ver !== undefined && fixResolved.fixture.schema_ver < fixResolved.cellEntry.schema_ver) {
    const bundleDir = ensureActiveBundleDir(store, ctx.stateDir, bundleSha);
    const upcasted = await upcastFixtureInput(
      bundleDir,
      fixResolved.fixture.schema_ver,
      fixResolved.cellEntry.schema_ver,
      fixResolved.fixture.message,
      null,
      payload,
      DEFAULT_SYSTEM_LIMITS.timeout_ms,
    );
    admittedPayload = upcasted.payload;
  }
  const emitted = admitSignal(store, {
    target: effectiveTarget,
    payload: admittedPayload,
    schema: targetSpec.schema,
    permitId: auth.id,
    signalId: ctx.traceId !== undefined && ctx.traceId.length > 0 ? ctx.traceId : newTraceIdAdapter(),
    corrId: opts.corrId,
    taint: auth.taint,
    requireClean: targetSpec.requireClean,
    scopeKey,
    dedupKey: opts.dedupKey,
    precondition: opts.expectedEpoch !== undefined ? { expected_epoch: opts.expectedEpoch } : undefined,
    auditMetaJson: buildEmitAuditMeta(opts),
  });
  const waitStatus = opts.wait ? await waitCorrSettled(store, emitted.corr_id, DEFAULT_SYSTEM_LIMITS.timeout_ms) : undefined;
  return {
    verb: "emit",
    stateModified: emitted.state_modified,
    data:
      waitStatus !== undefined
        ? { signal_id: emitted.signal_id, corr_id: emitted.corr_id, wait_status: waitStatus }
        : { signal_id: emitted.signal_id, corr_id: emitted.corr_id },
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
  if (opts.replayDlq !== undefined) return runReplayDlq(store, auth, env, opts);
  if (opts.state !== undefined && !opts.dryRun) throw createCapcliError("E_BANNED_FLAG", "--state requires --dry-run");
  const { bundle: activeBundle } = readActiveBundle(store);
  if (activeBundle === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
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
    fixResolved !== null ? fixResolved.fixture.payload : resolveInputValue(rawPayload.length > 0 ? rawPayload : "{}", ctx, scopeKey, store);
  if (opts.dryRun) {
    return runDryRunEmit(store, ctx, auth, activeBundle.bundle_sha256, scopeKey, effectiveTarget, payload, fixResolved, opts);
  }
  return runLiveEmit(store, ctx, auth, env, registry, activeBundle.bundle_sha256, scopeKey, effectiveTarget, payload, fixResolved, opts);
}
