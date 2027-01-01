import {
  type EngineStore,
  type KernelBusHandler,
  type MirrorBinding,
  type ServerSupervisor,
  admitSignal,
  assertInstanceConfigNoDrift,
  assertPermitRowActiveCore,
  assertRuntimeEnvConfig,
  assertWorkspaceSystemManifest,
  authorizeOutbox,
  claimOutboxLeases,
  ipcParamsOfCore,
  markIoOutboxResult,
  mirrorSyncEnabledForStore,
  readActiveBundle,
  readActiveRegistry,
  readEngineMetricsSnapshot,
  readInstanceConfig,
  readRuntimeMeta,
  readWebhookPermit,
  reclaimDeadEpochLeases,
  reclaimExpiredLeases,
  runDispatchTick,
  shipMirrorForWrite,
  startServerSupervisor,
  touchHeartbeat,
} from "@capcli/engine";
import { resolveBundlePublicKeyPin, verifyHydratedBundleDir } from "@capcli/governance";
import {
  assertVaultBackendReady,
  createIoVaultContext,
  createVaultCacheCore,
  resolveVaultSecrets,
  startIoServer,
  startWebhookServer,
} from "@capcli/io-server";
import {
  CapcliDomainError,
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type InstanceConfig,
  type JcsObject,
  type SourceArchive,
  type WebhookServerHandle,
  assertMirrorUri,
  createCapcliError,
  quotaRecordOfLeaseCore,
  resolveCommandSpec,
  utf8Bytes,
} from "@capcli/protocol";
import { createAsyncLock, currentPid, nowMs, readEnvVar, sleepMs, unlinkFile, writeAtomicBytes, writeStderrJsonLog } from "@capcli/runtime";
import type { TransportInvocationInput } from "@dyffr/contracts";
import { startDaemonLoop } from "./daemon-loop.wire.js";
import {
  bootDaemonStore,
  closeDaemonStoreQuietly,
  createDaemonHandle,
  loadRuntimeSnapshot,
  prepareDaemonBoot,
} from "./daemon-runtime.wire.js";
import { engineOptionsFor } from "./engine-options.wire.js";
import { renderPrometheusMetrics } from "./metrics.core.js";
import { type MirrorController, createMirrorController } from "./mirror-controller.wire.js";
import { resolveWorkspaceMirror, syncMirrorOnCommit } from "./mirror-sync.wire.js";
import {
  type RpcControlHandler,
  type RpcTransportHandler,
  createDaemonRpcLineHandler,
  resolveDaemonBindSocket,
  startDaemonRpcHttpListener,
  startDaemonRpcListener,
} from "./rpc-server.wire.js";

import type { Semaphore, WebhookEntry } from "@capcli/protocol";
import type { DaemonHandle, DaemonStartOptions } from "./surface.types.js";

type DaemonTransportHandler = RpcTransportHandler<
  readonly [activeStore: EngineStore | undefined, supervisor: ServerSupervisor | undefined, mirror: MirrorBinding | undefined]
>;
type DaemonControlHandler = RpcControlHandler<
  readonly [activeStore: EngineStore, supervisor: ServerSupervisor | undefined, mirror: MirrorBinding | undefined],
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

async function waitForIsolatedPeers(supervisor: ServerSupervisor, config: InstanceConfig): Promise<void> {
  const deadline = nowMs() + 15_000;
  for (;;) {
    try {
      await supervisor.vaultCheck([]);
      break;
    } catch (err) {
      const code = err instanceof CapcliDomainError ? err.diagnostic.code : undefined;
      if (code !== DiagCode.E_IO_UPSTREAM || nowMs() >= deadline) throw err;
      await sleepMs(100);
    }
  }
  const requiredIds = ["io", "sql_view", ...config.servers.filter((s) => s.kind === "io" || s.kind === "sql_view").map((s) => s.id)];
  for (;;) {
    const projections = await supervisor.projections();
    const down = projections.filter((p) => requiredIds.includes(p.id) && p.status === "down");
    if (down.length === 0) return;
    if (nowMs() >= deadline)
      throw createCapcliError({
        code: DiagCode.E_IO_UPSTREAM,
        remedy: `isolated peer server(s) did not become healthy before capcli up binds RPC: ${down.map((p) => p.id).join(", ")}`,
        culprit: "engine",
        retryable: true,
      });
    await sleepMs(100);
  }
}

