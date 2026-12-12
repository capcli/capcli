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
  waitCorrSettled,
} from "@capcli/engine";
import { type StagedBundleArtifact, applyBundleCutover, listPendingApplies, resolvePendingApply } from "@capcli/governance";
import { type VaultRef, createCapcliError } from "@capcli/protocol";
import { resolveClientPayloadInput } from "./archive.wire";
import type { DataSubcommand, PermitSubcommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";

const EMPTY_SCHEMA = { kind: "object", properties: {}, required: [], additionalProperties: false, meta: {} } as const;

export async function runEmitVerb(
  store: EngineStoreHandle,
  target: string,
  rawPayload: string,
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
): Promise<VerbResult> {
  if (opts.replayDlq !== undefined) {
    const replayed = replayDlqSignal(store, opts.replayDlq, Boolean(opts.dryRun));
    return {
      verb: "emit",
      stateModified: replayed.state_modified,
      data: { signal_id: replayed.signal_id, corr_id: replayed.corr_id },
      nextCommand: "capcli status",
    };
  }
  const payload = resolveClientPayloadInput(rawPayload, ctx.workspaceDir);
  const scopeKey = opts.scopeKey ?? "*";
  const precondition = opts.expectedEpoch !== undefined ? { expected_epoch: opts.expectedEpoch } : undefined;
  const emitted = admitSignal(store, {
    target,
    payload,
    schema: EMPTY_SCHEMA,
    permitId: opts.permit ?? "perm_cli",
    signalId: "sig_cli",
    corrId: opts.corrId,
    taint: "clean",
    scopeKey,
    dedupKey: opts.dedupKey,
    precondition,
    auditMetaJson: opts.intent,
  });
  if (opts.wait) await waitCorrSettled(store, emitted.corr_id, 10_000);
  return {
    verb: "emit",
    stateModified: emitted.state_modified,
    data: { signal_id: emitted.signal_id, corr_id: emitted.corr_id },
    nextCommand: "capcli status",
  };
}

export async function runApplyVerb(
  store: EngineStoreHandle,
  stagedBundle: StagedBundleArtifact | null,
  opts: VerbCommandOptions,
): Promise<VerbResult> {
  if (opts.approveId !== undefined)
    return {
      verb: "apply",
      stateModified: true,
      data: { outcome: (await resolvePendingApply(store, opts.approveId, "approve", ".capcli/private/snapshots")).outcome },
      nextCommand: "capcli status",
    };
  if (opts.rejectId !== undefined)
    return {
      verb: "apply",
      stateModified: false,
      data: { outcome: (await resolvePendingApply(store, opts.rejectId, "reject", ".capcli/private/snapshots")).outcome },
      nextCommand: "capcli status",
    };
  if (stagedBundle === null) throw createCapcliError("E_NEEDS_INPUT", "run capcli verify before capcli apply");
  listPendingApplies(store);
  readAppliedBundle(store, stagedBundle.bundle_sha256);
  const applyOpts = { env: opts.env ?? "dev", principal: opts.principal ?? "human", proposedBy: "cli", stageOnly: opts.stageOnly };
  const res = await applyBundleCutover(store, stagedBundle, null, applyOpts, ".capcli/private/snapshots");
  return {
    verb: "apply",
    stateModified: res.outcome === "applied",
    data: { outcome: res.outcome, bundle_sha256: res.bundle_sha256 },
    bundleSha: res.bundle_sha256,
    nextCommand: "capcli status",
  };
}

export function runPermitVerb(store: EngineStoreHandle, sub: PermitSubcommand, target: string, opts: VerbCommandOptions): VerbResult {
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
  return {
    verb: "permit",
    stateModified: sub !== "list" && sub !== "inspect",
    data: { sub, target },
    nextCommand: "capcli permit list",
  };
}

export function runDataVerb(store: EngineStoreHandle, sub: DataSubcommand, target: string, opts: VerbCommandOptions): VerbResult {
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
  return {
    verb: "data",
    stateModified: sub !== "backup" && sub !== "blob-get",
    data: { sub, target },
    nextCommand: "capcli status",
  };
}
