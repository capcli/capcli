import {
  type EngineStoreHandle,
  type PermitGrantInput,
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
  resolveVaultSecrets,
  restoreFromSnapshot,
  revokePermit,
} from "@capcli/engine";
import { parseRegistryJson } from "@capcli/governance";
import { FROZEN_LIMITS, type VaultRef, createCapcliError } from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import { readFileBytesAdapter, readOptionalTextFileAdapter, writeBinaryFileAdapter } from "./fs.adapter";
import type { DataSubcommand, PermitSubcommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
import { rejectUnimplementedCore } from "./unimplemented.core";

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

function runPermitRevokeVerb(store: EngineStoreHandle, target: string, opts: VerbCommandOptions): VerbResult {
  if (opts.dryRun)
    return {
      verb: "permit",
      stateModified: false,
      data: { permit_id: target, dry_run: true },
      nextCommand: `capcli permit revoke ${target} --confirm`,
    };
  if (!opts.confirm) throw createCapcliError("E_NEEDS_INPUT", "permit revoke requires --dry-run or --confirm");
  const revoked = revokePermit(store, target);
  return { verb: "permit", stateModified: revoked, data: { permit_id: target, revoked }, nextCommand: "capcli permit list" };
}

function runPermitSecretReloadVerb(store: EngineStoreHandle, target: string): VerbResult {
  const meta = readRuntimeMeta(store);
  const active = meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null;
  const registry = active !== null ? parseRegistryJson(active.registry_json) : null;
  const refs: readonly VaultRef[] =
    target.length > 0 ? [`vault://${target}`] : Object.values(registry?.resources ?? {}).flatMap((res) => res.vault_refs);
  resolveVaultSecrets(refs);
  return { verb: "permit", stateModified: false, data: { reloaded_count: refs.length }, nextCommand: "capcli status" };
}

export function runPermitVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  sub: PermitSubcommand,
  target: string,
  opts: VerbCommandOptions,
): VerbResult {
  const auth = authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, peerUid: ctx.peerUid, hostUid: ctx.hostUid });
  if (sub === "list") return runPermitListVerb(store, opts);
  if (sub === "inspect") return runPermitInspectVerb(store, target);
  if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "permit mutation requires human principal");
  if (sub === "grant") return runPermitGrantVerb(store, ctx, target, opts);
  if (sub === "revoke") return runPermitRevokeVerb(store, target, opts);
  if (sub === "secret-reload") return runPermitSecretReloadVerb(store, target);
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

function runDataBackupVerb(store: EngineStoreHandle, target: string): VerbResult {
  const snap = createBackupSnapshot(store, target);
  return {
    verb: "data",
    stateModified: false,
    data: { snapshot_id: snap.snapshotId, file_path: snap.filePath },
    nextCommand: "capcli status",
  };
}

function runDataRestoreVerb(store: EngineStoreHandle, ctx: SurfaceContext, target: string): VerbResult {
  if (ctx.endpoint !== undefined) throw createCapcliError("E_CONTRACT_VIOLATION", "stop daemon with capcli down before restore");
  restoreFromSnapshot(store.dbPath, target);
  return { verb: "data", stateModified: true, data: { restored: target }, nextCommand: "capcli up" };
}

function runDataBlobPutVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  scopeKey: string,
  target: string,
  opts: VerbCommandOptions,
): VerbResult {
  const manifestRaw = readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`);
  const manifestRec = manifestRaw !== null ? parseJcs(manifestRaw) : null;
  const blobsRaw = isJcsObject(manifestRec) ? manifestRec["blobs"] : undefined;
  const blobsObj = isJcsObject(blobsRaw) ? blobsRaw : null;
  const allowedMime = blobsObj !== null && Array.isArray(blobsObj["allowed_mime"]) ? blobsObj["allowed_mime"] : undefined;
  const allowed =
    allowedMime !== undefined ? allowedMime.filter((m): m is string => typeof m === "string") : ["application/pdf", "application/json"];
  const sha256 = putBlob(
    store,
    scopeKey,
    readFileBytesAdapter(target),
    opts.mime ?? "application/octet-stream",
    allowed,
    FROZEN_LIMITS.MAX_UPLOAD_BYTES,
  );
  return { verb: "data", stateModified: true, data: { sha256 }, nextCommand: "capcli status" };
}

function runDataBlobGetVerb(store: EngineStoreHandle, scopeKey: string, target: string, opts: VerbCommandOptions): VerbResult {
  if (opts.out === undefined) throw createCapcliError("E_NEEDS_INPUT", "blob get requires --out <file>");
  const blob = getBlob(store, scopeKey, target, true);
  if (blob === null) throw createCapcliError("E_CONTRACT_VIOLATION", `blob ${target} not found`);
  writeBinaryFileAdapter(opts.out, blob.bytes);
  return { verb: "data", stateModified: false, data: { sha256: blob.sha256, out: opts.out }, nextCommand: "capcli status" };
}

function runDataRepairVerb(store: EngineStoreHandle, target: string, opts: VerbCommandOptions): VerbResult {
  const repaired = repairQuarantinedCell(store, target, Boolean(opts.dropPoison));
  return {
    verb: "data",
    stateModified: true,
    data: { cell_type: repaired.cell_type, partition_key: repaired.partition_key },
    nextCommand: "capcli status",
  };
}

export function runDataVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  sub: DataSubcommand,
  target: string,
  opts: VerbCommandOptions,
): VerbResult {
  const scopeKey = opts.scopeKey ?? "*";
  if (sub === "backup") return runDataBackupVerb(store, target);
  if (sub === "restore") return runDataRestoreVerb(store, ctx, target);
  if (sub === "blob-put") return runDataBlobPutVerb(store, ctx, scopeKey, target, opts);
  if (sub === "blob-get") return runDataBlobGetVerb(store, scopeKey, target, opts);
  if (sub === "repair") return runDataRepairVerb(store, target, opts);
  const payload = opts.payloadJson !== undefined ? parseJcs(opts.payloadJson) : undefined;
  const reconciled = reconcileAmbiguousIo(store, { ioId: target, resolution: opts.resolution ?? "ok", payload });
  return {
    verb: "data",
    stateModified: reconciled,
    data: { io_id: target, reconciled },
    nextCommand: "capcli status",
  };
}
