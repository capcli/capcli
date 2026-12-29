import type { EngineStore } from "@capcli/engine";
import {
  type ServerSupervisor,
  assertInstanceConfigNoDrift,
  flushMirrorCheckpoint,
  readInstanceConfig,
  readRuntimeMeta,
  refreshMirrorHeartbeat,
  runDispatchTick,
  runLifecycleSweep,
  shipWalChunks,
  touchHeartbeat,
} from "@capcli/engine";
import { FROZEN_LIMITS, type ResourceSpec, type ServerConfig } from "@capcli/protocol";
import { writeStderrJsonLog } from "@capcli/runtime";
import { startDispatchInterval } from "./dispatch-timer.wire.js";
import { engineOptionsFor } from "./engine-options.wire.js";
import { type MirrorController, isFatalMirrorFailure } from "./mirror-controller.wire.js";

import type { DaemonRuntimeSnapshot, DaemonStartOptions, MirrorLock, WebhookEntry } from "./surface.types.js";

export async function restartBundlePeers(supervisor: ServerSupervisor, servers: readonly ServerConfig[]): Promise<void> {
  const ids = [
    "io",
    "sql_view",
    ...servers.filter((server) => server.kind === "io" || server.kind === "sql_view").map((server) => server.id),
  ];
  for (const id of [...new Set(ids)]) {
    if (supervisor.serverConfig(id) !== undefined) await supervisor.restartServer(id);
  }
}

interface DaemonLoopInput {
  readonly activeStore: EngineStore;
  readonly supervisor?: ServerSupervisor | undefined;
  readonly opts: DaemonStartOptions;
  readonly bundlesDir: string;
  readonly journalArchiveDir: string | null;
  readonly initialBundleSha: string | null;
  readonly initialResources: Readonly<Record<string, ResourceSpec>>;
  readonly mirror: MirrorController;
  readonly withMirrorLock: MirrorLock;
  readonly reloadRuntime: () => DaemonRuntimeSnapshot;
  readonly onReloadWebhooks: (entries: readonly WebhookEntry[]) => Promise<void>;
  readonly onFatal: () => void;
}

export function startDaemonLoop(input: DaemonLoopInput): { readonly stop: () => void; readonly waitActive: () => Promise<void> } {
  const {
    activeStore,
    supervisor,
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
  const stopTimer = startDispatchInterval(
    async (now) => {
      const tick = (async () => {
        if (now - lastConfigSync >= 5000) {
          lastConfigSync = now;
          try {
            assertInstanceConfigNoDrift(activeStore, opts.stateDir);
          } catch (err) {
            writeStderrJsonLog("instance_config_drift", {
              message: err instanceof Error ? err.message : String(err),
            });
          }
        }
        const currSha = readRuntimeMeta(activeStore).active_bundle_sha;
        if (currSha !== rt.bundleSha) {
          const reloaded = reloadRuntime();
          await onReloadWebhooks(reloaded.webhooks);
          if (supervisor !== undefined) await restartBundlePeers(supervisor, readInstanceConfig(activeStore).servers);
          rt.bundleSha = reloaded.activeBundleSha;
          rt.resources = reloaded.resources;
        }
        const bundleDir = rt.bundleSha !== null ? `${bundlesDir}/${rt.bundleSha}` : bundlesDir;
        const mirrorUri = opts.mirrorUri;
        const activeMirror = () => mirror.activeMirror(mirrorUri);
        await runDispatchTick(
          activeStore,
          bundleDir,
          now,
          undefined,
          activeMirror(),
          engineOptionsFor(activeStore, opts.stateDir, supervisor, activeMirror()),
        );
        if (mirrorUri !== undefined && mirror.lease() !== undefined) {
          await withMirrorLock(async () => {
            let lease = mirror.lease();
            if (lease === undefined) return;
            lease = await shipWalChunks({ uri: mirrorUri }, activeStore.dbPath, lease, now, mirror.s3Deps());
            if (lease.head.wal_bytes >= FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES)
              lease = await flushMirrorCheckpoint({ uri: mirrorUri }, activeStore.dbPath, lease, now, mirror.s3Deps());
            if (now - lastHeartbeat >= FROZEN_LIMITS.MIRROR_HEARTBEAT_MS) {
              lease = await refreshMirrorHeartbeat({ uri: mirrorUri }, lease, now, mirror.s3Deps());
              lastHeartbeat = now;
            }
            mirror.setLease(lease);
          });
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
    (failure) => {
      mirror.recordFailure(failure);
      writeStderrJsonLog("daemon_tick_error", {
        code: failure.kind === "capcli" ? failure.diagnostic.code : failure.kind,
        message: failure.kind === "capcli" ? failure.diagnostic.remedy : failure.message,
      });
      if (isFatalMirrorFailure(failure)) onFatal();
    },
  );
  const stopHeartbeat = startDispatchInterval(
    async (now) => {
      touchHeartbeat(activeStore, now);
    },
    1_000,
    (failure) => {
      writeStderrJsonLog("daemon_heartbeat_error", {
        message: failure.kind === "capcli" ? failure.diagnostic.remedy : failure.message,
      });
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
