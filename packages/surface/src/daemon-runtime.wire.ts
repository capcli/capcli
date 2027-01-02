import {
  type EngineStore,
  type MirrorBinding,
  type MirrorTarget,
  type S3Deps,
  type ServerSupervisor,
  assertEnvMatch,
  assertInstanceConfigNoDrift,
  claimMirrorOnBoot,
  clearHeartbeat,
  disableWalAutocheckpoint,
  flushMirrorCheckpoint,
  openEngineStore,
  readActiveBundle,
  readInstanceConfig,
  readRuntimeMeta,
  readS3CredentialsFromEnv,
  refreshMirrorHeartbeat,
  runDispatchTick,
  runLifecycleSweep,
  shipMirrorForWrite,
  shipWalChunks,
  touchHeartbeat,
} from "@capcli/engine";
import type { RuntimeSnapshot } from "@capcli/engine";
import {
  type CapcliVerb,
  type CaughtFailure,
  DiagCode,
  FROZEN_LIMITS,
  type MirrorLease,
  type ResourceSpec,
  type Semaphore,
  type ServerConfig,
  type VerbResult,
  type WebhookEntry,
  assertMirrorUri,
  parseRootConfig,
} from "@capcli/protocol";
import { afterMs, nowMs, readEnvVar, readOptionalTextFile, resolveCanonicalPath, writeStderrJsonLog, writeTextFile } from "@capcli/runtime";
import { materializeEmbeddedSdk } from "./assets.wire.js";
import { engineOptionsFor } from "./bus.wire.js";
import { fail, resolveMirrorUriCore, verbOk } from "./policy.core.js";
import type { DaemonHandle, DaemonStartOptions } from "./surface.types.js";
import { classifySyncError } from "./sync.core.js";

export async function bootDaemonStore(
  store: EngineStore,
  opts: DaemonStartOptions,
): Promise<{ readonly activeStore: EngineStore; readonly mirrorLease: MirrorLease | undefined }> {
  assertEnvMatch(store, opts.env);
  let mirrorLease: MirrorLease | undefined;
  let activeStore = store;
  if (opts.mirror_uri !== undefined && opts.recovery !== true) {
    const root = parseRootConfig(readOptionalTextFile(`${opts.workspace_dir}/.capcli-root`));
    const expectedInstanceId = root !== null ? root.instance_id : readRuntimeMeta(store).instance_id;
    store.close();
    mirrorLease = await claimMirrorOnBoot(
      { uri: opts.mirror_uri, sync: false },
      store.db_path,
      expectedInstanceId,
      nowMs(),
      createS3Deps(),
    );
    activeStore = openEngineStore(store.db_path, {
      kind: "existing",
      workspace_dir: opts.workspace_dir,
      state_dir: opts.state_dir,
      requested_env: opts.env,
    });
  }
  try {
    if (opts.mirror_uri !== undefined) disableWalAutocheckpoint(activeStore);
    if (resolveCanonicalPath(opts.state_dir) !== resolveCanonicalPath(`${opts.workspace_dir}/.capcli`)) {
      materializeEmbeddedSdk(`${opts.workspace_dir}/.capcli/worktree`);
      const dts = readActiveBundle(activeStore).bundle?.contracts_dts ?? "";
      if (dts.length > 0) writeTextFile(`${opts.workspace_dir}/.capcli/worktree/contracts.d.ts`, dts);
    }
  } catch (err) {
    if (activeStore !== store) activeStore.close();
    throw err;
  }
  return { activeStore, mirrorLease };
}

export function closeDaemonStoreQuietly(store: EngineStore, activeStore: EngineStore): void {
  try {
    clearHeartbeat(activeStore);
  } catch {
    void 0;
  }
  if (activeStore !== store) activeStore.close();
}

interface DaemonHandleInput {
  readonly store: EngineStore;
  readonly activeStore: EngineStore;
  readonly rpc_endpoint: string;
  readonly webhook_addr: string;
  readonly rpcStop: () => Promise<void>;
  readonly stopLoop: () => void;
  readonly waitActive: () => Promise<void>;
  readonly stopWebhooks: () => Promise<void>;
  readonly mirror_uri: string | undefined;
  readonly mirror: MirrorController;
  readonly withMirrorLock: Semaphore["run"];
}

