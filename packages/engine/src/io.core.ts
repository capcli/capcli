import { type DiagnosticCode, type IoReply, type JcsObject, type JcsValue, UnimplementedError } from "@capcli/protocol";
import type { ReconcileIoInput } from "./driver.types";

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

export function normalizeIoReplyCore(
  _ok: boolean,
  _data?: JcsValue,
  _errorCode?: DiagnosticCode,
  _httpStatus?: number,
  _ioId?: string,
): IoReply {
  throw new UnimplementedError("io.normalizeReply");
}

export function reconcileAmbiguousIoCore(_input: ReconcileIoInput, _normalizedPayload: JcsValue): boolean {
  throw new UnimplementedError("io.reconcileAmbiguous");
}
