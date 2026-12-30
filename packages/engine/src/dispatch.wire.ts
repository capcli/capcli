import { DEFAULT_SYSTEM_LIMITS, type DispatchCycleResult, type MirrorLease, type SystemLimits } from "@capcli/protocol";
import { claimDispatchBatch } from "./dispatch-claim.wire.js";
import { executeSingleTurn } from "./dispatch-turn.wire.js";
import type { EngineHandleOptions, MirrorBinding } from "./driver.types.js";
import { mirrorSyncEnabledForStore } from "./store-policy.core.js";

import { assertMirrorFreshForWrite, shipMirrorForWrite } from "./mirror.wire.js";

import { readWriteSeq } from "./store-txn.wire.js";
import type { EngineStore } from "./store.types.js";
import { readActiveRegistry } from "./store.wire.js";

const assertAllSettledCore = <T>(settled: readonly PromiseSettledResult<T>[], label: string): void => {
  const reasons: readonly unknown[] = settled
    .filter((r): r is PromiseRejectedResult => r.status === "rejected")
    .map((r): unknown => r.reason);
  if (reasons.length === 1) throw reasons[0];
  if (reasons.length > 1) throw new AggregateError(reasons, `${reasons.length} ${label} failures`);
};

export async function runDispatchTick(
  store: EngineStore,
  bundleDir: string,
  tickNow: number,
  limits?: SystemLimits,
  mirror?: MirrorBinding,
  options: EngineHandleOptions = {},
): Promise<DispatchCycleResult & { readonly mirror?: MirrorLease | undefined }> {
  const lease = await assertMirrorFreshForWrite(store, mirror, tickNow);
  const writeSeqBefore = readWriteSeq(store);
  const effectiveLimits = limits ?? readActiveRegistry(store)?.limits ?? DEFAULT_SYSTEM_LIMITS;
  const claimed = claimDispatchBatch(store, tickNow, effectiveLimits);
  const settled = await Promise.allSettled(
    claimed.map((sig) => executeSingleTurn(store, bundleDir, sig, tickNow, effectiveLimits, options)),
  );
  const summary = settled.reduce(
    (acc, r) =>
      r.status === "fulfilled"
        ? { claimed: acc.claimed, committed: acc.committed + r.value.committed, failed: acc.failed + r.value.failed }
        : acc,
    { claimed: claimed.length, committed: 0, failed: 0 },
  );
  if (mirrorSyncEnabledForStore(store) && readWriteSeq(store) !== writeSeqBefore) {
    const refreshed = await shipMirrorForWrite(store, mirror, tickNow, lease);
    assertAllSettledCore(settled, "dispatch turn");
    return { ...summary, ...(refreshed !== undefined ? { mirror: refreshed } : {}) };
  }
  assertAllSettledCore(settled, "dispatch turn");
  return summary;
}
