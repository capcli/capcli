import {
  flushMirrorCheckpoint,
  readRuntimeMeta,
  refreshMirrorHeartbeat,
  runDispatchTick,
  runIoOutboxTick,
  runLifecycleSweep,
  shipWalChunks,
  syncInstanceConfigForStore,
  touchHeartbeat,
} from "@capcli/engine";
import { type EngineStoreHandle, FROZEN_LIMITS, type MirrorLease, type ResourceSpec } from "@capcli/protocol";
import { classifyErrorInstanceCore } from "./error-map.core.js";
import { startDispatchIntervalAdapter, writeStderrJsonLogAdapter } from "./runtime.adapter.js";
import type { CaughtFailure, DaemonStartOptions, MirrorLock, WebhookEntry } from "./surface.types.js";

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
  reloadRuntime: () => {
    readonly activeBundleSha: string | null;
    readonly resources: Readonly<Record<string, ResourceSpec>>;
    readonly webhooks: readonly WebhookEntry[];
  },
  onReloadWebhooks: (entries: readonly WebhookEntry[]) => Promise<void>,
  onFatal: () => void,
): { readonly stop: () => void; readonly waitActive: () => Promise<void> } {
  if (opts.recovery === true) {
    return { stop: () => undefined, waitActive: () => Promise.resolve() };
  }
  let lastHeartbeat = 0;
  let lastLocalHeartbeat = 0;
  let lastConfigSync = 0;
  let lastSweep = 0;
  const rt = { bundleSha: initialBundleSha, resources: initialResources, activeTick: Promise.resolve() };
  const stopTimer = startDispatchIntervalAdapter(
    async (now) => {
      const tick = (async () => {
        if (now - lastLocalHeartbeat >= 1000) {
          touchHeartbeat(activeStore, now);
          lastLocalHeartbeat = now;
        }
        if (now - lastConfigSync >= 5000) {
          lastConfigSync = now;
          try {
            syncInstanceConfigForStore(activeStore);
          } catch (err) {
            writeStderrJsonLogAdapter("instance_config_sync_error", {
              message: err instanceof Error ? err.message : String(err),
            });
          }
        }
        const currSha = readRuntimeMeta(activeStore).active_bundle_sha;
        if (currSha !== rt.bundleSha) {
          const reloaded = reloadRuntime();
          await onReloadWebhooks(reloaded.webhooks);
          rt.bundleSha = reloaded.activeBundleSha;
          rt.resources = reloaded.resources;
        }
        const bundleDir = rt.bundleSha !== null ? `${bundlesDir}/${rt.bundleSha}` : bundlesDir;
        const mirrorUri = opts.mirrorUri;
        const activeMirror = () =>
          mirrorUri !== undefined && mirrorState.lease !== undefined ? { config: { uri: mirrorUri }, lease: mirrorState.lease } : undefined;
        await runDispatchTick(activeStore, bundleDir, now);
        if (mirrorUri !== undefined && mirrorState.lease !== undefined) {
          await withMirrorLock(async () => {
            const m = activeMirror();
            if (m !== undefined) {
              const ioRes = await runIoOutboxTick(activeStore, rt.resources, m, now);
              if (ioRes.mirror !== undefined) mirrorState.lease = ioRes.mirror;
            }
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
        } else {
          await runIoOutboxTick(activeStore, rt.resources, undefined, now);
        }
        if (now - lastSweep >= 60_000) {
          if (mirrorUri !== undefined && mirrorState.lease !== undefined) {
            await withMirrorLock(async () => {
              await runLifecycleSweep(activeStore, now, journalArchiveDir, activeMirror());
            });
          } else {
            await runLifecycleSweep(activeStore, now, journalArchiveDir);
          }
          lastSweep = now;
        }
      })();
      Object.assign(rt, { activeTick: tick });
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
