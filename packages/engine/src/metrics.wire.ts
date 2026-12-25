import { readFileSize, readFreeDiskPct } from "@capcli/runtime";
import { readEngineDbCounts } from "./metrics.repo.js";
import type { EngineMetricsSnapshot, EngineStore } from "./store.types.js";

/** Numeric snapshot; surface renders Prometheus text from these numbers. */
export function readEngineMetricsSnapshot(store: EngineStore): EngineMetricsSnapshot {
  const counts = readEngineDbCounts(store);
  return {
    ...counts,
    walBytes: readFileSize(`${store.dbPath}-wal`),
    freeDiskPct: readFreeDiskPct(store.dbPath),
  };
}
