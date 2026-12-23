import {
  assertEnvMatch,
  claimMirrorOnBoot,
  clearHeartbeat,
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
import { DiagCode, objectValues } from "@capcli/protocol";
import {
  type EngineStoreHandle,
  type MirrorLease,
  type ResourceSpec,
  type WebhookServerHandle,
  createCapcliError,
  parseRootConfig,
  parseSignalTarget,
} from "@capcli/protocol";
import { readOptionalTextFile, resolveCanonicalPath, writeTextFile } from "@capcli/runtime";
import { materializeEmbeddedSdk } from "./materialize.wire.js";
import type { MirrorController } from "./mirror-controller.wire.js";
import type { DaemonHandle, DaemonStartOptions, MirrorLock, WebhookEntry } from "./surface.types.js";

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
  for (const res of objectValues(registry.resources)) {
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
    const root = parseRootConfig(readOptionalTextFile(`${opts.workspaceDir}/.capcli-root`));
    const expectedInstanceId = root !== null ? root.instance_id : readRuntimeMeta(store).instance_id;
    store.close();
    mirrorLease = await claimMirrorOnBoot({ uri: opts.mirrorUri, sync: false }, store.dbPath, expectedInstanceId);
    activeStore = openEngineStore(store.dbPath);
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

export async function syncMirrorOnCommit(
  store: EngineStoreHandle,
  mirrorUri: string | undefined,
  mirror: MirrorController,
  withMirrorLock: MirrorLock,
  force = false,
): Promise<void> {
  if (mirrorUri !== undefined && mirror.lease() !== undefined && (force || readInstanceConfig(store).mirror_sync)) {
    await withMirrorLock(async () => {
      const lease = mirror.lease();
      if (lease !== undefined) mirror.setLease(await shipWalChunks({ uri: mirrorUri }, store.dbPath, lease));
    });
  }
}

interface DaemonHandleInput {
  readonly store: EngineStoreHandle;
  readonly activeStore: EngineStoreHandle;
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
          const lease = mirror.lease();
          if (mirrorUri !== undefined && lease !== undefined && !mirror.hasFatalFailure()) {
            mirror.setLease(await flushMirrorCheckpoint({ uri: mirrorUri }, activeStore.dbPath, lease));
          }
        });
      } finally {
        await webhookRef.current?.stop();
        try {
          clearHeartbeat(activeStore);
        } catch {
          void 0;
        }
        if (activeStore !== store) activeStore.close();
        resolveStopped?.();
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
  store: EngineStoreHandle,
  opts: DaemonStartOptions,
  mirrorUri: string | undefined,
): { readonly prevHeartbeatTs: number; readonly mirrorUri: string | undefined; readonly effectiveOpts: DaemonStartOptions } {
  const prevHeartbeatTs = readRuntimeMeta(store).heartbeat_ts;
  syncInstanceConfigForStore(store);
  return { prevHeartbeatTs, mirrorUri, effectiveOpts: { ...opts, mirrorUri } };
}