export function createDaemonHandle(input: DaemonHandleInput): DaemonHandle {
  const {
    store,
    activeStore,
    rpc_endpoint,
    webhook_addr,
    rpcStop,
    stopLoop,
    waitActive,
    stopWebhooks,
    mirror_uri: mirrorUri,
    mirror,
    withMirrorLock,
  } = input;
  const { promise: stoppedPromise, resolve: resolveStopped } = Promise.withResolvers<void>();
  let stopped = false;
  return {
    rpc_endpoint: rpc_endpoint,
    webhook_addr: webhook_addr,
    stop: async () => {
      if (stopped) return stoppedPromise;
      stopped = true;
      stopLoop();
      let tickErr: Error | undefined;
      try {
        await rpcStop();
        try {
          await waitActive();
        } catch (err) {
          if (err instanceof Error) tickErr = err;
        }
        await flushMirrorOnStop(activeStore, mirrorUri, mirror, withMirrorLock);
      } finally {
        try {
          await stopWebhooks();
        } finally {
          closeDaemonStoreQuietly(store, activeStore);
          resolveStopped();
        }
      }
      const failure = mirror.failure();
      if (failure !== undefined) {
        const msg = failure.kind === "capcli" ? failure.diagnostic.remedy : failure.message;
        fail(failure.kind === "capcli" ? failure.diagnostic.code : DiagCode.E_IO_UPSTREAM, msg, { culprit: "engine" });
      }
      if (tickErr !== undefined) throw tickErr;
    },
    wait_until_stopped: () => stoppedPromise,
  };
}

export function prepareDaemonBoot(
  store: EngineStore,
  opts: DaemonStartOptions,
  mirrorUri: string | undefined,
): { readonly prevHeartbeatTs: number; readonly mirror_uri: string | undefined; readonly effectiveOpts: DaemonStartOptions } {
  const prevHeartbeatTs = readRuntimeMeta(store).heartbeat_ts;
  assertInstanceConfigNoDrift(store, opts.state_dir);
  return { prevHeartbeatTs, mirror_uri: mirrorUri, effectiveOpts: { ...opts, mirror_uri: mirrorUri } };
}

