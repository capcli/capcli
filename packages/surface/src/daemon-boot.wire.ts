import {
  assertRuntimeEnvConfig,
  assertWorkspaceSystemManifest,
  readActiveBundle,
  reclaimDeadEpochLeases,
  reclaimExpiredLeases,
  runDispatchTick,
  runIoOutboxTick,
  startWebhookServer,
  touchHeartbeat,
} from "@capcli/engine";
import { verifyHydratedBundleDir } from "@capcli/governance";
import {
  type EngineStoreHandle,
  type JcsObject,
  type MirrorLease,
  type SourceArchive,
  type WebhookServerHandle,
  createCapcliError,
  isLoopbackHost,
  parseBindAddrCore,
  resolveCommandSpec,
} from "@capcli/protocol";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { assertMirrorUriCore, normalizeBindAddrCore, normalizeRpcAddrCore } from "./args.core.js";
import { removeDaemonDiscoveryAdapter, writeDaemonDiscoveryAdapter } from "./daemon-discovery.adapter.js";
import { startDaemonLoop } from "./daemon-loop.wire.js";
import {
  bootDaemonStore,
  createDaemonHandle,
  createMirrorLock,
  loadDaemonRuntime,
  prepareDaemonBoot,
  syncMirrorOnCommit,
} from "./daemon-runtime.wire.js";
import {
  assertDaemonHttpBindPolicy,
  createDaemonRpcLineHandler,
  resolveDaemonBindSocket,
  startDaemonRpcHttpListener,
  startDaemonRpcListener,
} from "./rpc-server.wire.js";
import { nowMsCliAdapter, readEnvVarAdapter, sleepMsAdapter, writeStderrJsonLogAdapter } from "./runtime.adapter.js";
import { resolveWorkspaceMirror } from "./runtime.wire.js";
import type { CaughtFailure, DaemonHandle, DaemonStartOptions, MirrorLock, WebhookEntry } from "./surface.types.js";

export { createMirrorLock, loadDaemonRuntime };
export type { MirrorLock, WebhookEntry };

type TransportHandler = (
  input: TransportInvocationInput,
  archive?: SourceArchive,
  activeStore?: EngineStoreHandle,
) => Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }>;
type ControlHandler = (
  verb: string,
  payload: JcsObject,
  permitToken: string | undefined,
  activeStore: EngineStoreHandle,
) => Promise<{ readonly state_modified: boolean; readonly data: JcsObject }>;
type MirrorState = { lease: MirrorLease | undefined; failure: CaughtFailure | undefined };

function buildTransportCallback(
  onTransport: TransportHandler | undefined,
  activeStore: EngineStoreHandle,
  mirrorUri: string | undefined,
  mirrorState: MirrorState,
  withMirrorLock: MirrorLock,
): ((input: TransportInvocationInput, archive?: SourceArchive) => ReturnType<TransportHandler>) | undefined {
  if (onTransport === undefined) return undefined;
  return async (input: TransportInvocationInput, archive?: SourceArchive) => {
    const out = await onTransport(input, archive, activeStore);
    if (out.result.outcome === "OK" && resolveCommandSpec(input.command)?.kind === "mutate") {
      const forceFlush = input.command === "permit" && input.args["sub"] === "revoke";
      await syncMirrorOnCommit(activeStore, mirrorUri, mirrorState, withMirrorLock, forceFlush);
    }
    return out;
  };
}

function buildControlCallback(
  onControl: ControlHandler | undefined,
  activeStore: EngineStoreHandle,
  mirrorUri: string | undefined,
  mirrorState: MirrorState,
  withMirrorLock: MirrorLock,
): ((verb: string, payload: JcsObject, token: string | undefined) => ReturnType<ControlHandler>) | undefined {
  if (onControl === undefined) return undefined;
  return async (verb: string, payload: JcsObject, token: string | undefined) => {
    const out = await onControl(verb, payload, token, activeStore);
    if (out.state_modified) await syncMirrorOnCommit(activeStore, mirrorUri, mirrorState, withMirrorLock);
    return out;
  };
}

