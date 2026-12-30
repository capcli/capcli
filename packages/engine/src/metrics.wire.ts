import { readFileSize, readFreeDiskPct } from "@capcli/runtime";
import { readEngineDbCounts } from "./metrics-table.wire.js";
import type { EngineMetricsSnapshot, EngineStore } from "./store.types.js";

export function readEngineMetricsSnapshot(store: EngineStore): EngineMetricsSnapshot {
  return {
    ...readEngineDbCounts(store),
    walBytes: readFileSize(`${store.dbPath}-wal`),
    freeDiskPct: readFreeDiskPct(store.dbPath),
  };
}
