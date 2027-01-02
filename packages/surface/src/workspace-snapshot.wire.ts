import {
  type EngineStore,
  type ServerSupervisor,
  hydrateBundleDir,
  readInstanceConfig,
  readRuntimeMeta,
  withReadonlyViewDb,
} from "@capcli/engine";
import {
  DiagCode,
  type JcsObject,
  type ViewEnvelope,
  type ViewSpec,
  assertSafeId,
  buildViewDefinition,
  fromEntries,
  getDefaultViewsSqlCore,
  isDefaultViewIdCore,
  objectEntries,
} from "@capcli/protocol";
import { readOptionalTextFile } from "@capcli/runtime";
import { executeViewQuery } from "@capcli/sql-view-server";
import { sqlViewQueryViaBus } from "./bus.wire.js";
import { fail, parseAfterCursorCore } from "./policy.core.js";
import type { SyncSnapshotPayload } from "./surface.types.js";

function resolveViewSql(store: EngineStore, state_dir: string, safeId: string, activeBundleSha: string | null): string | null {
  if (activeBundleSha !== null) {
    const bundleDir = `${state_dir}/public/bundles/${activeBundleSha}`;
    const sqlPath = `${bundleDir}/views/${safeId}.sql`;
    hydrateBundleDir(store, activeBundleSha, bundleDir);
    const overrideSql = readOptionalTextFile(sqlPath);
    if (overrideSql !== null && overrideSql.length > 0) {
      if (isDefaultViewIdCore(safeId)) {
        fail(DiagCode.E_CONTRACT_VIOLATION, `workspace view ${safeId}.sql shadows built-in default view`);
      }
      return overrideSql;
    }
  }
  return isDefaultViewIdCore(safeId) ? getDefaultViewsSqlCore()[safeId] : null;
}
interface WorkspaceViewRequest {
  readonly store: EngineStore;
  readonly state_dir: string;
  readonly viewId: string;
  readonly scope_key: string;
  readonly params: JcsObject;
  readonly entry: ViewSpec;
  readonly afterKey?: string | undefined;
  readonly activeBundleSha?: string | null | undefined;
  readonly limit?: number | undefined;
  readonly supervisor?: ServerSupervisor | undefined;
}

async function executeWorkspaceView(
  req: WorkspaceViewRequest,
): Promise<{ readonly items: readonly JcsObject[]; readonly read_epoch: number; readonly envelope: ViewEnvelope }> {
  const { store, state_dir, viewId, scope_key: scopeKey, params, entry, afterKey, activeBundleSha, limit, supervisor } = req;
  const safeId = assertSafeId(viewId, "view_id");
  const bundleSha = activeBundleSha !== undefined ? activeBundleSha : readRuntimeMeta(store).active_bundle_sha;
  const sql = resolveViewSql(store, state_dir, safeId, bundleSha);
  if (sql === null || sql.length === 0) fail(DiagCode.E_CONTRACT_VIOLATION, `view ${safeId}.sql not found`);
  const cursor = parseAfterCursorCore(viewId, entry, afterKey);
  const definedParams = fromEntries(objectEntries(params).filter(([, value]) => value !== undefined));
  const boundParams = cursor.priority !== undefined ? { ...definedParams, cursor_priority: cursor.priority } : definedParams;
  const def = buildViewDefinition(safeId, sql, safeId === "pending_applies" ? { ...entry, root_only: true } : entry);
  const profile = supervisor?.profile ?? readInstanceConfig(store).profile;
  const query = { def, scope_key: scopeKey, params: boundParams, after_key: cursor.key, limit };
  let res: ViewEnvelope;
  if (profile !== "isolated") {
    res = withReadonlyViewDb(store, (db) =>
      executeViewQuery(db, def, { scope_key: scopeKey, params: boundParams, after_key: cursor.key, limit }),
    );
  } else if (supervisor !== undefined) {
    res = await supervisor.sql_view_query(query);
  } else {
    res = await sqlViewQueryViaBus(state_dir, query);
  }
  return { items: res.items, read_epoch: res.read_epoch, envelope: res };
}

const workspaceSnapshotPayload = (snap: {
  readonly items: readonly JcsObject[];
  readonly read_epoch: number;
  readonly envelope: ViewEnvelope;
}): SyncSnapshotPayload => ({
  items: snap.items,
  read_epoch: snap.read_epoch,
  view_sha256: snap.envelope.view_sha256,
  result_sha256: snap.envelope.result_sha256,
  pagination: snap.envelope.pagination,
  ...(snap.envelope.taint !== undefined ? { taint: snap.envelope.taint } : {}),
  ...(snap.envelope.degraded !== undefined ? { degraded: snap.envelope.degraded } : {}),
  ...(snap.envelope.quarantined_count !== undefined ? { quarantined_count: snap.envelope.quarantined_count } : {}),
  ...(snap.envelope.stale_snapshot !== undefined ? { stale_snapshot: snap.envelope.stale_snapshot } : {}),
});

export async function loadWorkspaceSnapshot(req: WorkspaceViewRequest): Promise<SyncSnapshotPayload> {
  return workspaceSnapshotPayload(await executeWorkspaceView(req));
}
