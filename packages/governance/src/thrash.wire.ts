import { penalizePermit, recordDenialAndCount } from "@capcli/engine";
import { type DiagnosticCode, type EngineStoreHandle, FROZEN_LIMITS } from "@capcli/protocol";
import type { ThrashCheckResult } from "./verify.types.js";

const BASE_COOLDOWN_MS = 5_000;
const MAX_COOLDOWN_MS = 300_000;

export function recordDenialAndCheckThrash(
  store: EngineStoreHandle,
  permitId: string,
  target: string,
  errorCode: DiagnosticCode,
  nowMs: number,
): ThrashCheckResult {
  const denialCount = recordDenialAndCount(store, permitId, target, errorCode, nowMs);
  const pausedUntil =
    denialCount < FROZEN_LIMITS.THRASH_CUTOFF
      ? null
      : nowMs + Math.min(MAX_COOLDOWN_MS, BASE_COOLDOWN_MS * 2 ** Math.min(denialCount - FROZEN_LIMITS.THRASH_CUTOFF, 10));
  if (pausedUntil !== null) penalizePermit(store, permitId, denialCount, pausedUntil);
  return { blocked: pausedUntil !== null, denial_count: denialCount, paused_until: pausedUntil };
}
