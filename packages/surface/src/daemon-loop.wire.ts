import {
  flushMirrorCheckpoint,
  readRuntimeMetaAdapter,
  refreshMirrorHeartbeat,
  runDispatchTick,
  runIoOutboxTick,
  runLifecycleSweep,
  shipWalChunks,
} from "@capcli/engine";
import { type EngineStoreHandle, FROZEN_LIMITS, type MirrorLease, type ResourceSpec } from "@capcli/protocol";
import { type MirrorLock, type WebhookEntry, loadDaemonRuntime } from "./daemon-boot.wire";
import { classifyErrorInstanceCore } from "./error-map.core";
import { startDispatchIntervalAdapter, writeStderrJsonLogAdapter } from "./runtime.adapter";
import type { CaughtFailure, DaemonStartOptions } from "./surface.types";

export function isFatalMirrorFailure(failure: CaughtFailure | undefined): boolean {
  if (failure === undefined || failure.kind !== "capcli") return false;
  return failure.diagnostic.code === "E_MIRROR_FENCED" || failure.diagnostic.code === "E_MIRROR_IO";
}

export function startDaemonLoop(
  activeStore: EngineStoreHandle,
  opts: DaemonStartOptions,
  bundlesDir: string,
  journalArchiveDir: string | null,
  initialBundleSha: string | null,
  initialResources: Readonly<Record<string, ResourceSpec>>,
  mirrorState: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined },
  withMirrorLock: MirrorLock,
  onReloadWebhooks: (entries: readonly WebhookEntry[]) => Promise<void>,
  onFatal: () => void,
): { readonly stop: () => void; readonly waitActive: () => Promise<void> } {
  // Recovery mode performs no background dispatch: never spin an empty interval.
  if (opts.recovery === true) {
    return { stop: () => undefined, waitActive: () => Promise.resolve() };
  }
  let lastHeartbeat = 0;
  let lastSweep = 0;
  const rt = { bundleSha: initialBundleSha, resources: initialResources, activeTick: Promise.resolve() };
  const stopTimer = startDispatchIntervalAdapter(
    async (now) => {
      const tick = (async () => {
        const currSha = readRuntimeMetaAdapter(activeStore).active_bundle_sha;
        if (currSha !== rt.bundleSha) {
          const reloaded = loadDaemonRuntime(activeStore, opts.stateDir);
          await onReloadWebhooks(reloaded.webhooks);
          rt.bundleSha = reloaded.activeBundleSha;
          rt.resources = reloaded.resources;
        }
        const bundleDir = rt.bundleSha !== null ? `${bundlesDir}/${rt.bundleSha}` : bundlesDir;
        await runDispatchTick(activeStore, bundleDir, now);
        await runIoOutboxTick(activeStore, rt.resources, undefined, now);
        const mirrorUri = opts.mirrorUri;
        if (mirrorUri !== undefined && mirrorState.lease !== undefined) {
          await withMirrorLock(async () => {
            let lease = mirrorState.lease;
            if (lease === undefined) return;
            lease = await shipWalChunks({ uri: mirrorUri }, activeStore.dbPath, lease, now);
            if (lease.head.wal_bytes >= FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES)
              lease = await flushMirrorCheckpoint({ uri: mirrorUri }, activeStore.dbPath, lease, now);
            if (now - lastHeartbeat >= FROZEN_LIMITS.MIRROR_HEARTBEAT_MS) {
              lease = await refreshMirrorHeartbeat({ uri: mirrorUri }, lease, now);
              lastHeartbeat = now;
            }
            mirrorState.lease = lease;
          });
        }
        if (now - lastSweep >= 60_000) {
          const sweepMirror =
            mirrorUri !== undefined && mirrorState.lease !== undefined
              ? { config: { uri: mirrorUri }, lease: mirrorState.lease }
              : undefined;
          await runLifecycleSweep(activeStore, now, journalArchiveDir, sweepMirror);
          lastSweep = now;
        }
      })();
      rt.activeTick = tick;
      await tick;
    },
    FROZEN_LIMITS.DISPATCH_INTERVAL_MS,
    (err, message, isViewSig, dyffrError) => {
      const failure = classifyErrorInstanceCore(err, message, isViewSig, dyffrError);
      mirrorState.failure = failure;
      writeStderrJsonLogAdapter("daemon_tick_error", {
        code: failure.kind === "capcli" ? failure.diagnostic.code : failure.kind,
        message,
      });
      if (isFatalMirrorFailure(failure)) onFatal();
    },
  );
  return { stop: stopTimer, waitActive: () => rt.activeTick };
}
