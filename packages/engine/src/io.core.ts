import { type DiagnosticCode, type IoReply, type JcsObject, type JcsValue, UnimplementedError } from "@capcli/protocol";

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

export function assertIoRateQuotaCore(_minCount: number, _monthCount: number, _callsPerMin: number, _callsPerMonth: number): void {
  throw new UnimplementedError("io.assertRateQuota");
}
