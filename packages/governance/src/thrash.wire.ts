import { penalizePermit, recordDenialAndCount } from "@capcli/engine";
import type { DiagnosticCode, EngineStoreHandle } from "@capcli/protocol";
import { buildThrashCheckResultCore, computeThrashCooldownCore } from "./thrash.core.js";
import type { ThrashCheckResult } from "./verify.types.js";

export function recordDenialAndCheckThrash(
  store: EngineStoreHandle,
  permitId: string,
  target: string,
  errorCode: DiagnosticCode,
  nowMs: number,
): ThrashCheckResult {
  const denialCount = recordDenialAndCount(store, permitId, target, errorCode, nowMs);
  const pausedUntil = computeThrashCooldownCore(denialCount, nowMs);
  if (pausedUntil !== null) penalizePermit(store, permitId, denialCount, pausedUntil);
  return buildThrashCheckResultCore(denialCount, pausedUntil);
}
