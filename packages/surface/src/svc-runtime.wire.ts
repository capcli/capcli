import { parseRuntimeInstanceConfigCore } from "@capcli/engine";
import { parseRegistryJsonCore } from "@capcli/governance";
import {
  DEFAULT_SYSTEM_LIMITS,
  type EndpointBinding,
  type InstanceConfig,
  type RegistryViewEntry,
  type ResolvedViewEntry,
  type ResourceSpec,
  type RuntimeEnv,
  type SchemaNode,
  type SimMode,
  type SystemLimits,
  type VaultBackend,
  type VaultRef,
  objectEntries,
  objectValues,
  parseSignalTarget,
} from "@capcli/protocol";
import { join, openSqliteDatabase, pathExists, readFileSize, readFreeDiskPct, readOptionalTextFile } from "@capcli/runtime";
import { buildViewDefinition } from "@capcli/sql-view-server";
import { getDefaultViewEntryCore, getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core.js";
import { renderPrometheusMetrics } from "./metrics.core.js";
import { toEngineViewEntry } from "./view-exec.wire.js";

export interface SvcWebhookEntry {
  readonly resource: ResourceSpec;
  readonly targetSchema: SchemaNode;
  readonly requireClean: boolean;
}

export interface SvcRuntime {
  readonly instance: InstanceConfig;
  readonly resources: Readonly<Record<string, ResourceSpec>>;
  readonly endpoints: Readonly<Record<string, EndpointBinding>>;
  readonly simMode: SimMode;
  readonly env: RuntimeEnv;
  readonly maxWorkers: number;
  readonly limits: SystemLimits;
  readonly vaultBackend: VaultBackend;
  readonly vaultRefs: readonly VaultRef[];
  readonly webhooks: readonly SvcWebhookEntry[];
  readonly viewDefs: Readonly<Record<string, ResolvedViewEntry>>;
  readonly dbPath: string;
}

interface MetaRow {
  readonly active_bundle_sha: string | null;
  readonly instance_config_json: string;
}

const readMetaAndRegistry = (
  dbPath: string,
): { readonly instanceJson: string; readonly activeBundleSha: string | null; readonly registryJson: string | null } => {
  if (!pathExists(dbPath)) return { instanceJson: "", activeBundleSha: null, registryJson: null };
  const db = openSqliteDatabase(dbPath, { readonly: true, pragmas: { queryOnly: true, busyTimeoutMs: 500 } });
  try {
    const meta = db.session.get<MetaRow>("SELECT active_bundle_sha, instance_config_json FROM runtime_meta WHERE id = 1");
    if (meta === null) return { instanceJson: "", activeBundleSha: null, registryJson: null };
    const bundle =
      meta.active_bundle_sha === null
        ? null
        : db.session.get<{ readonly registry_json: string }>("SELECT registry_json FROM applied_bundles WHERE bundle_sha256 = ?", [
            meta.active_bundle_sha,
          ]);
    return {
      instanceJson: meta.instance_config_json,
      activeBundleSha: meta.active_bundle_sha,
      registryJson: bundle?.registry_json ?? null,
    };
  } finally {
    db.close();
  }
};

const viewDefsOf = (
  stateDir: string,
  activeBundleSha: string | null,
  registryViews: Readonly<Record<string, RegistryViewEntry>>,
): Readonly<Record<string, ResolvedViewEntry>> => {
  const defs: Record<string, ResolvedViewEntry> = {};
  for (const [viewId, entry] of objectEntries(registryViews)) {
    const bundleSql =
      activeBundleSha === null
        ? null
        : readOptionalTextFile(join(stateDir, "public", "bundles", activeBundleSha, "views", `${viewId}.sql`));
    const sql = bundleSql ?? (isDefaultViewIdCore(viewId) ? getDefaultViewsSqlCore()[viewId] : null);
    if (sql !== null && sql.length > 0)
      defs[viewId] = buildViewDefinition(viewId, sql, toEngineViewEntry(entry, sql, viewId === "pending_applies"));
  }
  for (const viewId of Object.keys(getDefaultViewsSqlCore())) {
    if (defs[viewId] !== undefined || !isDefaultViewIdCore(viewId)) continue;
    const sql = getDefaultViewsSqlCore()[viewId];
    defs[viewId] = buildViewDefinition(viewId, sql, toEngineViewEntry(getDefaultViewEntryCore(viewId), sql, viewId === "pending_applies"));
  }
  return defs;
};

export function loadSvcRuntime(stateDir: string): SvcRuntime {
  const dbPath = join(stateDir, "private", "capcli.db");
  const { instanceJson, activeBundleSha, registryJson } = readMetaAndRegistry(dbPath);
  const fileJson = readOptionalTextFile(join(stateDir, "private", "instance.json")) ?? "";
  const instance = parseRuntimeInstanceConfigCore(fileJson.length > 0 ? fileJson : instanceJson, "instance.json");
  const registry = registryJson === null ? null : parseRegistryJsonCore(registryJson);
  const resources = registry?.resources ?? {};
  const webhooks: SvcWebhookEntry[] = [];
  for (const res of objectValues(resources)) {
    if (res.webhook === undefined) continue;
    const parsed = parseSignalTarget(res.webhook.target);
    const msgSpec = parsed.kind === "cell" ? registry?.cells[parsed.cellId]?.messages[parsed.msgName] : undefined;
    if (msgSpec !== undefined) webhooks.push({ resource: res, targetSchema: msgSpec.schema, requireClean: msgSpec.require_clean });
  }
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
    viewDefs: viewDefsOf(stateDir, activeBundleSha, registry?.views ?? {}),
    dbPath,
  };
}

export function renderSvcMetrics(stateDir: string): string {
  const dbPath = join(stateDir, "private", "capcli.db");
  const counts = { quarantinedCells: 0, dlqDepth: 0, ambiguousIo: 0, secretLeaks: 0 };
  if (pathExists(dbPath)) {
    const db = openSqliteDatabase(dbPath, { readonly: true, pragmas: { queryOnly: true, busyTimeoutMs: 500 } });
    try {
      const count = (sql: string): number => db.session.get<{ cnt: number }>(sql)?.cnt ?? 0;
      counts.quarantinedCells = count("SELECT COUNT(*) AS cnt FROM cells WHERE status = 'quarantined' AND deleted_at IS NULL");
      counts.dlqDepth = count("SELECT COUNT(*) AS cnt FROM signals WHERE status = 'dlq'");
      counts.ambiguousIo = count("SELECT COUNT(*) AS cnt FROM io_outbox WHERE status = 'ambiguous'");
      counts.secretLeaks = count("SELECT COUNT(*) AS cnt FROM journal WHERE error_code = 'E_SECRET_LEAK'");
    } finally {
      db.close();
    }
  }
  return renderPrometheusMetrics({
    ...counts,
    walBytes: readFileSize(`${dbPath}-wal`),
    freeDiskPct: readFreeDiskPct(dbPath),
  });
}
