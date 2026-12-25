import {
  assertEnvMatch,
  claimMirrorOnBoot,
  clearHeartbeat,
  disableWalAutocheckpoint,
  readActiveBundle,
  readRuntimeMeta,
  rotateVaultSecrets,
  syncInstanceConfigForStore,
  syncInstanceConfigFromFile,
} from "@capcli/engine";
import { parseRegistryJsonCore } from "@capcli/governance";
import {
  DiagCode,
  type MirrorLease,
  type ResourceSpec,
  type WebhookServerHandle,
  createCapcliError,
  objectValues,
  parseRootConfig,
  parseSignalTarget,
} from "@capcli/protocol";
import { nowMs } from "@capcli/runtime";
import { readOptionalTextFile, resolveCanonicalPath, writeTextFile } from "@capcli/runtime";
import { materializeEmbeddedSdk } from "./materialize.wire.js";
import { createS3Deps } from "./mirror-controller.wire.js";
import type { MirrorController } from "./mirror-controller.wire.js";
import { flushMirrorOnStop } from "./mirror-sync.wire.js";
import { type SurfaceStore, hydrateBundleDir, openSurfaceStore } from "./store.wire.js";
import type { DaemonHandle, DaemonStartOptions, MirrorLock, WebhookEntry } from "./surface.types.js";

export function loadDaemonRuntime(
  store: SurfaceStore,
  stateDir: string,
): {
  readonly activeBundleSha: string | null;
  readonly journalArchiveDir: string | null;
  readonly resources: Readonly<Record<string, ResourceSpec>>;
  readonly webhooks: readonly WebhookEntry[];
} {
  const bundlesDir = `${stateDir}/public/bundles`;
  const config = syncInstanceConfigFromFile(store, stateDir);
  const journalArchiveDir = config.journal_archive_mode === "archive" ? `${stateDir}/private/archive` : null;
  const { meta, bundle } = readActiveBundle(store);
  if (meta.active_bundle_sha === null || bundle === null) {
    rotateVaultSecrets(null, stateDir, { backend: config.vault.backend }, store.caches.vaultCache);
    return { activeBundleSha: null, journalArchiveDir, resources: {}, webhooks: [] };
  }
  hydrateBundleDir(store, meta.active_bundle_sha, `${bundlesDir}/${meta.active_bundle_sha}`);
  const registry = parseRegistryJsonCore(bundle.registry_json);
  rotateVaultSecrets(null, stateDir, { backend: config.vault.backend }, store.caches.vaultCache);
  const webhooks: WebhookEntry[] = [];
  for (const res of objectValues(registry.resources)) {
    if (res.webhook === undefined) continue;
    const parsed = parseSignalTarget(res.webhook.target);
    const msgSpec = parsed.kind === "cell" ? registry.cells[parsed.cellId]?.messages[parsed.msgName] : undefined;
    if (msgSpec !== undefined) webhooks.push({ resource: res, targetSchema: msgSpec.schema, requireClean: msgSpec.require_clean });
  }
  return { activeBundleSha: meta.active_bundle_sha, journalArchiveDir, resources: registry.resources, webhooks };
}

export async function bootDaemonStore(
  store: SurfaceStore,
  opts: DaemonStartOptions,
): Promise<{ readonly activeStore: SurfaceStore; readonly mirrorLease: MirrorLease | undefined }> {
  assertEnvMatch(store, opts.env);
  let mirrorLease: MirrorLease | undefined;
  let activeStore = store;
  if (opts.mirrorUri !== undefined && opts.recovery !== true) {
    const root = parseRootConfig(readOptionalTextFile(`${opts.workspaceDir}/.capcli-root`));
    const expectedInstanceId = root !== null ? root.instance_id : readRuntimeMeta(store).instance_id;
    store.close();
    mirrorLease = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, store.dbPath, expectedInstanceId, nowMs(), createS3Deps());
    activeStore = openSurfaceStore({
      dbPath: store.dbPath,
      policy: "existing",
      workspaceDir: opts.workspaceDir,
      stateDir: opts.stateDir,
      requestedEnv: opts.env,
    });
    disableWalAutocheckpoint(activeStore);
  } else if (opts.mirrorUri !== undefined) {
    disableWalAutocheckpoint(activeStore);
  }
  if (resolveCanonicalPath(opts.stateDir) !== resolveCanonicalPath(`${opts.workspaceDir}/.capcli`)) {
    materializeEmbeddedSdk(`${opts.workspaceDir}/.capcli/worktree`);
    const dts = readActiveBundle(activeStore).bundle?.contracts_dts ?? "";
    if (dts.length > 0) writeTextFile(`${opts.workspaceDir}/.capcli/worktree/contracts.d.ts`, dts);
  }
  return { activeStore, mirrorLease };
}

interface DaemonHandleInput {
  readonly store: SurfaceStore;
  readonly activeStore: SurfaceStore;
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
        await webhookRef.current?.stop();
        try {
          clearHeartbeat(activeStore);
        } catch {
          void 0;
        }
        if (activeStore !== store) activeStore.close();
        resolveStopped();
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
  store: SurfaceStore,
  opts: DaemonStartOptions,
  mirrorUri: string | undefined,
): { readonly prevHeartbeatTs: number; readonly mirrorUri: string | undefined; readonly effectiveOpts: DaemonStartOptions } {
  const prevHeartbeatTs = readRuntimeMeta(store).heartbeat_ts;
  syncInstanceConfigForStore(store);
  return { prevHeartbeatTs, mirrorUri, effectiveOpts: { ...opts, mirrorUri } };
}
