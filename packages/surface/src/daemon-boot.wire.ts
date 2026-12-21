import { reclaimExpiredLeases, runDispatchTick, runIoOutboxTick, startWebhookServer } from "@capcli/engine";
import {
  type EngineStoreHandle,
  type JcsObject,
  type MirrorLease,
  type SourceArchive,
  type WebhookServerHandle,
  resolveCommandSpec,
} from "@capcli/protocol";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { startDaemonLoop } from "./daemon-loop.wire";
import { bootDaemonStore, createDaemonHandle, createMirrorLock, loadDaemonRuntime, syncMirrorOnCommit } from "./daemon-runtime.wire";
import { createDaemonRpcLineHandler, resolveDaemonBindSocket, startDaemonRpcHttpListener, startDaemonRpcListener } from "./rpc-server.wire";
import { nowMsCliAdapter, writeStderrJsonLogAdapter } from "./runtime.adapter";
import { resolveWorkspaceMirror } from "./runtime.wire";
import type { CaughtFailure, DaemonHandle, DaemonStartOptions, MirrorLock, WebhookEntry } from "./surface.types";

export { createMirrorLock, loadDaemonRuntime };
export type { MirrorLock, WebhookEntry };

export async function runUpDaemon(
  store: EngineStoreHandle,
  opts: DaemonStartOptions,
  onTransport?: (
    input: TransportInvocationInput,
    archive?: SourceArchive,
    activeStore?: EngineStoreHandle,
  ) => Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }>,
  onControl?: (
    verb: string,
    payload: JcsObject,
    permitToken: string | undefined,
    activeStore: EngineStoreHandle,
  ) => Promise<{ readonly state_modified: boolean; readonly data: JcsObject }>,
): Promise<DaemonHandle> {
  const bundlesDir = `${opts.stateDir}/public/bundles`;
  const mirrorUri = resolveWorkspaceMirror(opts.workspaceDir, opts.mirrorUri);
  const effectiveOpts: DaemonStartOptions = { ...opts, mirrorUri };
  const { activeStore, mirrorLease } = await bootDaemonStore(store, effectiveOpts);
  const mirrorState: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined } = { lease: mirrorLease, failure: undefined };
  const withMirrorLock = createMirrorLock();
  const transportCb =
    onTransport === undefined
      ? undefined
      : async (input: TransportInvocationInput, archive?: SourceArchive) => {
          const out = await onTransport(input, archive, activeStore);
          if (out.result.outcome === "OK" && resolveCommandSpec(input.command)?.kind === "mutate") {
            const forceFlush = input.command === "permit" && input.args["sub"] === "revoke";
            await syncMirrorOnCommit(activeStore, mirrorUri, mirrorState, withMirrorLock, forceFlush);
          }
          return out;
        };
  const controlCb =
    onControl === undefined
      ? undefined
      : async (verb: string, payload: JcsObject, token: string | undefined) => {
          const out = await onControl(verb, payload, token, activeStore);
          if (out.state_modified) await syncMirrorOnCommit(activeStore, mirrorUri, mirrorState, withMirrorLock);
          return out;
        };
  let rpc: Awaited<ReturnType<typeof startDaemonRpcListener>> | undefined;
  const webhookRef: { current: WebhookServerHandle | undefined } = { current: undefined };
  let loop: ReturnType<typeof startDaemonLoop> | undefined;
  const stopFnRef: { current: (() => Promise<void>) | undefined } = { current: undefined };
  const activeMirror = () =>
    mirrorUri !== undefined && mirrorState.lease !== undefined ? { config: { uri: mirrorUri }, lease: mirrorState.lease } : undefined;
  const startHooks = (entries: readonly WebhookEntry[]) => startWebhookServer(activeStore, opts.webhookAddr, entries);
  try {
    rpc =
      opts.rpcAddr !== undefined && /^https?:\/\//.test(opts.rpcAddr)
        ? await startDaemonRpcHttpListener(opts.rpcAddr, createDaemonRpcLineHandler(transportCb, controlCb))
        : await startDaemonRpcListener(resolveDaemonBindSocket(opts.stateDir, opts.rpcAddr), transportCb, controlCb);
    const { activeBundleSha, journalArchiveDir, resources, webhooks } = loadDaemonRuntime(activeStore, opts.stateDir);
    webhookRef.current = await startHooks(webhooks);
    const reloadWebhooks = async (entries: readonly WebhookEntry[]): Promise<void> => {
      const prev = webhookRef.current;
      webhookRef.current = await startHooks(entries);
      await prev?.stop();
    };
    if (opts.recovery !== true) {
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
    () => rpc.stop(),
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
