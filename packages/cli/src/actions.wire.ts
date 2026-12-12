import {
  type EngineStoreHandle,
  admitSignal,
  authenticatePermit,
  listPendingApplies,
  putBlob,
  readAppliedBundle,
  readRuntimeMeta,
  replayDlqSignal,
  waitCorrSettled,
} from "@capcli/engine";
import { applyBundleCutover, loadStagedBundle, parseRegistryJson, resolvePendingApply } from "@capcli/governance";
import { DEFAULT_SYSTEM_LIMITS, FROZEN_LIMITS, type RegistryJson, type SchemaNode, createCapcliError } from "@capcli/protocol";
import { resolveClientPayloadInput } from "./archive.wire";
import { readLatestBundleDirAdapter } from "./fs.adapter";
import { newTraceIdAdapter } from "./stdio.adapter";
import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";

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

async function runReplayDlq(store: EngineStoreHandle, opts: VerbCommandOptions): Promise<VerbResult> {
  if (opts.dryRun !== true && opts.confirm !== true) throw createCapcliError("E_NEEDS_INPUT", "replay-dlq requires --dry-run or --confirm");
  const replayed = replayDlqSignal(store, opts.replayDlq ?? "", Boolean(opts.dryRun));
  return {
    verb: "emit",
    stateModified: replayed.state_modified,
    data: { signal_id: replayed.signal_id, corr_id: replayed.corr_id },
    nextCommand: "capcli status",
  };
}

function assertAgentIntent(auth: { readonly principal: string }, opts: VerbCommandOptions): void {
  if (auth.principal !== "agent") return;
  if (opts.intent === undefined || opts.intent.length === 0 || opts.intent.length > FROZEN_LIMITS.MAX_INTENT_CHARS) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "agent emit requires --intent <= 120 chars");
  }
}

async function resolveActiveEmitTargetSpec(
  store: EngineStoreHandle,
  target: string,
  opts: VerbCommandOptions,
): Promise<{ readonly schema: SchemaNode; readonly requireClean: boolean }> {
  const meta = readRuntimeMeta(store);
  const activeBundle = meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null;
  if (activeBundle === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
  return resolveEmitTarget(parseRegistryJson(activeBundle.registry_json), target, opts.env ?? "dev", opts.confirm === true);
}

export async function runEmitVerb(
  store: EngineStoreHandle,
  target: string,
  rawPayload: string,
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
): Promise<VerbResult> {
  if (opts.replayDlq !== undefined) return runReplayDlq(store, opts);
  const auth = authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, peerUid: ctx.peerUid, hostUid: ctx.hostUid });
  assertAgentIntent(auth, opts);
  const scopeKey = opts.scopeKey ?? auth.scope_key;
  const payload = resolveClientPayloadInput(rawPayload, ctx.workspaceDir, (bytes) =>
    putBlob(
      store,
      scopeKey,
      bytes,
      "application/octet-stream",
      ["application/pdf", "application/json", "application/octet-stream"],
      DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes,
    ),
  );
  const precondition = opts.expectedEpoch !== undefined ? { expected_epoch: opts.expectedEpoch } : undefined;
  const targetSpec = await resolveActiveEmitTargetSpec(store, target, opts);
  const emitted = admitSignal(store, {
    target,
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
    auditMetaJson: opts.intent,
  });
  const waitStatus = opts.wait ? await waitCorrSettled(store, emitted.corr_id, FROZEN_LIMITS.TIMEOUT_MS) : undefined;
  const data =
    waitStatus !== undefined
      ? { signal_id: emitted.signal_id, corr_id: emitted.corr_id, wait_status: waitStatus }
      : { signal_id: emitted.signal_id, corr_id: emitted.corr_id };
  return { verb: "emit", stateModified: emitted.state_modified, data, nextCommand: "capcli status" };
}

export async function runApplyVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
  target = "",
): Promise<VerbResult> {
  const bundlesDir = `${ctx.stateDir}/public/bundles`;
  const snapshotDir = `${ctx.stateDir}/private/snapshots`;
  if (opts.approveId !== undefined)
    return {
      verb: "apply",
      stateModified: true,
      data: { outcome: (await resolvePendingApply(store, opts.approveId, "approve", bundlesDir, snapshotDir)).outcome },
      nextCommand: "capcli status",
    };
  if (opts.rejectId !== undefined)
    return {
      verb: "apply",
      stateModified: false,
      data: { outcome: (await resolvePendingApply(store, opts.rejectId, "reject", bundlesDir, snapshotDir)).outcome },
      nextCommand: "capcli status",
    };
  const bundleSha = target.length > 0 ? target : readLatestBundleDirAdapter(bundlesDir);
  if (bundleSha === null) throw createCapcliError("E_NEEDS_INPUT", "run capcli verify before capcli apply");
  const stagedBundle = loadStagedBundle(bundlesDir, bundleSha);
  const auth = authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, peerUid: ctx.peerUid, hostUid: ctx.hostUid });
  listPendingApplies(store, "pending");
  const meta = readRuntimeMeta(store);
  const activeBundle = meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null;
  const prevRegistry = activeBundle !== null ? parseRegistryJson(activeBundle.registry_json) : null;
  const res = await applyBundleCutover(store, stagedBundle, prevRegistry, {
    env: opts.env ?? "dev",
    principal: auth.principal,
    rootId: auth.root_id,
    proposedBy: auth.id,
    intent: opts.intent,
    baseBundleSha: activeBundle?.bundle_sha256,
    stageOnly: opts.stageOnly,
    bundlesDir,
    snapshotDir,
    worktreeDir: `${ctx.workspaceDir}/.capcli/worktree`,
  });
  if (res.outcome === "pending_approval") {
    throw createCapcliError(
      "E_APPROVAL_REQUIRED",
      `Human steward must run: capcli apply --approve ${res.pending_id ?? ""}`,
      "caller",
      1,
      0,
      `capcli apply --approve ${res.pending_id ?? ""}`,
    );
  }
  return {
    verb: "apply",
    stateModified: res.outcome === "applied",
    data: { outcome: res.outcome, bundle_sha256: res.bundle_sha256 },
    bundleSha: res.bundle_sha256,
    nextCommand: "capcli status",
  };
}
