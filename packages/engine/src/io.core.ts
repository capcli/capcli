import { type EndpointBinding, type JcsObject, type JcsValue, type ResourceSpec, UnimplementedError } from "@capcli/protocol";
import type { IoExecutionResult, ReconcileIoInput } from "./driver.types";

export function resolveIoTargetUrlCore(
  _baseUrl: string,
  _pathTemplate: string,
  _params: JcsObject,
  _egressHosts: readonly string[],
): string {
  throw new UnimplementedError("io.resolveTargetUrl");
}

export function assertSafeEgressHostCore(_urlStr: string): void {
  throw new UnimplementedError("io.assertSafeHost");
}

export function computeRetryAfterDeliverAtCore(_nowMs: number, _retryAfterHeader: string | null): number {
  throw new UnimplementedError("io.computeRetryAfter");
}

export function executeIoOutboxCore(
  _dbPath: string,
  _outboxId: string,
  _binding: EndpointBinding,
  _vaultSecret: string,
  _spec: ResourceSpec,
): IoExecutionResult {
  throw new UnimplementedError("io.executeOutbox");
}

export function reconcileAmbiguousIoCore(_dbPath: string, _input: ReconcileIoInput, _normalizedPayload: JcsValue): boolean {
  throw new UnimplementedError("io.reconcileAmbiguous");
}
