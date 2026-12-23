import {
  type AdmissionEmitResult,
  DiagCode,
  type EngineStoreHandle,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type SystemLimits,
  type TurnViewData,
  type ViewDefinition,
  type ViewFenceSpec,
  type WaitOutcome,
  canonicalizeJcs,
  createCapcliError,
  fromEntries,
  objectEntries,
  utf8Bytes,
} from "@capcli/protocol";
import { nowMs, readFreeDiskPct, readOptionalTextFile, sha256Hex } from "@capcli/runtime";
import { buildFenceViewDefCore, computeLeaseExpiryCore, computeWorkerBatchSizeCore } from "./dispatch-admit.core.js";
import type { ClaimedPrefetchRequest, EngineRegistry } from "./driver.types.js";
import { loadExecutionContext } from "./execution-context.wire.js";
import { claimNextSignals } from "./sqlite-signals-claim.wire.js";
import { readWaitOutcome, reclaimDeadEpochLeasesDb, reclaimExpiredLeasesDb, replayDlqSignalDb } from "./sqlite-signals-lease.wire.js";
import { assertDiskMarginCore } from "./store.core.js";
import type { SignalRow } from "./store.types.js";
import { computeViewResultHashCore } from "./view.core.js";
import { executeViewQuery } from "./view.wire.js";

export function claimDispatchBatch(
  store: EngineStoreHandle,
  tickNow: number,
  limits: SystemLimits,
  maxBatch?: number,
): readonly SignalRow[] {
  reclaimExpiredLeasesDb(store, tickNow, DiagCode.E_LEASE_RECLAIMED);
  assertDiskMarginCore(readFreeDiskPct(store.dbPath), FROZEN_LIMITS.MIN_FREE_DISK_PCT);
  const batchSize = maxBatch ?? computeWorkerBatchSizeCore(loadExecutionContext(store).config().max_workers);
  return claimNextSignals(store, computeLeaseExpiryCore(tickNow, limits.lease_ttl_ms), batchSize, tickNow);
}

export const reclaimExpiredLeases = (store: EngineStoreHandle, atMs?: number): number =>
  reclaimExpiredLeasesDb(store, atMs ?? nowMs(), DiagCode.E_LEASE_RECLAIMED);

export const reclaimDeadEpochLeases = (store: EngineStoreHandle, prevHeartbeatTs: number, atMs?: number): number =>
  reclaimDeadEpochLeasesDb(store, atMs ?? nowMs(), prevHeartbeatTs);

export function executeTurnPrefetches(
  store: EngineStoreHandle,
  scopeKey: string,
  prefetchDefs: readonly ClaimedPrefetchRequest[],
  maxPrefetchBytes: number,
): Readonly<Record<string, TurnViewData>> {
  const out: Record<string, TurnViewData> = {};
  let totalBytes = 0;
  for (const req of prefetchDefs) {
    const res = executeViewQuery(store, req.def, { scopeKey, params: req.params });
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

export function resolveFenceViewSha(
  store: EngineStoreHandle,
  bundleDir: string,
  viewFence: ViewFenceSpec,
  scopeKey: string,
  registry: EngineRegistry | null,
): string {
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
  const envelope = executeViewQuery(store, def, { scopeKey, params: viewFence.params, afterKey: win?.after_key, cutKey: win?.cut_key });
  if (win?.fields === undefined || win.fields.length === 0) return envelope.result_sha256;
  const wanted = new Set(win.fields);
  const projected: readonly JcsObject[] = envelope.items.map((row) => {
    const out: Record<string, JcsValue> = {};
    for (const [k, v] of objectEntries(row)) if (wanted.has(k)) out[k] = v;
    return out;
  });
  return computeViewResultHashCore(projected, envelope.pagination, def.volatile_cols, sha256Hex);
}

export const resolveViewDefFromBundle =
  (bundleDir: string, registry: EngineRegistry | null): ((viewId: string) => ViewDefinition | null) =>
  (viewId: string) => {
    const sql = readOptionalTextFile(`${bundleDir}/views/${viewId}.sql`);
    return sql === null || sql.length === 0 || registry?.views[viewId] === undefined ? null : buildFenceViewDefCore(viewId, sql, registry);
  };

export const replayDlqSignal = (store: EngineStoreHandle, signalId: string, dryRun: boolean): AdmissionEmitResult =>
  replayDlqSignalDb(store, signalId, dryRun, nowMs());

export const waitCorrSettled = (store: EngineStoreHandle, corrId: string, scopeKey: string, timeoutMs: number): Promise<WaitOutcome> =>
  readWaitOutcome(store, corrId, scopeKey, timeoutMs, nowMs);
