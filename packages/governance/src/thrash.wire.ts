import type { DiagnosticCode, EngineStoreHandle } from "@capcli/contracts";
import { penalizePermit, recordAndCountDenials } from "@capcli/engine";
import type { ThrashCheckResult } from "./verify.types";
import { buildThrashCheckResultCore, computeThrashCooldownCore } from "./thrash.core";

export function recordDenialAndCheckThrash(
  store: EngineStoreHandle,
  permitId: string,
  target: string,
  errorCode: DiagnosticCode,
  nowMs: number,
): ThrashCheckResult {
  const denialCount = recordAndCountDenials(store, permitId, target, errorCode, nowMs);
  const pausedUntil = computeThrashCooldownCore(denialCount, nowMs);
  if (pausedUntil !== null) penalizePermit(store, permitId, denialCount, pausedUntil);
  return buildThrashCheckResultCore(denialCount, pausedUntil);
}
