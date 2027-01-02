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
  buildViewDefinition,
  canonicalizeJcs,
  cmpLex,
  decodeUtf8,
  failCore,
  getDefaultViewEntryCore,
  getDefaultViewsSqlCore,
  isArrayOf,
  isDefaultViewIdCore,
  isJcsObject,
  objectEntries,
  objectValues,
  parseJcs,
  parseSignalTarget,
  utf8Bytes,
} from "@capcli/protocol";
import { joinPath } from "@capcli/runtime";
import { loadStagedBundle } from "./bundle-staged.wire.js";
import { resolveBundleTrust, verifyBundleFiles } from "./bundle-trust.wire.js";
import type { EngineStore } from "./engine.types.js";
import { hydrateBundleArtifacts, openEngineStore, readActiveBundle, readActiveRegistry } from "./instance.wire.js";
import { readInstanceConfig } from "./store.wire.js";

export interface RuntimeSnapshot extends Pick<InstanceConfig, "endpoints" | "env"> {
  readonly active_bundle_sha: string | null;
  readonly journal_archive_dir: string | null;
  readonly instance: InstanceConfig;
  readonly sim_mode: SimMode;
  readonly resources: Readonly<Record<string, ResourceSpec>>;
  readonly max_workers: number;
  readonly limits: SystemLimits;
  readonly vault_backend: VaultBackend;
  readonly vault_refs: readonly VaultRef[];
  readonly webhooks: readonly WebhookEntry[];
  readonly view_defs: Readonly<Record<string, ResolvedViewSpec>>;
  readonly db_path: string;
}

const RESERVED_BUNDLE_FILES: readonly string[] = ["registry.json", "contracts.d.ts", "vault_refs.json", "bundle.sig.json"];

const vaultRefsOfRegistryJson = (registry_json: string): readonly string[] => {
  const parsed: unknown = parseJcs(registry_json);
  if (!isJcsObject(parsed)) return [];
  const resources = parsed["resources"];
  if (!isJcsObject(resources)) return [];
  const refs = objectValues(resources).flatMap((resource) => {
    if (!isJcsObject(resource)) return [];
    const vault_refs = resource["vault_refs"];
    return isArrayOf(vault_refs) ? vault_refs.filter((ref): ref is string => typeof ref === "string") : [];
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
        sig_text: sigBytes === undefined ? null : decodeUtf8(sigBytes),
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
    const msg_spec = parsed.kind === "cell" ? registry?.cells[parsed.cell_id]?.messages[parsed.msg_name] : undefined;
    if (msg_spec !== undefined) entries.push({ resource: res, target_schema: msg_spec.schema, require_clean: msg_spec.require_clean });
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
  const journal_archive_dir = instance.journal_archive_mode === "archive" ? `${stateDir}/private/archive` : null;
  const { meta, bundle } = readActiveBundle(store);
  const active_bundle_sha = meta.active_bundle_sha !== null && bundle !== null ? meta.active_bundle_sha : null;
  if (active_bundle_sha !== null && opts?.hydrate !== false)
    hydrateBundleDir(store, active_bundle_sha, `${stateDir}/public/bundles/${active_bundle_sha}`);
  const registry = active_bundle_sha !== null ? readActiveRegistry(store) : null;
  const staged =
    active_bundle_sha === null ? null : loadStagedBundle(joinPath(stateDir, "public", "bundles"), active_bundle_sha, instance.env);
  const resources = registry?.resources ?? {};
  return {
    active_bundle_sha: registry === null ? null : active_bundle_sha,
    journal_archive_dir,
    instance,
    endpoints: instance.endpoints,
    sim_mode: instance.sim.mode,
    env: instance.env,
    resources,
    max_workers: instance.max_workers,
    limits: registry?.limits ?? DEFAULT_SYSTEM_LIMITS,
    vault_backend: instance.vault.backend,
    vault_refs: objectValues(resources).flatMap((res) => res.vault_refs ?? []),
    webhooks: webhookEntriesOf(registry),
    view_defs: viewDefsOf(registry?.views ?? {}, staged?.cell_js_files ?? {}),
    db_path: store.db_path,
  };
}

export function loadRuntimeSnapshotFromStateDir(stateDir: string): RuntimeSnapshot {
  const store = openEngineStore(joinPath(stateDir, "private", "capcli.db"), { kind: "readonly", state_dir: stateDir });
  try {
    return loadRuntimeSnapshot(store, stateDir, { hydrate: false });
  } finally {
    store.close();
  }
}
