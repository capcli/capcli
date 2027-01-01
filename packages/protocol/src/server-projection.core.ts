import type { ServerProjection } from "./cli-view.types.js";
import type { ServerHealth } from "./ipc.types.js";

export function serverHealthFlagsCore(health: {
  readonly quarantined_count?: number | undefined;
  readonly degraded?: boolean | undefined;
}): {
  readonly quarantined: number;
  readonly degraded: boolean;
} {
  const quarantined = health.quarantined_count ?? 0;
  return { quarantined, degraded: health.degraded === true || quarantined > 0 };
}

export function projectServerHealthCore(id: string, health: ServerHealth, commitSeq: number): ServerProjection {
  const { quarantined, degraded } = serverHealthFlagsCore(health);
  return {
    id,
    status: health.status === "up" && degraded ? "degraded" : health.status,
    lag_commit_seq: Math.max(0, commitSeq - health.high_water_commit_seq),
    quarantined_count: quarantined,
    degraded,
    ...(health.status === "down" && health.last_exit_code !== undefined ? { last_exit_code: health.last_exit_code } : {}),
    ...(health.status === "down" && health.last_crash_at !== undefined ? { last_crash_at: health.last_crash_at } : {}),
  };
}