export async function restartBundlePeers(supervisor: ServerSupervisor, servers: readonly ServerConfig[]): Promise<void> {
  const ids = ["io", "sql_view", ...servers.map((server) => server.id)];
  const failures: string[] = [];
  for (const id of [...new Set(ids)]) {
    if (supervisor.server_config(id) === undefined) continue;
    try {
      await supervisor.restart_server(id);
    } catch (err) {
      failures.push(`${id}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (failures.length > 0)
    fail(DiagCode.E_IO_UPSTREAM, `bundle peer restart failed: ${failures.join("; ")}`, { culprit: "engine", retryable: true });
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
      writeStderrJsonLog(event, { attempts: state.attempts, message: err instanceof Error ? err.message : String(err) });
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
    rt.bundleSha = reloaded.active_bundle_sha;
    rt.resources = reloaded.resources;
    peerRestart.arm(reloaded.active_bundle_sha);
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

export interface DaemonLoopHandle {
  readonly stop: () => void;
  readonly waitActive: () => Promise<void>;
}

export function startDaemonLoop(input: DaemonLoopInput): DaemonLoopHandle {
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
            assertInstanceConfigNoDrift(activeStore, opts.state_dir);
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
        const mirrorUri = opts.mirror_uri;
        const activeMirror = () => mirror.activeMirror(mirrorUri);
        await runDispatchTick(
          activeStore,
          bundleDir,
          now,
          undefined,
          engineOptionsFor(activeStore, opts.state_dir, supervisor, activeMirror()),
        );
        if (mirrorUri !== undefined && mirror.lease() !== undefined) {
          await withMirrorLock(async () => {
            let lease = mirror.lease();
            if (lease === undefined) return;
            lease = await shipWalChunks({ uri: mirrorUri }, activeStore.db_path, lease, now, mirror.s3Deps());
            if (lease.head.wal_bytes >= FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES)
              lease = await flushMirrorCheckpoint({ uri: mirrorUri }, activeStore.db_path, lease, now, mirror.s3Deps());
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
      writeStderrJsonLog("daemon_heartbeat_error", { message: failure.kind === "capcli" ? failure.diagnostic.remedy : failure.message });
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

export interface MirrorController {
  readonly lease: () => MirrorLease | undefined;
  readonly failure: () => CaughtFailure | undefined;
  readonly setLease: (lease: MirrorLease) => void;
  readonly adoptLease: (lease: MirrorLease | undefined) => void;
  readonly recordFailure: (failure: CaughtFailure) => void;
  readonly s3Deps: () => S3Deps;
  readonly target: (mirrorUri: string) => MirrorTarget;
  readonly activeMirror: (mirrorUri: string | undefined) => MirrorBinding | undefined;
  readonly hasFatalFailure: () => boolean;
}

export function isFatalMirrorFailure(failure: CaughtFailure | undefined): boolean {
  if (failure === undefined || failure.kind !== "capcli") return false;
  return failure.diagnostic.code === DiagCode.E_MIRROR_FENCED || failure.diagnostic.code === DiagCode.E_MIRROR_IO;
}

export function createS3Deps(): S3Deps {
  return { credentials: readS3CredentialsFromEnv(), now_ms: nowMs };
}

export function createMirrorController(initialLease: MirrorLease | undefined): MirrorController {
  const state: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined; s3: S3Deps | undefined } = {
    lease: initialLease,
    failure: undefined,
    s3: undefined,
  };
  const s3Deps = (): S3Deps => {
    if (state.s3 === undefined) state.s3 = createS3Deps();
    return state.s3;
  };
  const setLease = (lease: MirrorLease): void => {
    state.lease = lease;
  };
  return {
    lease: () => state.lease,
    failure: () => state.failure,
    setLease,
    adoptLease: (lease) => {
      if (lease !== undefined) state.lease = lease;
    },
    recordFailure: (failure) => {
      state.failure = failure;
    },
    s3Deps,
    target: (mirrorUri) => ({ config: { uri: mirrorUri }, s3: s3Deps() }),
    activeMirror: (mirrorUri) =>
      mirrorUri !== undefined && state.lease !== undefined
        ? { config: { uri: mirrorUri }, lease: state.lease, s3: s3Deps(), onLease: setLease }
        : undefined,
    hasFatalFailure: () => isFatalMirrorFailure(state.failure),
  };
}

export async function shipMirrorWriteVerbResult(input: {
  readonly store: EngineStore;
  readonly mirror: MirrorBinding | undefined;
  readonly lease: MirrorLease | undefined;
  readonly verb: CapcliVerb;
  readonly data: VerbResult["data"];
  readonly next_command: string;
}): Promise<VerbResult> {
  await shipMirrorForWrite(input.store, input.mirror, nowMs(), input.lease);
  return verbOk(input.verb, input.data, input.next_command, { state_modified: true });
}

export function resolveWorkspaceMirror(workspace_dir: string, explicitMirror?: string): string | undefined {
  const chosen = resolveMirrorUriCore(explicitMirror, readEnvVar("CAPCLI_MIRROR"), readOptionalTextFile(`${workspace_dir}/.capcli-root`));
  return chosen === undefined ? undefined : assertMirrorUri(chosen);
}
export async function syncMirrorOnCommit(
  store: EngineStore,
  mirrorUri: string | undefined,
  mirror: MirrorController,
  withMirrorLock: Semaphore["run"],
  force = false,
): Promise<void> {
  if (mirrorUri !== undefined && mirror.lease() !== undefined && (force || readInstanceConfig(store).mirror_sync)) {
    await withMirrorLock(async () => {
      const lease = mirror.lease();
      if (lease !== undefined) mirror.setLease(await shipWalChunks({ uri: mirrorUri }, store.db_path, lease, nowMs(), mirror.s3Deps()));
    });
  }
}

export async function flushMirrorOnStop(
  activeStore: EngineStore,
  mirrorUri: string | undefined,
  mirror: MirrorController,
  withMirrorLock: Semaphore["run"],
): Promise<void> {
  await withMirrorLock(async () => {
    const lease = mirror.lease();
    if (mirrorUri !== undefined && lease !== undefined && !mirror.hasFatalFailure()) {
      mirror.setLease(await flushMirrorCheckpoint({ uri: mirrorUri }, activeStore.db_path, lease, nowMs(), mirror.s3Deps()));
    }
  });
}

export function startDispatchInterval<T>(
  tick: (nowMs: number) => Promise<T>,
  intervalMs: number,
  onError: (failure: CaughtFailure) => void,
): () => void {
  let inFlight = false;
  let stopped = false;
  let handle: { readonly cancel: () => void } | null = null;
  const schedule = (): void => {
    handle = afterMs(intervalMs, () => {
      if (stopped) return;
      schedule();
      if (inFlight) return;
      inFlight = true;
      void tick(nowMs())
        .catch((err: unknown) => {
          onError(classifySyncError(err, err instanceof Error ? err.message : String(err)));
        })
        .finally(() => {
          inFlight = false;
        });
    });
  };
  schedule();
  return () => {
    stopped = true;
    handle?.cancel();
  };
}
