import { assertInstanceConfigNoDrift, readActiveRegistry, readInstanceConfig } from "@capcli/engine";
import type { EngineStore } from "@capcli/engine";
import {
  assertEnvMatch,
  claimMirrorOnBoot,
  clearHeartbeat,
  disableWalAutocheckpoint,
  readActiveBundle,
  readRuntimeMeta,
} from "@capcli/engine";
import { DiagCode, type MirrorLease, type WebhookServerHandle, createCapcliError, parseRootConfig } from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import { readOptionalTextFile, resolveCanonicalPath, writeTextFile } from "@capcli/runtime";
import { materializeEmbeddedSdk } from "./materialize.wire.js";
import { createS3Deps } from "./mirror-controller.wire.js";
import type { MirrorController } from "./mirror-controller.wire.js";
import { flushMirrorOnStop } from "./mirror-sync.wire.js";
import { hydrateBundleDir, openExistingSurfaceStore } from "./store.wire.js";
import type { DaemonHandle, DaemonRuntimeSnapshot, DaemonStartOptions, MirrorLock } from "./surface.types.js";
import { collectWebhookEntriesCore } from "./webhook-entries.core.js";

export function loadDaemonRuntime(store: EngineStore, stateDir: string): DaemonRuntimeSnapshot {
  const bundlesDir = `${stateDir}/public/bundles`;
  const config = readInstanceConfig(store);
  const journalArchiveDir = config.journal_archive_mode === "archive" ? `${stateDir}/private/archive` : null;
  const { meta, bundle } = readActiveBundle(store);
  void config;
  if (meta.active_bundle_sha === null || bundle === null) {
    return { activeBundleSha: null, journalArchiveDir, resources: {}, webhooks: [] };
  }
  hydrateBundleDir(store, meta.active_bundle_sha, `${bundlesDir}/${meta.active_bundle_sha}`);
  const registry = readActiveRegistry(store);
  if (registry === null) return { activeBundleSha: null, journalArchiveDir, resources: {}, webhooks: [] };
  return {
    activeBundleSha: meta.active_bundle_sha,
    journalArchiveDir,
    resources: registry.resources,
    webhooks: collectWebhookEntriesCore(registry),
  };
}

export async function bootDaemonStore(
  store: EngineStore,
  opts: DaemonStartOptions,
): Promise<{ readonly activeStore: EngineStore; readonly mirrorLease: MirrorLease | undefined }> {
  assertEnvMatch(store, opts.env);
  let mirrorLease: MirrorLease | undefined;
  let activeStore = store;
  if (opts.mirrorUri !== undefined && opts.recovery !== true) {
    const root = parseRootConfig(readOptionalTextFile(`${opts.workspaceDir}/.capcli-root`));
    const expectedInstanceId = root !== null ? root.instance_id : readRuntimeMeta(store).instance_id;
    store.close();
    mirrorLease = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, store.dbPath, expectedInstanceId, nowMs(), createS3Deps());
    activeStore = openExistingSurfaceStore({ storePath: store.dbPath, ...opts, requestedEnv: opts.env });
  }
  try {
    if (opts.mirrorUri !== undefined) disableWalAutocheckpoint(activeStore);
    if (resolveCanonicalPath(opts.stateDir) !== resolveCanonicalPath(`${opts.workspaceDir}/.capcli`)) {
      materializeEmbeddedSdk(`${opts.workspaceDir}/.capcli/worktree`);
      const dts = readActiveBundle(activeStore).bundle?.contracts_dts ?? "";
      if (dts.length > 0) writeTextFile(`${opts.workspaceDir}/.capcli/worktree/contracts.d.ts`, dts);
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
  readonly rpcEndpoint: string;
  readonly webhookAddr: string;
  readonly rpcStop: () => Promise<void>;
  readonly stopLoop: () => void;
  readonly waitActive: () => Promise<void>;
  readonly webhookRef: { current: WebhookServerHandle | undefined };
  readonly mirrorUri: string | undefined;
  readonly mirror: MirrorController;
  readonly withMirrorLock: MirrorLock;
}

export function createDaemonHandle(input: DaemonHandleInput): DaemonHandle {
  const { store, activeStore, rpcEndpoint, webhookAddr, rpcStop, stopLoop, waitActive, webhookRef, mirrorUri, mirror, withMirrorLock } =
    input;
  const { promise: stoppedPromise, resolve: resolveStopped } = Promise.withResolvers<void>();
  let stopped = false;
  return {
    rpcEndpoint,
    webhookAddr,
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
          await webhookRef.current?.stop();
        } finally {
          closeDaemonStoreQuietly(store, activeStore);
          resolveStopped();
        }
      }
      const failure = mirror.failure();
      if (failure !== undefined) {
        const msg = failure.kind === "capcli" ? failure.diagnostic.remedy : failure.message;
        throw createCapcliError({
          code: failure.kind === "capcli" ? failure.diagnostic.code : DiagCode.E_IO_UPSTREAM,
          remedy: msg,
          culprit: "engine",
        });
      }
      if (tickErr !== undefined) throw tickErr;
    },
    waitUntilStopped: () => stoppedPromise,
  };
}

export function prepareDaemonBoot(
  store: EngineStore,
  opts: DaemonStartOptions,
  mirrorUri: string | undefined,
): { readonly prevHeartbeatTs: number; readonly mirrorUri: string | undefined; readonly effectiveOpts: DaemonStartOptions } {
  const prevHeartbeatTs = readRuntimeMeta(store).heartbeat_ts;
  assertInstanceConfigNoDrift(store, opts.stateDir);
  return { prevHeartbeatTs, mirrorUri, effectiveOpts: { ...opts, mirrorUri } };
}
