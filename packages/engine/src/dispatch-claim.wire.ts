import { DiagCode, type EngineStoreHandle, FROZEN_LIMITS, type SystemLimits } from "@capcli/protocol";
import { readFreeDiskPct } from "@capcli/runtime";
import { computeLeaseExpiryCore, computeWorkerBatchSizeCore } from "./dispatch-admission.core.js";
import { loadExecutionContext } from "./execution-context.wire.js";
import { claimNextSignals } from "./sqlite-signals-claim.wire.js";
import { reclaimExpiredLeasesDb } from "./sqlite-signals-lease.wire.js";
import { assertDiskMarginCore } from "./store.core.js";
import type { SignalRow } from "./store.types.js";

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
