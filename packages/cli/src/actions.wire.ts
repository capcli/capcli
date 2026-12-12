import {
  type EngineStoreHandle,
  type PermitGrantInput,
  admitSignal,
  authenticatePermit,
  createBackupSnapshot,
  getBlob,
  grantPermit,
  inspectPermit,
  listPendingApplies,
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
import { applyBundleCutover, loadStagedBundle, parseRegistryJson, resolvePendingApply } from "@capcli/governance";
import {
  DEFAULT_SYSTEM_LIMITS,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type RegistryJson,
  type SchemaNode,
  UnimplementedError,
  type VaultRef,
  createCapcliError,
} from "@capcli/protocol";
import { parseJcs } from "@capcli/sdk";
import { resolveClientPayloadInput } from "./archive.wire";
import { readFileBytesAdapter, readLatestBundleDirAdapter, readOptionalTextFileAdapter, writeBinaryFileAdapter } from "./fs.adapter";
import { newTraceIdAdapter } from "./stdio.adapter";
import type { DataSubcommand, PermitSubcommand, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";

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

export async function runEmitVerb(
  store: EngineStoreHandle,
  target: string,
  rawPayload: string,
  ctx: SurfaceContext,
  opts: VerbCommandOptions,
): Promise<VerbResult> {
  if (opts.replayDlq !== undefined) {
    if (opts.dryRun !== true && opts.confirm !== true)
      throw createCapcliError("E_NEEDS_INPUT", "replay-dlq requires --dry-run or --confirm");
    const replayed = replayDlqSignal(store, opts.replayDlq, Boolean(opts.dryRun));
    return {
      verb: "emit",
      stateModified: replayed.state_modified,
      data: { signal_id: replayed.signal_id, corr_id: replayed.corr_id },
      nextCommand: "capcli status",
    };
  }
  const auth = authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, peerUid: ctx.peerUid, hostUid: ctx.hostUid });
  if (
    auth.principal === "agent" &&
    (opts.intent === undefined || opts.intent.length === 0 || opts.intent.length > FROZEN_LIMITS.MAX_INTENT_CHARS)
  ) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "agent emit requires --intent <= 120 chars");
  }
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
  const meta = readRuntimeMeta(store);
  const activeBundle = meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null;
  if (activeBundle === null) throw createCapcliError("E_NEEDS_INPUT", "no active bundle; run capcli verify && capcli apply");
  const targetSpec = resolveEmitTarget(parseRegistryJson(activeBundle.registry_json), target, opts.env ?? "dev", opts.confirm === true);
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

export function runPermitVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  sub: PermitSubcommand,
  target: string,
  opts: VerbCommandOptions,
): VerbResult {
  const auth = authenticatePermit(store, { bearerToken: opts.permit ?? ctx.permitToken, peerUid: ctx.peerUid, hostUid: ctx.hostUid });
  if (sub === "list") {
    const permits = listPermits(store, opts.scopeKey);
    return {
      verb: "permit",
      stateModified: false,
      data: { count: permits.length, ids: permits.map((p) => p.id) },
      nextCommand: "capcli permit inspect <id>",
    };
  }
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
  if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "permit mutation requires human principal");
  if (sub === "grant") return runPermitGrantVerb(store, ctx, target, opts);
  if (sub === "revoke") {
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
  if (sub === "secret-reload") {
    const meta = readRuntimeMeta(store);
    const active = meta.active_bundle_sha !== null ? readAppliedBundle(store, meta.active_bundle_sha) : null;
    const registry = active !== null ? parseRegistryJson(active.registry_json) : null;
    const refs: readonly VaultRef[] =
      target.length > 0 ? [`vault://${target}`] : Object.values(registry?.resources ?? {}).flatMap((res) => res.vault_refs);
    resolveVaultSecrets(refs);
    return { verb: "permit", stateModified: false, data: { reloaded_count: refs.length }, nextCommand: "capcli status" };
  }
  if (sub === "secret-set") throw new UnimplementedError("permit.secretSet");
  throw new UnimplementedError(`permit.approveGate(${target})`);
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

export function runDataVerb(
  store: EngineStoreHandle,
  ctx: SurfaceContext,
  sub: DataSubcommand,
  target: string,
  opts: VerbCommandOptions,
): VerbResult {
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
    if (ctx.endpoint !== undefined) throw createCapcliError("E_CONTRACT_VIOLATION", "stop daemon with capcli down before restore");
    const dbPath = store.dbPath;
    restoreFromSnapshot(dbPath, target);
    return { verb: "data", stateModified: true, data: { restored: target }, nextCommand: "capcli up" };
  }
  if (sub === "blob-put") {
    const manifestRaw = readOptionalTextFileAdapter(`${ctx.workspaceDir}/system.manifest`);
    const parsedManifest = manifestRaw !== null ? parseJcs(manifestRaw) : null;
    const manifestRec =
      parsedManifest !== null && typeof parsedManifest === "object" && !Array.isArray(parsedManifest)
        ? (parsedManifest as JcsObject)
        : null;
    const blobsRaw = manifestRec !== null ? manifestRec["blobs"] : undefined;
    const blobsObj = typeof blobsRaw === "object" && blobsRaw !== null && !Array.isArray(blobsRaw) ? (blobsRaw as JcsObject) : null;
    const allowedMime =
      blobsObj !== null && Array.isArray(blobsObj["allowed_mime"]) ? (blobsObj["allowed_mime"] as readonly JcsValue[]) : undefined;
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
