import {
  CRLF_RE,
  DiagCode,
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
  assertSafeEgressUrl,
  createCapcliError,
  encodeBase64Bytes,
  isBlockedIp,
  isJcsObject,
  isLoopbackHost,
  parseJcs,
  utf8Bytes,
} from "@capcli/protocol";
import type { IoOutboxQuotaRecord } from "./driver.types.js";

const hostMatchesAllowlist = (host: string, allow: readonly string[]): boolean =>
  allow.some((entry) => {
    const norm = entry.toLowerCase();
    return norm.startsWith("*.") ? host.endsWith(norm.slice(1)) && host.length > norm.length - 1 : host === norm;
  });

export function assertSafeIpLiteralCore(rawIp: string): void {
  if (isBlockedIp(rawIp)) throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: `blocked egress ip ${rawIp}`, culprit: "caller" });
}

const parseRetryAfterMs = (header: string | null, nowMs: number, parseHttpDate: (raw: string) => number): number => {
  if (header === null || header.trim().length === 0) return 5_000;
  const secs = Number(header);
  const raw = Number.isFinite(secs) ? secs * 1_000 : parseHttpDate(header) - nowMs;
  return Number.isFinite(raw) ? Math.max(1_000, Math.min(300_000, Math.round(raw))) : 5_000;
};

const parseEgressBaseUrl = (
  baseUrl: string,
  opts: { readonly httpsOnly?: boolean | undefined; readonly allowLoopback?: boolean | undefined },
): URL => {
  if (opts.allowLoopback === true) {
    let url: URL | null = null;
    try {
      url = new URL(baseUrl);
    } catch {
      url = null;
    }
    if (url !== null && isLoopbackHost(url.hostname.toLowerCase())) {
      if ((url.protocol !== "http:" && url.protocol !== "https:") || (opts.httpsOnly === true && url.protocol !== "https:"))
        throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: `blocked egress protocol ${url.protocol}`, culprit: "caller" });
      if (url.username.length > 0 || url.password.length > 0)
        throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: "egress url must not embed credentials", culprit: "caller" });
      return url;
    }
  }
  return assertSafeEgressUrl(baseUrl, { httpsOnly: opts.httpsOnly ?? false });
};

export function resolveIoTargetUrlCore(
  baseUrl: string,
  pathTemplate: string,
  params: JcsObject,
  egressHosts: readonly string[],
  opts: { readonly httpsOnly?: boolean | undefined; readonly allowLoopback?: boolean | undefined } = {},
): string {
  const base = parseEgressBaseUrl(baseUrl, opts);
  if (!hostMatchesAllowlist(base.hostname.toLowerCase(), egressHosts)) {
    throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: `host ${base.hostname} not in egressHosts`, culprit: "caller" });
  }
  if (pathTemplate.startsWith("//") || pathTemplate.includes("://"))
    throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: "unsafe path template", culprit: "caller" });
  const interpolated = pathTemplate.replace(/\{([a-zA-Z0-9_]+)\}/g, (_m, key: string) => {
    const val = params[key];
    if (val === undefined || val === null)
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `missing path param ${key}`, culprit: "caller" });
    const s = String(val);
    if (s.includes("/") || s === "." || s === ".." || CRLF_RE.test(s))
      throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: `unsafe path param ${key}`, culprit: "caller" });
    return encodeURIComponent(s);
  });
  const resolved = new URL(`${base.pathname.replace(/\/+$/, "")}/${interpolated.replace(/^\/+/, "")}`, base.origin);
  if (resolved.origin !== base.origin)
    throw createCapcliError({ code: DiagCode.E_IO_SSRF, remedy: "resolved URL escaped base origin", culprit: "caller" });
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
    : { ok: false, error_code: errorCode ?? DiagCode.E_IO_UPSTREAM, ...meta };
}

