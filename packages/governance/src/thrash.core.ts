import { UnimplementedError } from "@capcli/contracts";
import type { ThrashCheckResult } from "./verify.types";

export function computeThrashCooldownCore(_denialCount: number, _nowMs: number): number | null {
  throw new UnimplementedError("thrash.computeCooldown");
}

export function buildThrashCheckResultCore(_denialCount: number, _pausedUntil: number | null): ThrashCheckResult {
  throw new UnimplementedError("thrash.buildResult");
}
