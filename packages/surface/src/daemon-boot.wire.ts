import {
  assertEnvMatch,
  claimMirrorOnBoot,
  flushMirrorCheckpoint,
  hydrateBundleArtifacts,
  openEngineStore,
  readActiveBundle,
  readInstanceConfig,
  readRuntimeMetaAdapter,
  reclaimExpiredLeases,
  runDispatchTick,
  runIoOutboxTick,
  shipWalChunks,
  startWebhookServer,
} from "@capcli/engine";
import {
  type EngineStoreHandle,
  type JcsObject,
  type MirrorLease,
  type ResourceSpec,
  type SchemaNode,
  type SourceArchive,
  type WebhookServerHandle,
  createCapcliError,
  parseRootConfigCore,
  parseSignalTarget,
  resolveCommandSpec,
} from "@capcli/protocol";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { materializeEmbeddedSdkAdapter, readOptionalTextFileAdapter, resolveCanonicalPathAdapter, writeTextFileAdapter } from "./fs.adapter";
import { parseRegistryWireJsonCore } from "./registry-wire.core";
import { createDaemonRpcLineHandler, resolveDaemonBindSocket, startDaemonRpcHttpListener, startDaemonRpcListener } from "./rpc-server.wire";
import { nowMsCliAdapter, writeStderrJsonLogAdapter } from "./runtime.adapter";
import { resolveWorkspaceMirrorCore } from "./surface-policy.core";
import { isFatalMirrorFailure, startDaemonLoop } from "./daemon-loop.wire";
import type { CaughtFailure, DaemonHandle, DaemonStartOptions } from "./surface.types";

export type WebhookEntry = { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean };
export type MirrorLock = <T>(fn: () => Promise<T>) => Promise<T>;

export const createMirrorLock = (): MirrorLock => {
  let chain: Promise<void> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
};

export function loadDaemonRuntime(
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
  const registry = parseRegistryWireJsonCore(bundle.registry_json);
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
  const root = parseRootConfigCore(readOptionalTextFileAdapter(`${workspaceDir}/.capcli-root`));
  if (root !== null) return root.instance_id;
  return readRuntimeMetaAdapter(store).instance_id;
}

async function bootDaemonStore(
  store: EngineStoreHandle,
  opts: DaemonStartOptions,
): Promise<{ readonly activeStore: EngineStoreHandle; readonly mirrorLease: MirrorLease | undefined }> {
  assertEnvMatch(store, opts.env);
  let mirrorLease: MirrorLease | undefined;
  let activeStore = store;
  if (opts.mirrorUri !== undefined && opts.recovery !== true) {
    const expectedInstanceId = readRootInstanceId(opts.workspaceDir, store);
    store.close();
    mirrorLease = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, store.dbPath, expectedInstanceId);
    activeStore = openEngineStore(store.dbPath);
  }
  if (resolveCanonicalPathAdapter(opts.stateDir) !== resolveCanonicalPathAdapter(`${opts.workspaceDir}/.capcli`)) {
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
  withMirrorLock: MirrorLock,
): Promise<void> {
  if (mirrorUri !== undefined && mirrorState.lease !== undefined && readInstanceConfig(store).mirror_sync) {
    await withMirrorLock(async () => {
      if (mirrorState.lease !== undefined) mirrorState.lease = await shipWalChunks({ uri: mirrorUri }, store.dbPath, mirrorState.lease);
    });
  }
}