export function parseIoReqParamsCore(reqJson: string): JcsObject {
  const parsed = parseJcs(reqJson);
  if (!isJcsObject(parsed))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "io req_json must be object", culprit: "caller" });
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
    throw createCapcliError({ code: DiagCode.E_MISSING_SECRET, remedy: `missing vault secret ${auth.vaultRef}`, culprit: "caller" });
  if (CRLF_RE.test(secret) || CRLF_RE.test(idempotencyKey) || (idempotencyHeader !== undefined && CRLF_RE.test(idempotencyHeader))) {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "CRLF forbidden in request headers", culprit: "caller" });
  }
  const authHdr: Readonly<Record<HttpAuthSpec["type"], Readonly<Record<string, string>>>> = {
    bearer: { authorization: `Bearer ${secret}` },
    basic: { authorization: `Basic ${encodeBase64Bytes(utf8Bytes(secret))}` },
    hmac: { "x-signature": hmacSha256Hex(secret, idempotencyKey) },
  };
  return {
    "content-type": "application/json",
    ...authHdr[auth.type],
    ...(idempotencyHeader !== undefined ? { [idempotencyHeader.toLowerCase()]: idempotencyKey } : {}),
  };
}

export function classifyIoResponse(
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
      error_code: DiagCode.E_IO_RATE_LIMIT,
      next_deliver_at: nowMs + parseRetryAfterMs(retryAfterHeader, nowMs, parseHttpDate),
    };
  if (status >= 500) {
    if (delivery === "at_most_once") return { status: "ambiguous", http_status: status, error_code: DiagCode.E_IO_AMBIGUOUS };
    return {
      status: "retry",
      http_status: status,
      error_code: DiagCode.E_IO_UPSTREAM,
      next_deliver_at: nowMs + parseRetryAfterMs(retryAfterHeader, nowMs, parseHttpDate),
    };
  }
  return { status: "failed", http_status: status, error_code: DiagCode.E_IO_UPSTREAM };
}

export function assertIoRateQuotaCore(minCount: number, monthCount: number, callsPerMin: number, callsPerMonth: number): void {
  if (minCount >= callsPerMin || monthCount >= callsPerMonth) {
    throw createCapcliError({
      code: DiagCode.E_IO_RATE_LIMIT,
      remedy: "io rate quota exceeded",
      culprit: "caller",
      measured: Math.max(minCount, monthCount),
      ceiling: minCount >= callsPerMin ? callsPerMin : callsPerMonth,
    });
  }
}

export function resolveOutboxEndpointCore(
  record: IoOutboxQuotaRecord,
  resources: Readonly<Record<string, ResourceSpec>>,
  endpoints: Readonly<Record<string, EndpointBinding>>,
  simMode: SimMode,
): { readonly spec: ResourceSpec; readonly binding: EndpointBinding } {
  const spec = resources[record.row.resource_id];
  if (spec === undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unknown resource ${record.row.resource_id}`,
      culprit: "engine",
    });
  const binding = endpoints[spec.http.baseUrlRef] ?? endpoints[spec.http.baseUrlRef.replace(/^endpoint:\/\//, "")];
  if (binding !== undefined) return { spec, binding };
  if (simMode === "mock" || simMode === "dry-run") return { spec, binding: { baseUrl: "https://mock.invalid", egressHosts: [] } };
  throw createCapcliError({
    code: DiagCode.E_MISSING_SECRET,
    remedy: `missing endpoint binding ${spec.http.baseUrlRef}`,
    culprit: "caller",
  });
}

export function classifyIoTransportFaultCore(input: {
  readonly delivery: IoDeliveryMode;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly nowMs: number;
  readonly outboxId: string;
  readonly _errMessage: string;
}): IoExecutionResult {
  const { delivery, attempts, maxAttempts, nowMs, outboxId, _errMessage } = input;
  if (delivery === "at_most_once") {
    return {
      status: "ambiguous",
      error_code: DiagCode.E_IO_AMBIGUOUS,
      reply_payload: normalizeIoReplyCore(false, undefined, DiagCode.E_IO_AMBIGUOUS, undefined, outboxId),
    };
  }
  if (attempts >= maxAttempts) {
    return {
      status: "failed",
      error_code: DiagCode.E_IO_UPSTREAM,
      reply_payload: normalizeIoReplyCore(false, undefined, DiagCode.E_IO_UPSTREAM, undefined, outboxId),
    };
  }
  return {
    status: "retry",
    error_code: DiagCode.E_IO_UPSTREAM,
    next_deliver_at: nowMs + Math.min(60_000, 1_000 * 2 ** Math.max(0, attempts - 1)),
    reply_payload: normalizeIoReplyCore(false, undefined, DiagCode.E_IO_UPSTREAM, undefined, outboxId),
  };
}
