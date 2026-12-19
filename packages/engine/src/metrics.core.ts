import type { PrometheusSnapshot } from "@capcli/protocol";

export const formatMetricsPrometheusCore = (metrics: PrometheusSnapshot): string =>
  `${[
    `# TYPE capcli_quarantined_cells gauge\ncapcli_quarantined_cells ${metrics.quarantined_cells}`,
    `# TYPE capcli_dlq_depth gauge\ncapcli_dlq_depth ${metrics.dlq_depth}`,
    `# TYPE capcli_ambiguous_io gauge\ncapcli_ambiguous_io ${metrics.ambiguous_io}`,
    `# TYPE capcli_wal_bytes gauge\ncapcli_wal_bytes ${metrics.wal_bytes}`,
    `# TYPE capcli_free_disk_pct gauge\ncapcli_free_disk_pct ${metrics.free_disk_pct}`,
    `# TYPE capcli_secret_leaks counter\ncapcli_secret_leaks ${metrics.secret_leaks}`,
  ].join("\n")}\n`;