interface DaemonCallbackEnv {
  readonly activeStore: EngineStore;
  readonly mirrorUri: string | undefined;
  readonly mirror: MirrorController;
  readonly withMirrorLock: Semaphore["run"];
  readonly supervisorRef: { readonly current: ServerSupervisor | undefined };
}

function buildTransportCallback(onTransport: DaemonTransportHandler | undefined, env: DaemonCallbackEnv): RpcTransportHandler | undefined {
  if (onTransport === undefined) return undefined;
  const { activeStore, mirrorUri, mirror, withMirrorLock, supervisorRef } = env;
  return async (input: TransportInvocationInput, archive: SourceArchive | undefined, peerUid: number | null) => {
    const out = await onTransport(input, archive, activeStore, supervisorRef.current, mirror.activeMirror(mirrorUri), peerUid);
    if (out.result.outcome === "OK" && resolveCommandSpec(input.command)?.kind === "mutate") {
      const forceFlush = input.command === "permit" && input.args["sub"] === "revoke";
      await syncMirrorOnCommit(activeStore, mirrorUri, mirror, withMirrorLock, forceFlush);
    }
    return out;
  };
}

function buildControlCallback(onControl: DaemonControlHandler | undefined, env: DaemonCallbackEnv): RpcControlHandler | undefined {
  if (onControl === undefined) return undefined;
  const { activeStore, mirrorUri, mirror, withMirrorLock, supervisorRef } = env;
  return async (verb: string, payload: JcsObject, token: string | undefined, peerUid: number | null) => {
    const out = await onControl(verb, payload, token, activeStore, supervisorRef.current, mirror.activeMirror(mirrorUri), peerUid);
    if (out.state_modified) await syncMirrorOnCommit(activeStore, mirrorUri, mirror, withMirrorLock);
    return out;
  };
}

async function runFirstDaemonTicks(input: {
  readonly activeStore: EngineStore;
  readonly stateDir: string;
  readonly bundlesDir: string;
  readonly activeBundleSha: string | null;
  readonly resources: Readonly<Record<string, ReturnType<typeof loadRuntimeSnapshot>["resources"][string]>>;
  readonly mirror: MirrorController;
  readonly mirrorUri: string | undefined;
  readonly prevHeartbeatTs: number;
  readonly supervisor: ServerSupervisor | undefined;
}): Promise<void> {
  const { activeStore, stateDir, bundlesDir, activeBundleSha, resources, mirror, mirrorUri, prevHeartbeatTs, supervisor } = input;
  reclaimDeadEpochLeases(activeStore, prevHeartbeatTs, nowMs());
  reclaimExpiredLeases(activeStore, nowMs());
  const firstDisp = await runDispatchTick(
    activeStore,
    activeBundleSha !== null ? `${bundlesDir}/${activeBundleSha}` : bundlesDir,
    nowMs(),
    undefined,
    engineOptionsFor(activeStore, stateDir, supervisor, mirror.activeMirror(mirrorUri)),
  );
  mirror.adoptLease(firstDisp.mirror);
  void resources;
  void mirrorUri;
}

function validateDaemonBootAddrs(opts: DaemonStartOptions): string | undefined {
  assertRuntimeEnvConfig();
  assertWorkspaceSystemManifest(opts.workspaceDir);
  if (opts.mirrorUri !== undefined) assertMirrorUri(opts.mirrorUri);
  return resolveWorkspaceMirror(opts.workspaceDir, opts.mirrorUri);
}

