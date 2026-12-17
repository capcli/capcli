import {
  assertEnvMatch,
  claimMirrorOnBoot,
  flushMirrorCheckpoint,
  hydrateBundleArtifacts,
  openEngineStore,
  putBlob,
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
import { loadStagedBundle, parseRegistryJson } from "@capcli/governance";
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
} from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { decodeBase64Core } from "./archive.core";
import { classifyErrorInstanceCore } from "./dyffr.core";
import { buildTransportDeps, invokeCapcliTransport } from "./dyffr.wire";
import { formatControlResultCore } from "./format.core";
import { materializeEmbeddedSdkAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
import { startRpcHttpServerAdapter } from "./rpc.adapter";
import { resolveDaemonBindSocket, startDaemonRpcListener } from "./rpc.wire";
import { parseSystemBlobPolicyCore } from "./scaffold.core";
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
    const dot = res.webhook.target.indexOf(".");
    const cellRaw = dot === -1 ? res.webhook.target : res.webhook.target.slice(0, dot);
    const colon = cellRaw.indexOf(":");
    const cellId = colon === -1 ? cellRaw : cellRaw.slice(0, colon);
    const msgName = dot === -1 ? "" : res.webhook.target.slice(dot + 1);
    const msgSpec = cellId !== undefined && msgName !== undefined ? registry.cells[cellId]?.messages[msgName] : undefined;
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

export async function runUpDaemon(
  store: EngineStoreHandle,
  opts: DaemonStartOptions,
  onTransport?: (
    input: TransportInvocationInput,
    archive?: SourceArchive,
    activeStore?: EngineStoreHandle,
    peerUid?: number,
  ) => Promise<TransportInvocationResult>,
  onControl?: (
    verb: string,
    payload: JcsObject,
    permitToken: string | undefined,
    activeStore: EngineStoreHandle,
  ) => Promise<{ readonly state_modified: boolean; readonly data: JcsObject }>,
): Promise<DaemonHandle> {
  assertEnvMatch(store, opts.env);
  const bundlesDir = `${opts.stateDir}/public/bundles`;
  const dbPath = store.dbPath;
  let mirrorLease: MirrorLease | undefined;
  let activeStore = store;
  if (opts.mirrorUri !== undefined && !opts.recovery) {
    const expectedInstanceId = readRootInstanceId(opts.workspaceDir, store);
    store.close();
    mirrorLease = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, dbPath, expectedInstanceId);
    activeStore = openEngineStore(dbPath);
  }
  if (opts.stateDir !== `${opts.workspaceDir}/.capcli`) {
    materializeEmbeddedSdkAdapter(`${opts.workspaceDir}/.capcli/worktree`);
    const dts = readActiveBundle(activeStore).bundle?.contracts_dts ?? "";
    if (dts.length > 0) writeTextFileAdapter(`${opts.workspaceDir}/.capcli/worktree/contracts.d.ts`, dts);
  }
  const rpcEndpoint = resolveDaemonBindSocket(opts.stateDir, opts.rpcAddr);
  const rpc =
    opts.rpcAddr !== undefined
      ? await startRpcHttpServerAdapter(opts.rpcAddr, async () => "")
      : await startDaemonRpcListener(
          rpcEndpoint,
          onTransport === undefined ? undefined : (input, archive, peerUid) => onTransport(input, archive, activeStore, peerUid),
          onControl === undefined ? undefined : (verb, payload, token) => onControl(verb, payload, token, activeStore),
        );
  const { journalArchiveDir, resources, webhooks } = loadDaemonRuntime(activeStore, opts.stateDir);
  const webhook = await startWebhookServer(activeStore, opts.webhookAddr, webhooks, DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes);
  if (!opts.recovery) reclaimExpiredLeases(activeStore);
  const activeMirror = (): { readonly config: { readonly uri: string }; readonly lease: MirrorLease } | undefined =>
    opts.mirrorUri !== undefined && mirrorLease !== undefined ? { config: { uri: opts.mirrorUri }, lease: mirrorLease } : undefined;
  if (!opts.recovery) await runDispatchTick(activeStore, bundlesDir);
  const firstIo = opts.recovery ? { processed: 0, mirror: mirrorLease } : await runIoOutboxTick(activeStore, resources, activeMirror());
  if (firstIo.mirror !== undefined) mirrorLease = firstIo.mirror;
  let lastHeartbeat = 0;
  let lastSweep = 0;
  let lastFailure: CaughtFailure | undefined;
  const stopFnRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
  const stopTimer = startDispatchIntervalAdapter(
    async (now) => {
      if (opts.recovery) return;
      await runDispatchTick(activeStore, bundlesDir, now);
      const ioTick = await runIoOutboxTick(activeStore, resources, activeMirror(), now);
      if (ioTick.mirror !== undefined) mirrorLease = ioTick.mirror;
      if (opts.mirrorUri !== undefined && mirrorLease !== undefined) {
        mirrorLease = await shipWalChunks({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorLease, now);
        if (mirrorLease.head.wal_bytes >= FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES) {
          mirrorLease = await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorLease, now);
        }
        if (now - lastHeartbeat >= FROZEN_LIMITS.MIRROR_HEARTBEAT_MS) {
          mirrorLease = await refreshMirrorHeartbeat({ uri: opts.mirrorUri }, mirrorLease, now);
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
      lastFailure = failure;
      if (failure.kind === "capcli" && (failure.diagnostic.code === "E_MIRROR_FENCED" || failure.diagnostic.culprit === "engine")) {
        void stopFnRef.current?.();
      }
    },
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
        if (opts.mirrorUri !== undefined && mirrorLease !== undefined && lastFailure?.kind !== "capcli") {
          await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorLease);
        }
      } finally {
        await rpc.stop();
        await webhook.stop();
        if (activeStore !== store) activeStore.close();
        resolveStopped?.();
      }
      if (lastFailure !== undefined) {
        const msg = lastFailure.kind === "capcli" ? lastFailure.diagnostic.remedy : lastFailure.message;
        throw createCapcliError(lastFailure.kind === "capcli" ? lastFailure.diagnostic.code : "E_IO_UPSTREAM", msg, "engine");
      }
    },
    waitUntilStopped: () => stoppedPromise,
  };
  stopFnRef.current = handle.stop;
  return handle;
}
function handleDaemonBlobPut(store: EngineStoreHandle, workspaceDir: string, payload: JcsObject): JcsObject {
  const b64 = typeof payload["b64"] === "string" ? payload["b64"] : "";
  const scopeKey = typeof payload["scope_key"] === "string" ? payload["scope_key"] : "*";
  const bytes = decodeBase64Core(b64);
  const policy = parseSystemBlobPolicyCore(readOptionalTextFileAdapter(`${workspaceDir}/system.manifest`));
  const sha256 = putBlob(
    store,
    scopeKey,
    bytes,
    "application/octet-stream",
    policy.allowedMime,
    policy.maxUploadBytes,
    policy.strictBlobIsolation,
  );
  return { sha256 };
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
      (input, archive, activeStore) =>
        invokeCapcliTransport(buildTransportDeps(activeStore ?? store, daemonCtx, {}, false, true), input, archive),
      async (verb, payload, _token, activeStore) => {
        if (verb === "blob_put") return { state_modified: true, data: handleDaemonBlobPut(activeStore, ctx.workspaceDir, payload) };
        if (verb === "worktree_sync") {
          const bundleSha =
            typeof payload["bundle_sha"] === "string" && payload["bundle_sha"].length > 0 ? payload["bundle_sha"] : undefined;
          const dts =
            bundleSha !== undefined
              ? loadStagedBundle(`${ctx.stateDir}/public/bundles`, bundleSha).contracts_dts
              : (readActiveBundle(activeStore).bundle?.contracts_dts ?? "");
          return { state_modified: false, data: { contracts_dts: dts } };
        }
        if (verb === "down" && stopRef.current !== undefined) await stopRef.current();
        if (verb === "down") return { state_modified: false, data: { stopped: true } };
        throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported control verb ${verb}`);
      },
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
    if (opts.mirror === undefined) store.close();
  }
}

export async function runDownDaemon(handle: DaemonHandle): Promise<VerbResult> {
  await handle.stop();
  return { verb: "down", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
}
