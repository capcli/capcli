import {
  type EngineStoreHandle,
  type PermitAuthContext,
  type PermitGrantInput,
  admitSignal,
  authenticatePermit,
  claimMirrorOnBoot,
  createBackupSnapshot,
  executeViewQuery,
  flushMirrorCheckpoint,
  getBlob,
  grantPermit,
  openEngineStore,
  putBlob,
  reclaimExpiredLeases,
  reconcileAmbiguousIo,
  repairQuarantinedCell,
  resolveVaultSecrets,
  restoreFromSnapshot,
  revokePermit,
  runDispatchTick,
  runLifecycleSweep,
  startWebhookServer,
} from "@capcli/engine";
import {
  type SourceArchive,
  applyBundleCutover,
  listPendingApplies,
  resolvePendingApply,
  syncOpenApiResource,
  verifySystemArchive,
} from "@capcli/governance";
import type { CliEnvelope, JcsObject, JcsValue, ResourceSpec, VaultRef } from "@capcli/protocol";
import { collectWorktreeArchive } from "./archive.wire";
import { getDefaultViewsSqlCore } from "./default-views.core";
import { buildDaemonLoopCore, buildStatusSnapshotCore, parseVerbCommandCore, runDataActionCore, runPermitActionCore } from "./flags.core";
import { resolveRpcEndpoint, startDaemonRpcListener } from "./rpc.wire";
import { initWorkspaceSkeletonCore, scaffoldFromCorrCore, scaffoldTargetCore, syncWorktreeSliceCore } from "./scaffold.core";
import { renderSkillMdCore } from "./skill.core";
import { generateSkillMd, verifySurfaceConformance } from "./surface-verify.wire";
import type {
  CapcliVerb,
  DaemonHandle,
  DaemonStartOptions,
  DataSubcommand,
  ParsedCommand,
  PermitSubcommand,
  SurfaceContext,
  VerbCommandOptions,
} from "./surface.types";

export async function runInitVerb(workspaceDir: string, options: VerbCommandOptions): Promise<CliEnvelope> {
  const store = initWorkspaceSkeletonCore(workspaceDir, options);
  generateSkillMd(null);
  grantPermit(store, {
    root_id: "root",
    principal: "human",
    taint: "clean",
    scope_key: "*",
    rights: ["*"],
    turn_budget: 1_000_000,
  });
  return buildStatusSnapshotCore(store.dbPath, options);
}

export async function runInitResourceVerb(
  workspaceDir: string,
  resourceId: string,
  source: string,
  ops: readonly string[],
  fetchRemote: boolean,
): Promise<CliEnvelope> {
  const synced = syncOpenApiResource({ resource_id: resourceId, source, ops, fetch_remote: fetchRemote }, "{}");
  return scaffoldFromCorrCore(workspaceDir, synced.spec_sha256, "mock");
}

export async function runInitWorktreeVerb(workspaceDir: string, sliceCell: string, options: VerbCommandOptions): Promise<CliEnvelope> {
  const endpoint = resolveRpcEndpoint(options.env);
  return syncWorktreeSliceCore(workspaceDir, endpoint, sliceCell);
}

export async function runInitScaffoldVerb(workspaceDir: string, kind: "cell" | "view" | "scenario", name: string): Promise<CliEnvelope> {
  return scaffoldTargetCore(workspaceDir, kind, name);
}

export async function runStatusVerb(
  store: EngineStoreHandle,
  authCtx: PermitAuthContext,
  options: VerbCommandOptions,
): Promise<CliEnvelope> {
  authenticatePermit(store, authCtx);
  return buildStatusSnapshotCore(store.dbPath, options);
}

export async function runInspectOrQueryVerb(
  store: EngineStoreHandle,
  viewId: string,
  scopeKey: string,
  params: JcsObject,
): Promise<CliEnvelope> {
  const viewSql = getDefaultViewsSqlCore()[viewId] ?? "";
  executeViewQuery(store, { id: viewId, sql: viewSql, keyCol: "id", optionalParams: [], fenceCols: [] }, { scopeKey, params });
  return buildStatusSnapshotCore(store.dbPath, { scopeKey });
}

export async function runEmitVerb(
  store: EngineStoreHandle,
  target: string,
  payload: JcsValue,
  options: VerbCommandOptions,
): Promise<CliEnvelope> {
  admitSignal(store, {
    target,
    payload,
    schema: { kind: "object", properties: {}, required: [], additionalProperties: false, meta: {} },
    permitId: "perm_cli",
    signalId: options.corrId ?? "sig_cli",
    taint: "clean",
    scopeKey: options.scopeKey ?? "*",
  });
  return buildStatusSnapshotCore(store.dbPath, options);
}

export async function runVerifyVerb(store: EngineStoreHandle, archive: SourceArchive, options: VerbCommandOptions): Promise<CliEnvelope> {
  const targetArchive = archive.entries.length > 0 ? archive : collectWorktreeArchive(".", options.sliceCell);
  const report = verifySystemArchive(store, targetArchive, { sliceCell: options.sliceCell });
  verifySurfaceConformance(".", report);
  return buildStatusSnapshotCore(store.dbPath, options);
}

export async function runApplyVerb(store: EngineStoreHandle, options: VerbCommandOptions): Promise<CliEnvelope> {
  listPendingApplies(store);
  if (options.approveId !== undefined) resolvePendingApply(store, options.approveId, "approve");
  const emptyReg = { bundle_sha256: "", cells: {}, views: {}, resources: [] };
  const bundle = { bundle_sha256: "", staging_dir: "", registry: emptyReg, contracts_dts: "", cell_js_files: {} };
  const applyOpts = {
    env: options.env ?? "dev",
    principal: "human" as const,
    proposedBy: "cli",
    stageOnly: options.stageOnly,
    approvePendingId: options.approveId,
    rejectPendingId: options.rejectId,
  };
  applyBundleCutover(store, bundle, null, applyOpts, ".capcli/private/snapshots");
  return buildStatusSnapshotCore(store.dbPath, options);
}

