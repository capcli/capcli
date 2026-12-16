import {
  createBackupSnapshot,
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
} from "@capcli/engine";
import { parseRegistryJson } from "@capcli/governance";
import {
  type AuthenticatedPermit,
  type DataSubcommand,
  type EngineStoreHandle,
  type PermitGrantInput,
  type PermitSubcommand,
  UnimplementedError,
  type VaultRef,
  createCapcliError,
} from "@capcli/protocol";
import { parseJcs } from "@capcli/sdk";
import { readFileBytesAdapter, readOptionalTextFileAdapter, writeBinaryFileAdapter } from "./fs.adapter";
import { parseSystemBlobPolicyCore } from "./scaffold.core";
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
  const { bundle: active } = readActiveBundle(store);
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
  const auth = resolveRequestPermit(store, ctx, opts);
  if (sub === "inspect" && (auth.principal === "human" || target === auth.id)) return runPermitInspectVerb(store, target);
  if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `permit ${sub} requires human principal`);
  if (sub === "list") return runPermitListVerb(store, opts);
  if (sub === "inspect") return runPermitInspectVerb(store, target);
  if (sub === "grant") return runPermitGrantVerb(store, auth, opts);
  if (sub === "revoke") return runPermitRevokeVerb(store, target, opts);
  if (sub === "secret-reload") return runPermitSecretReloadVerb(store, target);
  if (sub === "secret-set") throw new UnimplementedError("permit.secretSet");
  throw new UnimplementedError(`permit.approveGate(${target})`);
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
  writeBinaryFileAdapter(opts.out, blob.bytes);
  return { verb: "data", stateModified: false, data: { sha256: blob.sha256, out: opts.out }, nextCommand: "capcli status" };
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

export function runDataVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  sub: DataSubcommand,
  target: string,
  opts: VerbCommandOptions,
): VerbResult {
  const auth = resolveRequestPermit(store, ctx, opts);
  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
  if (sub === "blob-put") return runDataBlobPutVerb(store, ctx, scopeKey, target, opts);
  if (sub === "blob-get") return runDataBlobGetVerb(store, ctx, scopeKey, target, opts);
  if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `data ${sub} requires human principal`);
  if (sub === "backup") {
    if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "data backup requires root scope");
    return runDataBackupVerb(store, target);
  }
  if (sub === "restore") return runDataRestoreVerb(store, ctx, target);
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
