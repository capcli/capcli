import {
  type EngineStoreHandle,
  type MirrorHead,
  claimMirrorOnBoot,
  flushMirrorCheckpoint,
  hydrateBundleArtifacts,
  readAppliedBundle,
  readRuntimeMeta,
  reclaimExpiredLeases,
  runDispatchTick,
  startWebhookServer,
} from "@capcli/engine";
import { parseRegistryJson } from "@capcli/governance";
import type { JcsObject, ResourceSpec, SchemaNode } from "@capcli/protocol";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { startDispatchIntervalAdapter } from "./dispatch-timer.adapter";
import { resolveRpcEndpoint, startDaemonRpcListener } from "./rpc.wire";
import type { DaemonHandle, DaemonStartOptions, VerbResult } from "./surface.types";

function loadActiveWebhooks(
  store: EngineStoreHandle,
  bundlesDir: string,
): readonly { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode }[] {
  const meta = readRuntimeMeta(store);
  if (meta.active_bundle_sha === null) return [];
  hydrateBundleArtifacts(store, meta.active_bundle_sha, `${bundlesDir}/${meta.active_bundle_sha}`);
  const bundle = readAppliedBundle(store, meta.active_bundle_sha);
  if (bundle === null) return [];
  const registry = parseRegistryJson(bundle.registry_json);
  const out: { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode }[] = [];
  for (const res of Object.values(registry.resources)) {
    if (res.webhook === undefined) continue;
    const [cellId, msgName] = res.webhook.target.split(".");
    const schema = cellId !== undefined && msgName !== undefined ? registry.cells[cellId]?.messages[msgName]?.schema : undefined;
    if (schema !== undefined) out.push({ resource: res, targetSchema: schema });
  }
  return out;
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
  const rpcEndpoint = resolveRpcEndpoint(opts.stateDir, opts.rpcAddr);
  let mirrorHead: MirrorHead | undefined;
  const rpc = await startDaemonRpcListener(`${opts.stateDir}/public/capcli.sock`, onTransport, onControl);
  const webhooks = loadActiveWebhooks(store, `${opts.stateDir}/public/bundles`);
  const webhook = await startWebhookServer(store, opts.webhookAddr, webhooks);
  if (opts.mirrorUri !== undefined) {
    const meta = readRuntimeMeta(store);
    mirrorHead = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, store.dbPath, meta.instance_id);
  }
  reclaimExpiredLeases(store);
  await runDispatchTick(store, `${opts.stateDir}/public/bundles`);
  const stopTimer = startDispatchIntervalAdapter(() => runDispatchTick(store, `${opts.stateDir}/public/bundles`), 100);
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
      if (opts.mirrorUri !== undefined && mirrorHead !== undefined) {
        await flushMirrorCheckpoint({ uri: opts.mirrorUri }, store.dbPath, mirrorHead);
      }
      await rpc.stop();
      await webhook.stop();
      resolveStopped?.();
    },
    waitUntilStopped: () => stoppedPromise,
  };
}

export async function runDownDaemon(
  store: EngineStoreHandle,
  handle: DaemonHandle,
  mirrorUri?: string,
  mirrorHead?: MirrorHead,
): Promise<VerbResult> {
  await handle.stop();
  if (mirrorUri !== undefined && mirrorHead !== undefined) await flushMirrorCheckpoint({ uri: mirrorUri }, store.dbPath, mirrorHead);
  return { verb: "down", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
}
