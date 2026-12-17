import {
  admitSignal,
  authorizeRight,
  createBackupSnapshot,
  findApprovalGate,
  getBlob,
  grantPermit,
  inspectPermit,
  listPermits,
  narrowScopeKey,
  putBlob,
  readActiveBundle,
  reconcileAmbiguousIo,
  repairQuarantinedCell,
  resolveVaultSecrets,
  restoreFromSnapshot,
  revokePermit,
  setVaultSecret,
} from "@capcli/engine";
import { parseRegistryJson } from "@capcli/governance";
import {
  type AuthenticatedPermit,
  type DataSubcommand,
  type EngineStoreHandle,
  type PermitGrantInput,
  type PermitSubcommand,
  type VaultRef,
  createCapcliError,
} from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import { encodeBase64Core } from "./archive.core";
import { readFileBytesAdapter, readOptionalTextFileAdapter, writeBinaryFileAdapter } from "./fs.adapter";
import { parseSystemBlobPolicyCore } from "./scaffold.core";
import { newTraceIdAdapter, readPipedStdinSyncAdapter } from "./stdio.adapter";
import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
import { resolveRequestPermit } from "./views.wire";

function runPermitListVerb(store: EngineStoreHandle, opts: VerbCommandOptions): VerbResult {
  const permits = listPermits(store, opts.scopeKey);
  return {
    verb: "permit",
    stateModified: false,
    data: { count: permits.length, ids: permits.map((p) => p.id) },
    nextCommand: "capcli permit inspect <id>",
  };
}

