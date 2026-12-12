import {
  type EngineStoreHandle,
  type MirrorHead,
  claimMirrorOnBoot,
  flushMirrorCheckpoint,
  reclaimExpiredLeases,
  runDispatchTick,
  startWebhookServer,
} from "@capcli/engine";
import { readAppliedBundle, readRuntimeMeta } from "@capcli/engine";
import { rejectUnimplementedCore } from "./errors.core";
import { resolveRpcEndpoint, startDaemonRpcListener } from "./rpc.wire";
import type { DaemonHandle, DaemonStartOptions, RpcFrame, VerbResult } from "./surface.types";

function loadActiveResources(store: EngineStoreHandle): readonly never[] {
  const meta = readRuntimeMeta(store);
  if (meta.active_bundle_sha === null) return [];
  readAppliedBundle(store, meta.active_bundle_sha);
  return rejectUnimplementedCore("daemon.loadActiveResources");
}

export async function runUpDaemon(
  store: EngineStoreHandle,
  opts: DaemonStartOptions,
  onRpcFrame?: (frame: RpcFrame, permitToken: string | undefined) => Promise<VerbResult>,
): Promise<DaemonHandle> {
  const rpcEndpoint = resolveRpcEndpoint(opts.stateDir, opts.rpcAddr);
  const rpc = await startDaemonRpcListener(store, `${opts.stateDir}/public/capcli.sock`, opts.rpcAddr, onRpcFrame);
  const resources = loadActiveResources(store);
  const webhook = await startWebhookServer(store, opts.webhookAddr, resources);
  if (opts.mirrorUri !== undefined) {
    const meta = readRuntimeMeta(store);
    await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, store.dbPath, meta.instance_id);
  }
  await runDispatchTick(store, `${opts.stateDir}/public/bundles`);
  reclaimExpiredLeases(store);
  return {
    rpcEndpoint: rpc.endpoint || rpcEndpoint,
    webhookAddr: webhook.addr,
    stop: async () => {
      await rpc.stop();
      await webhook.stop();
    },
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
