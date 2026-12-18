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
  type WebhookServerHandle,
  createCapcliError,
  parseSignalTarget,
  stripBearerPrefix,
} from "@capcli/protocol";
import { isJcsObject, parseJcs } from "@capcli/sdk";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { uploadWorkspaceBlob } from "./archive.wire";
import { classifyErrorInstanceCore } from "./dyffr.core";
import { decodeBase64Adapter, materializeEmbeddedSdkAdapter, readOptionalTextFileAdapter, writeTextFileAdapter } from "./fs.adapter";
import { createDaemonRpcLineHandler, resolveDaemonBindSocket, startDaemonRpcHttpListener, startDaemonRpcListener } from "./rpc-server.wire";
import { nowMsCliAdapter, scheduleAfterReplyAdapter, startDispatchIntervalAdapter } from "./runtime.adapter";
import { renderSkillMdCore } from "./skill.core";
import { resolveWorkspaceMirror } from "./surface-policy.wire";
import type { CaughtFailure, DaemonHandle, DaemonStartOptions, SurfaceContext, VerbResult } from "./surface.types";

type WebhookEntry = { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean };

function loadDaemonRuntime(
  store: EngineStoreHandle,
  stateDir: string,
): {
  readonly activeBundleSha: string | null;
  readonly journalArchiveDir: string | null;
  readonly resources: Readonly<Record<string, ResourceSpec>>;
  readonly webhooks: readonly WebhookEntry[];
} {
  const bundlesDir = `${stateDir}/public/bundles`;
  const config = readInstanceConfig(store);
  const journalArchiveDir = config.journal_archive_mode === "archive" ? `${stateDir}/private/archive` : null;
  const { meta, bundle } = readActiveBundle(store);
  if (meta.active_bundle_sha === null || bundle === null) return { activeBundleSha: null, journalArchiveDir, resources: {}, webhooks: [] };
  hydrateBundleArtifacts(store, meta.active_bundle_sha, `${bundlesDir}/${meta.active_bundle_sha}`);
  const registry = parseRegistryJson(bundle.registry_json);
  const webhooks: WebhookEntry[] = [];
  for (const res of Object.values(registry.resources)) {
    if (res.webhook === undefined) continue;
    const parsed = parseSignalTarget(res.webhook.target);
    const msgSpec = parsed.kind === "cell" ? registry.cells[parsed.cellId]?.messages[parsed.msgName] : undefined;
    if (msgSpec !== undefined) webhooks.push({ resource: res, targetSchema: msgSpec.schema, requireClean: msgSpec.require_clean });
  }
  return { activeBundleSha: meta.active_bundle_sha, journalArchiveDir, resources: registry.resources, webhooks };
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

async function syncMirrorOnCommit(
  store: EngineStoreHandle,
  mirrorUri: string | undefined,
  mirrorState: { lease: MirrorLease | undefined },
): Promise<void> {
  if (mirrorUri !== undefined && mirrorState.lease !== undefined && readInstanceConfig(store).mirror_sync) {
    mirrorState.lease = await shipWalChunks({ uri: mirrorUri }, store.dbPath, mirrorState.lease);
  }
}

function startDaemonLoop(
  activeStore: EngineStoreHandle,
  opts: DaemonStartOptions,
  bundlesDir: string,
  journalArchiveDir: string | null,
  initialBundleSha: string | null,
  initialResources: Readonly<Record<string, ResourceSpec>>,
  mirrorState: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined },
  onReloadWebhooks: (entries: readonly WebhookEntry[]) => Promise<void>,
  onFatal: () => void,
): { readonly stop: () => void; readonly waitActive: () => Promise<void> } {
  let lastHeartbeat = nowMsCliAdapter();
  let lastSweep = 0;
  const rt = { bundleSha: initialBundleSha, resources: initialResources, activeTick: Promise.resolve() };
  const activeMirror = () =>
    opts.mirrorUri !== undefined && mirrorState.lease !== undefined
      ? { config: { uri: opts.mirrorUri }, lease: mirrorState.lease }
      : undefined;
  const stopTimer = startDispatchIntervalAdapter(
    async (now) => {
      if (opts.recovery) return;
      const tick = (async () => {
        const currSha = readRuntimeMeta(activeStore).active_bundle_sha;
        if (currSha !== rt.bundleSha) {
          const reloaded = loadDaemonRuntime(activeStore, opts.stateDir);
          rt.bundleSha = reloaded.activeBundleSha;
          rt.resources = reloaded.resources;
          await onReloadWebhooks(reloaded.webhooks);
        }
        const bundleDir = rt.bundleSha !== null ? `${bundlesDir}/${rt.bundleSha}` : bundlesDir;
        const disp = await runDispatchTick(activeStore, bundleDir, now, undefined, activeMirror());
        if (disp.mirror !== undefined) mirrorState.lease = disp.mirror;
        const ioTick = await runIoOutboxTick(activeStore, rt.resources, activeMirror(), now);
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
      })();
      rt.activeTick = tick;
      await tick;
    },
    FROZEN_LIMITS.DISPATCH_INTERVAL_MS,
    (err, message, isViewSig, viewSigCode) => {
      const failure = classifyErrorInstanceCore(err, message, isViewSig, viewSigCode);
      mirrorState.failure = failure;
      if (failure.kind === "capcli" && (failure.diagnostic.code === "E_MIRROR_FENCED" || failure.diagnostic.culprit === "engine"))
        onFatal();
    },
  );
  return { stop: stopTimer, waitActive: () => rt.activeTick };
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
  const mirrorUri = resolveWorkspaceMirror(opts.workspaceDir, opts.mirrorUri);
  const effectiveOpts: DaemonStartOptions = { ...opts, mirrorUri };
  const booted = await bootDaemonStore(store, effectiveOpts);
  const activeStore = booted.activeStore;
  const mirrorState: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined } = {
    lease: booted.mirrorLease,
    failure: undefined,
  };
  const transportCb =
    onTransport === undefined
      ? undefined
      : async (input: TransportInvocationInput, archive?: SourceArchive, peerUid?: number) => {
          const out = await onTransport(input, archive, activeStore, peerUid);
          if (out.result.outcome === "OK") await syncMirrorOnCommit(activeStore, mirrorUri, mirrorState);
          return out;
        };
  const controlCb =
    onControl === undefined
      ? undefined
      : async (verb: string, payload: JcsObject, token: string | undefined, peerUid?: number) => {
          const out = await onControl(verb, payload, token, activeStore, peerUid);
          if (out.state_modified) await syncMirrorOnCommit(activeStore, mirrorUri, mirrorState);
          return out;
        };
  let rpc: Awaited<ReturnType<typeof startDaemonRpcListener>> | undefined;
  let initialWebhook: WebhookServerHandle;
  const webhookRef: { current: WebhookServerHandle | undefined } = { current: undefined };
  let loop: ReturnType<typeof startDaemonLoop> | undefined;
  const rpcEndpoint = resolveDaemonBindSocket(opts.stateDir, opts.rpcAddr);
  const activeMirror = () =>
    mirrorUri !== undefined && mirrorState.lease !== undefined ? { config: { uri: mirrorUri }, lease: mirrorState.lease } : undefined;
  const stopFnRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
  try {
    rpc =
      opts.rpcAddr !== undefined
        ? await startDaemonRpcHttpListener(opts.rpcAddr, createDaemonRpcLineHandler(transportCb, controlCb))
        : await startDaemonRpcListener(rpcEndpoint, transportCb, controlCb);
    const { activeBundleSha, journalArchiveDir, resources, webhooks } = loadDaemonRuntime(activeStore, opts.stateDir);
    const startHooks = (entries: readonly WebhookEntry[]) =>
      startWebhookServer(activeStore, opts.webhookAddr, entries, DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes);
    initialWebhook = await startHooks(webhooks);
    webhookRef.current = initialWebhook;
    const reloadWebhooks = async (entries: readonly WebhookEntry[]): Promise<void> => {
      await webhookRef.current?.stop();
      webhookRef.current = await startHooks(entries);
    };
    if (!opts.recovery) reclaimExpiredLeases(activeStore);
    const initialBundleDir = activeBundleSha !== null ? `${bundlesDir}/${activeBundleSha}` : bundlesDir;
    if (!opts.recovery) await runDispatchTick(activeStore, initialBundleDir, undefined, undefined, activeMirror());
    const firstIo = opts.recovery
      ? { processed: 0, mirror: mirrorState.lease }
      : await runIoOutboxTick(activeStore, resources, activeMirror());
    if (firstIo.mirror !== undefined) mirrorState.lease = firstIo.mirror;
    loop = startDaemonLoop(
      activeStore,
      effectiveOpts,
      bundlesDir,
      journalArchiveDir,
      activeBundleSha,
      resources,
      mirrorState,
      reloadWebhooks,
      () => void stopFnRef.current?.(),
    );
  } catch (err) {
    loop?.stop();
    await webhookRef.current?.stop();
    await rpc?.stop();
    if (activeStore !== store) activeStore.close();
    throw err;
  }
  let resolveStopped: (() => void) | undefined;
  const stoppedPromise = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });
  let stopped = false;
  const mirrorFault = () =>
    mirrorState.failure?.kind === "capcli" &&
    (mirrorState.failure.diagnostic.code === "E_MIRROR_FENCED" || mirrorState.failure.diagnostic.code === "E_MIRROR_IO");
  const handle: DaemonHandle = {
    rpcEndpoint: rpc.endpoint,
    webhookAddr: initialWebhook.addr,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      loop.stop();
      let tickErr: unknown;
      try {
        try {
          await loop.waitActive();
        } catch (err) {
          tickErr = err;
        }
        if (mirrorUri !== undefined && mirrorState.lease !== undefined && !mirrorFault())
          await flushMirrorCheckpoint({ uri: mirrorUri }, activeStore.dbPath, mirrorState.lease);
      } finally {
        await rpc.stop();
        await webhookRef.current?.stop();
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
      if (tickErr !== undefined) throw tickErr;
    },
    waitUntilStopped: () => stoppedPromise,
  };
  stopFnRef.current = handle.stop;
  return handle;
}

