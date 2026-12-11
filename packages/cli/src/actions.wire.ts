import {
  type EngineStoreHandle,
  type PermitGrantInput,
  admitSignal,
  createBackupSnapshot,
  getBlob,
  grantPermit,
  inspectPermit,
  listPermits,
  putBlob,
  readAppliedBundle,
  reconcileAmbiguousIo,
  repairQuarantinedCell,
  replayDlqSignal,
  resolveVaultSecrets,
  restoreFromSnapshot,
  revokePermit,
} from "@capcli/engine";
import { type StagedBundleArtifact, applyBundleCutover, listPendingApplies, resolvePendingApply } from "@capcli/governance";
import { type CliEnvelope, UnimplementedError, type VaultRef } from "@capcli/protocol";
import { resolveClientPayloadInput } from "./archive.wire";
import { lowerIfStateFence } from "./dyffr.wire";
import { okEnvelope } from "./envelope.core";
import type { DataSubcommand, PermitSubcommand, SurfaceContext, VerbCommandOptions } from "./surface.types";

const EMPTY_SCHEMA = { kind: "object", properties: {}, required: [], additionalProperties: false, meta: {} } as const;

export function runEmitVerb(
  store: EngineStoreHandle,
  target: string,
  rawPayload: string,
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
): CliEnvelope {
  if (opts.replayDlq !== undefined) {
    const replayed = replayDlqSignal(store, opts.replayDlq, Boolean(opts.dryRun));
    return okEnvelope("emit", replayed.state_modified, { signal_id: replayed.signal_id, corr_id: replayed.corr_id }, opts);
  }
  const payload = resolveClientPayloadInput(rawPayload, ctx.workspaceDir);
  const scopeKey = opts.scopeKey ?? "*";
  const viewFence = opts.ifState !== undefined ? lowerIfStateFence(opts.ifState, target, scopeKey, opts.fields) : undefined;
  const precond =
    opts.expectedEpoch !== undefined || viewFence !== undefined ? { expected_epoch: opts.expectedEpoch, view_fence: viewFence } : undefined;
  const emitted = admitSignal(store, {
    target,
    payload,
    schema: EMPTY_SCHEMA,
    permitId: opts.permit ?? "perm_cli",
    signalId: opts.corrId ?? "sig_cli",
    taint: "clean",
    scopeKey,
    dedupKey: opts.dedupKey,
    precondition: precond,
    auditMetaJson: opts.intent,
  });
  return okEnvelope("emit", emitted.state_modified, { signal_id: emitted.signal_id, corr_id: emitted.corr_id }, opts);
}

export function runApplyVerb(
  store: EngineStoreHandle,
  stagedBundle: StagedBundleArtifact | null,
  opts: VerbCommandOptions,
): Promise<CliEnvelope> {
  if (opts.approveId !== undefined)
    return Promise.resolve(okEnvelope("apply", true, { approved: resolvePendingApply(store, opts.approveId, "approve").id }, opts));
  if (opts.rejectId !== undefined)
    return Promise.resolve(okEnvelope("apply", false, { rejected: resolvePendingApply(store, opts.rejectId, "reject").id }, opts));
  if (stagedBundle === null) return Promise.reject(new UnimplementedError("apply.missingStagedBundle"));
  listPendingApplies(store);
  readAppliedBundle(store, stagedBundle.bundle_sha256);
  const applyOpts = { env: opts.env ?? "dev", principal: opts.principal ?? "human", proposedBy: "cli", stageOnly: opts.stageOnly };
  const res = applyBundleCutover(store, stagedBundle, null, applyOpts, ".capcli/private/snapshots");
  return Promise.resolve(okEnvelope("apply", res.outcome === "applied", { outcome: res.outcome, bundle_sha256: res.bundle_sha256 }, opts));
}

export function runPermitVerb(store: EngineStoreHandle, sub: PermitSubcommand, target: string, opts: VerbCommandOptions): CliEnvelope {
  const vaultRef: VaultRef = `vault://${target}`;
  const grantSpec: PermitGrantInput = {
    root_id: "root",
    principal: opts.principal ?? "agent",
    taint: opts.taint ?? "clean",
    scope_key: opts.scopeKey ?? "*",
    rights: opts.rights ?? [],
    turn_budget: opts.turnBudget ?? 100,
    webhook_resource: opts.webhookResource,
  };
  const handlers: Readonly<Record<PermitSubcommand, () => void>> = {
    list: () => void listPermits(store, opts.scopeKey),
    inspect: () => void inspectPermit(store, target),
    grant: () => void grantPermit(store, grantSpec),
    revoke: () => void revokePermit(store, target),
    "secret-set": () => void resolveVaultSecrets([vaultRef]),
    "secret-reload": () => void resolveVaultSecrets([vaultRef]),
    approve: () =>
      void admitSignal(store, {
        target: opts.target ?? target,
        payload: { gate_id: target, decision: "approve", note: opts.note ?? "" },
        schema: EMPTY_SCHEMA,
        permitId: "human",
        signalId: opts.corrId ?? "approve",
        taint: "clean",
        scopeKey: opts.scopeKey ?? "*",
        precondition: opts.expectedEpoch !== undefined ? { expected_epoch: opts.expectedEpoch } : undefined,
      }),
  };
  handlers[sub]();
  return okEnvelope("permit", sub !== "list" && sub !== "inspect", { sub, target }, opts);
}

export function runDataVerb(store: EngineStoreHandle, sub: DataSubcommand, target: string, opts: VerbCommandOptions): CliEnvelope {
  const scopeKey = opts.scopeKey ?? "*";
  const handlers: Readonly<Record<DataSubcommand, () => void>> = {
    backup: () => void createBackupSnapshot(store, target),
    restore: () => restoreFromSnapshot(store.dbPath, target),
    "blob-put": () => void putBlob(store, scopeKey, new Uint8Array(), opts.mime ?? "application/octet-stream", [], 10_485_760),
    "blob-get": () => void getBlob(store, scopeKey, target, true),
    repair: () => void repairQuarantinedCell(store, target, Boolean(opts.dropPoison)),
    "reconcile-io": () => void reconcileAmbiguousIo(store, { ioId: target, resolution: opts.resolution ?? "ok" }),
  };
  handlers[sub]();
  return okEnvelope("data", sub !== "backup" && sub !== "blob-get", { sub, target }, opts);
}
