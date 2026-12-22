import {
  assertEnvMatch,
  claimMirrorOnBoot,
  disableWalAutocheckpoint,
  flushMirrorCheckpoint,
  hydrateBundleArtifacts,
  openEngineStore,
  parseRegistryJson,
  readActiveBundle,
  readInstanceConfig,
  readRuntimeMeta,
  rotateAllVaultSecrets,
  shipWalChunks,
  syncInstanceConfigForStore,
  syncVaultBackendFromInstanceFile,
} from "@capcli/engine";
import {
  type EngineStoreHandle,
  type MirrorLease,
  type ResourceSpec,
  type WebhookServerHandle,
  createCapcliError,
  parseRootConfigCore,
  parseSignalTarget,
} from "@capcli/protocol";
import { isFatalMirrorFailure } from "./daemon-loop.wire.js";
import { readOptionalTextFileAdapter, resolveCanonicalPathAdapter, writeTextFileAdapter } from "./fs.adapter.js";
import { materializeEmbeddedSdkAdapter } from "./materialize.wire.js";
import type { CaughtFailure, DaemonHandle, DaemonStartOptions, MirrorLock, WebhookEntry } from "./surface.types.js";

export const createMirrorLock = (): MirrorLock => {
  const holder = { chain: Promise.resolve() };
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = holder.chain.then(fn, fn);
    Object.assign(holder, {
      chain: next.then(
        () => undefined,
        () => undefined,
      ),
    });
    return next;
  };
};

export function loadDaemonRuntime(
  store: EngineStoreHandle,
  stateDir: string,
): {
  readonly activeBundleSha: string | null;
  readonly journalArchiveDir: string | null;
  readonly resources: Readonly<Record<string, ResourceSpec>>;
  readonly webhooks: readonly WebhookEntry[];
} {
  const bundlesDir = `${stateDir}/public/bundles`;
  const config = syncVaultBackendFromInstanceFile(store, stateDir);
  const journalArchiveDir = config.journal_archive_mode === "archive" ? `${stateDir}/private/archive` : null;
  const { meta, bundle } = readActiveBundle(store);
  if (meta.active_bundle_sha === null || bundle === null) {
    rotateAllVaultSecrets(stateDir, { backend: config.vault.backend });
    return { activeBundleSha: null, journalArchiveDir, resources: {}, webhooks: [] };
  }
  hydrateBundleArtifacts(store, meta.active_bundle_sha, `${bundlesDir}/${meta.active_bundle_sha}`);
  const registry = parseRegistryJson(bundle.registry_json);
  rotateAllVaultSecrets(stateDir, { backend: config.vault.backend });
  const webhooks: WebhookEntry[] = [];
  for (const res of Object.values(registry.resources)) {
    if (res.webhook === undefined) continue;
    const parsed = parseSignalTarget(res.webhook.target);
    const msgSpec = parsed.kind === "cell" ? registry.cells[parsed.cellId]?.messages[parsed.msgName] : undefined;
    if (msgSpec !== undefined) webhooks.push({ resource: res, targetSchema: msgSpec.schema, requireClean: msgSpec.require_clean });
  }
  return { activeBundleSha: meta.active_bundle_sha, journalArchiveDir, resources: registry.resources, webhooks };
}

export async function bootDaemonStore(
  store: EngineStoreHandle,
  opts: DaemonStartOptions,
): Promise<{ readonly activeStore: EngineStoreHandle; readonly mirrorLease: MirrorLease | undefined }> {
  assertEnvMatch(store, opts.env);
  let mirrorLease: MirrorLease | undefined;
  let activeStore = store;
  if (opts.mirrorUri !== undefined && opts.recovery !== true) {
    const root = parseRootConfigCore(readOptionalTextFileAdapter(`${opts.workspaceDir}/.capcli-root`));
    const expectedInstanceId = root !== null ? root.instance_id : readRuntimeMeta(store).instance_id;
    store.close();
    mirrorLease = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, store.dbPath, expectedInstanceId);
    activeStore = openEngineStore(store.dbPath);
    disableWalAutocheckpoint(activeStore);
  } else if (opts.mirrorUri !== undefined) {
    disableWalAutocheckpoint(activeStore);
  }
  if (resolveCanonicalPathAdapter(opts.stateDir) !== resolveCanonicalPathAdapter(`${opts.workspaceDir}/.capcli`)) {
    materializeEmbeddedSdkAdapter(`${opts.workspaceDir}/.capcli/worktree`);
    const dts = readActiveBundle(activeStore).bundle?.contracts_dts ?? "";
    if (dts.length > 0) writeTextFileAdapter(`${opts.workspaceDir}/.capcli/worktree/contracts.d.ts`, dts);
  }
  return { activeStore, mirrorLease };
}

export async function syncMirrorOnCommit(
  store: EngineStoreHandle,
  mirrorUri: string | undefined,
  mirrorState: { lease: MirrorLease | undefined },
  withMirrorLock: MirrorLock,
  force = false,
): Promise<void> {
  if (mirrorUri !== undefined && mirrorState.lease !== undefined && (force || readInstanceConfig(store).mirror_sync)) {
    await withMirrorLock(async () => {
      if (mirrorState.lease !== undefined) mirrorState.lease = await shipWalChunks({ uri: mirrorUri }, store.dbPath, mirrorState.lease);
    });
  }
}

export function createDaemonHandle(
  store: EngineStoreHandle,
  activeStore: EngineStoreHandle,
  rpcEndpoint: string,
  webhookAddr: string,
  rpcStop: () => Promise<void>,
  stopLoop: () => void,
  waitActive: () => Promise<void>,
  webhookRef: { current: WebhookServerHandle | undefined },
  mirrorUri: string | undefined,
  mirrorState: { lease: MirrorLease | undefined; failure: CaughtFailure | undefined },
  withMirrorLock: MirrorLock,
): DaemonHandle {
  let resolveStopped: (() => void) | undefined;
  const stoppedPromise = new Promise<void>((resolve) => {
    resolveStopped = resolve;
  });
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
        await withMirrorLock(async () => {
          if (mirrorUri !== undefined && mirrorState.lease !== undefined && !isFatalMirrorFailure(mirrorState.failure)) {
            mirrorState.lease = await flushMirrorCheckpoint({ uri: mirrorUri }, activeStore.dbPath, mirrorState.lease);
          }
        });
      } finally {
        await webhookRef.current?.stop();
        if (activeStore !== store) activeStore.close();
        resolveStopped?.();
      }
      if (mirrorState.failure !== undefined) {
        const msg = mirrorState.failure.kind === "capcli" ? mirrorState.failure.diagnostic.remedy : mirrorState.failure.message;
        throw createCapcliError(
          mirrorState.failure.kind === "capcli" ? mirrorState.failure.diagnostic.code : "E_IO_UPSTREAM",
          msg,
          "engine",
        );
      }
      if (tickErr !== undefined) throw tickErr;
    },
    waitUntilStopped: () => stoppedPromise,
  };
}

export function prepareDaemonBoot(
  store: EngineStoreHandle,
  opts: DaemonStartOptions,
  mirrorUri: string | undefined,
): { readonly prevHeartbeatTs: number; readonly mirrorUri: string | undefined; readonly effectiveOpts: DaemonStartOptions } {
  const prevHeartbeatTs = readRuntimeMeta(store).heartbeat_ts;
  syncInstanceConfigForStore(store);
  return { prevHeartbeatTs, mirrorUri, effectiveOpts: { ...opts, mirrorUri } };
}
