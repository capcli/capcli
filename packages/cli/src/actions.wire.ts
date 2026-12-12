import {
  type EngineStoreHandle,
  type PermitGrantInput,
  admitSignal,
  authenticatePermit,
  createBackupSnapshot,
  getBlob,
  grantPermit,
  inspectPermit,
  listPermits,
  putBlob,
  readAppliedBundle,
  readRuntimeMeta,
  reconcileAmbiguousIo,
  repairQuarantinedCell,
  replayDlqSignal,
  resolveVaultSecrets,
  restoreFromSnapshot,
  revokePermit,
  waitCorrSettled,
} from "@capcli/engine";
import {
  type StagedBundleArtifact,
  applyBundleCutover,
  listPendingApplies,
  parseRegistryJson,
  resolvePendingApply,
} from "@capcli/governance";
import { type VaultRef, createCapcliError } from "@capcli/protocol";
import { parseJcs } from "@capcli/sdk";
import { resolveClientPayloadInput } from "./archive.wire";
import { rejectUnimplementedCore } from "./errors.core";
import { readFileBytesAdapter, writeBinaryFileAdapter } from "./fs.adapter";
import { newTraceIdAdapter } from "./stdio.adapter";
import type { DataSubcommand, PermitSubcommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";

function resolveEmitTargetSchema(store: EngineStoreHandle, target: string): never {
  readRuntimeMeta(store);
  return rejectUnimplementedCore(`actions.resolveTargetSchema(${target})`);
}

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
  const auth = authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, peerUid: ctx.peerUid, hostUid: ctx.hostUid });
  const payload = resolveClientPayloadInput(rawPayload, ctx.workspaceDir);
  const scopeKey = opts.scopeKey ?? auth.scope_key;
  const precondition = opts.expectedEpoch !== undefined ? { expected_epoch: opts.expectedEpoch } : undefined;
  const schema = resolveEmitTargetSchema(store, target);
  const emitted = admitSignal(store, {
    target,
    payload,
    schema,
    permitId: auth.id,
    signalId: newTraceIdAdapter(),
    corrId: opts.corrId,
    taint: auth.taint,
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
  ctx: SurfaceContext,
  stagedBundle: StagedBundleArtifact | null,
  opts: VerbCommandOptions,
): Promise<VerbResult> {
  const snapshotDir = `${ctx.stateDir}/private/snapshots`;
  if (opts.approveId !== undefined)
    return {
      verb: "apply",
      stateModified: true,
      data: { outcome: (await resolvePendingApply(store, opts.approveId, "approve", snapshotDir)).outcome },
      nextCommand: "capcli status",
    };
  if (opts.rejectId !== undefined)
    return {
      verb: "apply",
      stateModified: false,
      data: { outcome: (await resolvePendingApply(store, opts.rejectId, "reject", snapshotDir)).outcome },
      nextCommand: "capcli status",
    };
  if (stagedBundle === null) throw createCapcliError("E_NEEDS_INPUT", "run capcli verify before capcli apply");
  const auth = authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, peerUid: ctx.peerUid, hostUid: ctx.hostUid });
  listPendingApplies(store);
  const meta = readRuntimeMeta(store);
  const activeBundle = meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null;
  const prevRegistry = activeBundle !== null ? parseRegistryJson(activeBundle.registry_json) : null;
  const applyOpts = {
    env: opts.env ?? "dev",
    principal: auth.principal,
    proposedBy: auth.id,
    baseBundleSha: activeBundle?.bundle_sha256,
    stageOnly: opts.stageOnly,
  };
  const res = await applyBundleCutover(store, stagedBundle, prevRegistry, applyOpts, snapshotDir);
  return {
    verb: "apply",
    stateModified: res.outcome === "applied",
    data: { outcome: res.outcome, bundle_sha256: res.bundle_sha256 },
    bundleSha: res.bundle_sha256,
    nextCommand: "capcli status",
  };
}

