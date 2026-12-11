import type { EngineStoreHandle } from "@capcli/engine";
import type { DiagnosticCode } from "@capcli/protocol";
import type { ThrashCheckResult } from "./apply.types";
import { computeThrashCooldownCore, recordThrashDenialCore } from "./diff.core";

export function recordDenialAndCheckThrash(
  store: EngineStoreHandle,
  permitId: string,
  target: string,
  errorCode: DiagnosticCode,
  nowMs: number,
): ThrashCheckResult {
  const result = recordThrashDenialCore(store.dbPath, permitId, target, errorCode, nowMs);
  computeThrashCooldownCore(result.denial_count, nowMs);
  return result;
}
