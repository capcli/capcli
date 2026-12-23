import { assertMirrorUri, normalizeBindAddr } from "@capcli/client";
import { normalizeRpcAddr } from "@capcli/client";
import { assertRuntimeEnvConfig, assertWorkspaceSystemManifest, readActiveBundle } from "@capcli/engine";
import { reclaimDeadEpochLeases, reclaimExpiredLeases, runDispatchTick, runIoOutboxTick, startWebhookServer } from "@capcli/engine";
import { clearHeartbeat, touchHeartbeat } from "@capcli/engine";
import { verifyHydratedBundleDir } from "@capcli/governance";
import { DiagCode } from "@capcli/protocol";
import type { EngineStoreHandle, JcsObject, SourceArchive, WebhookServerHandle } from "@capcli/protocol";
import { assertHttpBindPolicy, createCapcliError, parseBindAddr, resolveCommandSpec } from "@capcli/protocol";
import { readEnvVar } from "@capcli/runtime";
import { nowMs } from "@capcli/runtime";
import { sleepMs, writeStderrJsonLog } from "@capcli/runtime";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { removeDaemonDiscoveryAdapter, writeDaemonDiscoveryAdapter } from "./daemon-discovery.adapter.js";
import { startDaemonLoop } from "./daemon-loop.wire.js";
import { bootDaemonStore, createDaemonHandle, createMirrorLock, loadDaemonRuntime, prepareDaemonBoot } from "./daemon-runtime.wire.js";
import { syncMirrorOnCommit } from "./daemon-runtime.wire.js";
import { type MirrorController, createMirrorController } from "./mirror-controller.wire.js";
import { assertDaemonHttpBindPolicy, createDaemonRpcLineHandler, resolveDaemonBindSocket } from "./rpc-server.wire.js";
import { startDaemonRpcHttpListener, startDaemonRpcListener } from "./rpc-server.wire.js";
import { resolveWorkspaceMirror } from "./runtime.wire.js";
import type { DaemonHandle, DaemonStartOptions, MirrorLock, WebhookEntry } from "./surface.types.js";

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

function buildTransportCallback(
  onTransport: TransportHandler | undefined,
  activeStore: EngineStoreHandle,
  mirrorUri: string | undefined,
  mirror: MirrorController,
  withMirrorLock: MirrorLock,
): ((input: TransportInvocationInput, archive?: SourceArchive) => ReturnType<TransportHandler>) | undefined {
  if (onTransport === undefined) return undefined;
  return async (input: TransportInvocationInput, archive?: SourceArchive) => {
    const out = await onTransport(input, archive, activeStore);
    if (out.result.outcome === "OK" && resolveCommandSpec(input.command)?.kind === "mutate") {
      const forceFlush = input.command === "permit" && input.args["sub"] === "revoke";
      await syncMirrorOnCommit(activeStore, mirrorUri, mirror, withMirrorLock, forceFlush);
    }
    return out;
  };
}

function buildControlCallback(
  onControl: ControlHandler | undefined,
  activeStore: EngineStoreHandle,
  mirrorUri: string | undefined,
  mirror: MirrorController,
  withMirrorLock: MirrorLock,
): ((verb: string, payload: JcsObject, token: string | undefined) => ReturnType<ControlHandler>) | undefined {
  if (onControl === undefined) return undefined;
  return async (verb: string, payload: JcsObject, token: string | undefined) => {
    const out = await onControl(verb, payload, token, activeStore);
    if (out.state_modified) await syncMirrorOnCommit(activeStore, mirrorUri, mirror, withMirrorLock);
    return out;
  };
}

