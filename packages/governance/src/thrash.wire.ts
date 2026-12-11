import { type EngineStoreHandle, penalizePermit } from "@capcli/engine";
import type { DiagnosticCode } from "@capcli/protocol";
import type { ThrashCheckResult } from "./apply.types";
import { computeThrashCooldownCore, recordThrashDenialCore } from "./diff.core";

export function recordDenialAndCheckThrash(
  store: EngineStoreHandle,
  permitId: string,
  _target: string,
  _errorCode: DiagnosticCode,
  nowMs: number,
): ThrashCheckResult {
  const pausedUntil = computeThrashCooldownCore(1, nowMs);
  if (pausedUntil !== null) penalizePermit(store, permitId, 1, pausedUntil);
  return recordThrashDenialCore(permitId, pausedUntil);
}
