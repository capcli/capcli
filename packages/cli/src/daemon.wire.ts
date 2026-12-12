import {
  type EngineStoreHandle,
  claimMirrorOnBoot,
  flushMirrorCheckpoint,
  reclaimExpiredLeases,
  runDispatchTick,
  runLifecycleSweep,
  startWebhookServer,
} from "@capcli/engine";
import type { ResourceSpec } from "@capcli/protocol";
import { resolveRpcEndpoint, startDaemonRpcListener } from "./rpc.wire";
import type { DaemonHandle, DaemonStartOptions, RpcFrame, VerbResult } from "./surface.types";

const EMPTY_RESOURCE: ResourceSpec = {
  id: "",
  http: {
    baseUrlRef: "endpoint://default",
    auth: { type: "bearer", vaultRef: "vault://default" },
    rateLimit: { callsPerMin: 1, callsPerMonth: 1 },
  },
  operations: {},
  vault_refs: [],
};

export async function runUpDaemon(
  store: EngineStoreHandle,
  opts: DaemonStartOptions,
  onRpcFrame?: (frame: RpcFrame) => Promise<VerbResult>,
): Promise<DaemonHandle> {
  const rpcEndpoint = resolveRpcEndpoint(opts.env);
  const rpc = await startDaemonRpcListener(store, opts.rpcAddr ?? ".capcli/public/capcli.sock", opts.rpcAddr, onRpcFrame);
  const webhook = await startWebhookServer(store, opts.webhookAddr, [EMPTY_RESOURCE]);
  if (opts.mirrorUri !== undefined) await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, store.dbPath, opts.env);
  await runDispatchTick(store, ".capcli/public/bundles", 0);
  reclaimExpiredLeases(store, 0);
  runLifecycleSweep(store, 0, null);
  return {
    rpcEndpoint: rpc.endpoint || rpcEndpoint,
    webhookAddr: webhook.addr,
    stop: async () => {
      await rpc.stop();
      await webhook.stop();
    },
  };
}

export async function runDownDaemon(store: EngineStoreHandle, handle: DaemonHandle, mirrorUri?: string): Promise<VerbResult> {
  await handle.stop();
  const emptyHead = { epoch: 1, holder_id: "down", gen: 0, wal_bytes: 0, base_key: "base_0.db.zst", heartbeat_ts: 0 };
  if (mirrorUri !== undefined) await flushMirrorCheckpoint({ uri: mirrorUri }, store.dbPath, emptyHead);
  return { verb: "down", stateModified: false, data: { stopped: true }, nextCommand: "capcli up" };
}
