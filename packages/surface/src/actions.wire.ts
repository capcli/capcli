import {
  assertAgentIntent,
  assertEnvMatch,
  cellWorkerPath,
  hydrateBundleArtifacts,
  narrowScopeKey,
  readActiveBundle,
  replayDlqSignal,
  simulateTurn,
  upcastFixtureInput,
} from "@capcli/engine";
import { parseRegistryWireJsonCore } from "./registry-wire.core";
import {
  type AuthenticatedPermit,
  CapcliDomainError,
  DEFAULT_SYSTEM_LIMITS,
  type EngineStoreHandle,
  type JcsObject,
  type JcsValue,
  type RegistryCellEntry,
  type RegistryFixtureEntry,
  type RegistryJson,
  type RuntimeEnv,
  type SchemaNode,
  createCapcliError,
  createNoActiveBundleError,
  parseCellRef,
  parseSignalTarget,
  resolveCellPartitionKey,
  toPrefetchedViewsMap,
} from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import { resolveRequestPermit } from "./auth.wire";
import { assertResolvedPayloadCore } from "./archive.core";
import { resolveClientPayloadInput, uploadWorkspaceBlob } from "./archive.wire";
import { admitAndMaybeWait } from "./emit-admit.wire";
import { fileExistsAdapter, readPayloadFileSafeAdapter } from "./fs.adapter";
import { projectDryRunMatch } from "./inspect-projection.core";
import { toJcsObjectCore } from "./jcs-payload.core";
import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
import { assertJcsObjectCore } from "./sync-options.core";

export interface ResolvedFixtureTarget {
  readonly effectiveTarget: string;
  readonly cellId: string;
  readonly cellEntry: RegistryCellEntry;
  readonly fixture: RegistryFixtureEntry;
}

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
    if (rawInput.startsWith("@")) throw createCapcliError("E_CONTRACT_VIOLATION", "remote emit cannot reference server @file payloads", "caller");
    return assertResolvedPayloadCore(parseJcs(rawInput));
  }
  return resolveClientPayloadInput(
    rawInput,
    ctx.workspaceDir,
    upload ? (bytes) => uploadWorkspaceBlob(store, ctx.workspaceDir, scopeKey, bytes) : undefined,
  );
}

export function resolveFixtureTarget(registry: RegistryJson, rawTarget: string, fixtureName: string): ResolvedFixtureTarget {
  let cellId: string;
  let msgHint: string;
  let explicitKey: string | undefined;
  try {
    const parsed = parseSignalTarget(rawTarget);
    if (parsed.kind !== "cell") throw createCapcliError("E_CONTRACT_VIOLATION", `invalid fixture target ${rawTarget}`);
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
  if (cellEntry === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown cell ${cellId}`);
  const fixture = cellEntry.fixtures.find((f) => f.name === fixtureName);
  if (fixture === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown fixture ${fixtureName} on ${cellId}`);
  if (msgHint.length > 0 && msgHint !== fixture.message) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `target message ${msgHint} mismatches fixture ${fixture.message}`);
  }
  const partitionKey = resolveCellPartitionKey(cellEntry.concurrency, isJcsObject(fixture.payload) ? fixture.payload : {}, explicitKey);
  const effectiveTarget =
    partitionKey === "_stateless" || partitionKey === "_singleton"
      ? `${cellId}.${fixture.message}`
      : `${cellId}:${partitionKey}.${fixture.message}`;
  return { effectiveTarget, cellId, cellEntry, fixture };
}

function ensureActiveBundleDir(store: EngineStoreHandle, stateDir: string, bundleSha: string): string {
  const bundleDir = `${stateDir}/public/bundles/${bundleSha}`;
  if (!fileExistsAdapter(`${bundleDir}/cells`)) hydrateBundleArtifacts(store, bundleSha, bundleDir);
  return bundleDir;
}

export function resolveEmitFencePayload(
  rawPayload: JcsValue | undefined,
  fixtureName: JcsValue | undefined,
  target: string,
  workspaceDir: string,
  registry: RegistryJson | null,
  remoteMode: boolean,
): JcsObject {
  if (typeof rawPayload === "string" && rawPayload.length > 0) {
    if (remoteMode && rawPayload.startsWith("@")) {
      throw createCapcliError("E_CONTRACT_VIOLATION", "remote emit cannot reference server @file payloads", "caller");
    }
    const text = rawPayload.startsWith("@") ? readPayloadFileSafeAdapter(rawPayload.slice(1), workspaceDir) : rawPayload;
    return assertJcsObjectCore(parseJcs(text));
  }
  if (isJcsObject(rawPayload)) return rawPayload;
  if (typeof fixtureName === "string" && registry !== null && target.length > 0) {
    const parsedTarget = parseSignalTarget(target);
    if (parsedTarget.kind !== "cell") return {};
    const hit = registry.cells[parsedTarget.cellId]?.fixtures.find((f) => f.name === fixtureName);
    if (hit === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown fixture ${fixtureName} on ${parsedTarget.cellId}`);
    return isJcsObject(hit.payload) ? hit.payload : {};
  }
  return {};
}

async function runDryRunEmit(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  auth: AuthenticatedPermit,
  bundleSha: string,
  scopeKey: string,
  effectiveTarget: string,
  payload: JcsValue,
  fixResolved: ResolvedFixtureTarget | null,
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
    prefetchedOverride: fixResolved !== null ? toPrefetchedViewsMap(fixResolved.fixture.prefetched) : undefined,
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
  fixResolved: ResolvedFixtureTarget | null,
  opts: VerbCommandOptions,
): Promise<VerbResult> {
  assertAgentIntent(auth.principal, env, opts.intent, effectiveTarget.startsWith("io."));
  const targetSpec = resolveEmitTarget(registry, effectiveTarget, env, opts.confirm === true);
  let admittedPayload = payload;
  if (fixResolved?.fixture.schema_ver !== undefined && fixResolved.fixture.schema_ver < fixResolved.cellEntry.schema_ver) {
    const bundleDir = ensureActiveBundleDir(store, ctx.stateDir, bundleSha);
    const upcasted = await upcastFixtureInput(
      cellWorkerPath(bundleDir, fixResolved.cellId),
      fixResolved.fixture.schema_ver,
      fixResolved.cellEntry.schema_ver,
      fixResolved.fixture.message,
      fixResolved.fixture.state,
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
  const registry = parseRegistryWireJsonCore(activeBundle.registry_json);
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
