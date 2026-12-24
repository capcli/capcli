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
import { type EngineStoreHandle, FROZEN_LIMITS, type ResourceSpec } from "@capcli/protocol";
import { writeStderrJsonLog } from "@capcli/runtime";
import { type MirrorController, isFatalMirrorFailure } from "./mirror-controller.wire.js";
import { startDispatchIntervalAdapter } from "./runtime.adapter.js";
import type { DaemonStartOptions, MirrorLock, WebhookEntry } from "./surface.types.js";
import { classifyErrorInstance } from "./transport-error.core.js";

interface DaemonLoopInput {
  readonly activeStore: EngineStoreHandle;
  readonly opts: DaemonStartOptions;
  readonly bundlesDir: string;
  readonly journalArchiveDir: string | null;
  readonly initialBundleSha: string | null;
  readonly initialResources: Readonly<Record<string, ResourceSpec>>;
  readonly mirror: MirrorController;
  readonly withMirrorLock: MirrorLock;
  readonly reloadRuntime: () => {
    readonly activeBundleSha: string | null;
    readonly resources: Readonly<Record<string, ResourceSpec>>;
    readonly webhooks: readonly WebhookEntry[];
  };
  readonly onReloadWebhooks: (entries: readonly WebhookEntry[]) => Promise<void>;
  readonly onFatal: () => void;
}

export function startDaemonLoop(input: DaemonLoopInput): { readonly stop: () => void; readonly waitActive: () => Promise<void> } {
  const {
    activeStore,
    opts,
    bundlesDir,
    journalArchiveDir,
    initialBundleSha,
    initialResources,
    mirror,
    withMirrorLock,
    reloadRuntime,
    onReloadWebhooks,
    onFatal,
  } = input;
  if (opts.recovery === true) {
    return { stop: () => undefined, waitActive: () => Promise.resolve() };
  }
  let lastHeartbeat = 0;
  let lastConfigSync = 0;
  let lastSweep = 0;
  const rt = { bundleSha: initialBundleSha, resources: initialResources, activeTick: Promise.resolve() };
  const stopTimer = startDispatchIntervalAdapter(
    async (now) => {
      const tick = (async () => {
        if (now - lastConfigSync >= 5000) {
          lastConfigSync = now;
          try {
            syncInstanceConfigForStore(activeStore);
          } catch (err) {
            writeStderrJsonLog("instance_config_sync_error", {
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
        const activeMirror = () => mirror.activeMirror(mirrorUri);
        await runDispatchTick(activeStore, bundleDir, now);
        if (mirrorUri !== undefined && mirror.lease() !== undefined) {
          await withMirrorLock(async () => {
            const m = activeMirror();
            if (m !== undefined) {
              const ioRes = await runIoOutboxTick(activeStore, rt.resources, m, now);
              mirror.adoptLease(ioRes.mirror);
            }
            let lease = mirror.lease();
            if (lease === undefined) return;
            lease = await shipWalChunks({ uri: mirrorUri }, activeStore.dbPath, lease, now);
            if (lease.head.wal_bytes >= FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES)
              lease = await flushMirrorCheckpoint({ uri: mirrorUri }, activeStore.dbPath, lease, now);
            if (now - lastHeartbeat >= FROZEN_LIMITS.MIRROR_HEARTBEAT_MS) {
              lease = await refreshMirrorHeartbeat({ uri: mirrorUri }, lease, now);
              lastHeartbeat = now;
            }
            mirror.setLease(lease);
          });
        } else {
          await runIoOutboxTick(activeStore, rt.resources, undefined, now);
        }
        if (now - lastSweep >= 60_000) {
          if (mirrorUri !== undefined && mirror.lease() !== undefined) {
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
      const failure = classifyErrorInstance(err, message, isViewSig, dyffrError);
      mirror.recordFailure(failure);
      writeStderrJsonLog("daemon_tick_error", {
        code: failure.kind === "capcli" ? failure.diagnostic.code : failure.kind,
        message,
      });
      if (isFatalMirrorFailure(failure)) onFatal();
    },
  );
  const stopHeartbeat = startDispatchIntervalAdapter(
    async (now) => {
      touchHeartbeat(activeStore, now);
    },
    1_000,
    (err, message) => {
      writeStderrJsonLog("daemon_heartbeat_error", { message: err instanceof Error ? err.message : message });
    },
  );
  return {
    stop: () => {
      stopHeartbeat();
      stopTimer();
    },
    waitActive: () => rt.activeTick,
  };
}
