import {
  flushMirrorCheckpoint,
  readRuntimeMetaAdapter,
  refreshMirrorHeartbeat,
  runDispatchTick,
  runIoOutboxTick,
  runLifecycleSweep,
  shipWalChunks,
} from "@capcli/engine";
import { FROZEN_LIMITS, type EngineStoreHandle, type MirrorLease, type ResourceSpec } from "@capcli/protocol";
import { classifyErrorInstanceCore } from "./dyffr.core";
import { startDispatchIntervalAdapter, writeStderrJsonLogAdapter } from "./runtime.adapter";
import { loadDaemonRuntime, type MirrorLock, type WebhookEntry } from "./daemon-boot.wire";
import type { CaughtFailure, DaemonStartOptions } from "./surface.types";

/** Single fatal-shutdown predicate shared by the tick error path and daemon shutdown. */
export function isFatalMirrorFailure(failure: CaughtFailure | undefined): boolean {
  if (failure === undefined || failure.kind !== "capcli") return false;
  return failure.diagnostic.code === "E_MIRROR_FENCED" || failure.diagnostic.code === "E_MIRROR_IO" || failure.diagnostic.culprit === "engine";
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
  const activeMirror = () =>
    opts.mirrorUri !== undefined && mirrorState.lease !== undefined
      ? { config: { uri: opts.mirrorUri }, lease: mirrorState.lease }
      : undefined;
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
        // Dispatch and IO outbox run OUTSIDE the mirror lock: the 100ms cadence must never
        // queue behind S3 uploads, checkpoints or 15s HTTP outbox calls.
        const bundleDir = rt.bundleSha !== null ? `${bundlesDir}/${rt.bundleSha}` : bundlesDir;
        const disp = await runDispatchTick(activeStore, bundleDir, now, undefined, activeMirror());
        if (disp.mirror !== undefined) mirrorState.lease = disp.mirror;
        const ioTick = await runIoOutboxTick(activeStore, rt.resources, activeMirror(), now);
        if (ioTick.mirror !== undefined) mirrorState.lease = ioTick.mirror;
        // Only mirror maintenance (WAL shipping, checkpoint, heartbeat) takes the mirror lock.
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
        // GC sweeps run outside the mirror lock on their own cadence.
        if (now - lastSweep >= 60_000) {
          await runLifecycleSweep(activeStore, now, journalArchiveDir, activeMirror());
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
