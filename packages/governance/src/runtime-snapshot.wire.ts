import {
  type EngineStore,
  hydrateBundleArtifacts,
  openEngineStore,
  readActiveBundle,
  readActiveRegistry,
  readInstanceConfig,
} from "@capcli/engine";
import {
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type InstanceConfig,
  type RegistryJson,
  type ResolvedViewSpec,
  type ResourceSpec,
  type SimMode,
  type SystemLimits,
  type VaultBackend,
  type VaultRef,
  type ViewSpec,
  type WebhookEntry,
  canonicalizeJcs,
  cmpLex,
  decodeUtf8,
  failCore,
  isArrayOf,
  isJcsObject,
  objectEntries,
  objectValues,
  parseJcs,
  parseSignalTarget,
  utf8Bytes,
} from "@capcli/protocol";
import { joinPath } from "@capcli/runtime";
import { buildViewDefinition } from "@capcli/sql-view-server";
import { resolveBundleTrust, verifyBundleFiles } from "./bundle-trust.wire.js";
import { loadStagedBundle } from "./bundle.wire.js";
import { getDefaultViewEntryCore, getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core.js";

export interface RuntimeSnapshot extends Pick<InstanceConfig, "endpoints" | "env"> {
  readonly activeBundleSha: string | null;
  readonly journalArchiveDir: string | null;
  readonly instance: InstanceConfig;
  readonly simMode: SimMode;
  readonly resources: Readonly<Record<string, ResourceSpec>>;
  readonly maxWorkers: number;
  readonly limits: SystemLimits;
  readonly vaultBackend: VaultBackend;
  readonly vaultRefs: readonly VaultRef[];
  readonly webhooks: readonly WebhookEntry[];
  readonly viewDefs: Readonly<Record<string, ResolvedViewSpec>>;
  readonly dbPath: string;
}

const RESERVED_BUNDLE_FILES: readonly string[] = ["registry.json", "contracts.d.ts", "vault_refs.json", "bundle.sig.json"];

const vaultRefsOfRegistryJson = (registryJson: string): readonly string[] => {
  const parsed: unknown = parseJcs(registryJson);
  if (!isJcsObject(parsed)) return [];
  const resources = parsed["resources"];
  if (!isJcsObject(resources)) return [];
  const refs = objectValues(resources).flatMap((resource) => {
    if (!isJcsObject(resource)) return [];
    const vaultRefs = resource["vault_refs"];
    return isArrayOf(vaultRefs) ? vaultRefs.filter((ref): ref is string => typeof ref === "string") : [];
  });
  return [...new Set(refs)].sort(cmpLex);
};

const assertArtifactMatchesDb = (name: string, artifact: Uint8Array | undefined, expected: Uint8Array): void => {
  if (artifact === undefined) return;
  if (artifact.byteLength === expected.byteLength && artifact.every((byte, i) => byte === expected[i])) return;
  failCore(
    DiagCode.E_SCHEMA_DRIFT,
    `bundle artifact ${name} does not match the DB registry row; refusing hydrate of tampered bundle bytes`,
    "engine",
  );
};

export function hydrateBundleDir(store: EngineStore, bundleSha: string, destDir: string): string {
  return hydrateBundleArtifacts(store, bundleSha, destDir, ({ bundle, files, stateDir, storedEnv, fileEnv }) => {
    if (storedEnv === undefined || (fileEnv !== undefined && storedEnv !== fileEnv))
      failCore(
        DiagCode.E_ENV_MISMATCH,
        "instance_config_json env and instance.json env disagree or are unreadable; refusing hydrate under an unverified env",
        "caller",
      );
    const registryBytes = utf8Bytes(bundle.registry_json);
    const contractsBytes = utf8Bytes(bundle.contracts_dts);
    const vaultRefsBytes = utf8Bytes(canonicalizeJcs(vaultRefsOfRegistryJson(bundle.registry_json)));
    assertArtifactMatchesDb("registry.json", files.get("registry.json"), registryBytes);
    assertArtifactMatchesDb("contracts.d.ts", files.get("contracts.d.ts"), contractsBytes);
    assertArtifactMatchesDb("vault_refs.json", files.get("vault_refs.json"), vaultRefsBytes);
    const dirFiles: Record<string, Uint8Array> = Object.fromEntries([...files].filter(([name]) => !RESERVED_BUNDLE_FILES.includes(name)));
    const sigBytes = files.get("bundle.sig.json");
    verifyBundleFiles(
      {
        bundle_sha256: bundle.bundle_sha256,
        files: {
          ...dirFiles,
          "registry.json": registryBytes,
          "contracts.d.ts": contractsBytes,
          "vault_refs.json": vaultRefsBytes,
        },
        sigText: sigBytes === undefined ? null : decodeUtf8(sigBytes),
      },
      resolveBundleTrust(stateDir, "hydrate", storedEnv),
    );
  });
}

function webhookEntriesOf(registry: RegistryJson | null): readonly WebhookEntry[] {
  const entries: WebhookEntry[] = [];
  for (const res of objectValues(registry?.resources ?? {})) {
    if (res.webhook === undefined) continue;
    const parsed = parseSignalTarget(res.webhook.target);
    const msgSpec = parsed.kind === "cell" ? registry?.cells[parsed.cell_id]?.messages[parsed.msg_name] : undefined;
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
      failCore(
        DiagCode.E_SCHEMA_DRIFT,
        `active bundle view ${viewId} has no verified views/${viewId}.sql; refusing disk fallback`,
        "engine",
      );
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
