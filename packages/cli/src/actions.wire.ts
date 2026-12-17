import {
  admitSignal,
  assertEnvMatch,
  hydrateBundleArtifacts,
  narrowScopeKey,
  putBlob,
  readActiveBundle,
  replayDlqSignal,
  simulateTurn,
  upcastFixtureInput,
  waitCorrSettled,
} from "@capcli/engine";
import { parseRegistryJson } from "@capcli/governance";
import {
  type AuthenticatedPermit,
  DEFAULT_SYSTEM_LIMITS,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type RegistryCellEntry,
  type RegistryFixtureEntry,
  type RegistryJson,
  type RuntimeEnv,
  type SchemaNode,
  type TurnViewData,
  createCapcliError,
} from "@capcli/protocol";
import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
import { assertResolvedPayloadCore } from "./archive.core";
import { resolveClientPayloadInput } from "./archive.wire";
import { resolveSessionIdCore } from "./flags.core";
import { formatDryRunCore } from "./format.core";
import { fileExistsAdapter, readOptionalTextFileAdapter } from "./fs.adapter";
import { extractPartitionByCore, projectDryRunMatch, toJcsObjectCore } from "./registry-projection.core";
import { parseSystemBlobPolicyCore } from "./scaffold.core";
import { newTraceIdAdapter, readEnvMapAdapter, stringWidthAdapter } from "./stdio.adapter";
import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
import { resolveRequestPermit } from "./views.wire";

function resolveEmitTarget(
  registry: RegistryJson | null,
  target: string,
  env: string,
  confirm: boolean,
): { readonly schema: SchemaNode; readonly requireClean: boolean } {
  if (target.startsWith("io.")) {
    if (env === "prod" && !confirm) throw createCapcliError("E_NEEDS_INPUT", "prod io probe requires --confirm");
    const parts = target.split(".");
    const opSpec = parts[1] !== undefined && parts[2] !== undefined ? registry?.resources[parts[1]]?.operations[parts[2]] : undefined;
    if (opSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown io probe target ${target}`);
    return { schema: opSpec.req, requireClean: true };
  }
  const dot = target.indexOf(".");
  if (dot <= 0) throw createCapcliError("E_CONTRACT_VIOLATION", `invalid emit target ${target}`);
  const cellRaw = target.slice(0, dot);
  const colon = cellRaw.indexOf(":");
  const cellId = colon === -1 ? cellRaw : cellRaw.slice(0, colon);
  const msgName = target.slice(dot + 1);
  const cellEntry = registry?.cells[cellId];
  const msgSpec = cellEntry?.messages[msgName];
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
  assertAgentIntent(auth, "dlq", env, opts);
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

function assertAgentIntent(auth: { readonly principal: string }, target: string, env: RuntimeEnv, opts: VerbCommandOptions): void {
  if (auth.principal !== "agent") return;
  if (env === "dev" || (env !== "prod" && !target.startsWith("io."))) return;
  if (opts.intent === undefined || opts.intent.length === 0 || opts.intent.length > FROZEN_LIMITS.MAX_INTENT_CHARS) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "agent prod/non-dev io emit requires --intent <= 120 chars");
  }
}

function resolveInputValue(rawInput: string, ctx: SurfaceContext, scopeKey: string, store: EngineStoreHandle): JcsValue {
  if (ctx.remoteMode) return assertResolvedPayloadCore(parseJcs(rawInput));
  const blobPolicy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`));
  return resolveClientPayloadInput(rawInput, ctx.workspaceDir, (bytes) =>
    putBlob(
      store,
      scopeKey,
      bytes,
      "application/octet-stream",
      blobPolicy.allowedMime,
      blobPolicy.maxUploadBytes,
      blobPolicy.strictBlobIsolation,
    ),
  );
}

function resolveFixtureTarget(
  registry: RegistryJson,
  rawTarget: string,
  fixtureName: string,
): { readonly effectiveTarget: string; readonly cellEntry: RegistryCellEntry; readonly fixture: RegistryFixtureEntry } {
  const dot = rawTarget.indexOf(".");
  const cellPart = dot === -1 ? rawTarget : rawTarget.slice(0, dot);
  const explicitMsg = dot === -1 ? undefined : rawTarget.slice(dot + 1);
  const colon = cellPart.indexOf(":");
  const cellId = colon === -1 ? cellPart : cellPart.slice(0, colon);
  const explicitKey = colon === -1 ? undefined : cellPart.slice(colon + 1);
  const cellEntry = registry.cells[cellId];
  if (cellEntry === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown cell ${cellId}`);
  const fixture = cellEntry.fixtures.find((f) => f.name === fixtureName);
  if (fixture === undefined) throw createCapcliError("E_NEEDS_INPUT", `unknown fixture ${fixtureName} on ${cellId}`);
  if (explicitMsg !== undefined && explicitMsg !== fixture.message) {
    throw createCapcliError("E_CONTRACT_VIOLATION", `target message ${explicitMsg} mismatches fixture ${fixture.message}`);
  }
  const partitionBy = extractPartitionByCore(cellEntry.concurrency);
  let partitionKey = explicitKey;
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
    const bundleDir = ensureActiveBundleDir(store, ctx.stateDir, activeBundle.bundle_sha256);
    let preStateOverride: JcsValue | undefined;
    if (opts.state !== undefined) {
      preStateOverride = resolveInputValue(opts.state, ctx, scopeKey, store);
    } else if (fixResolved !== null) {
      preStateOverride = fixResolved.fixture.state;
    }
    let preStateSource: "override" | "fixture" | undefined;
    if (opts.state !== undefined) {
      preStateSource = "override";
    } else if (fixResolved !== null) {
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
  assertAgentIntent(auth, effectiveTarget, env, opts);
  const session = resolveSessionIdCore(opts.session, ctx.remoteMode ? {} : readEnvMapAdapter());
  const targetSpec = resolveEmitTarget(registry, effectiveTarget, env, opts.confirm === true);
  let admittedPayload = payload;
  if (fixResolved?.fixture.schema_ver !== undefined && fixResolved.fixture.schema_ver < fixResolved.cellEntry.schema_ver) {
    const bundleDir = ensureActiveBundleDir(store, ctx.stateDir, activeBundle.bundle_sha256);
    admittedPayload = (
      await upcastFixtureInput(
        bundleDir,
        fixResolved.fixture.schema_ver,
        fixResolved.cellEntry.schema_ver,
        fixResolved.fixture.message,
        null,
        payload,
        DEFAULT_SYSTEM_LIMITS.timeout_ms,
      )
    ).payload;
  }
  const auditObj = {
    ...(opts.intent !== undefined ? { intent: opts.intent } : {}),
    ...(session !== undefined ? { session_id: session } : {}),
  };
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
    auditMetaJson: Object.keys(auditObj).length > 0 ? canonicalizeJcs(auditObj) : undefined,
  });
  const waitStatus = opts.wait ? await waitCorrSettled(store, emitted.corr_id, DEFAULT_SYSTEM_LIMITS.timeout_ms) : undefined;
  const data =
    waitStatus !== undefined
      ? { signal_id: emitted.signal_id, corr_id: emitted.corr_id, wait_status: waitStatus }
      : { signal_id: emitted.signal_id, corr_id: emitted.corr_id };
  return { verb: "emit", stateModified: emitted.state_modified, data, nextCommand: "capcli status --caps" };
}
