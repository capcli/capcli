import { resolveClientPayloadInput } from "@capcli/client";
import type { VerbResult } from "@capcli/client";
import { assertAgentIntent, assertEnvMatch, cellWorkerPath, hydrateBundleArtifacts, narrowScopeKey } from "@capcli/engine";
import { parseRegistryJson, readActiveBundle, readInstanceConfig, replayDlqSignal, simulateTurn } from "@capcli/engine";
import { upcastFixtureInput } from "@capcli/engine";
import { DiagCode } from "@capcli/protocol";
import type { AuthenticatedPermit, EngineStoreHandle, JcsValue, RegistryJson, RuntimeEnv } from "@capcli/protocol";
import { type SchemaNode, createCapcliError, createNoActiveBundleError, parseJcs, parseSignalTarget } from "@capcli/protocol";
import { toPrefetchedViewsMap } from "@capcli/protocol";
import { assertResolvedPayload } from "@capcli/protocol";
import { sha256Hex } from "@capcli/runtime";
import { uploadWorkspaceBlob } from "./archive.wire.js";
import { resolveRequestPermit } from "./auth.wire.js";
import { admitAndMaybeWait, waitFieldsOf } from "./emit-admit.wire.js";
import { type ResolvedFixtureTarget, fixtureViewIds, resolveFixtureTarget } from "./emit-fixture.wire.js";
import { projectDryRunMatch } from "./inspect-projection.core.js";
import { toJcsObjectCore } from "./jcs-payload.core.js";
import type { SurfaceContext, VerbCommandOptions } from "./surface.types.js";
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

async function runReplayDlq(store: EngineStoreHandle, auth: AuthenticatedPermit, opts: VerbCommandOptions): Promise<VerbResult> {
  if (auth.principal !== "human") throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "replay-dlq requires human principal" });
  if (auth.scope_key !== "*") throw createCapcliError({ code: DiagCode.E_SCOPE_DENIED, remedy: "replay-dlq requires root scope" });
  if (opts.dryRun !== true && opts.confirm !== true)
    throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: "replay-dlq requires --dry-run or --confirm" });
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
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: "remote emit cannot reference server @file payloads",
        culprit: "caller",
      });
    return assertResolvedPayload(parseJcs(rawInput));
  }
  return resolveClientPayloadInput(rawInput, ctx.workspaceDir, upload ? (bytes) => uploadWorkspaceBlob(store, scopeKey, bytes) : undefined);
}

function ensureActiveBundleDir(store: EngineStoreHandle, stateDir: string, bundleSha: string): string {
  const bundleDir = `${stateDir}/public/bundles/${bundleSha}`;
  hydrateBundleArtifacts(store, bundleSha, bundleDir);
  return bundleDir;
}

interface EmitContext {
  readonly store: EngineStoreHandle;
  readonly ctx: SurfaceContext;
  readonly auth: AuthenticatedPermit;
  readonly bundleSha: string;
  readonly scopeKey: string;
  readonly effectiveTarget: string;
  readonly payload: JcsValue;
  readonly fixResolved: ResolvedFixtureTarget | null;
  readonly opts: VerbCommandOptions;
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

function resolveEmitRequest(input: {
  readonly store: EngineStoreHandle;
  readonly ctx: SurfaceContext;
  readonly registry: RegistryJson;
  readonly target: string;
  readonly rawPayload: string;
  readonly scopeKey: string;
  readonly opts: VerbCommandOptions;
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
  if (opts.wait && opts.dryRun)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "--wait is invalid with --dry-run", culprit: "caller" });
  if (opts.replayDlq !== undefined && (opts.fixture !== undefined || opts.state !== undefined || opts.wait))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "--replay-dlq cannot combine with --fixture/--state/--wait",
      culprit: "caller",
    });
  if (opts.replayDlq !== undefined) return runReplayDlq(store, auth, opts);
  if (opts.state !== undefined && !opts.dryRun)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "--state requires --dry-run" });
  const { bundle: activeBundle } = readActiveBundle(store);
  if (activeBundle === null) throw createNoActiveBundleError("emit");
  const registry = parseRegistryJson(activeBundle.registry_json);
  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
  const { fixResolved, effectiveTarget, payload } = resolveEmitRequest({ store, ctx, registry, target, rawPayload, scopeKey, opts });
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
  if (opts.dryRun) return runDryRunEmit(emit);
  return runLiveEmit({ ...emit, env, registry });
}