export async function runPermitVerb(
  store: EngineStoreHandle,
  sub: PermitSubcommand,
  target: string,
  options: VerbCommandOptions,
): Promise<CliEnvelope> {
  const vaultRef: VaultRef = `vault://${target}`;
  const grantSpec: PermitGrantInput = {
    root_id: "root",
    principal: "agent",
    taint: "clean",
    scope_key: options.scopeKey ?? "*",
    rights: [],
    turn_budget: 100,
  };
  const handlers: Readonly<Record<PermitSubcommand, () => void>> = {
    list: () => void authenticatePermit(store, { bearerToken: target }),
    inspect: () => void authenticatePermit(store, { bearerToken: target }),
    grant: () => void grantPermit(store, grantSpec),
    revoke: () => void revokePermit(store, target),
    "secret-set": () => void resolveVaultSecrets([vaultRef]),
    "secret-reload": () => void resolveVaultSecrets([vaultRef]),
    approve: () => void runEmitVerb(store, target, {}, options),
  };
  handlers[sub]();
  return runPermitActionCore(store.dbPath, sub, target, options);
}

export async function runDataVerb(
  store: EngineStoreHandle,
  sub: DataSubcommand,
  target: string,
  options: VerbCommandOptions,
): Promise<CliEnvelope> {
  const scopeKey = options.scopeKey ?? "*";
  const handlers: Readonly<Record<DataSubcommand, () => void>> = {
    backup: () => void createBackupSnapshot(store, target),
    restore: () => restoreFromSnapshot(store.dbPath, target),
    "blob-put": () => void putBlob(store, scopeKey, new Uint8Array(), "application/octet-stream", [], 10_485_760),
    "blob-get": () => void getBlob(store, scopeKey, target, true),
    repair: () => void repairQuarantinedCell(store, target, Boolean(options.confirm)),
    "reconcile-io": () => void reconcileAmbiguousIo(store, { ioId: target, resolution: options.confirm ? "ok" : "fail" }),
  };
  handlers[sub]();
  return runDataActionCore(store.dbPath, sub, target, options);
}

export async function runUpDaemon(store: EngineStoreHandle, opts: DaemonStartOptions): Promise<DaemonHandle> {
  const emptyResource: ResourceSpec = {
    id: "",
    http: {
      baseUrlRef: "endpoint://default",
      auth: { type: "bearer", vaultRef: "vault://default" },
      rateLimit: { callsPerMin: 1, callsPerMonth: 1 },
    },
    operations: {},
    vault_refs: [],
  };
  const rpcEndpoint = resolveRpcEndpoint(opts.env);
  const rpc = await startDaemonRpcListener(store, opts.rpcAddr ?? ".capcli/public/capcli.sock", opts.rpcAddr);
  const webhook = await startWebhookServer(store, opts.webhookAddr, [emptyResource]);
  if (opts.mirrorUri !== undefined) await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, store.dbPath, opts.env);
  await runDispatchTick(store, ".capcli/public/bundles", 0);
  reclaimExpiredLeases(store, 0);
  runLifecycleSweep(store, 0, null);
  return buildDaemonLoopCore(store.dbPath, opts, rpc.endpoint || rpcEndpoint, webhook.addr);
}

export async function runDownDaemon(store: EngineStoreHandle, handle: DaemonHandle, mirrorUri?: string): Promise<CliEnvelope> {
  await handle.stop();
  const emptyHead = { epoch: 1, holder_id: "down", gen: 0, wal_bytes: 0, base_key: "base_0.db.zst", heartbeat_ts: 0 };
  if (mirrorUri !== undefined) await flushMirrorCheckpoint({ uri: mirrorUri }, store.dbPath, emptyHead);
  return buildStatusSnapshotCore(store.dbPath, {});
}

export async function dispatchVerb(ctx: SurfaceContext, argv: readonly string[]): Promise<CliEnvelope> {
  const parsed: ParsedCommand = parseVerbCommandCore(argv);
  renderSkillMdCore(null);
  const store = openEngineStore(ctx.storePath);
  const target = parsed.positional[0] ?? "";
  const routes: Readonly<Record<CapcliVerb, () => Promise<CliEnvelope>>> = {
    init: () => runInitVerb(ctx.workspaceDir, parsed.options),
    status: () => runStatusVerb(store, {}, parsed.options),
    inspect: () => runInspectOrQueryVerb(store, target, parsed.options.scopeKey ?? "*", {}),
    query: () => runInspectOrQueryVerb(store, target, parsed.options.scopeKey ?? "*", {}),
    emit: () => runEmitVerb(store, target, {}, parsed.options),
    verify: () => runVerifyVerb(store, collectWorktreeArchive(ctx.workspaceDir, parsed.options.sliceCell), parsed.options),
    apply: () => runApplyVerb(store, parsed.options),
    permit: () => runPermitVerb(store, "list", target, parsed.options),
    data: () => runDataVerb(store, "backup", target, parsed.options),
    up: async () => runDownDaemon(store, await runUpDaemon(store, { env: parsed.options.env ?? "dev", webhookAddr: "127.0.0.1:8080" })),
    down: async () => buildStatusSnapshotCore(store.dbPath, parsed.options),
    mcp: async () => buildStatusSnapshotCore(store.dbPath, parsed.options),
  };
  return routes[parsed.verb]();
}