export async function runUpDaemon(
  store: EngineStoreHandle,
  opts: DaemonStartOptions,
  onTransport?: (
    input: TransportInvocationInput,
    archive?: SourceArchive,
    activeStore?: EngineStoreHandle,
  ) => Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }>,
  onControl?: (verb: string, payload: JcsObject, permitToken: string | undefined, activeStore: EngineStoreHandle) => Promise<{
    readonly state_modified: boolean;
    readonly data: JcsObject;
  }>,
): Promise<DaemonHandle> {
  const bundlesDir = `${opts.stateDir}/public/bundles`;
  const mirrorUri = resolveWorkspaceMirrorCore(opts.workspaceDir, opts.mirrorUri);
  const effectiveOpts: DaemonStartOptions = { ...opts, mirrorUri };
  const booted = await bootDaemonStore(store, effectiveOpts);
  const activeStore = booted.activeStore;
  const mirrorState: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined } = {
    lease: booted.mirrorLease,
    failure: undefined,
  };
  const withMirrorLock = createMirrorLock();
  const transportCb =
    onTransport === undefined
      ? undefined
      : async (input: TransportInvocationInput, archive?: SourceArchive) => {
          const out = await onTransport(input, archive, activeStore);
          if (out.result.outcome === "OK" && resolveCommandSpec(input.command)?.kind === "mutate") {
            await syncMirrorOnCommit(activeStore, mirrorUri, mirrorState, withMirrorLock);
          }
          return out;
        };
  const controlCb =
    onControl === undefined
      ? undefined
      : async (verb: string, payload: JcsObject, token: string | undefined) => {
          const out = await onControl(verb, payload, token, activeStore);
          if (out.state_modified) await syncMirrorOnCommit(activeStore, mirrorUri, mirrorState, withMirrorLock);
          return out;
        };
  let rpc: Awaited<ReturnType<typeof startDaemonRpcListener>> | undefined;
  let initialWebhook: WebhookServerHandle;
  const webhookRef: { current: WebhookServerHandle | undefined; entries: readonly WebhookEntry[] } = { current: undefined, entries: [] };
  let loop: ReturnType<typeof startDaemonLoop> | undefined;
  const rpcEndpoint = resolveDaemonBindSocket(opts.stateDir, opts.rpcAddr);
  const activeMirror = () =>
    mirrorUri !== undefined && mirrorState.lease !== undefined ? { config: { uri: mirrorUri }, lease: mirrorState.lease } : undefined;
  const stopFnRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
  const startHooks = (entries: readonly WebhookEntry[]): Promise<WebhookServerHandle> =>
    startWebhookServer(activeStore, opts.webhookAddr, entries);
  try {
    rpc =
      opts.rpcAddr !== undefined && /^https?:\/\//.test(opts.rpcAddr)
        ? await startDaemonRpcHttpListener(opts.rpcAddr, createDaemonRpcLineHandler(transportCb, controlCb))
        : await startDaemonRpcListener(rpcEndpoint, transportCb, controlCb);
    const { activeBundleSha, journalArchiveDir, resources, webhooks } = loadDaemonRuntime(activeStore, opts.stateDir);
    initialWebhook = await startHooks(webhooks);
    webhookRef.current = initialWebhook;
    webhookRef.entries = webhooks;
    // Hot-reload binds the new webhook server BEFORE closing the old one; the old server stays
    // alive untouched when the new bind fails.
    const reloadWebhooks = async (entries: readonly WebhookEntry[]): Promise<void> => {
      const prev = webhookRef.current;
      const next = await startHooks(entries);
      webhookRef.entries = entries;
      webhookRef.current = next;
      await prev?.stop();
    };
    if (opts.recovery !== true) reclaimExpiredLeases(activeStore);
    const initialBundleDir = activeBundleSha !== null ? `${bundlesDir}/${activeBundleSha}` : bundlesDir;
    if (opts.recovery !== true) {
      const firstDisp = await runDispatchTick(activeStore, initialBundleDir, nowMsCliAdapter(), undefined, activeMirror());
      if (firstDisp.mirror !== undefined) mirrorState.lease = firstDisp.mirror;
      const firstIo = await runIoOutboxTick(activeStore, resources, activeMirror(), nowMsCliAdapter());
      if (firstIo.mirror !== undefined) mirrorState.lease = firstIo.mirror;
    }
    loop = startDaemonLoop(
      activeStore,
      effectiveOpts,
      bundlesDir,
      journalArchiveDir,
      activeBundleSha,
      resources,
      mirrorState,
      withMirrorLock,
      reloadWebhooks,
      () =>
        void stopFnRef.current?.().catch((err) => {
          writeStderrJsonLogAdapter("daemon_stop_error", { error: err instanceof Error ? err.message : String(err) });
        }),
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
  // Unified fatal predicate shared with the tick error path (daemon-loop.wire.ts).
  const mirrorFault = (): boolean => isFatalMirrorFailure(mirrorState.failure);
  const handle: DaemonHandle = {
    rpcEndpoint: rpc.endpoint,
    webhookAddr: initialWebhook.addr,
    stop: async () => {
      if (stopped) return stoppedPromise;
      stopped = true;
      loop.stop();
      let tickErr: Error | undefined;
      try {
        await rpc.stop();
        try {
          await loop.waitActive();
        } catch (err) {
          if (err instanceof Error) tickErr = err;
        }
        await withMirrorLock(async () => {
          if (mirrorUri !== undefined && mirrorState.lease !== undefined && !mirrorFault())
            mirrorState.lease = await flushMirrorCheckpoint({ uri: mirrorUri }, activeStore.dbPath, mirrorState.lease);
        });
      } finally {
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