async function runFirstDaemonTicks(input: {
  readonly activeStore: EngineStoreHandle;
  readonly bundlesDir: string;
  readonly activeBundleSha: string | null;
  readonly resources: Readonly<Record<string, ReturnType<typeof loadDaemonRuntime>["resources"][string]>>;
  readonly mirror: MirrorController;
  readonly mirrorUri: string | undefined;
  readonly prevHeartbeatTs: number;
}): Promise<void> {
  const { activeStore, bundlesDir, activeBundleSha, resources, mirror, mirrorUri, prevHeartbeatTs } = input;
  reclaimDeadEpochLeases(activeStore, prevHeartbeatTs);
  reclaimExpiredLeases(activeStore);
  const firstDisp = await runDispatchTick(
    activeStore,
    activeBundleSha !== null ? `${bundlesDir}/${activeBundleSha}` : bundlesDir,
    nowMs(),
    undefined,
    mirror.activeMirror(mirrorUri),
  );
  mirror.adoptLease(firstDisp.mirror);
  const firstIo = await runIoOutboxTick(activeStore, resources, mirror.activeMirror(mirrorUri), nowMs());
  mirror.adoptLease(firstIo.mirror);
}

function validateDaemonBootAddrs(opts: DaemonStartOptions): string | undefined {
  assertRuntimeEnvConfig();
  assertWorkspaceSystemManifest(opts.workspaceDir);
  const webhook = normalizeBindAddr("--webhook-addr", opts.webhookAddr);
  const webhookHost = parseBindAddr(webhook, { allowZeroPort: true }).hostname;
  assertHttpBindPolicy({
    hostname: webhookHost,
    tlsPresent: opts.tls !== undefined,
    allowPlaintextNonLoopback: opts.allowPlaintextNonLoopback,
    httpsMessage: "https webhook bind requires TLS cert/key options",
    plaintextMessage: `refusing plaintext non-loopback webhook bind ${webhookHost}; configure TLS or explicit allow-plaintext; CAPCLI_METRICS_TOKEN authenticates /metrics only and does not authorize a non-loopback webhook bind`,
  });
  const rpcAddr = opts.rpcAddr;
  if (rpcAddr?.startsWith("https://")) {
    assertDaemonHttpBindPolicy(rpcAddr, { tls: opts.tls, allowPlaintextNonLoopback: opts.allowPlaintextNonLoopback });
  } else if (rpcAddr !== undefined) {
    const normalized = normalizeRpcAddr(rpcAddr, "up");
    if (normalized.startsWith("http://")) {
      assertDaemonHttpBindPolicy(normalized, { tls: opts.tls, allowPlaintextNonLoopback: opts.allowPlaintextNonLoopback });
    }
  }
  if (opts.mirrorUri !== undefined) assertMirrorUri(opts.mirrorUri);
  return resolveWorkspaceMirror(opts.workspaceDir, opts.mirrorUri);
}

function verifyActiveBundleSignature(store: EngineStoreHandle, bundlesDir: string, activeBundleSha: string | null): void {
  if (activeBundleSha === null) return;
  const { bundle } = readActiveBundle(store);
  if (bundle === null)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `active bundle ${activeBundleSha} missing`, culprit: "engine" });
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
  const mirror = createMirrorController(mirrorLease);
  const withMirrorLock = createMirrorLock();
  const transportCb = buildTransportCallback(onTransport, activeStore, mirrorUri, mirror, withMirrorLock);
  const controlCb = buildControlCallback(onControl, activeStore, mirrorUri, mirror, withMirrorLock);
  let rpc: Awaited<ReturnType<typeof startDaemonRpcListener>> | undefined;
  const webhookRef: { current: WebhookServerHandle | undefined } = { current: undefined };
  let loop: ReturnType<typeof startDaemonLoop> | undefined;
  const stopFnRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
  const startHooks = (entries: readonly WebhookEntry[], addr: string = opts.webhookAddr) =>
    startWebhookServer(activeStore, addr, entries, undefined, {
      tls: opts.tls,
      allowPlaintextNonLoopback: opts.allowPlaintextNonLoopback,
      metricsBearerToken: readEnvVar("CAPCLI_METRICS_TOKEN"),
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
      removeDaemonDiscoveryAdapter(opts.stateDir);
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
