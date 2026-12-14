import type { DiagnosticCode, EngineStoreHandle } from "@capcli/protocol";
import { penalizePermitAdapter, recordAndCountDenialsAdapter } from "./governance-store.adapter";
import { buildThrashCheckResultCore, computeThrashCooldownCore } from "./thrash.core";
import type { ThrashCheckResult } from "./verify.types";

export function recordDenialAndCheckThrash(
  store: EngineStoreHandle,
  permitId: string,
  target: string,
  errorCode: DiagnosticCode,
  nowMs: number,
): ThrashCheckResult {
  const denialCount = recordAndCountDenialsAdapter(store, permitId, target, errorCode, nowMs);
  const pausedUntil = computeThrashCooldownCore(denialCount, nowMs);
  if (pausedUntil !== null) penalizePermitAdapter(store, permitId, denialCount, pausedUntil);
  return buildThrashCheckResultCore(denialCount, pausedUntil);
}
