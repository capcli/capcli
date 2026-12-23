import { buildViewDefinition, executeViewQuery, hydrateBundleArtifacts, readRuntimeMeta, sqlParamNames } from "@capcli/engine";
import { DiagCode } from "@capcli/protocol";
import {
  type EngineStoreHandle,
  type JcsObject,
  RESERVED_VIEW_PARAMS,
  type RegistryViewEntry,
  type ViewEnvelope,
  createCapcliError,
} from "@capcli/protocol";
import { readOptionalTextFile } from "@capcli/runtime";
import { assertSafeId } from "@dyffr/contracts";
import { parseAfterCursorCore } from "./args.core.js";
import { getDefaultViewsSqlCore, isDefaultViewIdCore } from "./default-views.core.js";

const MAX_VIEW_SQL_CACHE = 256;
const viewSqlCacheByStore = new WeakMap<EngineStoreHandle, Map<string, string>>();
function viewSqlCacheFor(store: EngineStoreHandle): Map<string, string> {
  const existing = viewSqlCacheByStore.get(store);
  if (existing !== undefined) return existing;
  const fresh = new Map<string, string>();
  viewSqlCacheByStore.set(store, fresh);
  return fresh;
}
function resolveViewSql(store: EngineStoreHandle, stateDir: string, safeId: string, activeBundleSha: string | null): string | null {
  if (activeBundleSha !== null) {
    const cacheKey = `${stateDir}\0${activeBundleSha}\0${safeId}`;
    const viewSqlCache = viewSqlCacheFor(store);
    const hit = viewSqlCache.get(cacheKey);
    if (hit !== undefined) return hit;
    const bundleDir = `${stateDir}/public/bundles/${activeBundleSha}`;
    const sqlPath = `${bundleDir}/views/${safeId}.sql`;
    hydrateBundleArtifacts(store, activeBundleSha, bundleDir);
    const overrideSql = readOptionalTextFile(sqlPath);
    if (overrideSql !== null && overrideSql.length > 0) {
      if (isDefaultViewIdCore(safeId)) {
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `workspace view ${safeId}.sql shadows built-in default view`,
        });
      }
      if (viewSqlCache.size >= MAX_VIEW_SQL_CACHE) {
        const oldest = viewSqlCache.keys().next().value;
        if (oldest !== undefined) viewSqlCache.delete(oldest);
      }
      viewSqlCache.set(cacheKey, overrideSql);
      return overrideSql;
    }
  }
  return isDefaultViewIdCore(safeId) ? getDefaultViewsSqlCore()[safeId] : null;
}
export interface WorkspaceViewRequest {
  readonly store: EngineStoreHandle;
  readonly stateDir: string;
  readonly viewId: string;
  readonly scopeKey: string;
  readonly params: JcsObject;
  readonly entry: RegistryViewEntry;
  readonly afterKey?: string | undefined;
  readonly activeBundleSha?: string | null | undefined;
  readonly limit?: number | undefined;
}

export function executeWorkspaceView(req: WorkspaceViewRequest): {
  readonly items: readonly JcsObject[];
  readonly readEpoch: number;
  readonly envelope: ViewEnvelope;
} {
  const { store, stateDir, viewId, scopeKey, params, entry, afterKey, activeBundleSha, limit } = req;
  const safeId = assertSafeId(viewId, "view_id");
  const bundleSha = activeBundleSha !== undefined ? activeBundleSha : readRuntimeMeta(store).active_bundle_sha;
  const sql = resolveViewSql(store, stateDir, safeId, bundleSha);
  if (sql === null || sql.length === 0)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `view ${safeId}.sql not found` });
  assertViewParams(viewId, params, entry, sql);
  const cursor = parseAfterCursorCore(viewId, entry, afterKey);
  const boundParams = cursor.priority !== undefined ? { ...params, cursor_priority: cursor.priority } : params;
  const def = buildViewDefinition(safeId, sql, safeId === "pending_applies" ? { ...entry, root_only: true } : entry);
  const res = executeViewQuery(store, def, { scopeKey, params: boundParams, afterKey: cursor.key, limit });
  return { items: res.items, readEpoch: res.read_epoch, envelope: res };
}
function viewParamSets(
  entry: RegistryViewEntry,
  sql: string,
): { readonly allowed: ReadonlySet<string>; readonly required: readonly string[] } {
  const declared = entry.params;
  if (declared !== undefined && declared.length > 0) {
    return {
      allowed: new Set(declared.map((param) => param.name)),
      required: declared.filter((param) => !param.optional).map((param) => param.name),
    };
  }
  const allowed = [...entry.optional_params, ...sqlParamNames(sql).filter((name) => !RESERVED_VIEW_PARAMS.includes(name))];
  return { allowed: new Set(allowed), required: allowed.filter((name) => !entry.optional_params.includes(name)) };
}
function assertViewParams(viewId: string, params: JcsObject, entry: RegistryViewEntry, sql: string): void {
  const { allowed, required } = viewParamSets(entry, sql);
  for (const key of Object.keys(params)) {
    if (!allowed.has(key))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `unknown params key ${JSON.stringify(key)} for view ${viewId}; valid params: ${[...allowed].sort().join(", ") || "(none)"}, limit`,
        culprit: "caller",
      });
  }
  const missing = required.filter((name) => params[name] === undefined);
  if (missing.length > 0)
    throw createCapcliError({
      code: DiagCode.E_NEEDS_INPUT,
      remedy: `missing params for view ${viewId}: ${missing.join(", ")}`,
      culprit: "caller",
    });
}
