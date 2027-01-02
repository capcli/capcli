import {
  type EngineStore,
  type MirrorBinding,
  type ServerSupervisor,
  admitSignal,
  assertInstanceConfigNoDrift,
  assertPermitRowActiveCore,
  assertRuntimeEnvConfig,
  assertWorkspaceSystemManifest,
  authorizeOutbox,
  claimOutboxLeases,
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
  renderPrometheusMetrics,
  runDispatchTick,
  shipMirrorForWrite,
  startServerSupervisor,
  touchHeartbeat,
} from "@capcli/engine";
import { type RuntimeSnapshot, loadRuntimeSnapshot, resolveBundlePublicKeyPin } from "@capcli/engine";
import { verifyHydratedBundleDir } from "@capcli/governance";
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
  type ResourceSpec,
  type Semaphore,
  type SourceArchive,
  type VaultMethod,
  type WebhookEntry,
  type WebhookServerHandle,
  assertMirrorUri,
  quotaRecordOfLeaseCore,
  resolveCommandSpec,
  utf8Bytes,
} from "@capcli/protocol";
import { createAsyncLock, currentPid, nowMs, readEnvVar, sleepMs, unlinkFile, writeAtomicBytes, writeStderrJsonLog } from "@capcli/runtime";
import type { IpcHandlerTable } from "@capcli/wire";
import type { TransportInvocationInput } from "@dyffr/contracts";
import { engineOptionsFor } from "./bus.wire.js";
import {
  type DaemonLoopHandle,
  type MirrorController,
  bootDaemonStore,
  closeDaemonStoreQuietly,
  createDaemonHandle,
  createMirrorController,
  prepareDaemonBoot,
  resolveWorkspaceMirror,
  startDaemonLoop,
  syncMirrorOnCommit,
} from "./daemon-runtime.wire.js";
import { fail, toJcsObjectCore } from "./policy.core.js";
import {
  type RpcControlHandler,
  type RpcTransportHandler,
  createDaemonRpcLineHandler,
  resolveDaemonBindSocket,
  startDaemonRpcHttpListener,
  startDaemonRpcListener,
} from "./rpc.wire.js";
import type { DaemonHandle, DaemonStartOptions, RpcServerHandle } from "./surface.types.js";

type DaemonTransportHandler = RpcTransportHandler<
  readonly [activeStore: EngineStore | undefined, supervisor: ServerSupervisor | undefined, mirror: MirrorBinding | undefined]
>;
type DaemonControlHandler = RpcControlHandler<
  readonly [activeStore: EngineStore, supervisor: ServerSupervisor | undefined, mirror: MirrorBinding | undefined],
  { readonly state_modified: boolean; readonly data: JcsObject }
>;

const daemonDiscoveryPath = (state_dir: string): string => `${state_dir}/public/daemon.json`;

function writeDaemonDiscovery(state_dir: string, endpoint: string): void {
  writeAtomicBytes(daemonDiscoveryPath(state_dir), utf8Bytes(`${JSON.stringify({ endpoint, pid: currentPid(), started_at: nowMs() })}\n`), {
    mode: 0o644,
    dirMode: 0o755,
  });
}

function removeDaemonDiscovery(state_dir: string): void {
  try {
    unlinkFile(daemonDiscoveryPath(state_dir));
  } catch {
    void 0;
  }
}

