import {
  assertEnvMatch,
  authenticatePermit,
  claimMirrorOnBoot,
  flushMirrorCheckpoint,
  hydrateBundleArtifacts,
  narrowScopeKey,
  openEngineStore,
  parseRegistryJson,
  readActiveBundle,
  readInstanceConfig,
  readRuntimeMeta,
  reclaimExpiredLeases,
  refreshMirrorHeartbeat,
  runDispatchTick,
  runIoOutboxTick,
  runLifecycleSweep,
  shipWalChunks,
  startWebhookServer,
} from "@capcli/engine";
import { loadStagedBundle } from "@capcli/governance";
import {
  DEFAULT_SYSTEM_LIMITS,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type JcsObject,
  type MirrorLease,
  type ResourceSpec,
  type SchemaNode,
  type SourceArchive,
  createCapcliError,
  parseSignalTarget,
} from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { decodeBase64Core } from "./archive.core";
import { uploadWorkspaceBlob } from "./archive.wire";
import { classifyErrorInstanceCore } from "./dyffr.core";
import { buildTransportDeps, invokeCapcliTransportWithFiles } from "./dyffr.wire";
import { formatControlResultCore } from "./format.core";
import { materializeEmbeddedSdkAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
import { startRpcHttpServerAdapter } from "./rpc.adapter";
import { createDaemonRpcLineHandler, resolveDaemonBindSocket, startDaemonRpcListener } from "./rpc.wire";
import { renderSkillMdCore } from "./skill.core";
import { registerShutdownHookAdapter, startDispatchIntervalAdapter, stringWidthAdapter, writeStdoutFrameAdapter } from "./stdio.adapter";
import type { CaughtFailure, DaemonHandle, DaemonStartOptions, SurfaceContext, VerbCommandOptions, VerbResult } from "./surface.types";

function loadDaemonRuntime(
  store: EngineStoreHandle,
  stateDir: string,
): {
  readonly journalArchiveDir: string | null;
  readonly resources: Readonly<Record<string, ResourceSpec>>;
  readonly webhooks: readonly { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[];
} {
  const bundlesDir = `${stateDir}/public/bundles`;
  const config = readInstanceConfig(store);
  const journalArchiveDir = config.journal_archive_mode === "archive" ? `${stateDir}/private/archive` : null;
  const { meta, bundle } = readActiveBundle(store);
  if (meta.active_bundle_sha === null || bundle === null) return { journalArchiveDir, resources: {}, webhooks: [] };
  hydrateBundleArtifacts(store, meta.active_bundle_sha, `${bundlesDir}/${meta.active_bundle_sha}`);
  const registry = parseRegistryJson(bundle.registry_json);
  const webhooks: { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[] = [];
  for (const res of Object.values(registry.resources)) {
    if (res.webhook === undefined) continue;
    const parsed = parseSignalTarget(res.webhook.target);
    const msgSpec = parsed.kind === "cell" ? registry.cells[parsed.cellId]?.messages[parsed.msgName] : undefined;
    if (msgSpec !== undefined) webhooks.push({ resource: res, targetSchema: msgSpec.schema, requireClean: msgSpec.require_clean });
  }
  return { journalArchiveDir, resources: registry.resources, webhooks };
}

function readRootInstanceId(workspaceDir: string, store: EngineStoreHandle): string {
  const raw = readOptionalTextFileAdapter(`${workspaceDir}/.capcli-root`);
  const parsed = raw !== null ? parseJcs(raw) : null;
  if (isJcsObject(parsed) && typeof parsed["instance_id"] === "string") return parsed["instance_id"];
  return readRuntimeMeta(store).instance_id;
}

async function bootDaemonStore(
  store: EngineStoreHandle,
  opts: DaemonStartOptions,
): Promise<{ readonly activeStore: EngineStoreHandle; readonly mirrorLease: MirrorLease | undefined }> {
  assertEnvMatch(store, opts.env);
  let mirrorLease: MirrorLease | undefined;
  let activeStore = store;
  if (opts.mirrorUri !== undefined && !opts.recovery) {
    const expectedInstanceId = readRootInstanceId(opts.workspaceDir, store);
    store.close();
    mirrorLease = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, store.dbPath, expectedInstanceId);
    activeStore = openEngineStore(store.dbPath);
  }
  if (opts.stateDir !== `${opts.workspaceDir}/.capcli`) {
    materializeEmbeddedSdkAdapter(`${opts.workspaceDir}/.capcli/worktree`);
    const dts = readActiveBundle(activeStore).bundle?.contracts_dts ?? "";
    if (dts.length > 0) writeTextFileAdapter(`${opts.workspaceDir}/.capcli/worktree/contracts.d.ts`, dts);
  }
  return { activeStore, mirrorLease };
}

function startDaemonLoop(
  activeStore: EngineStoreHandle,
  opts: DaemonStartOptions,
  bundlesDir: string,
  journalArchiveDir: string | null,
  resources: Readonly<Record<string, ResourceSpec>>,
  mirrorState: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined },
  onFatal: () => void,
): () => void {
  let lastHeartbeat = 0;
  let lastSweep = 0;
  const activeMirror = () =>
    opts.mirrorUri !== undefined && mirrorState.lease !== undefined
      ? { config: { uri: opts.mirrorUri }, lease: mirrorState.lease }
      : undefined;
  return startDispatchIntervalAdapter(
    async (now) => {
      if (opts.recovery) return;
      await runDispatchTick(activeStore, bundlesDir, now);
      const ioTick = await runIoOutboxTick(activeStore, resources, activeMirror(), now);
      if (ioTick.mirror !== undefined) mirrorState.lease = ioTick.mirror;
      if (opts.mirrorUri !== undefined && mirrorState.lease !== undefined) {
        mirrorState.lease = await shipWalChunks({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorState.lease, now);
        if (mirrorState.lease.head.wal_bytes >= FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES)
          mirrorState.lease = await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorState.lease, now);
        if (now - lastHeartbeat >= FROZEN_LIMITS.MIRROR_HEARTBEAT_MS) {
          mirrorState.lease = await refreshMirrorHeartbeat({ uri: opts.mirrorUri }, mirrorState.lease, now);
          lastHeartbeat = now;
        }
      }
      if (now - lastSweep >= 60_000) {
        await runLifecycleSweep(activeStore, now, journalArchiveDir, activeMirror());
        lastSweep = now;
      }
    },
    FROZEN_LIMITS.DISPATCH_INTERVAL_MS,
    (err, message, isViewSig, viewSigCode) => {
      const failure = classifyErrorInstanceCore(err, message, isViewSig, viewSigCode);
      mirrorState.failure = failure;
      if (failure.kind === "capcli" && (failure.diagnostic.code === "E_MIRROR_FENCED" || failure.diagnostic.culprit === "engine"))
        onFatal();
    },
  );
}

export async function runUpDaemon(
  store: EngineStoreHandle,
  opts: DaemonStartOptions,
  onTransport?: (
    input: TransportInvocationInput,
    archive?: SourceArchive,
    activeStore?: EngineStoreHandle,
    peerUid?: number,
  ) => Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }>,
  onControl?: (
    verb: string,
    payload: JcsObject,
    permitToken: string | undefined,
    activeStore: EngineStoreHandle,
    peerUid?: number,
  ) => Promise<{ readonly state_modified: boolean; readonly data: JcsObject }>,
): Promise<DaemonHandle> {
  const bundlesDir = `${opts.stateDir}/public/bundles`;
  const booted = await bootDaemonStore(store, opts);
  const activeStore = booted.activeStore;
  const mirrorState: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined } = {
    lease: booted.mirrorLease,
    failure: undefined,
  };
  const transportCb =
    onTransport === undefined
      ? undefined
      : (input: TransportInvocationInput, archive?: SourceArchive, peerUid?: number) => onTransport(input, archive, activeStore, peerUid);
  const controlCb =
    onControl === undefined
      ? undefined
      : (verb: string, payload: JcsObject, token: string | undefined, peerUid?: number) =>
          onControl(verb, payload, token, activeStore, peerUid);
  const rpcEndpoint = resolveDaemonBindSocket(opts.stateDir, opts.rpcAddr);
  const rpc =
    opts.rpcAddr !== undefined
      ? await startRpcHttpServerAdapter(opts.rpcAddr, createDaemonRpcLineHandler(transportCb, controlCb))
      : await startDaemonRpcListener(rpcEndpoint, transportCb, controlCb);
  const { journalArchiveDir, resources, webhooks } = loadDaemonRuntime(activeStore, opts.stateDir);
  const webhook = await startWebhookServer(activeStore, opts.webhookAddr, webhooks, DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes);
  if (!opts.recovery) reclaimExpiredLeases(activeStore);
  const activeMirror = () =>
    opts.mirrorUri !== undefined && mirrorState.lease !== undefined
      ? { config: { uri: opts.mirrorUri }, lease: mirrorState.lease }
      : undefined;
  if (!opts.recovery) await runDispatchTick(activeStore, bundlesDir);
  const firstIo = opts.recovery
    ? { processed: 0, mirror: mirrorState.lease }
    : await runIoOutboxTick(activeStore, resources, activeMirror());
  if (firstIo.mirror !== undefined) mirrorState.lease = firstIo.mirror;
  const stopFnRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
  const stopTimer = startDaemonLoop(
    activeStore,
    opts,
    bundlesDir,
    journalArchiveDir,
    resources,
    mirrorState,
    () => void stopFnRef.current?.(),
  );
  let resolveStopped: (() => void) | undefined;
  const stoppedPromise = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });
  let stopped = false;
  const handle: DaemonHandle = {
    rpcEndpoint: rpc.endpoint,
    webhookAddr: webhook.addr,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      stopTimer();
      try {
        if (opts.mirrorUri !== undefined && mirrorState.lease !== undefined && mirrorState.failure?.kind !== "capcli")
          await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorState.lease);
      } finally {
        await rpc.stop();
        await webhook.stop();
        if (activeStore !== store) activeStore.close();
        resolveStopped?.();
      }
      if (mirrorState.failure !== undefined) {
        const msg = mirrorState.failure.kind === "capcli" ? mirrorState.failure.diagnostic.remedy : mirrorState.failure.message;
        throw createCapcliError(
          mirrorState.failure.kind === "capcli" ? mirrorState.failure.diagnostic.code : "E_IO_UPSTREAM",
          msg,
          "engine",
        );
      }
    },
    waitUntilStopped: () => stoppedPromise,
  };
  stopFnRef.current = handle.stop;
  return handle;
}
function handleDaemonBlobPut(store: EngineStoreHandle, workspaceDir: string, permitScope: string, payload: JcsObject): JcsObject {
  const b64 = typeof payload["b64"] === "string" ? payload["b64"] : "";
  const reqScope = typeof payload["scope_key"] === "string" ? payload["scope_key"] : undefined;
  const scopeKey = narrowScopeKey(permitScope, reqScope);
  return { sha256: uploadWorkspaceBlob(store, workspaceDir, scopeKey, decodeBase64Core(b64)) };
}

