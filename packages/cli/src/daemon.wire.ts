import {
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type JcsObject,
  type MirrorHead,
  type ResourceSpec,
  type SchemaNode,
  UnimplementedError,
  createCapcliError,
} from "@capcli/contracts";
import {
  assertEnvMatch,
  claimMirrorOnBoot,
  flushMirrorCheckpoint,
  hydrateBundleArtifacts,
  readActiveBundle,
  reclaimExpiredLeases,
  runDispatchTick,
  runIoOutboxTick,
  runLifecycleSweep,
  refreshMirrorHeartbeat,
  startWebhookServer,
} from "@capcli/engine";
import { parseRegistryJson } from "@capcli/governance";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { resolveRpcEndpoint, startDaemonRpcListener } from "./rpc.wire";
import { startDispatchIntervalAdapter } from "./stdio.adapter";
import type { CaughtFailure, DaemonHandle, DaemonStartOptions, VerbResult } from "./surface.types";

function loadActiveWebhooks(
  store: EngineStoreHandle,
  bundlesDir: string,
): {
  readonly resources: Readonly<Record<string, ResourceSpec>>;
  readonly webhooks: readonly { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[];
} {
  const { meta, bundle } = readActiveBundle(store);
  if (meta.active_bundle_sha === null || bundle === null) return { resources: {}, webhooks: [] };
  hydrateBundleArtifacts(store, meta.active_bundle_sha, `${bundlesDir}/${meta.active_bundle_sha}`);
  const registry = parseRegistryJson(bundle.registry_json);
  const webhooks: { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[] = [];
  for (const res of Object.values(registry.resources)) {
    if (res.webhook === undefined) continue;
    const [cellId, msgName] = res.webhook.target.split(".");
    const msgSpec = cellId !== undefined && msgName !== undefined ? registry.cells[cellId]?.messages[msgName] : undefined;
    if (msgSpec !== undefined) webhooks.push({ resource: res, targetSchema: msgSpec.schema, requireClean: msgSpec.require_clean });
  }
  return { resources: registry.resources, webhooks };
}

export async function runUpDaemon(
  store: EngineStoreHandle,
  opts: DaemonStartOptions,
  onTransport?: (input: TransportInvocationInput) => Promise<TransportInvocationResult>,
  onControl?: (
    verb: string,
    payload: JcsObject,
    permitToken: string | undefined,
  ) => Promise<{ readonly state_modified: boolean; readonly data: JcsObject }>,
): Promise<DaemonHandle> {
  assertEnvMatch(store, opts.env);
  if (opts.recovery) throw new UnimplementedError("daemon.recoveryMode");
  if (opts.rpcAddr !== undefined) throw new UnimplementedError(`daemon.httpRpc(${opts.rpcAddr})`);
  const rpcEndpoint = resolveRpcEndpoint(opts.stateDir, opts.rpcAddr);
  let mirrorHead: MirrorHead | undefined;
  const rpc = await startDaemonRpcListener(`${opts.stateDir}/public/capcli.sock`, onTransport, onControl);
  const { resources, webhooks } = loadActiveWebhooks(store, `${opts.stateDir}/public/bundles`);
  const webhook = await startWebhookServer(store, opts.webhookAddr, webhooks);
  const { meta } = readActiveBundle(store);
  if (opts.mirrorUri !== undefined) {
    mirrorHead = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, store.dbPath, meta.instance_id);
  }
  reclaimExpiredLeases(store);
  const bundlesDir = `${opts.stateDir}/public/bundles`;
  await runDispatchTick(store, bundlesDir);
  await runIoOutboxTick(store, resources);
  let lastHeartbeat = 0;
  let lastSweep = 0;
  let lastFailure: CaughtFailure | undefined;
  const stopTimer = startDispatchIntervalAdapter(
    async (now) => {
      await runDispatchTick(store, bundlesDir, now);
      await runIoOutboxTick(store, resources);
      if (opts.mirrorUri !== undefined && mirrorHead !== undefined && now - lastHeartbeat >= FROZEN_LIMITS.MIRROR_HEARTBEAT_MS) {
        mirrorHead = await refreshMirrorHeartbeat({ uri: opts.mirrorUri }, mirrorHead);
        lastHeartbeat = now;
      }
      if (now - lastSweep >= 60_000) {
        runLifecycleSweep(store, now, null);
        lastSweep = now;
      }
    },
    FROZEN_LIMITS.DISPATCH_INTERVAL_MS,
    (err) => {
      lastFailure = err;
    },
  );
  let resolveStopped: (() => void) | undefined;
  const stoppedPromise = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });
  let stopped = false;
  return {
    rpcEndpoint: rpc.endpoint || rpcEndpoint,
    webhookAddr: webhook.addr,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      stopTimer();
      try {
        if (opts.mirrorUri !== undefined && mirrorHead !== undefined) {
          await flushMirrorCheckpoint({ uri: opts.mirrorUri }, store.dbPath, mirrorHead);
        }
        await rpc.stop();
        await webhook.stop();
      } finally {
        resolveStopped?.();
      }
      if (lastFailure !== undefined) {
        const msg = lastFailure.kind === "capcli" ? lastFailure.diagnostic.remedy : lastFailure.message;
        throw createCapcliError(lastFailure.kind === "capcli" ? lastFailure.diagnostic.code : "E_IO_UPSTREAM", msg, "engine");
      }
    },
    waitUntilStopped: () => stoppedPromise,
  };
}

export async function runDownDaemon(handle: DaemonHandle): Promise<VerbResult> {
  await handle.stop();
  return { verb: "down", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
}