async function runFirstDaemonTicks(
  activeStore: EngineStoreHandle,
  bundlesDir: string,
  activeBundleSha: string | null,
  resources: Readonly<Record<string, ReturnType<typeof loadDaemonRuntime>["resources"][string]>>,
  activeMirror: () => { readonly config: { readonly uri: string }; readonly lease: MirrorLease } | undefined,
  mirrorState: MirrorState,
  prevHeartbeatTs: number,
): Promise<void> {
  reclaimDeadEpochLeases(activeStore, prevHeartbeatTs);
  reclaimExpiredLeases(activeStore);
  const firstDisp = await runDispatchTick(
    activeStore,
    activeBundleSha !== null ? `${bundlesDir}/${activeBundleSha}` : bundlesDir,
    nowMsCliAdapter(),
    undefined,
    activeMirror(),
  );
  if (firstDisp.mirror !== undefined) mirrorState.lease = firstDisp.mirror;
  const firstIo = await runIoOutboxTick(activeStore, resources, activeMirror(), nowMsCliAdapter());
  if (firstIo.mirror !== undefined) mirrorState.lease = firstIo.mirror;
}

function validateDaemonBootAddrs(opts: DaemonStartOptions): string | undefined {
  assertRuntimeEnvConfig();
  assertWorkspaceSystemManifest(opts.workspaceDir);
  const webhook = normalizeBindAddrCore("--webhook-addr", opts.webhookAddr);
  const webhookHost = parseBindAddrCore(webhook, { allowZeroPort: true }).hostname;
  if (!isLoopbackHost(webhookHost) && opts.tls === undefined && opts.allowPlaintextNonLoopback !== true) {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `refusing plaintext non-loopback webhook bind ${webhookHost}; configure TLS or explicit allow-plaintext; CAPCLI_METRICS_TOKEN authenticates /metrics only and does not authorize a non-loopback webhook bind`,
      "caller",
    );
  }
  const rpcAddr = opts.rpcAddr;
  if (rpcAddr?.startsWith("https://")) {
    assertDaemonHttpBindPolicy(rpcAddr, { tls: opts.tls, allowPlaintextNonLoopback: opts.allowPlaintextNonLoopback });
  } else if (rpcAddr !== undefined) {
    const normalized = normalizeRpcAddrCore(rpcAddr, "up");
    if (normalized.startsWith("http://")) {
      assertDaemonHttpBindPolicy(normalized, { tls: opts.tls, allowPlaintextNonLoopback: opts.allowPlaintextNonLoopback });
    }
  }
  if (opts.mirrorUri !== undefined) assertMirrorUriCore(opts.mirrorUri);
  return resolveWorkspaceMirror(opts.workspaceDir, opts.mirrorUri);
}

function verifyActiveBundleSignature(store: EngineStoreHandle, bundlesDir: string, activeBundleSha: string | null): void {
  if (activeBundleSha === null) return;
  const { bundle } = readActiveBundle(store);
  if (bundle === null) throw createCapcliError("E_SCHEMA_DRIFT", `active bundle ${activeBundleSha} missing`, "engine");
  verifyHydratedBundleDir(bundlesDir, activeBundleSha, bundle.registry_json, bundle.contracts_dts);
}