function verifyActiveBundleSignature(store: EngineStore, bundlesDir: string, activeBundleSha: string | null): void {
  if (activeBundleSha === null) return;
  const { bundle } = readActiveBundle(store);
  if (bundle === null)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `active bundle ${activeBundleSha} missing`, culprit: "engine" });
  verifyHydratedBundleDir(
    bundlesDir,
    activeBundleSha,
    bundle.registry_json,
    bundle.contracts_dts,
    [...new Set(Object.values(readActiveRegistry(store)?.resources ?? {}).flatMap((r) => r.vault_refs))].sort(),
    readInstanceConfig(store).env,
  );
}

function assertIsolatedBootAllowed(opts: DaemonStartOptions, isolated: boolean): void {
  if (!isolated || opts.tls === undefined) return;
  throw createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy:
      "profile isolated serves webhooks and metrics from the io peer process and never passes TLS key material through peer env; terminate TLS in front of the webhook addr, or run profile embedded for in-process webhook TLS",
    culprit: "caller",
  });
}

async function startIsolatedSupervisor(
  opts: DaemonStartOptions,
  activeStore: EngineStore,
  instanceConfig: InstanceConfig,
): Promise<ServerSupervisor> {
  const metricsToken = readEnvVar("CAPCLI_METRICS_TOKEN");
  return startServerSupervisor({
    stateDir: opts.stateDir,
    workspaceDir: opts.workspaceDir,
    profile: "isolated",
    servers: instanceConfig.servers,
    spawnDefaults: true,
    webhook: {
      addr: opts.webhookAddr,
      ...(metricsToken !== undefined ? { metrics_token: metricsToken } : {}),
      ...(opts.allow_plaintext_non_loopback !== undefined ? { allow_plaintext_non_loopback: opts.allow_plaintext_non_loopback } : {}),
    },
    store: activeStore,
    bundlePublicKey: resolveBundlePublicKeyPin(opts.stateDir),
    commitSeq: () => readRuntimeMeta(activeStore).commit_seq,
    ...(opts.selfExe !== undefined ? { selfExe: opts.selfExe } : {}),
  });
}

