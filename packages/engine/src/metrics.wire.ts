import { readFileSize, readFreeDiskPct } from "@capcli/runtime";
import { readEngineDbCounts } from "./metrics-table.wire.js";
import type { EngineMetricsSnapshot, EngineStore } from "./store.types.js";

export function readEngineMetricsSnapshot(store: EngineStore): EngineMetricsSnapshot {
  const counts = readEngineDbCounts(store);
  return {
    ...counts,
    walBytes: readFileSize(`${store.dbPath}-wal`),
    freeDiskPct: readFreeDiskPct(store.dbPath),
  };
}
