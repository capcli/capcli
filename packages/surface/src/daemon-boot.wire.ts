import {
  assertRuntimeEnvConfig,
  assertWorkspaceSystemManifest,
  clearHeartbeat,
  readActiveBundle,
  readEngineMetricsSnapshot,
  reclaimDeadEpochLeases,
  reclaimExpiredLeases,
  runDispatchTick,
  runIoOutboxTick,
  startWebhookServer,
  touchHeartbeat,
} from "@capcli/engine";
import { parseRegistryJsonCore, verifyHydratedBundleDir } from "@capcli/governance";
import { assertMirrorUri, utf8Bytes } from "@capcli/protocol";
import {
  DiagCode,
  type JcsObject,
  type SourceArchive,
  type WebhookServerHandle,
  createCapcliError,
  resolveCommandSpec,
} from "@capcli/protocol";
import { currentPid, nowMs, readEnvVar, sleepMs, unlinkFile, writeAtomicBytes, writeStderrJsonLog } from "@capcli/runtime";
import type { TransportInvocationInput } from "@dyffr/contracts";
import { startDaemonLoop } from "./daemon-loop.wire.js";
import { bootDaemonStore, createDaemonHandle, loadDaemonRuntime, prepareDaemonBoot } from "./daemon-runtime.wire.js";
import { renderPrometheusMetrics } from "./metrics.core.js";
import { type MirrorController, createMirrorController } from "./mirror-controller.wire.js";
import { createMirrorLock, syncMirrorOnCommit } from "./mirror-sync.wire.js";
import { resolveWorkspaceMirror } from "./mirror-sync.wire.js";
import {
  type RpcControlHandler,
  type RpcTransportHandler,
  createDaemonRpcLineHandler,
  resolveDaemonBindSocket,
  startDaemonRpcHttpListener,
  startDaemonRpcListener,
} from "./rpc-server.wire.js";
import type { SurfaceStore } from "./store.wire.js";
import type { DaemonHandle, DaemonStartOptions, MirrorLock, WebhookEntry } from "./surface.types.js";

/** peerUid is the kernel peer credential on unix RPC; null on HTTP. */
type DaemonTransportHandler = RpcTransportHandler<readonly [activeStore: SurfaceStore | undefined]>;
type DaemonControlHandler = RpcControlHandler<
  readonly [activeStore: SurfaceStore],
  { readonly state_modified: boolean; readonly data: JcsObject }
>;

const daemonDiscoveryPath = (stateDir: string): string => `${stateDir}/public/daemon.json`;

function writeDaemonDiscovery(stateDir: string, endpoint: string): void {
  writeAtomicBytes(daemonDiscoveryPath(stateDir), utf8Bytes(`${JSON.stringify({ endpoint, pid: currentPid(), started_at: nowMs() })}\n`), {
    mode: 0o644,
    dirMode: 0o755,
  });
}

function removeDaemonDiscovery(stateDir: string): void {
  try {
    unlinkFile(daemonDiscoveryPath(stateDir));
  } catch {
    void 0;
  }
}

function buildTransportCallback(
  onTransport: DaemonTransportHandler | undefined,
  activeStore: SurfaceStore,
  mirrorUri: string | undefined,
  mirror: MirrorController,
  withMirrorLock: MirrorLock,
): RpcTransportHandler | undefined {
  if (onTransport === undefined) return undefined;
  return async (input: TransportInvocationInput, archive: SourceArchive | undefined, peerUid: number | null) => {
    const out = await onTransport(input, archive, activeStore, peerUid);
    if (out.result.outcome === "OK" && resolveCommandSpec(input.command)?.kind === "mutate") {
      const forceFlush = input.command === "permit" && input.args["sub"] === "revoke";
      await syncMirrorOnCommit(activeStore, mirrorUri, mirror, withMirrorLock, forceFlush);
    }
    return out;
  };
}

function buildControlCallback(
  onControl: DaemonControlHandler | undefined,
  activeStore: SurfaceStore,
  mirrorUri: string | undefined,
  mirror: MirrorController,
  withMirrorLock: MirrorLock,
): RpcControlHandler | undefined {
  if (onControl === undefined) return undefined;
  return async (verb: string, payload: JcsObject, token: string | undefined, peerUid: number | null) => {
    const out = await onControl(verb, payload, token, activeStore, peerUid);
    if (out.state_modified) await syncMirrorOnCommit(activeStore, mirrorUri, mirror, withMirrorLock);
    return out;
  };
}

