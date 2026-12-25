import type { EngineMetricsSnapshot, EngineScopedCounts } from "@capcli/engine";
import type { AttentionSnapshot } from "@capcli/protocol";

/** Surface owns Prometheus text rendering from the numeric engine snapshot. */
export function renderPrometheusMetrics(metrics: EngineMetricsSnapshot): string {
  return `${[
    `# TYPE capcli_quarantined_cells gauge\ncapcli_quarantined_cells ${metrics.quarantinedCells}`,
    `# TYPE capcli_dlq_depth gauge\ncapcli_dlq_depth ${metrics.dlqDepth}`,
    `# TYPE capcli_ambiguous_io gauge\ncapcli_ambiguous_io ${metrics.ambiguousIo}`,
    `# TYPE capcli_wal_bytes gauge\ncapcli_wal_bytes ${metrics.walBytes}`,
    `# TYPE capcli_free_disk_pct gauge\ncapcli_free_disk_pct ${metrics.freeDiskPct}`,
    `# TYPE capcli_secret_leaks counter\ncapcli_secret_leaks ${metrics.secretLeaks}`,
  ].join("\n")}\n`;
}

export function projectAttentionSnapshot(counts: EngineScopedCounts): AttentionSnapshot {
  return {
    quarantined: counts.quarantinedCells,
    dlq: counts.dlqDepth,
    ambiguous_io: counts.ambiguousIo,
    awaiting_approval: counts.statusCells,
  };
}
