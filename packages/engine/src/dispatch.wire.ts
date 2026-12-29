import { DEFAULT_SYSTEM_LIMITS, type DispatchCycleResult, type MirrorLease, type SystemLimits } from "@capcli/protocol";
import { claimDispatchBatch } from "./dispatch-claim.wire.js";
import { executeSingleTurn } from "./dispatch-turn.wire.js";
import type { EngineHandleOptions, MirrorBinding } from "./driver.types.js";

import { refreshMirrorHeartbeat, shipWalChunks } from "./mirror.wire.js";

import type { EngineStore } from "./store.types.js";
import { assertMirrorNotFenced, latchMirrorFenceOnError, readActiveRegistry, readInstanceConfig } from "./store.wire.js";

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
  assertMirrorNotFenced(store);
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
  if (mirror !== undefined && (summary.committed > 0 || summary.failed > 0) && readInstanceConfig(store).mirror_sync) {
    let refreshed: MirrorLease;
    try {
      const shipped = await shipWalChunks(mirror.config, store.dbPath, mirror.lease, tickNow, mirror.s3);
      refreshed = await refreshMirrorHeartbeat(mirror.config, shipped, tickNow, mirror.s3);
    } catch (err) {
      latchMirrorFenceOnError(store, err);
      throw err;
    }
    assertAllSettledCore(settled, "dispatch turn");
    return { ...summary, mirror: refreshed };
  }
  assertAllSettledCore(settled, "dispatch turn");
  return summary;
}
