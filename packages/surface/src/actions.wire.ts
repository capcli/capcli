import {
  assertAgentIntent,
  assertEnvMatch,
  cellWorkerPath,
  hydrateBundleArtifacts,
  narrowScopeKey,
  parseRegistryJson,
  readActiveBundle,
  readInstanceConfig,
  replayDlqSignal,
  sha256Hex,
  simulateTurn,
  upcastFixtureInput,
} from "@capcli/engine";
import {
  type AuthenticatedPermit,
  type EngineStoreHandle,
  type JcsValue,
  type RegistryJson,
  type RuntimeEnv,
  type SchemaNode,
  createCapcliError,
  createNoActiveBundleError,
  parseJcs,
  parseSignalTarget,
  toPrefetchedViewsMap,
} from "@capcli/protocol";
import { assertResolvedPayloadCore } from "./archive.core.js";
import { resolveClientPayloadInput, uploadWorkspaceBlob } from "./archive.wire.js";
import { resolveRequestPermit } from "./auth.wire.js";
import { admitAndMaybeWait, waitFieldsOf } from "./emit-admit.wire.js";
import { type ResolvedFixtureTarget, fixtureViewIds, resolveFixtureTarget } from "./emit-fixture.wire.js";
import { projectDryRunMatch } from "./inspect-projection.core.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types.js";
function resolveEmitTarget(
  registry: RegistryJson | null,
  target: string,
  env: string,
  confirm: boolean,
): { readonly schema: SchemaNode; readonly requireClean: boolean } {
  const parsed = parseSignalTarget(target);
  if (parsed.kind === "topic") {
    throw createCapcliError("E_CONTRACT_VIOLATION", `topic targets are internal fan-out; emit a cell message instead: ${target}`);
  }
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
  return resolveClientPayloadInput(rawInput, ctx.workspaceDir, upload ? (bytes) => uploadWorkspaceBlob(store, scopeKey, bytes) : undefined);
}

function ensureActiveBundleDir(store: EngineStoreHandle, stateDir: string, bundleSha: string): string {
  const bundleDir = `${stateDir}/public/bundles/${bundleSha}`;
  hydrateBundleArtifacts(store, bundleSha, bundleDir);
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
    prefetchedOverride:
      fixResolved !== null ? toPrefetchedViewsMap(fixResolved.fixture.prefetched, sha256Hex, fixtureViewIds(fixResolved)) : undefined,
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
    const config = readInstanceConfig(store);
    const upcasted = await upcastFixtureInput(
      cellWorkerPath(bundleDir, fixResolved.cellId),
      fixResolved.fixture.schema_ver,
      fixResolved.cellEntry.schema_ver,
      fixResolved.fixture.message,
      fixResolved.fixture.state,
      payload,
      registry.limits.timeout_ms,
      { sandbox: config.worker?.sandbox, env: config.env },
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
    data: {
      signal_id: res.signal_id,
      corr_id: res.corr_id,
      state_modified: res.state_modified,
      deduplicated: res.deduplicated,
      ...waitFieldsOf(res),
      ...(res.error_code !== undefined ? { error_code: res.error_code } : {}),
      ...(res.reason !== undefined ? { reason: res.reason } : {}),
    },
    ...(res.failure !== undefined ? { failure: res.failure } : {}),
    nextCommand: res.failure?.nextCommand ?? "capcli status --caps",
  };
}

function resolveEmitRequest(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  registry: RegistryJson,
  target: string,
  rawPayload: string,
  scopeKey: string,
  opts: VerbCommandOptions,
): { readonly fixResolved: ResolvedFixtureTarget | null; readonly effectiveTarget: string; readonly payload: JcsValue } {
  const rawTarget = target.length > 0 ? target : (opts.target ?? "");
  if (opts.fixture !== undefined && rawPayload.length > 0)
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      "cannot supply both explicit payload and --fixture; payload comes from the fixture",
      "caller",
    );
  if (rawTarget.length === 0)
    throw createCapcliError(
      "E_NEEDS_INPUT",
      "missing <target>; usage: capcli emit <target> [payload-json]",
      "caller",
      undefined,
      undefined,
      "capcli emit <target> [payload-json]",
    );
  const fixResolved = opts.fixture !== undefined ? resolveFixtureTarget(registry, rawTarget, opts.fixture) : null;
  const effectiveTarget = fixResolved !== null ? fixResolved.effectiveTarget : rawTarget;
  const payload =
    fixResolved !== null
      ? fixResolved.fixture.payload
      : resolveInputValue(rawPayload.length > 0 ? rawPayload : "{}", ctx, scopeKey, store, !opts.dryRun);
  return { fixResolved, effectiveTarget, payload };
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
  if (opts.wait && opts.dryRun) throw createCapcliError("E_CONTRACT_VIOLATION", "--wait is invalid with --dry-run", "caller");
  if (opts.replayDlq !== undefined && (opts.fixture !== undefined || opts.state !== undefined || opts.wait))
    throw createCapcliError("E_CONTRACT_VIOLATION", "--replay-dlq cannot combine with --fixture/--state/--wait", "caller");
  if (opts.replayDlq !== undefined) return runReplayDlq(store, auth, opts);
  if (opts.state !== undefined && !opts.dryRun) throw createCapcliError("E_CONTRACT_VIOLATION", "--state requires --dry-run");
  const { bundle: activeBundle } = readActiveBundle(store);
  if (activeBundle === null) throw createNoActiveBundleError("emit");
  const registry = parseRegistryJson(activeBundle.registry_json);
  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
  const { fixResolved, effectiveTarget, payload } = resolveEmitRequest(store, ctx, registry, target, rawPayload, scopeKey, opts);
  if (opts.dryRun)
    return runDryRunEmit(store, ctx, auth, activeBundle.bundle_sha256, scopeKey, effectiveTarget, payload, fixResolved, opts);
  return runLiveEmit(store, ctx, auth, env, registry, activeBundle.bundle_sha256, scopeKey, effectiveTarget, payload, fixResolved, opts);
}
