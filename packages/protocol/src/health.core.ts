import type { ServerProjection } from "./cli.types.js";
import type { ServerHealth, ServerHealthLive } from "./ipc.types.js";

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

export type ServerHealthLiveFields = Omit<ServerHealthLive, "ok" | "degraded" | "rebuilding">;

export interface ServerHealthFlags {
  readonly rebuilding: boolean;
  readonly down?: boolean | undefined;
  readonly degraded: boolean;
  readonly rebuilding_ok?: boolean | undefined;
}

export function deriveServerHealthCore(live: ServerHealthLiveFields, flags: ServerHealthFlags): ServerHealth {
  if (flags.rebuilding)
    return { ...live, status: "rebuilding", ok: flags.rebuilding_ok ?? false, degraded: flags.degraded, rebuilding: true };
  if (flags.down === true)
    return { ...live, status: "down", ok: false, ...(flags.degraded ? { degraded: true as const } : {}), rebuilding: false };
  if (flags.degraded) return { ...live, status: "degraded", ok: true, degraded: true, rebuilding: false };
  return { ...live, status: "up", ok: true, degraded: false, rebuilding: false };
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
