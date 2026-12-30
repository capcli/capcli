import {
  type EngineStore,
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
import {
  DiagCode,
  FROZEN_LIMITS,
  type ResourceSpec,
  type Semaphore,
  type ServerConfig,
  type WebhookEntry,
  createCapcliError,
} from "@capcli/protocol";
import { writeStderrJsonLog } from "@capcli/runtime";
import { startDispatchInterval } from "./dispatch-timer.wire.js";
import { engineOptionsFor } from "./engine-options.wire.js";
import { type MirrorController, isFatalMirrorFailure } from "./mirror-controller.wire.js";

import type { DaemonStartOptions, RuntimeSnapshot } from "./surface.types.js";

export async function restartBundlePeers(supervisor: ServerSupervisor, servers: readonly ServerConfig[]): Promise<void> {
  const ids = ["io", "sql_view", ...servers.map((server) => server.id)];
  const failures: string[] = [];
  for (const id of [...new Set(ids)]) {
    if (supervisor.serverConfig(id) === undefined) continue;
    try {
      await supervisor.restartServer(id);
    } catch (err) {
      failures.push(`${id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (failures.length > 0)
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `bundle peer restart failed: ${failures.join("; ")}`,
      culprit: "engine",
      retryable: true,
    });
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
  readonly withMirrorLock: Semaphore["run"];
  readonly reloadRuntime: () => RuntimeSnapshot;
  readonly onReloadWebhooks: (entries: readonly WebhookEntry[]) => Promise<void>;
  readonly onFatal: () => void;
}

interface RetryBackoff {
  readonly sha: () => string | null;
  readonly due: (sha: string | null, now: number) => boolean;
  readonly arm: (sha: string | null) => void;
  readonly fail: (now: number, event: string, err: unknown) => void;
}

const MAX_RETRY_ATTEMPTS = 5;

function createRetryBackoff(): RetryBackoff {
  const state: { sha: string | null; attempts: number; nextAt: number } = { sha: null, attempts: 0, nextAt: 0 };
  return {
    sha: () => state.sha,
    due: (sha, now) => state.sha !== sha || (state.attempts < MAX_RETRY_ATTEMPTS && now >= state.nextAt),
    arm: (sha) => {
      state.sha = sha;
      state.attempts = 0;
      state.nextAt = 0;
    },
    fail: (now, event, err) => {
      state.attempts += 1;
      state.nextAt = now + Math.min(30_000, 1_000 * 2 ** state.attempts);
      writeStderrJsonLog(event, {
        attempts: state.attempts,
        message: err instanceof Error ? err.message : String(err),
      });
    },
  };
}

interface LoopRuntime {
  bundleSha: string | null;
  resources: Readonly<Record<string, ResourceSpec>>;
  activeTick: Promise<void>;
}

async function attemptBundleReload(
  input: DaemonLoopInput,
  rt: LoopRuntime,
  bundleReload: RetryBackoff,
  peerRestart: RetryBackoff,
  currSha: string | null,
  now: number,
): Promise<void> {
  if (currSha === rt.bundleSha || !bundleReload.due(currSha, now)) return;
  if (bundleReload.sha() !== currSha) bundleReload.arm(currSha);
  try {
    const reloaded = input.reloadRuntime();
    rt.bundleSha = reloaded.activeBundleSha;
    rt.resources = reloaded.resources;
    peerRestart.arm(reloaded.activeBundleSha);
    await input.onReloadWebhooks(reloaded.webhooks);
    bundleReload.arm(null);
  } catch (err) {
    bundleReload.fail(now, "daemon_bundle_reload_error", err);
  }
}

async function attemptPeerRestart(input: DaemonLoopInput, peerRestart: RetryBackoff, now: number): Promise<void> {
  const sha = peerRestart.sha();
  if (input.supervisor === undefined || sha === null) return;
  if (!peerRestart.due(sha, now)) return;
  try {
    await restartBundlePeers(input.supervisor, readInstanceConfig(input.activeStore).servers);
    peerRestart.arm(null);
  } catch (err) {
    peerRestart.fail(now, "daemon_peer_restart_error", err);
  }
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
    onFatal,
  } = input;
  if (opts.recovery === true) {
    return { stop: () => undefined, waitActive: () => Promise.resolve() };
  }
  let lastHeartbeat = 0;
  let lastConfigSync = 0;
  let lastSweep = 0;
  let driftFatal = false;
  const peerRestart = createRetryBackoff();
  const bundleReload = createRetryBackoff();
  const rt: LoopRuntime = { bundleSha: initialBundleSha, resources: initialResources, activeTick: Promise.resolve() };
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
            if (!driftFatal) {
              driftFatal = true;
              onFatal();
            }
          }
        }
        const currSha = readRuntimeMeta(activeStore).active_bundle_sha;
        await attemptBundleReload(input, rt, bundleReload, peerRestart, currSha, now);
        await attemptPeerRestart(input, peerRestart, now);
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
