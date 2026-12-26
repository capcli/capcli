import {
  DiagCode,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type ResolvedViewEntry,
  type SystemLimits,
  type TurnViewData,
  type ViewFenceSpec,
  canonicalizeJcs,
  computeViewResultHashCore,
  createCapcliError,
  fromEntries,
  objectEntries,
  utf8Bytes,
} from "@capcli/protocol";
import { readFreeDiskPct, readOptionalTextFile, sha256Hex } from "@capcli/runtime";
import { buildFenceViewDefCore, computeLeaseExpiryCore, computeWorkerBatchSizeCore } from "./dispatch-shared.core.js";
import type { ClaimedPrefetchRequest, EngineHandleOptions, EngineRegistry } from "./driver.types.js";
import { loadExecutionContext } from "./execution-context.wire.js";
import { claimNextSignals } from "./signal-lifecycle.wire.js";
import { reclaimExpiredLeases } from "./signal-lifecycle.wire.js";
import { assertDiskMarginCore } from "./store-policy.core.js";
import type { EngineStore, SignalRow } from "./store.types.js";

const sqlViewQueryOf = (options: EngineHandleOptions): NonNullable<EngineHandleOptions["sqlViewQuery"]> => {
  if (options.sqlViewQuery === undefined)
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: "sql-view-server handle not wired: kernel never runs view SQL itself; inject EngineHandleOptions.sqlViewQuery",
      culprit: "engine",
      retryable: true,
    });
  return options.sqlViewQuery;
};

export function claimDispatchBatch(store: EngineStore, tickNow: number, limits: SystemLimits, maxBatch?: number): readonly SignalRow[] {
  reclaimExpiredLeases(store, tickNow);
  assertDiskMarginCore(readFreeDiskPct(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const batchSize = maxBatch ?? computeWorkerBatchSizeCore(loadExecutionContext(store).config().max_workers);
  return claimNextSignals(store, computeLeaseExpiryCore(tickNow, limits.lease_ttl_ms), batchSize, tickNow);
}

export async function executeTurnPrefetches(
  options: EngineHandleOptions,
  scopeKey: string,
  prefetchDefs: readonly ClaimedPrefetchRequest[],
  maxPrefetchBytes: number,
): Promise<Readonly<Record<string, TurnViewData>>> {
  const out: Record<string, TurnViewData> = {};
  let totalBytes = 0;
  for (const req of prefetchDefs) {
    const res = await sqlViewQueryOf(options)({ def: req.def, scope_key: scopeKey, params: req.params });
    const entry: TurnViewData = { items: res.items, result_sha256: res.result_sha256, view_id: req.def.id, params: req.params };
    totalBytes += utf8Bytes(canonicalizeJcs(entry)).byteLength;
    if (totalBytes > maxPrefetchBytes) {
      throw createCapcliError({
        code: DiagCode.E_PREFETCH_OVERFLOW,
        remedy: `prefetch exceeded ${maxPrefetchBytes} bytes`,
        culprit: "cell",
        measured: totalBytes,
        ceiling: maxPrefetchBytes,
      });
    }
    out[req.slot] = entry;
  }
  return out;
}

export const redactPrefetchedViews = (prefetched: Readonly<Record<string, TurnViewData>>, registry: EngineRegistry | null): string => {
  const secretColsByView = new Map<string, readonly string[]>(objectEntries(registry?.views ?? {}).map(([id, v]) => [id, v.secretCols]));
  const redacted: Record<string, TurnViewData> = {};
  for (const [slot, view] of objectEntries(prefetched)) {
    const secretCols = new Set(secretColsByView.get(view.view_id) ?? []);
    redacted[slot] = {
      ...view,
      items: view.items.map((row) => fromEntries(objectEntries(row).filter(([k]) => !secretCols.has(k)))),
    };
  }
  return canonicalizeJcs(redacted);
};

export async function resolveFenceViewSha(
  options: EngineHandleOptions,
  bundleDir: string,
  viewFence: ViewFenceSpec,
  scopeKey: string,
  registry: EngineRegistry | null,
): Promise<string> {
  const viewId = viewFence.view_id;
  const sql = readOptionalTextFile(`${bundleDir}/views/${viewId}.sql`) ?? null;
  if (sql === null || sql.length === 0)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `no sql resolvable for fence view ${viewId}`,
      culprit: "caller",
    });
  const def = buildFenceViewDefCore(viewId, sql, registry);
  const win = viewFence.window;
  const envelope = await sqlViewQueryOf(options)({
    def,
    scope_key: scopeKey,
    params: viewFence.params,
    ...(win?.after_key !== undefined ? { after_key: win.after_key } : {}),
    ...(win?.cut_key !== undefined ? { cut_key: win.cut_key } : {}),
  });
  if (win?.fields === undefined || win.fields.length === 0) return envelope.result_sha256;
  const wanted = new Set(win.fields);
  const projected: readonly JcsObject[] = envelope.items.map((row) => {
    const out: Record<string, JcsValue> = {};
    for (const [k, v] of objectEntries(row)) if (wanted.has(k)) out[k] = v;
    return out;
  });
  return computeViewResultHashCore(projected, envelope.pagination, def.volatileCols, sha256Hex);
}

export const resolveViewDefFromBundle =
  (bundleDir: string, registry: EngineRegistry | null): ((viewId: string) => ResolvedViewEntry | null) =>
  (viewId: string) => {
    const sql = readOptionalTextFile(`${bundleDir}/views/${viewId}.sql`);
    return sql === null || sql.length === 0 || registry?.views[viewId] === undefined ? null : buildFenceViewDefCore(viewId, sql, registry);
  };
