import {
  claimMirrorOnBoot,
  flushMirrorCheckpoint,
  hydrateBundleArtifacts,
  openEngineStore,
  readActiveBundle,
  readInstanceConfig,
  readRuntimeMeta,
  reclaimExpiredLeases,
  refreshMirrorHeartbeat,
  runDispatchTick,
  runIoOutboxTick,
  runLifecycleSweep,
  startWebhookServer,
} from "@capcli/engine";
import { parseRegistryJson } from "@capcli/governance";
import {
  DEFAULT_SYSTEM_LIMITS,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type JcsObject,
  type MirrorHead,
  type ResourceSpec,
  type SchemaNode,
  type SourceArchive,
  UnimplementedError,
  createCapcliError,
} from "@capcli/protocol";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { resolveRpcEndpoint, startDaemonRpcListener } from "./rpc.wire";
import { startDispatchIntervalAdapter } from "./stdio.adapter";
import type { CaughtFailure, DaemonHandle, DaemonStartOptions, VerbResult } from "./surface.types";

function loadDaemonRuntime(
  store: EngineStoreHandle,
  bundlesDir: string,
): {
  readonly journalArchiveDir: string | null;
  readonly resources: Readonly<Record<string, ResourceSpec>>;
  readonly webhooks: readonly { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[];
} {
  const config = readInstanceConfig(store);
  const journalArchiveDir =
    config.journal_archive_mode === "archive" ? `${bundlesDir.replace(/\/public\/bundles$/, "")}/private/archive` : null;
  const { meta, bundle } = readActiveBundle(store);
  if (meta.active_bundle_sha === null || bundle === null) return { journalArchiveDir, resources: {}, webhooks: [] };
  hydrateBundleArtifacts(store, meta.active_bundle_sha, `${bundlesDir}/${meta.active_bundle_sha}`);
  const registry = parseRegistryJson(bundle.registry_json);
  const webhooks: { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[] = [];
  for (const res of Object.values(registry.resources)) {
    if (res.webhook === undefined) continue;
    const [cellId, msgName] = res.webhook.target.split(".");
    const msgSpec = cellId !== undefined && msgName !== undefined ? registry.cells[cellId]?.messages[msgName] : undefined;
    if (msgSpec !== undefined) webhooks.push({ resource: res, targetSchema: msgSpec.schema, requireClean: msgSpec.require_clean });
  }
  return { journalArchiveDir, resources: registry.resources, webhooks };
}

export async function runUpDaemon(
  store: EngineStoreHandle,
  opts: DaemonStartOptions,
  onTransport?: (
    input: TransportInvocationInput,
    archive?: SourceArchive,
    activeStore?: EngineStoreHandle,
  ) => Promise<TransportInvocationResult>,
  onControl?: (
    verb: string,
    payload: JcsObject,
    permitToken: string | undefined,
  ) => Promise<{ readonly state_modified: boolean; readonly data: JcsObject }>,
): Promise<DaemonHandle> {
  if (opts.recovery) throw new UnimplementedError("daemon.recoveryMode");
  if (opts.rpcAddr !== undefined) throw new UnimplementedError(`daemon.httpRpc(${opts.rpcAddr})`);
  const bundlesDir = `${opts.stateDir}/public/bundles`;
  const dbPath = store.dbPath;
  const initialMeta = readRuntimeMeta(store);
  let mirrorHead: MirrorHead | undefined;
  let activeStore = store;
  if (opts.mirrorUri !== undefined) {
    store.close();
    mirrorHead = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, dbPath, initialMeta.instance_id);
    activeStore = openEngineStore(dbPath);
  }
  const rpcEndpoint = resolveRpcEndpoint(opts.stateDir, opts.rpcAddr);
  const rpc = await startDaemonRpcListener(
    rpcEndpoint,
    onTransport === undefined ? undefined : (input, archive) => onTransport(input, archive, activeStore),
    onControl,
  );
  const { journalArchiveDir, resources, webhooks } = loadDaemonRuntime(activeStore, bundlesDir);
  const webhook = await startWebhookServer(activeStore, opts.webhookAddr, webhooks, DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes);
  reclaimExpiredLeases(activeStore);
  const activeMirror = (): { readonly config: { readonly uri: string }; readonly head: MirrorHead } | undefined =>
    opts.mirrorUri !== undefined && mirrorHead !== undefined ? { config: { uri: opts.mirrorUri }, head: mirrorHead } : undefined;
  await runDispatchTick(activeStore, bundlesDir);
  await runIoOutboxTick(activeStore, resources, activeMirror());
  let lastHeartbeat = 0;
  let lastSweep = 0;
  let lastFailure: CaughtFailure | undefined;
  const stopTimer = startDispatchIntervalAdapter(
    async (now) => {
      await runDispatchTick(activeStore, bundlesDir, now);
      await runIoOutboxTick(activeStore, resources, activeMirror(), now);
      if (opts.mirrorUri !== undefined && mirrorHead !== undefined && now - lastHeartbeat >= FROZEN_LIMITS.MIRROR_HEARTBEAT_MS) {
        mirrorHead = await refreshMirrorHeartbeat({ uri: opts.mirrorUri }, mirrorHead, now);
        lastHeartbeat = now;
      }
      if (now - lastSweep >= 60_000) {
        runLifecycleSweep(activeStore, now, journalArchiveDir);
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
    rpcEndpoint: rpc.endpoint,
    webhookAddr: webhook.addr,
    stop: async () => {
      if (stopped) return;
      stopped = true;
      stopTimer();
      try {
        if (opts.mirrorUri !== undefined && mirrorHead !== undefined) {
          await flushMirrorCheckpoint({ uri: opts.mirrorUri }, activeStore.dbPath, mirrorHead);
        }
        await rpc.stop();
        await webhook.stop();
        if (activeStore !== store) activeStore.close();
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
