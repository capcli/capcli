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
import { DEFAULT_SYSTEM_LIMITS, DiagCode, createCapcliError, decodeUtf8, objectEntries, objectValues } from "@capcli/protocol";
import { existsSync, join, openSqliteDatabase } from "@capcli/runtime";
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
  if (!existsSync(dbPath)) return null;
  const db = openSqliteDatabase(dbPath, READONLY_META_DB);
  try {
    return db.session.get<MetaRow>("SELECT active_bundle_sha, instance_config_json FROM runtime_meta WHERE id = 1");
  } finally {
    db.close();
  }
};

const viewDefsOf = (
  registryViews: Readonly<Record<string, ViewSpec>>,
  cellJsFiles: Readonly<Record<string, Uint8Array>>,
): Readonly<Record<string, ResolvedViewSpec>> => {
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
};

export function loadSvcRuntime(stateDir: string): SvcRuntime {
  const dbPath = join(stateDir, "private", "capcli.db");
  const meta = readMeta(dbPath);
  const instance = parseRuntimeInstanceConfigCore(meta?.instance_config_json ?? "");
  const staged =
    meta?.active_bundle_sha === null || meta?.active_bundle_sha === undefined
      ? null
      : loadStagedBundle(join(stateDir, "public", "bundles"), meta.active_bundle_sha, instance.env);
  const registry: RegistryJson | null = staged?.registry ?? null;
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
    viewDefs: viewDefsOf(registry?.views ?? {}, staged?.cell_js_files ?? {}),
    dbPath,
  };
}

export function renderSvcMetrics(store: EngineStore): string {
  return renderPrometheusMetrics(readEngineMetricsSnapshot(store));
}