export function runPermitVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  sub: PermitSubcommand,
  target: string,
  opts: VerbCommandOptions,
): VerbResult {
  if (sub === "list")
    return {
      verb: "permit",
      stateModified: false,
      data: { permits: listPermits(store, opts.scopeKey).length },
      nextCommand: "capcli permit inspect <id>",
    };
  if (sub === "inspect") {
    const found = inspectPermit(store, target);
    if (found === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${target} not found`);
    return {
      verb: "permit",
      stateModified: false,
      data: { permit_id: found.id, principal: found.principal, scope_key: found.scope_key, turn_budget: found.turn_budget },
      nextCommand: "capcli status",
    };
  }
  if (sub === "grant") return runPermitGrantVerb(store, ctx, target, opts);
  if (sub === "revoke") {
    const revoked = revokePermit(store, target);
    return { verb: "permit", stateModified: revoked, data: { permit_id: target, revoked }, nextCommand: "capcli permit list" };
  }
  if (sub === "secret-reload") {
    const vaultRef: VaultRef = `vault://${target}`;
    resolveVaultSecrets([vaultRef]);
    return { verb: "permit", stateModified: false, data: { reloaded: vaultRef }, nextCommand: "capcli status" };
  }
  if (sub === "secret-set") return rejectUnimplementedCore("permit.secretSet");
  return rejectUnimplementedCore(`permit.approveGate(${target})`);
}

function runPermitGrantVerb(store: EngineStoreHandle, ctx: SurfaceContext, _target: string, opts: VerbCommandOptions): VerbResult {
  const auth = authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, peerUid: ctx.peerUid, hostUid: ctx.hostUid });
  const grantSpec: PermitGrantInput = {
    root_id: auth.root_id,
    principal: opts.principal ?? "agent",
    taint: opts.taint ?? "clean",
    scope_key: opts.scopeKey ?? "*",
    rights: opts.rights ?? [],
    turn_budget: opts.turnBudget ?? 100,
    webhook_resource: opts.webhookResource,
  };
  const granted = grantPermit(store, grantSpec);
  return {
    verb: "permit",
    stateModified: true,
    data: { permit_id: granted.permit_id, token: granted.token, scope_key: granted.scope_key },
    nextCommand: "capcli status",
  };
}

export function runDataVerb(store: EngineStoreHandle, sub: DataSubcommand, target: string, opts: VerbCommandOptions): VerbResult {
  const scopeKey = opts.scopeKey ?? "*";
  if (sub === "backup") {
    const snap = createBackupSnapshot(store, target);
    return {
      verb: "data",
      stateModified: false,
      data: { snapshot_id: snap.snapshotId, file_path: snap.filePath },
      nextCommand: "capcli status",
    };
  }
  if (sub === "restore") {
    const dbPath = store.dbPath;
    store.close();
    restoreFromSnapshot(dbPath, target);
    return { verb: "data", stateModified: true, data: { restored: target }, nextCommand: "capcli up" };
  }
  if (sub === "blob-put") {
    const sha256 = putBlob(store, scopeKey, readFileBytesAdapter(target), opts.mime ?? "application/octet-stream", [], 10_485_760);
    return { verb: "data", stateModified: true, data: { sha256 }, nextCommand: "capcli status" };
  }
  if (sub === "blob-get") {
    if (opts.out === undefined) throw createCapcliError("E_NEEDS_INPUT", "blob get requires --out <file>");
    const blob = getBlob(store, scopeKey, target, true);
    if (blob === null) throw createCapcliError("E_CONTRACT_VIOLATION", `blob ${target} not found`);
    writeBinaryFileAdapter(opts.out, blob.bytes);
    return { verb: "data", stateModified: false, data: { sha256: blob.sha256, out: opts.out }, nextCommand: "capcli status" };
  }
  if (sub === "repair") {
    const repaired = repairQuarantinedCell(store, target, Boolean(opts.dropPoison));
    return {
      verb: "data",
      stateModified: true,
      data: { cell_type: repaired.cell_type, partition_key: repaired.partition_key },
      nextCommand: "capcli status",
    };
  }
  const payload = opts.payloadJson !== undefined ? parseJcs(opts.payloadJson) : undefined;
  const reconciled = reconcileAmbiguousIo(store, { ioId: target, resolution: opts.resolution ?? "ok", payload });
  return {
    verb: "data",
    stateModified: reconciled,
    data: { io_id: target, reconciled },
    nextCommand: "capcli status",
  };
}
