import { penalizePermitAdapter, recordDenialAndCountAdapter } from "@capcli/engine";
import type { DiagnosticCode, EngineStoreHandle } from "@capcli/protocol";
import { buildThrashCheckResultCore, computeThrashCooldownCore } from "./thrash.core";
import type { ThrashCheckResult } from "./verify.types";

export function recordDenialAndCheckThrash(
  store: EngineStoreHandle,
  permitId: string,
  target: string,
  errorCode: DiagnosticCode,
  nowMs: number,
): ThrashCheckResult {
  const denialCount = recordDenialAndCountAdapter(store, permitId, target, errorCode, nowMs);
  const pausedUntil = computeThrashCooldownCore(denialCount, nowMs);
  if (pausedUntil !== null) penalizePermitAdapter(store, permitId, denialCount, pausedUntil, nowMs);
  return buildThrashCheckResultCore(denialCount, pausedUntil);
}