async function runFirstDaemonTicks(input: {
  readonly activeStore: SurfaceStore;
  readonly bundlesDir: string;
  readonly activeBundleSha: string | null;
  readonly resources: Readonly<Record<string, ReturnType<typeof loadDaemonRuntime>["resources"][string]>>;
  readonly mirror: MirrorController;
  readonly mirrorUri: string | undefined;
  readonly prevHeartbeatTs: number;
}): Promise<void> {
  const { activeStore, bundlesDir, activeBundleSha, resources, mirror, mirrorUri, prevHeartbeatTs } = input;
  reclaimDeadEpochLeases(activeStore, prevHeartbeatTs, nowMs());
  reclaimExpiredLeases(activeStore, nowMs());
  const firstDisp = await runDispatchTick(
    activeStore,
    activeBundleSha !== null ? `${bundlesDir}/${activeBundleSha}` : bundlesDir,
    nowMs(),
    undefined,
    mirror.activeMirror(mirrorUri),
  );
  mirror.adoptLease(firstDisp.mirror);
  const firstIo = await runIoOutboxTick(activeStore, resources, nowMs(), mirror.activeMirror(mirrorUri));
  mirror.adoptLease(firstIo.mirror);
}

function validateDaemonBootAddrs(opts: DaemonStartOptions): string | undefined {
  assertRuntimeEnvConfig();
  assertWorkspaceSystemManifest(opts.workspaceDir);
  // Bind policy is gated once by runtime startPolicyHttpServer at server
  // start (webhook + RPC HTTP); no preflight duplicate here.
  if (opts.mirrorUri !== undefined) assertMirrorUri(opts.mirrorUri);
  return resolveWorkspaceMirror(opts.workspaceDir, opts.mirrorUri);
}

function verifyActiveBundleSignature(store: SurfaceStore, bundlesDir: string, activeBundleSha: string | null): void {
  if (activeBundleSha === null) return;
  const { bundle } = readActiveBundle(store);
  if (bundle === null)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `active bundle ${activeBundleSha} missing`, culprit: "engine" });
  verifyHydratedBundleDir(bundlesDir, activeBundleSha, bundle.registry_json, bundle.contracts_dts, parseRegistryJsonCore);
}

export async function runUpDaemon(
  store: SurfaceStore,
  opts: DaemonStartOptions,
  onTransport?: DaemonTransportHandler,
  onControl?: DaemonControlHandler,
): Promise<DaemonHandle> {
  const bundlesDir = `${opts.stateDir}/public/bundles`;
  const { prevHeartbeatTs, mirrorUri, effectiveOpts } = prepareDaemonBoot(store, opts, validateDaemonBootAddrs(opts));
  const { activeStore, mirrorLease } = await bootDaemonStore(store, effectiveOpts);
  const mirror = createMirrorController(mirrorLease);
  const withMirrorLock = createMirrorLock();
  const transportCb = buildTransportCallback(onTransport, activeStore, mirrorUri, mirror, withMirrorLock);
  const controlCb = buildControlCallback(onControl, activeStore, mirrorUri, mirror, withMirrorLock);
  let rpc: Awaited<ReturnType<typeof startDaemonRpcListener>> | undefined;
  const webhookRef: { current: WebhookServerHandle | undefined } = { current: undefined };
  let loop: ReturnType<typeof startDaemonLoop> | undefined;
  const stopFnRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
  const startHooks = (entries: readonly WebhookEntry[], addr: string = opts.webhookAddr) =>
    startWebhookServer(activeStore, addr, entries, {
      tls: opts.tls,
      allowPlaintextNonLoopback: opts.allowPlaintextNonLoopback,
      metricsBearerToken: readEnvVar("CAPCLI_METRICS_TOKEN"),
      renderMetrics: () => renderPrometheusMetrics(readEngineMetricsSnapshot(activeStore)),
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
    writeDaemonDiscovery(opts.stateDir, rpc.endpoint);
    touchHeartbeat(activeStore, nowMs());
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
          await sleepMs(50);
        }
      }
    };
    if (opts.recovery !== true) {
      await runFirstDaemonTicks({ activeStore, bundlesDir, activeBundleSha, resources, mirror, mirrorUri, prevHeartbeatTs });
    }
    loop = startDaemonLoop({
      activeStore,
      opts: effectiveOpts,
      bundlesDir,
      journalArchiveDir,
      initialBundleSha: activeBundleSha,
      initialResources: resources,
      mirror,
      withMirrorLock,
      reloadRuntime: () => loadDaemonRuntime(activeStore, opts.stateDir),
      onReloadWebhooks: reloadWebhooks,
      onFatal: () =>
        void stopFnRef
          .current?.()
          .catch((err: Error) => writeStderrJsonLog("daemon_stop_error", { error: err instanceof Error ? err.message : String(err) })),
    });
  } catch (err) {
    loop?.stop();
    await webhookRef.current?.stop();
    await rpc?.stop();
    try {
      clearHeartbeat(activeStore);
    } catch {
      void 0;
    }
    if (activeStore !== store) activeStore.close();
    throw err;
  }
  const handle = createDaemonHandle({
    store,
    activeStore,
    rpcEndpoint: rpc.endpoint,
    webhookAddr: webhookRef.current.addr,
    rpcStop: async () => {
      removeDaemonDiscovery(opts.stateDir);
      await rpc.stop();
    },
    stopLoop: () => loop?.stop(),
    waitActive: () => loop?.waitActive() ?? Promise.resolve(),
    webhookRef,
    mirrorUri,
    mirror,
    withMirrorLock,
  });
  stopFnRef.current = handle.stop;
  return handle;
}