async function handleDaemonControlVerb(
  verb: string,
  payload: JcsObject,
  token: string | undefined,
  activeStore: EngineStoreHandle,
  ctx: SurfaceContext,
  stopFn: (() => Promise<void>) | undefined,
  peerUid?: number,
): Promise<{ readonly state_modified: boolean; readonly data: JcsObject }> {
  const auth = authenticatePermit(activeStore, { bearerToken: token?.replace(/^Bearer\s+/, ""), peerUid, hostUid: ctx.hostUid });
  if (verb === "blob_put")
    return { state_modified: true, data: handleDaemonBlobPut(activeStore, ctx.workspaceDir, auth.scope_key, payload) };
  if (verb === "worktree_sync") {
    const bundleSha = typeof payload["bundle_sha"] === "string" && payload["bundle_sha"].length > 0 ? payload["bundle_sha"] : undefined;
    const staged = bundleSha !== undefined ? loadStagedBundle(`${ctx.stateDir}/public/bundles`, bundleSha) : null;
    const activeBundle = staged === null ? readActiveBundle(activeStore).bundle : null;
    const dts = staged?.contracts_dts ?? activeBundle?.contracts_dts ?? "";
    const reg = staged?.registry ?? (activeBundle !== null ? parseRegistryJson(activeBundle.registry_json) : null);
    return { state_modified: false, data: { contracts_dts: dts, skill_md: renderSkillMdCore(reg) } };
  }
  if (verb === "down") {
    if (auth.principal !== "human") throw createCapcliError("E_SCOPE_DENIED", "daemon shutdown requires human principal");
    if (stopFn !== undefined) await stopFn();
    return { state_modified: false, data: { stopped: true } };
  }
  throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported control verb ${verb}`);
}

export async function runUpCommand(ctx: SurfaceContext, opts: VerbCommandOptions): Promise<VerbResult> {
  const store = openEngineStore(ctx.storePath);
  const env = assertEnvMatch(store, opts.env);
  const rpcEndpoint = resolveDaemonBindSocket(ctx.stateDir, opts.rpcAddr);
  const daemonCtx: SurfaceContext = { ...ctx, endpoint: rpcEndpoint };
  const stopRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
  try {
    const d = await runUpDaemon(
      store,
      {
        env,
        workspaceDir: ctx.workspaceDir,
        stateDir: ctx.stateDir,
        mirrorUri: opts.mirror,
        webhookAddr: opts.webhookAddr ?? FROZEN_LIMITS.DEFAULT_WEBHOOK_ADDR,
        rpcAddr: opts.rpcAddr,
        recovery: opts.recovery,
      },
      (input, archive, activeStore, peerUid) =>
        invokeCapcliTransportWithFiles(
          buildTransportDeps(activeStore ?? store, { ...daemonCtx, peerUid }, {}, false, true),
          input,
          archive,
        ),
      (verb, payload, token, activeStore, peerUid) =>
        handleDaemonControlVerb(verb, payload, token, activeStore, ctx, stopRef.current, peerUid),
    );
    stopRef.current = d.stop;
    const detach = registerShutdownHookAdapter(() => d.stop());
    const ready: VerbResult = {
      verb: "up",
      stateModified: false,
      data: { rpc: d.rpcEndpoint, webhook: d.webhookAddr },
      nextCommand: "capcli status",
    };
    writeStdoutFrameAdapter(formatControlResultCore(ready, ctx.isTty, stringWidthAdapter));
    try {
      await d.waitUntilStopped();
    } finally {
      detach();
    }
    return { verb: "up", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
  } finally {
    if (opts.mirror === undefined || opts.recovery) store.close();
  }
}

export async function runDownDaemon(handle: DaemonHandle): Promise<VerbResult> {
  await handle.stop();
  return { verb: "down", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
}
