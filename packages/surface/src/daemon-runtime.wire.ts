import {
  type EngineStore,
  assertEnvMatch,
  assertInstanceConfigNoDrift,
  claimMirrorOnBoot,
  clearHeartbeat,
  disableWalAutocheckpoint,
  openEngineStore,
  readActiveBundle,
  readActiveRegistry,
  readEngineMetricsSnapshot,
  readInstanceConfig,
  readRuntimeMeta,
} from "@capcli/engine";
import { loadStagedBundle } from "@capcli/governance";
import {
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type MirrorLease,
  type RegistryJson,
  type ResolvedViewSpec,
  type Semaphore,
  type ViewSpec,
  type WebhookEntry,
  type WebhookServerHandle,
  createCapcliError,
  decodeUtf8,
  objectEntries,
  objectValues,
  parseRootConfig,
  parseSignalTarget,
} from "@capcli/protocol";
import { fileExists, joinPath, nowMs, readOptionalTextFile, resolveCanonicalPath, writeTextFile } from "@capcli/runtime";
import { buildViewDefinition } from "@capcli/sql-view-server";
import { getDefaultViewEntryCore, getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core.js";
import { materializeEmbeddedSdk } from "./materialize.wire.js";
import { renderPrometheusMetrics } from "./metrics.core.js";
import { type MirrorController, createS3Deps } from "./mirror-controller.wire.js";
import { flushMirrorOnStop } from "./mirror-sync.wire.js";
import { hydrateBundleDir } from "./store.wire.js";
import type { DaemonHandle, DaemonStartOptions, RuntimeSnapshot } from "./surface.types.js";

function webhookEntriesOf(registry: RegistryJson | null): readonly WebhookEntry[] {
  const entries: WebhookEntry[] = [];
  for (const res of objectValues(registry?.resources ?? {})) {
    if (res.webhook === undefined) continue;
    const parsed = parseSignalTarget(res.webhook.target);
    const msgSpec = parsed.kind === "cell" ? registry?.cells[parsed.cellId]?.messages[parsed.msgName] : undefined;
    if (msgSpec !== undefined) entries.push({ resource: res, target_schema: msgSpec.schema, require_clean: msgSpec.require_clean });
  }
  return entries;
}

function viewDefsOf(
  registryViews: Readonly<Record<string, ViewSpec>>,
  cellJsFiles: Readonly<Record<string, Uint8Array>>,
): Readonly<Record<string, ResolvedViewSpec>> {
  const defs: Record<string, ResolvedViewSpec> = {};
  for (const [viewId, entry] of objectEntries(registryViews)) {
    const bundleSql = cellJsFiles[`views/${viewId}.sql`];
    if (bundleSql !== undefined && bundleSql.byteLength > 0) {
      defs[viewId] = buildViewDefinition(viewId, decodeUtf8(bundleSql), entry);
    } else if (isDefaultViewIdCore(viewId)) {
      defs[viewId] = buildViewDefinition(viewId, getDefaultViewsSqlCore()[viewId], entry);
    } else {
      throw createCapcliError({
        code: DiagCode.E_SCHEMA_DRIFT,
        remedy: `active bundle view ${viewId} has no verified views/${viewId}.sql; refusing disk fallback`,
        culprit: "engine",
      });
    }
  }
  for (const viewId of Object.keys(getDefaultViewsSqlCore())) {
    if (defs[viewId] !== undefined || !isDefaultViewIdCore(viewId)) continue;
    defs[viewId] = buildViewDefinition(viewId, getDefaultViewsSqlCore()[viewId], getDefaultViewEntryCore(viewId));
  }
  return defs;
}

export function loadRuntimeSnapshot(
  store: EngineStore,
  stateDir: string,
  opts?: { readonly hydrate?: boolean | undefined },
): RuntimeSnapshot {
  const instance = readInstanceConfig(store);
  const journalArchiveDir = instance.journal_archive_mode === "archive" ? `${stateDir}/private/archive` : null;
  const { meta, bundle } = readActiveBundle(store);
  const activeBundleSha = meta.active_bundle_sha !== null && bundle !== null ? meta.active_bundle_sha : null;
  if (activeBundleSha !== null && opts?.hydrate !== false)
    hydrateBundleDir(store, activeBundleSha, `${stateDir}/public/bundles/${activeBundleSha}`);
  const registry = activeBundleSha !== null ? readActiveRegistry(store) : null;
  const staged = activeBundleSha === null ? null : loadStagedBundle(joinPath(stateDir, "public", "bundles"), activeBundleSha, instance.env);
  const resources = registry?.resources ?? {};
  return {
    activeBundleSha: registry === null ? null : activeBundleSha,
    journalArchiveDir,
    instance,
    endpoints: instance.endpoints,
    simMode: instance.sim.mode,
    env: instance.env,
    resources,
    maxWorkers: instance.max_workers,
    limits: registry?.limits ?? DEFAULT_SYSTEM_LIMITS,
    vaultBackend: instance.vault.backend,
    vaultRefs: objectValues(resources).flatMap((res) => res.vault_refs ?? []),
    webhooks: webhookEntriesOf(registry),
    viewDefs: viewDefsOf(registry?.views ?? {}, staged?.cell_js_files ?? {}),
    dbPath: store.dbPath,
  };
}

export function loadRuntimeSnapshotFromStateDir(stateDir: string): RuntimeSnapshot {
  const store = openEngineStore(joinPath(stateDir, "private", "capcli.db"), { kind: "readonly", stateDir });
  try {
    return loadRuntimeSnapshot(store, stateDir, { hydrate: false });
  } finally {
    store.close();
  }
}

export function renderReadonlySvcMetrics(dbPath: string): string {
  if (!fileExists(dbPath))
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `svc metrics snapshot unavailable: daemon store ${dbPath} does not exist; run capcli init and capcli up`,
      culprit: "engine",
      retryable: true,
      nextCommand: "capcli up",
    });
  const store = openEngineStore(dbPath, { kind: "readonly" });
  try {
    return renderPrometheusMetrics(readEngineMetricsSnapshot(store));
  } finally {
    store.close();
  }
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
    activeStore = openEngineStore(store.dbPath, {
      kind: "existing",
      workspaceDir: opts.workspaceDir,
      stateDir: opts.stateDir,
      requestedEnv: opts.env,
    });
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
  readonly withMirrorLock: Semaphore["run"];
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
