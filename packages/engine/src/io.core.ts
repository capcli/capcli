import {
  type DiagnosticCode,
  type HttpAuthSpec,
  type IoDeliveryMode,
  type IoReply,
  type JcsObject,
  type JcsValue,
  UnimplementedError,
} from "@capcli/protocol";
import type { IoExecutionResult } from "./driver.types";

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

export function normalizeIoReplyCore(
  _ok: boolean,
  _data?: JcsValue,
  _errorCode?: DiagnosticCode,
  _httpStatus?: number,
  _ioId?: string,
): IoReply {
  throw new UnimplementedError("io.normalizeReply");
}

export function parseIoReqParamsCore(_reqJson: string): JcsObject {
  throw new UnimplementedError("io.parseReqParams");
}

export function buildIoRequestHeadersCore(
  _auth: HttpAuthSpec,
  _secrets: Readonly<Record<string, string>>,
  _idempotencyHeader: string | undefined,
  _idempotencyKey: string,
): Readonly<Record<string, string>> {
  throw new UnimplementedError("io.buildRequestHeaders");
}

export function classifyIoResponseCore(
  _status: number,
  _delivery: IoDeliveryMode,
  _nowMs: number,
  _retryAfterHeader: string | null,
): IoExecutionResult {
  throw new UnimplementedError("io.classifyResponse");
}

export function assertIoRateQuotaCore(_minCount: number, _monthCount: number, _callsPerMin: number, _callsPerMonth: number): void {
  throw new UnimplementedError("io.assertRateQuota");
}
