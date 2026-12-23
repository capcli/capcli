import { FROZEN_LIMITS } from "@capcli/protocol";
import type { ThrashCheckResult } from "./verify.types.js";

const BASE_COOLDOWN_MS = 5_000;
const MAX_COOLDOWN_MS = 300_000;

export const computeThrashCooldownCore = (denialCount: number, nowMs: number): number | null =>
  denialCount < FROZEN_LIMITS.THRASH_CUTOFF
    ? null
    : nowMs + Math.min(MAX_COOLDOWN_MS, BASE_COOLDOWN_MS * 2 ** Math.min(denialCount - FROZEN_LIMITS.THRASH_CUTOFF, 10));

export const buildThrashCheckResultCore = (denialCount: number, pausedUntil: number | null): ThrashCheckResult => ({
  blocked: pausedUntil !== null,
  denial_count: denialCount,
  paused_until: pausedUntil,
});
