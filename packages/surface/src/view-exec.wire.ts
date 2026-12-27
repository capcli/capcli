import { type ServerSupervisor, readInstanceConfig, readInstanceFileConfig, readRuntimeMeta } from "@capcli/engine";
import {
  DiagCode,
  type EngineRegistryView,
  type JcsObject,
  RESERVED_VIEW_PARAMS,
  type RegistryViewEntry,
  type ViewEnvelope,
  assertSafeId,
  createCapcliError,
  fromEntries,
  objectEntries,
  sqlParamNames,
} from "@capcli/protocol";
import { readOptionalTextFile } from "@capcli/runtime";
import { buildViewDefinition, executeViewQuery } from "@capcli/sql-view-server";
import { parseAfterCursorCore } from "./args.core.js";
import { sqlViewQueryViaBus } from "./bus-client.wire.js";
import { getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core.js";
import { type SurfaceStore, hydrateBundleDir } from "./store.wire.js";
import type { SyncSnapshotPayload } from "./transport.types.js";

function resolveViewSql(store: SurfaceStore, stateDir: string, safeId: string, activeBundleSha: string | null): string | null {
  if (activeBundleSha !== null) {
    const bundleDir = `${stateDir}/public/bundles/${activeBundleSha}`;
    const sqlPath = `${bundleDir}/views/${safeId}.sql`;
    hydrateBundleDir(store, activeBundleSha, bundleDir);
    const overrideSql = readOptionalTextFile(sqlPath);
    if (overrideSql !== null && overrideSql.length > 0) {
      if (isDefaultViewIdCore(safeId)) {
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `workspace view ${safeId}.sql shadows built-in default view`,
        });
      }
      return overrideSql;
    }
  }
  return isDefaultViewIdCore(safeId) ? getDefaultViewsSqlCore()[safeId] : null;
}
export interface WorkspaceViewRequest {
  readonly store: SurfaceStore;
  readonly stateDir: string;
  readonly viewId: string;
  readonly scopeKey: string;
  readonly params: JcsObject;
  readonly entry: RegistryViewEntry;
  readonly afterKey?: string | undefined;
  readonly activeBundleSha?: string | null | undefined;
  readonly limit?: number | undefined;
  readonly supervisor?: ServerSupervisor | undefined;
}

export function toEngineViewEntry(entry: RegistryViewEntry, sql: string, rootOnly: boolean): EngineRegistryView {
  const declared =
    entry.params !== undefined && entry.params.length > 0
      ? entry.params
      : [...new Set([...entry.optional_params, ...sqlParamNames(sql).filter((name) => !RESERVED_VIEW_PARAMS.includes(name))])].map(
          (name) => ({ name, type: "json" as const, optional: entry.optional_params.includes(name) }),
        );
  return {
    keyCol: entry.key_col,
    ...(entry.key_cell !== undefined ? { keyCell: entry.key_cell } : {}),
    ...(entry.priority_col !== undefined ? { priorityCol: entry.priority_col } : {}),
    optionalParams: entry.optional_params,
    params: declared,
    columns: entry.columns,
    fenceCols: entry.fence_cols,
    volatileCols: entry.columns.filter((col) => col.field_class === "volatile").map((col) => col.name),
    secretCols: entry.columns.filter((col) => col.field_class === "secret").map((col) => col.name),
    rootOnly: rootOnly || entry.root_only === true,
  };
}

export async function executeWorkspaceView(req: WorkspaceViewRequest): Promise<{
  readonly items: readonly JcsObject[];
  readonly readEpoch: number;
  readonly envelope: ViewEnvelope;
}> {
  const { store, stateDir, viewId, scopeKey, params, entry, afterKey, activeBundleSha, limit, supervisor } = req;
  const safeId = assertSafeId(viewId, "view_id");
  const bundleSha = activeBundleSha !== undefined ? activeBundleSha : readRuntimeMeta(store).active_bundle_sha;
  const sql = resolveViewSql(store, stateDir, safeId, bundleSha);
  if (sql === null || sql.length === 0)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `view ${safeId}.sql not found` });
  const cursor = parseAfterCursorCore(viewId, entry, afterKey);
  const definedParams = fromEntries(objectEntries(params).filter(([, value]) => value !== undefined));
  const boundParams = cursor.priority !== undefined ? { ...definedParams, cursor_priority: cursor.priority } : definedParams;
  const def = buildViewDefinition(safeId, sql, toEngineViewEntry(entry, sql, safeId === "pending_applies"));
  const profile = supervisor?.profile ?? readInstanceFileConfig(stateDir)?.profile ?? readInstanceConfig(store).profile;
  const query = { def, scope_key: scopeKey, params: boundParams, after_key: cursor.key, limit };
  let res: ViewEnvelope;
  if (profile !== "isolated") {
    res = executeViewQuery(store.session.ro, def, { scope_key: scopeKey, params: boundParams, after_key: cursor.key, limit });
  } else if (supervisor !== undefined) {
    res = await supervisor.sqlViewQuery(query);
  } else {
    res = await sqlViewQueryViaBus(stateDir, query);
  }
  return { items: res.items, readEpoch: res.read_epoch, envelope: res };
}

export const workspaceSnapshotPayload = (snap: {
  readonly items: readonly JcsObject[];
  readonly readEpoch: number;
  readonly envelope: ViewEnvelope;
}): SyncSnapshotPayload => ({
  items: snap.items,
  readEpoch: snap.readEpoch,
  viewSha256: snap.envelope.view_sha256,
  resultSha256: snap.envelope.result_sha256,
  pagination: snap.envelope.pagination,
  ...(snap.envelope.taint !== undefined ? { taint: snap.envelope.taint } : {}),
  ...(snap.envelope.degraded !== undefined ? { degraded: snap.envelope.degraded } : {}),
  ...(snap.envelope.quarantined_count !== undefined ? { quarantined_count: snap.envelope.quarantined_count } : {}),
  ...(snap.envelope.stale_snapshot !== undefined ? { stale_snapshot: snap.envelope.stale_snapshot } : {}),
});