function runPermitInspectVerb(store: EngineStoreHandle, target: string): VerbResult {
  const found = inspectPermit(store, target);
  if (found === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${target} not found`);
  return {
    verb: "permit",
    stateModified: false,
    data: { permit_id: found.id, principal: found.principal, scope_key: found.scope_key, turn_budget: found.turn_budget },
    nextCommand: "capcli status",
  };
}

async function runPermitRevokeVerb(store: EngineStoreHandle, target: string, opts: VerbCommandOptions): Promise<VerbResult> {
  if (opts.dryRun)
    return {
      verb: "permit",
      stateModified: false,
      data: { permit_id: target, dry_run: true },
      nextCommand: `capcli permit revoke ${target} --confirm`,
    };
  if (!opts.confirm) throw createCapcliError("E_NEEDS_INPUT", "permit revoke requires --dry-run or --confirm");
  const revoked = await revokePermit(store, target);
  return { verb: "permit", stateModified: revoked, data: { permit_id: target, revoked }, nextCommand: "capcli permit list" };
}

function runPermitSecretReloadVerb(store: EngineStoreHandle, ctx: SurfaceContext, target: string): VerbResult {
  const { bundle: active } = readActiveBundle(store);
  const registry = active !== null ? parseRegistryJson(active.registry_json) : null;
  const refs: readonly VaultRef[] =
    target.length > 0 ? [`vault://${target}`] : Object.values(registry?.resources ?? {}).flatMap((res) => res.vault_refs);
  resolveVaultSecrets(refs, ctx.stateDir);
  return { verb: "permit", stateModified: false, data: { reloaded_count: refs.length }, nextCommand: "capcli status" };
}

function runPermitSecretSetVerb(ctx: SurfaceContext, target: string): VerbResult {
  const secretValue = readPipedStdinSyncAdapter();
  if (secretValue === null) throw createCapcliError("E_NEEDS_INPUT", `pipe secret via stdin for ${target}`);
  const ref: VaultRef = target.startsWith("vault://") ? `vault://${target.slice(8)}` : `vault://${target}`;
  setVaultSecret(ctx.stateDir, ref, secretValue);
  return { verb: "permit", stateModified: true, data: { vault_ref: ref, set: true }, nextCommand: "capcli status" };
}

function runPermitApproveVerb(
  store: EngineStoreHandle,
  auth: AuthenticatedPermit,
  scopeKey: string,
  gateId: string,
  opts: VerbCommandOptions,
): VerbResult {
  const { bundle } = readActiveBundle(store);
  if (bundle === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
  const parsed = parseJcs(bundle.registry_json);
  const match = findApprovalGate(store, scopeKey, gateId, isJcsObject(parsed) ? parsed : null, opts.note);
  if (match === null) throw createCapcliError("E_CONTRACT_VIOLATION", `approval gate ${gateId} not found`);
  if (!authorizeRight(auth.rights, match.requireRight))
    throw createCapcliError("E_CONTRACT_VIOLATION", `missing right ${match.requireRight}`);
  const reg = parseRegistryJson(bundle.registry_json);
  const cellId = match.target.split(".")[0]?.split(":")[0] ?? "";
  const msgName = match.target.split(".")[1] ?? "";
  const msgSpec = reg.cells[cellId]?.messages[msgName];
  if (msgSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown target ${match.target}`);
  const emitted = admitSignal(store, {
    target: match.target,
    payload: match.payload,
    schema: msgSpec.schema,
    permitId: auth.id,
    signalId: newTraceIdAdapter(),
    taint: auth.taint,
    requireClean: msgSpec.require_clean,
    scopeKey: match.scopeKey,
    precondition: { expected_epoch: match.expectedEpoch },
  });
  return {
    verb: "permit",
    stateModified: emitted.state_modified,
    data: { signal_id: emitted.signal_id, corr_id: emitted.corr_id, gate_id: gateId },
    nextCommand: "capcli status",
  };
}

export async function runPermitVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  sub: PermitSubcommand,
  target: string,
  opts: VerbCommandOptions,
): Promise<VerbResult> {
  const auth = resolveRequestPermit(store, ctx, opts);
  if (sub === "inspect" && (auth.principal === "human" || target === auth.id)) return runPermitInspectVerb(store, target);
  if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `permit ${sub} requires human principal`);
  if (sub === "list") return runPermitListVerb(store, opts);
  if (sub === "inspect") return runPermitInspectVerb(store, target);
  if (sub === "grant") return runPermitGrantVerb(store, auth, opts);
  if (sub === "revoke") return runPermitRevokeVerb(store, target, opts);
  if (sub === "secret-reload") return runPermitSecretReloadVerb(store, ctx, target);
  if (sub === "secret-set") return runPermitSecretSetVerb(ctx, target);
  return runPermitApproveVerb(store, auth, narrowScopeKey(auth.scope_key, opts.scopeKey), target, opts);
}

function runPermitGrantVerb(store: EngineStoreHandle, auth: AuthenticatedPermit, opts: VerbCommandOptions): VerbResult {
  const grantSpec: PermitGrantInput = {
    root_id: auth.root_id,
    principal: opts.principal ?? "agent",
    taint: opts.taint ?? "clean",
    scope_key: opts.scopeKey ?? "*",
    rights: opts.rights ?? [],
    turn_budget: opts.turnBudget ?? 100,
    webhook_resource: opts.webhook,
  };
  const granted = grantPermit(store, grantSpec);
  return {
    verb: "permit",
    stateModified: true,
    data: {
      permit_id: granted.permit_id,
      token: granted.token,
      root_id: granted.root_id,
      principal: granted.principal,
      taint: granted.taint,
      scope_key: granted.scope_key,
      turn_budget: granted.turn_budget,
    },
    nextCommand: "capcli status",
  };
}

function runDataBackupVerb(store: EngineStoreHandle, ctx: SurfaceContext, target: string): VerbResult {
  const snap = createBackupSnapshot(store, ctx.remoteMode ? `${ctx.stateDir}/private/snapshots` : target);
  const clientFiles = ctx.remoteMode
    ? { [`${target}/${snap.snapshotId}.db`]: encodeBase64Core(readFileBytesAdapter(snap.filePath)) }
    : undefined;
  return {
    verb: "data",
    stateModified: false,
    data: { snapshot_id: snap.snapshotId, file_path: ctx.remoteMode ? `${target}/${snap.snapshotId}.db` : snap.filePath },
    clientFiles,
    nextCommand: "capcli status",
  };
}

async function runDataRestoreVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  target: string,
  opts: VerbCommandOptions,
): Promise<VerbResult> {
  if (ctx.endpoint !== undefined) throw createCapcliError("E_CONTRACT_VIOLATION", "stop daemon with capcli down before restore");
  await restoreFromSnapshot(store.dbPath, target, opts.mirror !== undefined ? { uri: opts.mirror } : undefined);
  return { verb: "data", stateModified: true, data: { restored: target }, nextCommand: "capcli up" };
}

function runDataBlobPutVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  scopeKey: string,
  target: string,
  opts: VerbCommandOptions,
): VerbResult {
  const policy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`));
  const sha256 = putBlob(
    store,
    scopeKey,
    readFileBytesAdapter(target),
    opts.mime ?? "application/octet-stream",
    policy.allowedMime,
    policy.maxUploadBytes,
    policy.strictBlobIsolation,
  );
  return { verb: "data", stateModified: true, data: { sha256 }, nextCommand: "capcli status" };
}

function runDataBlobGetVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  scopeKey: string,
  target: string,
  opts: VerbCommandOptions,
): VerbResult {
  if (opts.out === undefined) throw createCapcliError("E_NEEDS_INPUT", "blob get requires --out <file>");
  const policy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`));
  const blob = getBlob(store, scopeKey, target, policy.strictBlobIsolation);
  if (blob === null) throw createCapcliError("E_CONTRACT_VIOLATION", `blob ${target} not found`);
  const clientFiles = ctx.remoteMode ? { [opts.out]: encodeBase64Core(blob.bytes) } : undefined;
  if (!ctx.remoteMode) writeBinaryFileAdapter(opts.out, blob.bytes);
  return { verb: "data", stateModified: false, data: { sha256: blob.sha256, out: opts.out }, clientFiles, nextCommand: "capcli status" };
}

function runDataRepairVerb(store: EngineStoreHandle, scopeKey: string, target: string, opts: VerbCommandOptions): VerbResult {
  const repaired = repairQuarantinedCell(store, scopeKey, target, Boolean(opts.dropPoison));
  return {
    verb: "data",
    stateModified: true,
    data: { cell_type: repaired.cell_type, partition_key: repaired.partition_key },
    nextCommand: "capcli status",
  };
}

export async function runDataVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  sub: DataSubcommand,
  target: string,
  opts: VerbCommandOptions,
): Promise<VerbResult> {
  const auth = resolveRequestPermit(store, ctx, opts);
  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
  if (sub === "blob-put") return runDataBlobPutVerb(store, ctx, scopeKey, target, opts);
  if (sub === "blob-get") return runDataBlobGetVerb(store, ctx, scopeKey, target, opts);
  if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `data ${sub} requires human principal`);
  if (sub === "backup") {
    if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "data backup requires root scope");
    return runDataBackupVerb(store, ctx, target);
  }
  if (sub === "restore") return runDataRestoreVerb(store, ctx, target, opts);
  if (sub === "repair") return runDataRepairVerb(store, scopeKey, target, opts);
  const payload = opts.payload !== undefined ? parseJcs(opts.payload) : undefined;
  const reconciled = reconcileAmbiguousIo(store, { ioId: target, resolution: opts.resolution ?? "ok", payload });
  return {
    verb: "data",
    stateModified: reconciled,
    data: { io_id: target, reconciled },
    nextCommand: "capcli status",
  };
}
