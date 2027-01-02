import { CRLF_RE, DiagCode } from "@capcli/protocol";
import type { EndpointBinding, HmacFn, HttpAuthSpec, IoDeliveryMode, IoExecutionResult } from "@capcli/protocol";
import type { IoOutboxQuotaRecord, JcsObject, JcsValue, ResourceSpec, SimMode } from "@capcli/protocol";
import { assertSafeEgressUrl, failCore, isJcsObject, normalizeIoReplyCore } from "@capcli/protocol";
import { parseHttpDateMsCore, parseJcs, parseUrl, utf8Bytes } from "@capcli/protocol";

const hostMatchesAllowlist = (host: string, allow: readonly string[]): boolean =>
  allow.some((entry) => {
    const norm = entry.toLowerCase();
    return norm.startsWith("*.") ? host.endsWith(norm.slice(1)) && host.length > norm.length - 1 : host === norm;
  });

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
  egress_hosts: readonly string[],
  opts: { readonly https_only?: boolean | undefined; readonly allow_loopback?: boolean | undefined } = {},
): string {
  const base = assertSafeEgressUrl(baseUrl, {
    https_only: opts.https_only ?? false,
    ...(opts.allow_loopback !== undefined ? { allow_loopback: opts.allow_loopback } : {}),
  });
  if (!hostMatchesAllowlist(base.hostname.toLowerCase(), egress_hosts))
    failCore(DiagCode.E_IO_SSRF, `host ${base.hostname} not in egress_hosts`, "caller");
  if (pathTemplate.startsWith("//") || pathTemplate.includes("://")) failCore(DiagCode.E_IO_SSRF, "unsafe path template", "caller");
  const interpolated = pathTemplate.replace(/\{([a-zA-Z0-9_]+)\}/g, (_m, key: string) => {
    const val = params[key];
    if (val === undefined || val === null) failCore(DiagCode.E_CONTRACT_VIOLATION, `missing path param ${key}`, "caller");
    const s = String(val);
    if (s.includes("/") || s === "." || s === ".." || CRLF_RE.test(s)) failCore(DiagCode.E_IO_SSRF, `unsafe path param ${key}`, "caller");
    return encodeURIComponent(s);
  });
  const resolved = parseUrl(`${base.pathname.replace(/\/+$/, "")}/${interpolated.replace(/^\/+/, "")}`, base.origin);
  if (resolved.origin !== base.origin) failCore(DiagCode.E_IO_SSRF, "resolved URL escaped base origin", "caller");
  return resolved.href;
}

export function parseIoReqParamsCore(reqJson: string): JcsObject {
  const parsed = parseJcs(reqJson);
  if (!isJcsObject(parsed)) failCore(DiagCode.E_CONTRACT_VIOLATION, "io req_json must be object", "caller");
  return parsed;
}

