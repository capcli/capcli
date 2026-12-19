import {
  authorizeRight,
  createBackupSnapshot,
  findApprovalGate,
  getBlob,
  grantPermit,
  grantPermitFromGrantor,
  inspectPermit,
  listPermits,
  narrowScopeKey,
  readActiveBundle,
  reconcileAmbiguousIo,
  reloadVaultCacheAdapter,
  repairQuarantinedCell,
  resolveVaultSecrets,
  restoreFromSnapshot,
  revokePermit,
  setVaultSecret,
} from "@capcli/engine";
import {
  type AuthenticatedPermit,
  type DataSubcommand,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type PermitGrantInput,
  type RegistryJson,
  type PermitSubcommand,
  type VaultRef,
  assertSafeRelativePath,
  createCapcliError,
  createNoActiveBundleError,
  parseSignalTarget,
} from "@capcli/protocol";
import { parseJcs } from "@capcli/sdk";
import { unlinkSync } from "node:fs";
import { assertSafeId } from "@dyffr/contracts";
import { admitAndMaybeWait } from "./emit-admit.wire";
import { readWorkspaceBlobPolicy, uploadWorkspaceBlob } from "./archive.wire";
import { toJcsObjectCore } from "./jcs-payload.core";
import { encodeBase64BytesAdapter, fileExistsAdapter, readFileBytesAdapter, writeBinaryFileAdapter } from "./fs.adapter";
import { projectInspectPermit } from "./inspect-projection.core";
import { nowMsCliAdapter, readPipedStdinSyncAdapter } from "./runtime.adapter";
import { resolveWorkspaceMirrorCore as resolveWorkspaceMirror } from "./surface-policy.core";
import type { SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";
import { resolveRequestPermit } from "./auth.wire";
import { parseRegistryWireJsonCore } from "./registry-wire.core";

const MAX_INLINE_RPC_BYTES = Math.floor((FROZEN_LIMITS.MAX_RPC_BYTES * 3) / 4) - 65_536;

function readActiveRegistryWireJson(store: EngineStoreHandle): RegistryJson | null {
  const { bundle } = readActiveBundle(store);
  return bundle !== null ? parseRegistryWireJsonCore(bundle.registry_json) : null;
}

function runPermitListVerb(store: EngineStoreHandle, auth: AuthenticatedPermit, opts: VerbCommandOptions): VerbResult {
  let scoped: string | undefined = auth.scope_key;
  if (opts.scopeKey !== undefined) scoped = narrowScopeKey(auth.scope_key, opts.scopeKey);
  else if (auth.scope_key === "*") scoped = undefined;
  const permits = listPermits(store, scoped);
  return {
    verb: "permit",
    stateModified: false,
    data: { count: permits.length, ids: permits.map((p) => p.id) },
    nextCommand: "capcli permit inspect <id>",
  };
}

function runPermitInspectVerb(store: EngineStoreHandle, auth: AuthenticatedPermit, target: string): VerbResult {
  const found = inspectPermit(store, target);
  if (found === null) throw createCapcliError("E_CONTRACT_VIOLATION", `permit ${target} not found`);
  if (target !== auth.id && auth.scope_key !== "*" && found.scope_key !== auth.scope_key)
    throw createCapcliError("E_SCOPE_DENIED", `permit ${target} outside scope`);
  return {
    verb: "permit",
    stateModified: false,
    data: toJcsObjectCore(projectInspectPermit(found)),
    nextCommand: "capcli status",
  };
}

async function runPermitRevokeVerb(
  store: EngineStoreHandle,
  auth: AuthenticatedPermit,
  target: string,
  opts: VerbCommandOptions,
): Promise<VerbResult> {
  if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "permit revoke requires root scope");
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

function runPermitSecretReloadVerb(store: EngineStoreHandle, auth: AuthenticatedPermit, ctx: SurfaceContext, target: string): VerbResult {
  if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "secret reload requires root scope");
  const registry = readActiveRegistryWireJson(store);
  const refs: readonly VaultRef[] =
    target.length > 0 ? [`vault://${target}`] : Object.values(registry?.resources ?? {}).flatMap((res) => res.vault_refs);
  resolveVaultSecrets(refs, ctx.stateDir);
  const reloaded = reloadVaultCacheAdapter(refs, ctx.stateDir);
  return { verb: "permit", stateModified: false, data: { reloaded_count: reloaded }, nextCommand: "capcli status" };
}

