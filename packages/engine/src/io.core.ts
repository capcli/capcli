import {
  CRLF_RE,
  type DiagnosticCode,
  type EndpointBinding,
  type HmacFn,
  type HttpAuthSpec,
  type IoDeliveryMode,
  type IoExecutionResult,
  type IoReply,
  type JcsObject,
  type JcsValue,
  type ResourceSpec,
  type SimMode,
  assertSafeEgressUrlCore,
  createCapcliError,
  encodeBase64PureCore,
  isBlockedIpCore,
  isJcsObject,
  parseJcs,
} from "@capcli/protocol";
import type { IoOutboxQuotaRecord } from "./driver.types.js";

const hostMatchesAllowlist = (host: string, allow: readonly string[]): boolean =>
  allow.some((entry) => {
    const norm = entry.toLowerCase();
    return norm.startsWith("*.") ? host.endsWith(norm.slice(1)) && host.length > norm.length - 1 : host === norm;
  });

export function assertSafeIpLiteralCore(rawIp: string): void {
  if (isBlockedIpCore(rawIp)) throw createCapcliError("E_IO_SSRF", `blocked egress ip ${rawIp}`, "caller");
}

const parseRetryAfterMs = (header: string | null, nowMs: number, parseHttpDate: (raw: string) => number): number => {
  if (header === null || header.trim().length === 0) return 5_000;
  const secs = Number(header);
  const raw = Number.isFinite(secs) ? secs * 1_000 : parseHttpDate(header) - nowMs;
  return Number.isFinite(raw) ? Math.max(1_000, Math.min(300_000, Math.round(raw))) : 5_000;
};

export function resolveIoTargetUrlCore(
  baseUrl: string,
  pathTemplate: string,
  params: JcsObject,
  egressHosts: readonly string[],
  opts: { readonly httpsOnly?: boolean | undefined } = {},
): string {
  const base = assertSafeEgressUrlCore(baseUrl, { httpsOnly: opts.httpsOnly ?? false });
  if (!hostMatchesAllowlist(base.hostname.toLowerCase(), egressHosts)) {
    throw createCapcliError("E_IO_SSRF", `host ${base.hostname} not in egressHosts`, "caller");
  }
  if (pathTemplate.startsWith("//") || pathTemplate.includes("://")) throw createCapcliError("E_IO_SSRF", "unsafe path template", "caller");
  const interpolated = pathTemplate.replace(/\{([a-zA-Z0-9_]+)\}/g, (_m, key: string) => {
    const val = params[key];
    if (val === undefined || val === null) throw createCapcliError("E_CONTRACT_VIOLATION", `missing path param ${key}`, "caller");
    const s = String(val);
    if (s.includes("/") || s === "." || s === ".." || CRLF_RE.test(s))
      throw createCapcliError("E_IO_SSRF", `unsafe path param ${key}`, "caller");
    return encodeURIComponent(s);
  });
  const resolved = new URL(`${base.pathname.replace(/\/+$/, "")}/${interpolated.replace(/^\/+/, "")}`, base.origin);
  if (resolved.origin !== base.origin) throw createCapcliError("E_IO_SSRF", "resolved URL escaped base origin", "caller");
  return resolved.toString();
}

export function normalizeIoReplyCore(
  ok: boolean,
  data?: JcsValue,
  errorCode?: DiagnosticCode,
  httpStatus?: number,
  ioId?: string,
): IoReply {
  const meta = {
    ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
    ...(ioId !== undefined ? { io_id: ioId } : {}),
  };
  return ok
    ? { ok: true, data: data === undefined ? null : data, ...meta }
    : { ok: false, error_code: errorCode ?? "E_IO_UPSTREAM", ...meta };
}

export function parseIoReqParamsCore(reqJson: string): JcsObject {
  const parsed = parseJcs(reqJson);
  if (!isJcsObject(parsed)) throw createCapcliError("E_CONTRACT_VIOLATION", "io req_json must be object", "caller");
  return parsed;
}

