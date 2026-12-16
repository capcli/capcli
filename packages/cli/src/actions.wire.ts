import { admitSignal, assertEnvMatch, narrowScopeKey, putBlob, readActiveBundle, replayDlqSignal, waitCorrSettled } from "@capcli/engine";
import { parseRegistryJson } from "@capcli/governance";
import {
  type AuthenticatedPermit,
  DEFAULT_SYSTEM_LIMITS,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type RegistryJson,
  type RuntimeEnv,
  type SchemaNode,
  createCapcliError,
} from "@capcli/protocol";
import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
import { assertResolvedPayloadCore } from "./archive.core";
import { resolveClientPayloadInput } from "./archive.wire";
import { readOptionalTextFileAdapter } from "./fs.adapter";
import { parseSystemBlobPolicyCore } from "./scaffold.core";
import { newTraceIdAdapter } from "./stdio.adapter";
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
  if (env !== "prod" && !target.startsWith("io.")) return;
  if (opts.intent === undefined || opts.intent.length === 0 || opts.intent.length > FROZEN_LIMITS.MAX_INTENT_CHARS) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "agent prod/io emit requires --intent <= 120 chars");
  }
}

function resolveActiveEmitTargetSpec(
  store: EngineStoreHandle,
  target: string,
  env: RuntimeEnv,
  opts: VerbCommandOptions,
): { readonly schema: SchemaNode; readonly requireClean: boolean } {
  const { bundle: activeBundle } = readActiveBundle(store);
  if (activeBundle === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
  return resolveEmitTarget(parseRegistryJson(activeBundle.registry_json), target, env, opts.confirm === true);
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
  const effectiveTarget = target.length > 0 ? target : (opts.target ?? "");
  assertAgentIntent(auth, effectiveTarget, env, opts);
  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
  const payload = ctx.remoteMode
    ? assertResolvedPayloadCore(parseJcs(rawPayload))
    : (() => {
        const blobPolicy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`));
        return resolveClientPayloadInput(rawPayload, ctx.workspaceDir, (bytes) =>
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
      })();
  const precondition = opts.expectedEpoch !== undefined ? { expected_epoch: opts.expectedEpoch } : undefined;
  const targetSpec = resolveActiveEmitTargetSpec(store, effectiveTarget, env, opts);
  const emitted = admitSignal(store, {
    target: effectiveTarget,
    payload,
    schema: targetSpec.schema,
    permitId: auth.id,
    signalId: newTraceIdAdapter(),
    corrId: opts.corrId,
    taint: auth.taint,
    requireClean: targetSpec.requireClean,
    scopeKey,
    dedupKey: opts.dedupKey,
    precondition,
    auditMetaJson: opts.intent !== undefined ? canonicalizeJcs({ intent: opts.intent }) : undefined,
  });
  const waitStatus = opts.wait ? await waitCorrSettled(store, emitted.corr_id, DEFAULT_SYSTEM_LIMITS.timeout_ms) : undefined;
  const data =
    waitStatus !== undefined
      ? { signal_id: emitted.signal_id, corr_id: emitted.corr_id, wait_status: waitStatus }
      : { signal_id: emitted.signal_id, corr_id: emitted.corr_id };
  return { verb: "emit", stateModified: emitted.state_modified, data, nextCommand: "capcli status" };
}
