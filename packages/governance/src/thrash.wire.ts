import { type EngineStoreHandle, penalizePermit } from "@capcli/engine";
import type { DiagnosticCode } from "@capcli/protocol";
import { recordAndCountDenialsAdapter } from "./apply.adapter";
import type { ThrashCheckResult } from "./apply.types";
import { buildThrashCheckResultCore, computeThrashCooldownCore } from "./diff.core";

export function recordDenialAndCheckThrash(
  store: EngineStoreHandle,
  permitId: string,
  target: string,
  errorCode: DiagnosticCode,
  nowMs: number,
): ThrashCheckResult {
  const denialCount = recordAndCountDenialsAdapter(store, permitId, target, errorCode, nowMs);
  const pausedUntil = computeThrashCooldownCore(denialCount, nowMs);
  if (pausedUntil !== null) penalizePermit(store, permitId, denialCount, pausedUntil);
  return buildThrashCheckResultCore(denialCount, pausedUntil);
}