export async function runUpDaemon(
  store: EngineStoreHandle,
  opts: DaemonStartOptions,
  onTransport?: TransportHandler,
  onControl?: ControlHandler,
): Promise<DaemonHandle> {
  const bundlesDir = `${opts.stateDir}/public/bundles`;
  const { prevHeartbeatTs, mirrorUri, effectiveOpts } = prepareDaemonBoot(store, opts, validateDaemonBootAddrs(opts));
  const { activeStore, mirrorLease } = await bootDaemonStore(store, effectiveOpts);
  const mirrorState: MirrorState = { lease: mirrorLease, failure: undefined };
  const withMirrorLock = createMirrorLock();
  const transportCb = buildTransportCallback(onTransport, activeStore, mirrorUri, mirrorState, withMirrorLock);
  const controlCb = buildControlCallback(onControl, activeStore, mirrorUri, mirrorState, withMirrorLock);
  let rpc: Awaited<ReturnType<typeof startDaemonRpcListener>> | undefined;
  const webhookRef: { current: WebhookServerHandle | undefined } = { current: undefined };
  let loop: ReturnType<typeof startDaemonLoop> | undefined;
  const stopFnRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
  const activeMirror = () =>
    mirrorUri !== undefined && mirrorState.lease !== undefined ? { config: { uri: mirrorUri }, lease: mirrorState.lease } : undefined;
  const startHooks = (entries: readonly WebhookEntry[], addr: string = opts.webhookAddr) =>
    startWebhookServer(activeStore, addr, entries, undefined, {
      tls: opts.tls,
      allowPlaintextNonLoopback: opts.allowPlaintextNonLoopback,
      metricsBearerToken: readEnvVarAdapter("CAPCLI_METRICS_TOKEN"),
    });
  try {
    const { activeBundleSha, journalArchiveDir, resources, webhooks } = loadDaemonRuntime(activeStore, opts.stateDir);
    verifyActiveBundleSignature(activeStore, bundlesDir, activeBundleSha);
    rpc =
      opts.rpcAddr !== undefined && /^https?:\/\//.test(opts.rpcAddr)
        ? await startDaemonRpcHttpListener(opts.rpcAddr, createDaemonRpcLineHandler(transportCb, controlCb), {
            tls: opts.tls,
            allowPlaintextNonLoopback: opts.allowPlaintextNonLoopback,
          })
        : await startDaemonRpcListener(resolveDaemonBindSocket(opts.stateDir, opts.rpcAddr), transportCb, controlCb);
    webhookRef.current = await startHooks(webhooks);
    writeDaemonDiscoveryAdapter(opts.stateDir, rpc.endpoint);
    touchHeartbeat(activeStore, nowMsCliAdapter());
    const reloadWebhooks = async (entries: readonly WebhookEntry[]): Promise<void> => {
      const prev = webhookRef.current;
      const addr = prev?.addr ?? opts.webhookAddr;
      await prev?.stop();
      webhookRef.current = undefined;
      for (let attempt = 0; ; attempt += 1) {
        try {
          webhookRef.current = await startHooks(entries, addr);
          return;
        } catch (err) {
          if (attempt >= 20) throw err;
          await sleepMsAdapter(50);
        }
      }
    };
    if (opts.recovery !== true) {
      await runFirstDaemonTicks(activeStore, bundlesDir, activeBundleSha, resources, activeMirror, mirrorState, prevHeartbeatTs);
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
      () => loadDaemonRuntime(activeStore, opts.stateDir),
      reloadWebhooks,
      () =>
        void stopFnRef
          .current?.()
          .catch((err) => writeStderrJsonLogAdapter("daemon_stop_error", { error: err instanceof Error ? err.message : String(err) })),
    );
  } catch (err) {
    loop?.stop();
    await webhookRef.current?.stop();
    await rpc?.stop();
    if (activeStore !== store) activeStore.close();
    throw err;
  }
  const handle = createDaemonHandle(
    store,
    activeStore,
    rpc.endpoint,
    webhookRef.current.addr,
    async () => {
      removeDaemonDiscoveryAdapter(opts.stateDir);
      await rpc.stop();
    },
    () => loop?.stop(),
    () => loop?.waitActive() ?? Promise.resolve(),
    webhookRef,
    mirrorUri,
    mirrorState,
    withMirrorLock,
  );
  stopFnRef.current = handle.stop;
  return handle;
}