function runPermitSecretSetVerb(auth: AuthenticatedPermit, ctx: SurfaceContext, target: string): VerbResult {
  if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "secret set requires root scope");
  if (ctx.remoteMode)
    throw createCapcliError("E_CONTRACT_VIOLATION", "permit secret set cannot read daemon stdin over remote RPC; run locally", "caller");
  if (target.length === 0) throw createCapcliError("E_NEEDS_INPUT", "vault_ref required");
  const secretValue = readPipedStdinSyncAdapter();
  if (secretValue === null) throw createCapcliError("E_NEEDS_INPUT", `pipe secret via stdin for ${target}`);
  const ref: VaultRef = target.startsWith("vault://") ? `vault://${target.slice(8)}` : `vault://${target}`;
  setVaultSecret(ctx.stateDir, ref, secretValue);
  return { verb: "permit", stateModified: true, data: { vault_ref: ref, set: true }, nextCommand: "capcli status" };
}

async function runPermitApproveVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  auth: AuthenticatedPermit,
  scopeKey: string,
  gateId: string,
  opts: VerbCommandOptions,
): Promise<VerbResult> {
  const reg = readActiveRegistryWireJson(store);
  if (reg === null) throw createNoActiveBundleError("permit approve");
  const match = findApprovalGate(store, scopeKey, gateId, reg, opts.note);
  if (match === null) throw createCapcliError("E_CONTRACT_VIOLATION", `approval gate ${gateId} not found`);
  if (!authorizeRight(auth.rights, match.requireRight))
    throw createCapcliError("E_PERMISSION_DENIED", `missing right ${match.requireRight}`);
  const parsedTarget = parseSignalTarget(match.target);
  const msgSpec = parsedTarget.kind === "cell" ? reg.cells[parsedTarget.cellId]?.messages[parsedTarget.msgName] : undefined;
  if (msgSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown target ${match.target}`);
  const res = await admitAndMaybeWait(store, ctx, opts, {
    target: match.target,
    payload: match.payload,
    schema: msgSpec.schema,
    permitId: auth.id,
    taint: auth.taint,
    requireClean: msgSpec.require_clean,
    scopeKey: match.scopeKey,
    expectedEpoch: match.expectedEpoch,
    dedupKey: opts.dedupKey,
    note: opts.note,
    offlineMsg: "daemon offline; start capcli up before permit approve --wait",
  });
  return {
    verb: "permit",
    stateModified: res.state_modified,
    data:
      res.wait_status !== undefined
        ? { signal_id: res.signal_id, corr_id: res.corr_id, gate_id: gateId, wait_status: res.wait_status }
        : { signal_id: res.signal_id, corr_id: res.corr_id, gate_id: gateId },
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
  if (sub === "inspect" && (auth.principal === "human" || target === auth.id)) return runPermitInspectVerb(store, auth, target);
  if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", `permit ${sub} requires human principal`);
  const handlers: Readonly<Record<PermitSubcommand, () => Promise<VerbResult> | VerbResult>> = {
    list: () => runPermitListVerb(store, auth, opts),
    inspect: () => runPermitInspectVerb(store, auth, target),
    grant: () => runPermitGrantVerb(store, auth, opts),
    revoke: () => runPermitRevokeVerb(store, auth, target, opts),
    "secret-reload": () => runPermitSecretReloadVerb(store, auth, ctx, target),
    "secret-set": () => runPermitSecretSetVerb(auth, ctx, target),
    approve: () => runPermitApproveVerb(store, ctx, auth, narrowScopeKey(auth.scope_key, opts.scopeKey), target, opts),
  };
  return handlers[sub]();
}

function runPermitGrantVerb(store: EngineStoreHandle, auth: AuthenticatedPermit, opts: VerbCommandOptions): VerbResult {
  const scopeKey = narrowScopeKey(auth.scope_key, opts.scopeKey);
  const rights = opts.rights ?? [];
  for (const right of rights) {
    if (!authorizeRight(auth.rights, right))
      throw createCapcliError("E_PERMISSION_DENIED", `cannot delegate unheld right ${right}`, "caller");
  }
  const turnBudget = opts.turnBudget ?? 100;
  if (!Number.isInteger(turnBudget) || turnBudget <= 0)
    throw createCapcliError("E_CONTRACT_VIOLATION", "--turn-budget must be a positive integer", "caller");
  if (auth.scope_key !== "*" && turnBudget > auth.turn_budget) {
    throw createCapcliError(
      "E_SCOPE_DENIED",
      `turn_budget ${turnBudget} exceeds grantor budget ${auth.turn_budget}`,
      "caller",
      turnBudget,
      auth.turn_budget,
    );
  }
  const taint = opts.taint ?? auth.taint;
  if (auth.taint === "untrusted" && taint === "clean")
    throw createCapcliError("E_TAINT_REJECTED", "untrusted permit cannot mint clean permit", "caller");
  const grantSpec: PermitGrantInput = {
    root_id: auth.root_id,
    principal: opts.principal ?? "agent",
    taint,
    scope_key: scopeKey,
    rights,
    turn_budget: turnBudget,
    webhook_resource: opts.webhook,
  };
  const granted =
    auth.scope_key === "*"
      ? grantPermit(store, grantSpec)
      : grantPermitFromGrantor(store, auth.id, grantSpec, nowMsCliAdapter());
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
  const safeOutDir = ctx.remoteMode ? assertSafeRelativePath(target) : target;
  const snap = createBackupSnapshot(store, ctx.remoteMode ? `${ctx.stateDir}/private/snapshots` : safeOutDir);
  if (ctx.remoteMode) {
    try {
      const bytes = readFileBytesAdapter(snap.filePath);
      if (bytes.byteLength > MAX_INLINE_RPC_BYTES) {
        throw createCapcliError(
          "E_EGRESS_OVERFLOW",
          `snapshot ${bytes.byteLength} bytes exceeds inline RPC limit; backup locally or via mirror`,
          "engine",
          bytes.byteLength,
          MAX_INLINE_RPC_BYTES,
        );
      }
      const relOut = `${safeOutDir}/${snap.snapshotId}.db`;
      return {
        verb: "data",
        stateModified: false,
        data: { snapshot_id: snap.snapshotId, file_path: relOut },
        clientFiles: { [relOut]: encodeBase64BytesAdapter(bytes) },
        nextCommand: "capcli status",
      };
    } finally {
      // The server-side temp snapshot is always removed after base64 encoding (or on failure).
      unlinkSync(snap.filePath);
    }
  }
  return {
    verb: "data",
    stateModified: false,
    data: { snapshot_id: snap.snapshotId, file_path: snap.filePath },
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
  const snapPath =
    !fileExistsAdapter(target) && !target.includes("/") && !target.endsWith(".db")
      ? `${ctx.stateDir}/private/snapshots/${assertSafeId(target, "snapshot_id")}.db`
      : target;
  const mirrorUri = resolveWorkspaceMirror(ctx.workspaceDir, opts.mirror);
  await restoreFromSnapshot(store.dbPath, snapPath, mirrorUri !== undefined ? { uri: mirrorUri } : undefined);
  return { verb: "data", stateModified: true, data: { restored: target }, nextCommand: "capcli up" };
}

function runDataBlobPutVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  scopeKey: string,
  target: string,
  opts: VerbCommandOptions,
): VerbResult {
  if (ctx.remoteMode) throw createCapcliError("E_CONTRACT_VIOLATION", "remote blob-put must use control endpoint");
  const sha256 = uploadWorkspaceBlob(
    store,
    ctx.workspaceDir,
    scopeKey,
    readFileBytesAdapter(target),
    opts.mime ?? "application/octet-stream",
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
  const policy = readWorkspaceBlobPolicy(ctx.workspaceDir);
  const blob = getBlob(store, scopeKey, target, policy.strict_blob_isolation);
  if (blob === null) throw createCapcliError("E_CONTRACT_VIOLATION", `blob ${target} not found`);
  if (ctx.remoteMode && blob.bytes.byteLength > MAX_INLINE_RPC_BYTES) {
    throw createCapcliError(
      "E_EGRESS_OVERFLOW",
      `blob ${blob.bytes.byteLength} bytes exceeds inline RPC limit`,
      "caller",
      blob.bytes.byteLength,
      MAX_INLINE_RPC_BYTES,
    );
  }
  const outPath = ctx.remoteMode ? assertSafeRelativePath(opts.out) : opts.out;
  const clientFiles = ctx.remoteMode ? { [outPath]: encodeBase64BytesAdapter(blob.bytes) } : undefined;
  if (!ctx.remoteMode) writeBinaryFileAdapter(outPath, blob.bytes);
  return { verb: "data", stateModified: false, data: { sha256: blob.sha256, out: outPath }, clientFiles, nextCommand: "capcli status" };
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
  const handlers: Readonly<Record<Exclude<DataSubcommand, "blob-put" | "blob-get">, () => Promise<VerbResult> | VerbResult>> = {
    backup: () => {
      if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "data backup requires root scope");
      return runDataBackupVerb(store, ctx, target);
    },
    restore: () => {
      if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "data restore requires root scope");
      return runDataRestoreVerb(store, ctx, target, opts);
    },
    repair: () => runDataRepairVerb(store, scopeKey, target, opts),
    "reconcile-io": () => {
      if (auth.scope_key !== "*") throw createCapcliError("E_SCOPE_DENIED", "reconcile-io requires root scope");
      const payload = opts.payload !== undefined ? parseJcs(opts.payload) : undefined;
      const reconciled = reconcileAmbiguousIo(store, { ioId: target, resolution: opts.resolution ?? "ok", payload });
      return { verb: "data", stateModified: reconciled, data: { io_id: target, reconciled }, nextCommand: "capcli status" };
    },
  };
  return handlers[sub]();
}