export function buildIoRequestHeadersCore(
  auth: HttpAuthSpec,
  secrets: Readonly<Record<string, string>>,
  idempotencyHeader: string | undefined,
  idempotencyKey: string,
  hmacSha256Hex: HmacFn,
): Readonly<Record<string, string>> {
  const secret = secrets[auth.vaultRef];
  if (secret === undefined || secret.length === 0)
    throw createCapcliError("E_MISSING_SECRET", `missing vault secret ${auth.vaultRef}`, "caller");
  if (CRLF_RE.test(secret) || CRLF_RE.test(idempotencyKey) || (idempotencyHeader !== undefined && CRLF_RE.test(idempotencyHeader))) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "CRLF forbidden in request headers", "caller");
  }
  const authHdr: Readonly<Record<HttpAuthSpec["type"], Readonly<Record<string, string>>>> = {
    bearer: { authorization: `Bearer ${secret}` },
    basic: { authorization: `Basic ${encodeBase64PureCore(new TextEncoder().encode(secret))}` },
    hmac: { "x-signature": hmacSha256Hex(secret, idempotencyKey) },
  };
  return {
    "content-type": "application/json",
    ...authHdr[auth.type],
    ...(idempotencyHeader !== undefined ? { [idempotencyHeader.toLowerCase()]: idempotencyKey } : {}),
  };
}

export function classifyIoResponseCore(
  status: number,
  delivery: IoDeliveryMode,
  nowMs: number,
  retryAfterHeader: string | null,
  parseHttpDate: (raw: string) => number = () => Number.NaN,
): IoExecutionResult {
  if (status >= 200 && status < 300) return { status: "done", http_status: status };
  if (status === 429)
    return {
      status: "retry",
      http_status: status,
      error_code: "E_IO_RATE_LIMIT",
      next_deliver_at: nowMs + parseRetryAfterMs(retryAfterHeader, nowMs, parseHttpDate),
    };
  if (status >= 500) {
    if (delivery === "at_most_once") return { status: "ambiguous", http_status: status, error_code: "E_IO_AMBIGUOUS" };
    return {
      status: "retry",
      http_status: status,
      error_code: "E_IO_UPSTREAM",
      next_deliver_at: nowMs + parseRetryAfterMs(retryAfterHeader, nowMs, parseHttpDate),
    };
  }
  return { status: "failed", http_status: status, error_code: "E_IO_UPSTREAM" };
}

export function assertIoRateQuotaCore(minCount: number, monthCount: number, callsPerMin: number, callsPerMonth: number): void {
  if (minCount >= callsPerMin || monthCount >= callsPerMonth) {
    throw createCapcliError(
      "E_IO_RATE_LIMIT",
      "io rate quota exceeded",
      "caller",
      Math.max(minCount, monthCount),
      minCount >= callsPerMin ? callsPerMin : callsPerMonth,
    );
  }
}

export function resolveOutboxEndpointCore(
  record: IoOutboxQuotaRecord,
  resources: Readonly<Record<string, ResourceSpec>>,
  endpoints: Readonly<Record<string, EndpointBinding>>,
  simMode: SimMode,
): { readonly spec: ResourceSpec; readonly binding: EndpointBinding } {
  const spec = resources[record.row.resource_id];
  if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${record.row.resource_id}`, "engine");
  const binding = endpoints[spec.http.baseUrlRef];
  if (binding !== undefined) return { spec, binding };
  if (simMode === "mock" || simMode === "dry-run") return { spec, binding: { baseUrl: "https://mock.invalid", egressHosts: [] } };
  throw createCapcliError("E_MISSING_SECRET", `missing endpoint binding ${spec.http.baseUrlRef}`, "caller");
}

export function classifyIoTransportFaultCore(
  delivery: IoDeliveryMode,
  attempts: number,
  maxAttempts: number,
  nowMs: number,
  outboxId: string,
  _errMessage: string,
): IoExecutionResult {
  if (delivery === "at_most_once") {
    return {
      status: "ambiguous",
      error_code: "E_IO_AMBIGUOUS",
      reply_payload: normalizeIoReplyCore(false, undefined, "E_IO_AMBIGUOUS", undefined, outboxId),
    };
  }
  if (attempts >= maxAttempts) {
    return {
      status: "failed",
      error_code: "E_IO_UPSTREAM",
      reply_payload: normalizeIoReplyCore(false, undefined, "E_IO_UPSTREAM", undefined, outboxId),
    };
  }
  return {
    status: "retry",
    error_code: "E_IO_UPSTREAM",
    next_deliver_at: nowMs + Math.min(60_000, 1_000 * 2 ** Math.max(0, attempts - 1)),
    reply_payload: normalizeIoReplyCore(false, undefined, "E_IO_UPSTREAM", undefined, outboxId),
  };
}
