import { CapcliDomainError, DiagCode } from "@capcli/protocol";
import type { FaultInfo } from "./driver.types.js";

export function extractFaultInfoCore(err: CapcliDomainError | Error | null | undefined): FaultInfo {
  if (err instanceof CapcliDomainError) {
    return { code: err.diagnostic.code, culprit: err.diagnostic.culprit, reason: err.diagnostic.remedy, domainError: err };
  }
  return { code: DiagCode.E_WORKER_CRASH, culprit: "cell", reason: err instanceof Error ? err.message : String(err), domainError: null };
}
export function assertAllSettledCore<T>(settled: readonly PromiseSettledResult<T>[], label: string): void {
  const reasons: readonly (Error | object | string | number | boolean | null | undefined)[] = settled
    .filter((r): r is PromiseRejectedResult => r.status === "rejected")
    .map((r): Error | object | string | number | boolean | null | undefined => r.reason);
  if (reasons.length === 1) throw reasons[0];
  if (reasons.length > 1) throw new AggregateError(reasons, `${reasons.length} ${label} failures`);
}
