import type { EngineStore } from "@capcli/engine";
import { parseRuntimeInstanceConfigCore, readEngineMetricsSnapshot } from "@capcli/engine";
import { loadStagedBundle } from "@capcli/governance";
import type {
  InstanceConfig,
  RegistryJson,
  ResolvedViewSpec,
  ResourceSpec,
  SimMode,
  SystemLimits,
  VaultBackend,
  VaultRef,
  ViewSpec,
} from "@capcli/protocol";
import { DEFAULT_SYSTEM_LIMITS, objectEntries, objectValues } from "@capcli/protocol";
import { join, openSqliteDatabase, pathExists, readOptionalTextFile } from "@capcli/runtime";
import { buildViewDefinition } from "@capcli/sql-view-server";
import { getDefaultViewEntryCore, getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core.js";
import { renderPrometheusMetrics } from "./metrics.core.js";
import type { WebhookEntry } from "./surface.types.js";
import { collectWebhookEntriesCore } from "./webhook-entries.core.js";

export interface SvcRuntime extends Pick<InstanceConfig, "endpoints" | "env"> {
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

interface MetaRow {
  readonly active_bundle_sha: string | null;
  readonly instance_config_json: string;
}

const READONLY_META_DB: { readonly readonly: true; readonly pragmas: { readonly queryOnly: true; readonly busyTimeoutMs: 500 } } = {
  readonly: true,
  pragmas: { queryOnly: true, busyTimeoutMs: 500 },
};

const readMeta = (dbPath: string): MetaRow | null => {
  if (!pathExists(dbPath)) return null;
  const db = openSqliteDatabase(dbPath, READONLY_META_DB);
  try {
    return db.session.get<MetaRow>("SELECT active_bundle_sha, instance_config_json FROM runtime_meta WHERE id = 1");
  } finally {
    db.close();
  }
};

const viewDefsOf = (
  stateDir: string,
  activeBundleSha: string | null,
  registryViews: Readonly<Record<string, ViewSpec>>,
): Readonly<Record<string, ResolvedViewSpec>> => {
  const defs: Record<string, ResolvedViewSpec> = {};
  for (const [viewId, entry] of objectEntries(registryViews)) {
    const bundleSql =
      activeBundleSha === null
        ? null
        : readOptionalTextFile(join(stateDir, "public", "bundles", activeBundleSha, "views", `${viewId}.sql`));
    const sql = bundleSql ?? (isDefaultViewIdCore(viewId) ? getDefaultViewsSqlCore()[viewId] : null);
    if (sql !== null && sql.length > 0) defs[viewId] = buildViewDefinition(viewId, sql, entry);
  }
  for (const viewId of Object.keys(getDefaultViewsSqlCore())) {
    if (defs[viewId] !== undefined || !isDefaultViewIdCore(viewId)) continue;
    defs[viewId] = buildViewDefinition(viewId, getDefaultViewsSqlCore()[viewId], getDefaultViewEntryCore(viewId));
  }
  return defs;
};

export function loadSvcRuntime(stateDir: string): SvcRuntime {
  const dbPath = join(stateDir, "private", "capcli.db");
  const meta = readMeta(dbPath);
  const instance = parseRuntimeInstanceConfigCore(meta?.instance_config_json ?? "");
  const registry: RegistryJson | null =
    meta?.active_bundle_sha === null || meta?.active_bundle_sha === undefined
      ? null
      : loadStagedBundle(join(stateDir, "public", "bundles"), meta.active_bundle_sha, instance.env).registry;
  const resources = registry?.resources ?? {};
  const webhooks = collectWebhookEntriesCore(registry);
  return {
    instance,
    resources,
    endpoints: instance.endpoints,
    simMode: instance.sim.mode,
    env: instance.env,
    maxWorkers: instance.max_workers,
    limits: registry?.limits ?? DEFAULT_SYSTEM_LIMITS,
    vaultBackend: instance.vault.backend,
    vaultRefs: objectValues(resources).flatMap((res) => res.vault_refs ?? []),
    webhooks,
    viewDefs: viewDefsOf(stateDir, meta?.active_bundle_sha ?? null, registry?.views ?? {}),
    dbPath,
  };
}

export function renderSvcMetrics(store: EngineStore): string {
  return renderPrometheusMetrics(readEngineMetricsSnapshot(store));
}