export async function runUpDaemon(
  store: EngineStore,
  opts: DaemonStartOptions,
  onTransport?: DaemonTransportHandler,
  onControl?: DaemonControlHandler,
): Promise<DaemonHandle> {
  const bundlesDir = `${opts.stateDir}/public/bundles`;
  const { prevHeartbeatTs, mirrorUri, effectiveOpts } = prepareDaemonBoot(store, opts, validateDaemonBootAddrs(opts));
  const { activeStore, mirrorLease } = await bootDaemonStore(store, effectiveOpts);
  const mirror = createMirrorController(mirrorLease);
  const withMirrorLock = createAsyncLock().run;
  const supervisorRef: { current: ServerSupervisor | undefined } = { current: undefined };
  const callbackEnv: DaemonCallbackEnv = { activeStore, mirrorUri, mirror, withMirrorLock, supervisorRef };
  const transportCb = buildTransportCallback(onTransport, callbackEnv);
  const controlCb = buildControlCallback(onControl, callbackEnv);
  let rpc: Awaited<ReturnType<typeof startDaemonRpcListener>> | undefined;
  const webhookRef: { current: WebhookServerHandle | undefined } = { current: undefined };
  let loop: ReturnType<typeof startDaemonLoop> | undefined;
  const stopFnRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
  const stopIoRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
  let isolated = false;
  try {
    const instanceConfig = assertInstanceConfigNoDrift(activeStore, opts.stateDir);
    isolated = instanceConfig.profile === "isolated";
    assertIsolatedBootAllowed(opts, isolated);
    assertVaultBackendReady(opts.stateDir, instanceConfig.vault.backend);
    const { activeBundleSha, journalArchiveDir, resources, webhooks } = loadRuntimeSnapshot(activeStore, opts.stateDir);
    verifyActiveBundleSignature(activeStore, bundlesDir, activeBundleSha);
    const liveResources: { current: typeof resources } = { current: resources };
    let reloadWebhooks: (entries: readonly WebhookEntry[]) => Promise<void> = async () => undefined;
    if (isolated) {
      supervisorRef.current = await startIsolatedSupervisor(opts, activeStore, instanceConfig);
      await waitForIsolatedPeers(supervisorRef.current, instanceConfig);
    } else {
      const vaultCache = createVaultCacheCore();
      const startHooks = (entries: readonly WebhookEntry[], addr: string = opts.webhookAddr) =>
        startWebhookServer(
          {
            resolveWebhookPermit: async (resourceId, atMs) =>
              assertPermitRowActiveCore(readWebhookPermit(activeStore, resourceId), "webhook permit", atMs).id,
            admit: (input, atMs) =>
              admitSignal(
                activeStore,
                input,
                atMs,
                engineOptionsFor(activeStore, opts.stateDir, supervisorRef.current, mirror.activeMirror(mirrorUri)),
              ),
            vaultSecrets: (refs) =>
              resolveVaultSecrets(refs, opts.stateDir, { backend: readInstanceConfig(activeStore).vault.backend }, vaultCache),
            maxWebhookBytes: () => DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes,
          },
          addr,
          entries,
          {
            tls: opts.tls,
            allow_plaintext_non_loopback: opts.allow_plaintext_non_loopback,
            metrics_token: readEnvVar("CAPCLI_METRICS_TOKEN"),
            renderMetrics: () => renderPrometheusMetrics(readEngineMetricsSnapshot(activeStore)),
          },
        );
      webhookRef.current = await startHooks(webhooks);
      const supervisedServers = [
        { id: "io", kind: "io" as const, data_dir: "private/servers/io", read_after_write: false, max_restart_attempts: 5 },
        ...instanceConfig.servers.filter((server) => server.id !== "io"),
      ];
      const ioServer = await startIoServer({
        vault: createIoVaultContext({
          stateDir: opts.stateDir,
          backend: () => readInstanceConfig(activeStore).vault.backend,
          vaultRefs: () => Object.values(readActiveRegistry(activeStore)?.resources ?? {}).flatMap((r) => r.vault_refs),
        }),
        resourcesOf: () => liveResources.current,
        endpointsOf: () => readInstanceConfig(activeStore).endpoints,
        simModeOf: () => readInstanceConfig(activeStore).sim.mode,
        envOf: () => readInstanceConfig(activeStore).env,
        maxWorkersOf: () => readInstanceConfig(activeStore).max_workers,
        claim: async (limit, atMs) => {
          const registry = readActiveRegistry(activeStore);
          const resources = registry?.resources ?? {};
          const leases = await claimOutboxLeases(activeStore, Object.keys(liveResources.current), limit, atMs, {
            deliveryOf: (resourceId, op) => resources[resourceId]?.operations[op]?.delivery,
            rateLimitOf: (resourceId) => resources[resourceId]?.http.rate_limit,
            ...(mirrorSyncEnabledForStore(activeStore)
              ? {
                  flushMirror: async () => {
                    await withMirrorLock(async () => {
                      await shipMirrorForWrite(activeStore, mirror.activeMirror(mirrorUri), nowMs());
                    });
                  },
                }
              : {}),
          });
          return leases.map(quotaRecordOfLeaseCore);
        },
        host: {
          settle: (ioId, result, atMs, generation) => {
            markIoOutboxResult(activeStore, ioId, result, atMs, generation);
          },
          authorizeOutbox: async (ioId) => authorizeOutbox(activeStore, ioId, nowMs()),
        },
      });
      stopIoRef.current = () => ioServer.stop();
      const vaultHandler: KernelBusHandler = {
        health: (req) => ioServer.handleVault("health", ipcParamsOfCore("health", req)),
        "vault.scan": (req) => ioServer.handleVault("vault.scan", ipcParamsOfCore("vault.scan", req)),
        "vault.secret_set": (req) => ioServer.handleVault("vault.secret_set", ipcParamsOfCore("vault.secret_set", req)),
        "vault.reload": (req) => ioServer.handleVault("vault.reload", ipcParamsOfCore("vault.reload", req)),
        "vault.check": (req) => ioServer.handleVault("vault.check", ipcParamsOfCore("vault.check", req)),
      };
      supervisorRef.current = await startServerSupervisor({
        stateDir: opts.stateDir,
        workspaceDir: opts.workspaceDir,
        profile: "embedded",
        servers: supervisedServers,
        spawnDefaults: false,
        store: activeStore,
        commitSeq: () => readRuntimeMeta(activeStore).commit_seq,
        vaultHandler,
        bundlePublicKey: resolveBundlePublicKeyPin(opts.stateDir),
        ...(opts.selfExe !== undefined ? { selfExe: opts.selfExe } : {}),
      });
      await supervisorRef.current.vaultCheck([]);
      reloadWebhooks = async (entries: readonly WebhookEntry[]): Promise<void> => {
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
    }
    touchHeartbeat(activeStore, nowMs());
    if (opts.recovery !== true) {
      await runFirstDaemonTicks({
        activeStore,
        stateDir: opts.stateDir,
        bundlesDir,
        activeBundleSha,
        resources,
        mirror,
        mirrorUri,
        prevHeartbeatTs,
        supervisor: supervisorRef.current,
      });
    }
    rpc =
      opts.rpcAddr !== undefined && /^https?:\/\//.test(opts.rpcAddr)
        ? await startDaemonRpcHttpListener(opts.rpcAddr, createDaemonRpcLineHandler(transportCb, controlCb), {
            tls: opts.tls,
            allow_plaintext_non_loopback: opts.allow_plaintext_non_loopback,
          })
        : await startDaemonRpcListener(resolveDaemonBindSocket(opts.stateDir, opts.rpcAddr), transportCb, controlCb);
    writeDaemonDiscovery(opts.stateDir, rpc.endpoint);
    loop = startDaemonLoop({
      activeStore,
      supervisor: supervisorRef.current,
      opts: effectiveOpts,
      bundlesDir,
      journalArchiveDir,
      initialBundleSha: activeBundleSha,
      initialResources: resources,
      mirror,
      withMirrorLock,
      reloadRuntime: () => {
        const runtime = loadRuntimeSnapshot(activeStore, opts.stateDir);
        liveResources.current = runtime.resources;
        return runtime;
      },
      onReloadWebhooks: reloadWebhooks,
      onFatal: () =>
        void stopFnRef
          .current?.()
          .catch((err: Error) => writeStderrJsonLog("daemon_stop_error", { error: err instanceof Error ? err.message : String(err) })),
    });
  } catch (err) {
    loop?.stop();
    removeDaemonDiscovery(opts.stateDir);
    await supervisorRef.current?.stop().catch(() => undefined);
    await stopIoRef.current?.().catch(() => undefined);
    await webhookRef.current?.stop().catch(() => undefined);
    await rpc?.stop().catch(() => undefined);
    closeDaemonStoreQuietly(store, activeStore);
    throw err;
  }
  const rpcHandle = rpc;
  const handle = createDaemonHandle({
    store,
    activeStore,
    rpcEndpoint: rpcHandle.endpoint,
    webhookAddr: isolated ? opts.webhookAddr : (webhookRef.current?.addr ?? opts.webhookAddr),
    rpcStop: async () => {
      removeDaemonDiscovery(opts.stateDir);
      await supervisorRef.current?.stop();
      await stopIoRef.current?.();
      await rpcHandle.stop();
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