export function buildIoRequestHeadersCore(
  auth: HttpAuthSpec,
  secrets: Readonly<Record<string, string>>,
  idempotencyHeader: string | undefined,
  idempotencyKey: string,
  hmacSha256Hex: HmacFn,
  encodeBase64: (bytes: Uint8Array) => string,
): Readonly<Record<string, string>> {
  const secret = secrets[auth.vault_ref];
  if (secret === undefined || secret.length === 0) failCore(DiagCode.E_MISSING_SECRET, `missing vault secret ${auth.vault_ref}`, "caller");
  if (CRLF_RE.test(secret) || CRLF_RE.test(idempotencyKey) || (idempotencyHeader !== undefined && CRLF_RE.test(idempotencyHeader)))
    failCore(DiagCode.E_CONTRACT_VIOLATION, "CRLF forbidden in request headers", "caller");
  const authHdr: Readonly<Record<HttpAuthSpec["type"], Readonly<Record<string, string>>>> = {
    bearer: { authorization: `Bearer ${secret}` },
    basic: { authorization: `Basic ${encodeBase64(utf8Bytes(secret))}` },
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
  parseHttpDate: (raw: string) => number = parseHttpDateMsCore,
  attempts?: number,
  maxAttempts?: number,
): IoExecutionResult {
  if (status >= 200 && status < 300) return { status: "done", http_status: status };
  const exhausted = attempts !== undefined && maxAttempts !== undefined && attempts >= maxAttempts;
  if (status >= 500 && delivery === "at_most_once")
    return { status: "ambiguous", http_status: status, error_code: DiagCode.E_IO_AMBIGUOUS };
  const error_code = status === 429 ? DiagCode.E_IO_RATE_LIMIT : DiagCode.E_IO_UPSTREAM;
  if ((status === 429 || status >= 500) && !exhausted)
    return {
      status: "retry",
      http_status: status,
      error_code,
      next_deliver_at: nowMs + parseRetryAfterMs(retryAfterHeader, nowMs, parseHttpDate),
    };
  return { status: "failed", http_status: status, error_code };
}

type MockOutboxSettlementInput = {
  readonly status: number;
  readonly delivery: IoDeliveryMode;
  readonly nowMs: number;
  readonly retryAfterHeader?: string | null | undefined;
  readonly attempts?: number | undefined;
  readonly maxAttempts?: number | undefined;
  readonly body?: JcsValue | undefined;
  readonly outboxId: string;
};

export function classifyMockOutboxSettlement(input: MockOutboxSettlementInput): IoExecutionResult {
  const base = classifyIoResponse(
    input.status,
    input.delivery,
    input.nowMs,
    input.retryAfterHeader ?? null,
    undefined,
    input.attempts,
    input.maxAttempts,
  );
  if (base.status === "retry" || base.status === "ambiguous") return base;
  if (base.status === "done")
    return { ...base, reply_payload: normalizeIoReplyCore(true, input.body, undefined, input.status, input.outboxId) };
  return { ...base, reply_payload: normalizeIoReplyCore(false, undefined, base.error_code, input.status, input.outboxId) };
}

export function assertIoRateQuotaCore(minCount: number, monthCount: number, callsPerMin: number, callsPerMonth: number): void {
  if (minCount >= callsPerMin || monthCount >= callsPerMonth)
    failCore(DiagCode.E_IO_RATE_LIMIT, "io rate quota exceeded", "caller", {
      measured: Math.max(minCount, monthCount),
      ceiling: minCount >= callsPerMin ? callsPerMin : callsPerMonth,
    });
}

export function resolveOutboxEndpointCore(
  record: IoOutboxQuotaRecord,
  resources: Readonly<Record<string, ResourceSpec>>,
  endpoints: Readonly<Record<string, EndpointBinding>>,
  simMode: SimMode,
): { readonly spec: ResourceSpec; readonly binding: EndpointBinding } {
  const spec = Object.hasOwn(resources, record.row.resource_id) ? resources[record.row.resource_id] : undefined;
  if (spec === undefined) failCore(DiagCode.E_CONTRACT_VIOLATION, `unknown resource ${record.row.resource_id}`, "engine");
  const ref = spec.http.base_url_ref;
  const bare = ref.replace(/^endpoint:\/\//, "");
  const binding =
    (Object.hasOwn(endpoints, ref) ? endpoints[ref] : undefined) ?? (Object.hasOwn(endpoints, bare) ? endpoints[bare] : undefined);
  if (binding !== undefined) return { spec, binding };
  if (simMode === "mock" || simMode === "dry-run") return { spec, binding: { base_url: "https://mock.invalid", egress_hosts: [] } };
  failCore(DiagCode.E_MISSING_SECRET, `missing endpoint binding ${ref}`, "caller");
}

export function classifyIoTransportFaultCore(input: {
  readonly delivery: IoDeliveryMode;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly nowMs: number;
  readonly outboxId: string;
}): IoExecutionResult {
  const { delivery, attempts, maxAttempts, nowMs, outboxId } = input;
  if (delivery === "at_most_once")
    return {
      status: "ambiguous",
      error_code: DiagCode.E_IO_AMBIGUOUS,
      reply_payload: normalizeIoReplyCore(false, undefined, DiagCode.E_IO_AMBIGUOUS, undefined, outboxId),
    };
  if (attempts >= maxAttempts)
    return {
      status: "failed",
      error_code: DiagCode.E_IO_UPSTREAM,
      reply_payload: normalizeIoReplyCore(false, undefined, DiagCode.E_IO_UPSTREAM, undefined, outboxId),
    };
  return {
    status: "retry",
    error_code: DiagCode.E_IO_UPSTREAM,
    next_deliver_at: nowMs + Math.min(60_000, 1_000 * 2 ** Math.max(0, attempts - 1)),
    reply_payload: normalizeIoReplyCore(false, undefined, DiagCode.E_IO_UPSTREAM, undefined, outboxId),
  };
}