function handleDaemonBlobPut(store: EngineStoreHandle, workspaceDir: string, permitScope: string, payload: JcsObject): JcsObject {
  const b64 = typeof payload["b64"] === "string" ? payload["b64"] : "";
  const reqScope = typeof payload["scope_key"] === "string" ? payload["scope_key"] : undefined;
  const mime = typeof payload["mime"] === "string" && payload["mime"].length > 0 ? payload["mime"] : undefined;
  const scopeKey = narrowScopeKey(permitScope, reqScope);
  return { sha256: uploadWorkspaceBlob(store, workspaceDir, scopeKey, decodeBase64Adapter(b64), mime) };
}

export async function handleDaemonControlVerb(
  verb: string,
  payload: JcsObject,
  token: string | undefined,
  activeStore: EngineStoreHandle,
  ctx: SurfaceContext,
  stopFn: (() => Promise<void>) | undefined,
  peerUid?: number,
): Promise<{ readonly state_modified: boolean; readonly data: JcsObject }> {
  const auth = authenticatePermit(activeStore, { bearerToken: stripBearerPrefix(token), peerUid, hostUid: ctx.hostUid });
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
    if (stopFn !== undefined) scheduleAfterReplyAdapter(stopFn);
    return { state_modified: false, data: { stopped: true } };
  }
  throw createCapcliError("E_CONTRACT_VIOLATION", `unsupported control verb ${verb}`);
}

export async function runDownDaemon(handle: DaemonHandle): Promise<VerbResult> {
  await handle.stop();
  return { verb: "down", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
}
