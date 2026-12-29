import { readActiveRegistry } from "@capcli/engine";
import type { EngineStore } from "@capcli/engine";
import {
  assertAgentIntent,
  assertEnvMatch,
  cellWorkerPath,
  narrowScopeKey,
  readActiveBundle,
  readInstanceConfig,
  upcastFixtureInput,
} from "@capcli/engine";
import type { EmitCommandOptions, VerbResult } from "@capcli/protocol";
import {
  DiagCode,
  type JcsValue,
  type RegistryJson,
  type RuntimeEnv,
  type SchemaNode,
  createCapcliError,
  createNoActiveBundleError,
  parseSignalTarget,
} from "@capcli/protocol";
import { admitOptionsOf, runAdmitVerb } from "./admit-signal.wire.js";
import { resolveRequestPermit } from "./auth.wire.js";
import { type EmitContext, ensureActiveBundleDir, resolveInputValue, runDryRunEmit } from "./emit-dryrun.wire.js";
import { type ResolvedFixtureTarget, resolveFixtureTarget } from "./emit-fixture.wire.js";
import { runReplayDlq } from "./replay-dlq.wire.js";

import type { SurfaceContext } from "./surface.types.js";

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
      expectedEpoch: opts.expectedEpoch,
      viewFence: ctx.viewFence,
      corrId: opts.corrId,
      dedupKey: opts.dedupKey,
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
      : resolveInputValue(rawPayload.length > 0 ? rawPayload : "{}", ctx, scopeKey, store, !opts.dryRun);
  return { fixResolved, effectiveTarget, payload };
}

function assertEmitOptionCombos(opts: EmitCommandOptions): void {
  if (opts.wait && opts.dryRun)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "--wait is invalid with --dry-run", culprit: "caller" });
  if (opts.replayDlq !== undefined && (opts.fixture !== undefined || opts.state !== undefined || opts.wait))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "--replay-dlq cannot combine with --fixture/--state/--wait",
      culprit: "caller",
    });
  if (opts.state !== undefined && !opts.dryRun)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "--state requires --dry-run" });
}

export async function runEmitVerb(
  store: EngineStore,
  target: string,
  rawPayload: string,
  ctx: SurfaceContext,
  opts: EmitCommandOptions,
): Promise<VerbResult> {
  const auth = resolveRequestPermit(store, ctx, opts);
  const env = assertEnvMatch(store, opts.env);
  assertEmitOptionCombos(opts);
  if (opts.replayDlq !== undefined) return runReplayDlq(store, auth, opts);
  const { bundle: activeBundle } = readActiveBundle(store);
  if (activeBundle === null) throw createNoActiveBundleError("emit");
  const registry = readActiveRegistry(store);
  if (registry === null) throw createNoActiveBundleError("emit");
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