async function waitForIsolatedPeers(supervisor: ServerSupervisor, config: InstanceConfig): Promise<void> {
  const deadline = nowMs() + 15_000;
  for (;;) {
    try {
      await supervisor.vault_check([]);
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
      fail(
        DiagCode.E_IO_UPSTREAM,
        `isolated peer server(s) did not become healthy before capcli up binds RPC: ${down.map((p) => p.id).join(", ")}`,
        { culprit: "engine", retryable: true },
      );
    await sleepMs(100);
  }
}

interface DaemonCallbackEnv {
  readonly activeStore: EngineStore;
  readonly mirror_uri: string | undefined;
  readonly mirror: MirrorController;
  readonly withMirrorLock: Semaphore["run"];
  readonly supervisor: ServerSupervisor;
}

function buildTransportCallback(onTransport: DaemonTransportHandler | undefined, env: DaemonCallbackEnv): RpcTransportHandler | undefined {
  if (onTransport === undefined) return undefined;
  const { activeStore, mirror_uri: mirrorUri, mirror, withMirrorLock, supervisor } = env;
  return async (input: TransportInvocationInput, archive: SourceArchive | undefined, peerUid: number | null) => {
    const out = await onTransport(input, archive, activeStore, supervisor, mirror.activeMirror(mirrorUri), peerUid);
    if (out.result.outcome === "OK" && resolveCommandSpec(input.command)?.kind === "mutate") {
      const forceFlush = input.command === "permit" && input.args["sub"] === "revoke";
      await syncMirrorOnCommit(activeStore, mirrorUri, mirror, withMirrorLock, forceFlush);
    }
    return out;
  };
}

function buildControlCallback(onControl: DaemonControlHandler | undefined, env: DaemonCallbackEnv): RpcControlHandler | undefined {
  if (onControl === undefined) return undefined;
  const { activeStore, mirror_uri: mirrorUri, mirror, withMirrorLock, supervisor } = env;
  return async (verb: string, payload: JcsObject, token: string | undefined, peerUid: number | null) => {
    const out = await onControl(verb, payload, token, activeStore, supervisor, mirror.activeMirror(mirrorUri), peerUid);
    if (out.state_modified) await syncMirrorOnCommit(activeStore, mirrorUri, mirror, withMirrorLock);
    return out;
  };
}

async function runFirstDaemonTicks(input: {
  readonly activeStore: EngineStore;
  readonly state_dir: string;
  readonly bundlesDir: string;
  readonly activeBundleSha: string | null;
  readonly resources: Readonly<Record<string, ResourceSpec>>;
  readonly mirror: MirrorController;
  readonly mirror_uri: string | undefined;
  readonly prevHeartbeatTs: number;
  readonly supervisor: ServerSupervisor | undefined;
}): Promise<void> {
  const {
    activeStore,
    state_dir,
    bundlesDir,
    activeBundleSha,
    resources,
    mirror,
    mirror_uri: mirrorUri,
    prevHeartbeatTs,
    supervisor,
  } = input;
  reclaimDeadEpochLeases(activeStore, prevHeartbeatTs, nowMs());
  reclaimExpiredLeases(activeStore, nowMs());
  const firstDisp = await runDispatchTick(
    activeStore,
    activeBundleSha !== null ? `${bundlesDir}/${activeBundleSha}` : bundlesDir,
    nowMs(),
    undefined,
    engineOptionsFor(activeStore, state_dir, supervisor, mirror.activeMirror(mirrorUri)),
  );
  mirror.adoptLease(firstDisp.mirror);
  void resources;
  void mirrorUri;
}

function validateDaemonBootAddrs(opts: DaemonStartOptions): string | undefined {
  assertRuntimeEnvConfig();
  assertWorkspaceSystemManifest(opts.workspace_dir);
  if (opts.mirror_uri !== undefined) assertMirrorUri(opts.mirror_uri);
  return resolveWorkspaceMirror(opts.workspace_dir, opts.mirror_uri);
}

function verifyActiveBundleSignature(store: EngineStore, bundlesDir: string, activeBundleSha: string | null): void {
  if (activeBundleSha === null) return;
  const { bundle } = readActiveBundle(store);
  if (bundle === null) fail(DiagCode.E_SCHEMA_DRIFT, `active bundle ${activeBundleSha} missing`, { culprit: "engine" });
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
  fail(
    DiagCode.E_CONTRACT_VIOLATION,
    "profile isolated serves webhooks and metrics from the io peer process and never passes TLS key material through peer env; terminate TLS in front of the webhook addr, or run profile embedded for in-process webhook TLS",
    { culprit: "caller" },
  );
}

async function startIsolatedSupervisor(
  opts: DaemonStartOptions,
  activeStore: EngineStore,
  instanceConfig: InstanceConfig,
): Promise<ServerSupervisor> {
  const metricsToken = readEnvVar("CAPCLI_METRICS_TOKEN");
  return startServerSupervisor({
    state_dir: opts.state_dir,
    workspace_dir: opts.workspace_dir,
    profile: "isolated",
    servers: instanceConfig.servers,
    spawn_defaults: true,
    webhook: {
      addr: opts.webhook_addr,
      ...(metricsToken !== undefined ? { metrics_token: metricsToken } : {}),
      ...(opts.allow_plaintext_non_loopback !== undefined ? { allow_plaintext_non_loopback: opts.allow_plaintext_non_loopback } : {}),
    },
    store: activeStore,
    bundle_public_key: resolveBundlePublicKeyPin(opts.state_dir),
    commit_seq: () => readRuntimeMeta(activeStore).commit_seq,
    ...(opts.self_exe !== undefined ? { self_exe: opts.self_exe } : {}),
  });
}

interface DaemonServices {
  readonly supervisor: ServerSupervisor;
  readonly webhook_addr: string;
  readonly reloadWebhooks: (entries: readonly WebhookEntry[]) => Promise<void>;
  readonly stopWebhooks: () => Promise<void>;
  readonly stopIo: () => Promise<void>;
  readonly reloadRuntime: () => RuntimeSnapshot;
}

interface DaemonServicesInput {
  readonly opts: DaemonStartOptions;
  readonly activeStore: EngineStore;
  readonly instanceConfig: InstanceConfig;
  readonly snapshot: RuntimeSnapshot;
  readonly mirror: MirrorController;
  readonly mirror_uri: string | undefined;
  readonly withMirrorLock: Semaphore["run"];
}

async function createDaemonServices(input: DaemonServicesInput): Promise<DaemonServices> {
  const { opts, activeStore, instanceConfig, snapshot, mirror, mirror_uri: mirrorUri, withMirrorLock } = input;
  if (instanceConfig.profile === "isolated") {
    const supervisor = await startIsolatedSupervisor(opts, activeStore, instanceConfig);
    try {
      await waitForIsolatedPeers(supervisor, instanceConfig);
    } catch (err) {
      await supervisor.stop().catch(() => undefined);
      throw err;
    }
    return {
      supervisor,
      webhook_addr: opts.webhook_addr,
      reloadWebhooks: async () => undefined,
      stopWebhooks: async () => undefined,
      stopIo: async () => undefined,
      reloadRuntime: () => loadRuntimeSnapshot(activeStore, opts.state_dir),
    };
  }
  let liveResources = snapshot.resources;
  const vaultCache = createVaultCacheCore();
  const supervisedServers = [
    { id: "io", kind: "io" as const, data_dir: "private/servers/io", read_after_write: false, max_restart_attempts: 5 },
    ...instanceConfig.servers.filter((server) => server.id !== "io"),
  ];
  const ioServer = await startIoServer({
    vault: createIoVaultContext({
      state_dir: opts.state_dir,
      backend: () => readInstanceConfig(activeStore).vault.backend,
      vaultRefs: () => Object.values(readActiveRegistry(activeStore)?.resources ?? {}).flatMap((r) => r.vault_refs),
    }),
    resourcesOf: () => liveResources,
    endpointsOf: () => readInstanceConfig(activeStore).endpoints,
    simModeOf: () => readInstanceConfig(activeStore).sim.mode,
    envOf: () => readInstanceConfig(activeStore).env,
    maxWorkersOf: () => readInstanceConfig(activeStore).max_workers,
    claim: async (limit, atMs) => {
      const registry = readActiveRegistry(activeStore);
      const resources = registry?.resources ?? {};
      const leases = await claimOutboxLeases(activeStore, Object.keys(liveResources), limit, atMs, {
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
  let supervisor: ServerSupervisor | undefined;
  let webhook: WebhookServerHandle | undefined;
  try {
    const vaultHandler: IpcHandlerTable<VaultMethod> = {
      health: (req) => ioServer.handleVault("health", toJcsObjectCore({ ...req })),
      "vault.scan": (req) => ioServer.handleVault("vault.scan", toJcsObjectCore({ ...req })),
      "vault.secret_set": (req) => ioServer.handleVault("vault.secret_set", toJcsObjectCore({ ...req })),
      "vault.reload": (req) => ioServer.handleVault("vault.reload", toJcsObjectCore({ ...req })),
      "vault.check": (req) => ioServer.handleVault("vault.check", toJcsObjectCore({ ...req })),
    };
    supervisor = await startServerSupervisor({
      state_dir: opts.state_dir,
      workspace_dir: opts.workspace_dir,
      profile: "embedded",
      servers: supervisedServers,
      spawn_defaults: false,
      store: activeStore,
      commit_seq: () => readRuntimeMeta(activeStore).commit_seq,
      vault_handler: vaultHandler,
      bundle_public_key: resolveBundlePublicKeyPin(opts.state_dir),
      ...(opts.self_exe !== undefined ? { self_exe: opts.self_exe } : {}),
    });
    await supervisor.vault_check([]);
    const activeSupervisor = supervisor;
    const startHooks = (entries: readonly WebhookEntry[], addr: string = opts.webhook_addr) =>
      startWebhookServer(
        {
          resolveWebhookPermit: async (resourceId, atMs) =>
            assertPermitRowActiveCore(readWebhookPermit(activeStore, resourceId), "webhook permit", atMs).id,
          admit: (signal, atMs) =>
            admitSignal(
              activeStore,
              signal,
              atMs,
              engineOptionsFor(activeStore, opts.state_dir, activeSupervisor, mirror.activeMirror(mirrorUri)),
            ),
          vaultSecrets: (refs) =>
            resolveVaultSecrets(refs, opts.state_dir, { backend: readInstanceConfig(activeStore).vault.backend }, vaultCache),
          maxWebhookBytes: () => DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes,
        },
        addr,
        entries,
        {
          tls: opts.tls,
          allow_plaintext_non_loopback: opts.allow_plaintext_non_loopback,
          metrics_token: readEnvVar("CAPCLI_METRICS_TOKEN"),
          render_metrics: () => renderPrometheusMetrics(readEngineMetricsSnapshot(activeStore)),
        },
      );
    webhook = await startHooks(snapshot.webhooks);
    return {
      supervisor: activeSupervisor,
      webhook_addr: webhook.addr,
      reloadWebhooks: async (entries: readonly WebhookEntry[]): Promise<void> => {
        const addr = webhook?.addr ?? opts.webhook_addr;
        await webhook?.stop();
        webhook = undefined;
        for (let attempt = 0; ; attempt += 1) {
          try {
            webhook = await startHooks(entries, addr);
            return;
          } catch (err) {
            if (attempt >= 20) throw err;
            await sleepMs(50);
          }
        }
      },
      stopWebhooks: async () => {
        await webhook?.stop();
        webhook = undefined;
      },
      stopIo: () => ioServer.stop(),
      reloadRuntime: () => {
        const runtime = loadRuntimeSnapshot(activeStore, opts.state_dir);
        liveResources = runtime.resources;
        return runtime;
      },
    };
  } catch (err) {
    await webhook?.stop().catch(() => undefined);
    await supervisor?.stop().catch(() => undefined);
    await ioServer.stop().catch(() => undefined);
    throw err;
  }
}

export async function runUpDaemon(
  store: EngineStore,
  opts: DaemonStartOptions,
  onTransport?: DaemonTransportHandler,
  onControl?: DaemonControlHandler,
): Promise<DaemonHandle> {
  const bundlesDir = `${opts.state_dir}/public/bundles`;
  const { prevHeartbeatTs, mirror_uri: mirrorUri, effectiveOpts } = prepareDaemonBoot(store, opts, validateDaemonBootAddrs(opts));
  const { activeStore, mirrorLease } = await bootDaemonStore(store, effectiveOpts);
  const mirror = createMirrorController(mirrorLease);
  const withMirrorLock = createAsyncLock().run;
  let services: DaemonServices | undefined;
  let rpc: RpcServerHandle | undefined;
  let loop: DaemonLoopHandle | undefined;
  try {
    const instanceConfig = assertInstanceConfigNoDrift(activeStore, opts.state_dir);
    assertIsolatedBootAllowed(opts, instanceConfig.profile === "isolated");
    assertVaultBackendReady(opts.state_dir, instanceConfig.vault.backend);
    const snapshot = loadRuntimeSnapshot(activeStore, opts.state_dir);
    verifyActiveBundleSignature(activeStore, bundlesDir, snapshot.active_bundle_sha);
    services = await createDaemonServices({ opts, activeStore, instanceConfig, snapshot, mirror, mirror_uri: mirrorUri, withMirrorLock });
    const callbackEnv: DaemonCallbackEnv = { activeStore, mirror_uri: mirrorUri, mirror, withMirrorLock, supervisor: services.supervisor };
    const transportCb = buildTransportCallback(onTransport, callbackEnv);
    const controlCb = buildControlCallback(onControl, callbackEnv);
    touchHeartbeat(activeStore, nowMs());
    if (opts.recovery !== true) {
      await runFirstDaemonTicks({
        activeStore,
        state_dir: opts.state_dir,
        bundlesDir,
        activeBundleSha: snapshot.active_bundle_sha,
        resources: snapshot.resources,
        mirror,
        mirror_uri: mirrorUri,
        prevHeartbeatTs,
        supervisor: services.supervisor,
      });
    }
    rpc =
      opts.rpc_addr !== undefined && /^https?:\/\//.test(opts.rpc_addr)
        ? await startDaemonRpcHttpListener(opts.rpc_addr, createDaemonRpcLineHandler(transportCb, controlCb), {
            tls: opts.tls,
            allow_plaintext_non_loopback: opts.allow_plaintext_non_loopback,
          })
        : await startDaemonRpcListener(resolveDaemonBindSocket(opts.state_dir, opts.rpc_addr), transportCb, controlCb);
    writeDaemonDiscovery(opts.state_dir, rpc.endpoint);
    const fatal = Promise.withResolvers<void>();
    loop = startDaemonLoop({
      activeStore,
      supervisor: services.supervisor,
      opts: effectiveOpts,
      bundlesDir,
      journalArchiveDir: snapshot.journal_archive_dir,
      initialBundleSha: snapshot.active_bundle_sha,
      initialResources: snapshot.resources,
      mirror,
      withMirrorLock,
      reloadRuntime: services.reloadRuntime,
      onReloadWebhooks: services.reloadWebhooks,
      onFatal: () => fatal.resolve(),
    });
    const activeServices = services;
    const activeRpc = rpc;
    const activeLoop = loop;
    const handle = createDaemonHandle({
      store,
      activeStore,
      rpc_endpoint: activeRpc.endpoint,
      webhook_addr: activeServices.webhook_addr,
      rpcStop: async () => {
        removeDaemonDiscovery(opts.state_dir);
        await activeServices.supervisor.stop();
        await activeServices.stopIo();
        await activeRpc.stop();
      },
      stopLoop: () => activeLoop.stop(),
      waitActive: () => activeLoop.waitActive(),
      stopWebhooks: activeServices.stopWebhooks,
      mirror_uri: mirrorUri,
      mirror,
      withMirrorLock,
    });
    void fatal.promise.then(() =>
      handle
        .stop()
        .catch((err: Error) => writeStderrJsonLog("daemon_stop_error", { error: err instanceof Error ? err.message : String(err) })),
    );
    return handle;
  } catch (err) {
    loop?.stop();
    removeDaemonDiscovery(opts.state_dir);
    await services?.supervisor.stop().catch(() => undefined);
    await services?.stopIo().catch(() => undefined);
    await services?.stopWebhooks().catch(() => undefined);
    await rpc?.stop().catch(() => undefined);
    closeDaemonStoreQuietly(store, activeStore);
    throw err;
  }
}
