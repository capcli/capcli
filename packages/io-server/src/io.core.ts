import { CRLF_RE, type CapcliDomainError, type Culprit, DiagCode, type DiagnosticCode, type DiagnosticOptions } from "@capcli/protocol";
import type { EndpointBinding, HmacFn, HttpAuthSpec, IoDeliveryMode, IoExecutionResult } from "@capcli/protocol";
import type { IoOutboxQuotaRecord, JcsObject, JcsValue, ResourceSpec, SimMode, UrlLike } from "@capcli/protocol";
import { assertSafeEgressUrl, createCapcliError, fromEntries, isJcsObject, normalizeIoReplyCore, objectEntries } from "@capcli/protocol";
import { parseHttpDateMsCore, parseJcs, parseUrl, utf8Bytes } from "@capcli/protocol";
import type { RedirectState } from "./driver.types.js";

export const ioFail = (
  code: DiagnosticCode,
  remedy: string,
  culprit: Culprit = "caller",
  opts: DiagnosticOptions = {},
): CapcliDomainError => createCapcliError({ code, remedy, culprit, ...opts });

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
    throw ioFail(DiagCode.E_IO_SSRF, `host ${base.hostname} not in egress_hosts`);
  if (pathTemplate.startsWith("//") || pathTemplate.includes("://")) throw ioFail(DiagCode.E_IO_SSRF, "unsafe path template");
  const interpolated = pathTemplate.replace(/\{([a-zA-Z0-9_]+)\}/g, (_m, key: string) => {
    const val = params[key];
    if (val === undefined || val === null) throw ioFail(DiagCode.E_CONTRACT_VIOLATION, `missing path param ${key}`);
    const s = String(val);
    if (s.includes("/") || s === "." || s === ".." || CRLF_RE.test(s)) throw ioFail(DiagCode.E_IO_SSRF, `unsafe path param ${key}`);
    return encodeURIComponent(s);
  });
  const resolved = parseUrl(`${base.pathname.replace(/\/+$/, "")}/${interpolated.replace(/^\/+/, "")}`, base.origin);
  if (resolved.origin !== base.origin) throw ioFail(DiagCode.E_IO_SSRF, "resolved URL escaped base origin");
  return resolved.href;
}

export function parseIoReqParamsCore(reqJson: string): JcsObject {
  const parsed = parseJcs(reqJson);
  if (!isJcsObject(parsed)) throw ioFail(DiagCode.E_CONTRACT_VIOLATION, "io req_json must be object");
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
  if (secret === undefined || secret.length === 0) throw ioFail(DiagCode.E_MISSING_SECRET, `missing vault secret ${auth.vault_ref}`);
  if (CRLF_RE.test(secret) || CRLF_RE.test(idempotencyKey) || (idempotencyHeader !== undefined && CRLF_RE.test(idempotencyHeader)))
    throw ioFail(DiagCode.E_CONTRACT_VIOLATION, "CRLF forbidden in request headers");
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
    throw ioFail(DiagCode.E_IO_RATE_LIMIT, "io rate quota exceeded", "caller", {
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
  if (spec === undefined) throw ioFail(DiagCode.E_CONTRACT_VIOLATION, `unknown resource ${record.row.resource_id}`, "engine");
  const ref = spec.http.base_url_ref;
  const bare = ref.replace(/^endpoint:\/\//, "");
  const binding =
    (Object.hasOwn(endpoints, ref) ? endpoints[ref] : undefined) ?? (Object.hasOwn(endpoints, bare) ? endpoints[bare] : undefined);
  if (binding !== undefined) return { spec, binding };
  if (simMode === "mock" || simMode === "dry-run") return { spec, binding: { base_url: "https://mock.invalid", egress_hosts: [] } };
  throw ioFail(DiagCode.E_MISSING_SECRET, `missing endpoint binding ${ref}`);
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

export const MAX_REDIRECTS = 3;
export const MAX_REDIRECT_HOPS = 10;
export const REDIRECT_STATUSES: readonly number[] = [301, 302, 303, 307, 308];
const CROSS_ORIGIN_STRIPPED_HEADERS: readonly string[] = "authorization cookie x-signature x-api-key idempotency-key".split(" ");

export function assertRedirectAllowedCore(
  parsed: UrlLike,
  next: UrlLike,
  status: number,
  headers: Readonly<Record<string, string>>,
  body: string | undefined,
): Record<string, string> {
  if (parsed.protocol === "https:" && next.protocol === "http:")
    throw ioFail(DiagCode.E_IO_SSRF, "https to http redirect downgrade refused");
  if (next.origin === parsed.origin) return { ...headers };
  const carriesAuth = objectEntries(headers).some(
    ([name, value]) => CROSS_ORIGIN_STRIPPED_HEADERS.includes(name.toLowerCase()) && value.length > 0,
  );
  if (carriesAuth || (status !== 303 && body !== undefined && body.length > 0))
    throw ioFail(DiagCode.E_IO_SSRF, "cross-origin redirect carrying body or auth headers refused");
  return fromEntries(objectEntries(headers).filter(([name]) => !CROSS_ORIGIN_STRIPPED_HEADERS.includes(name.toLowerCase())));
}

export function nextRedirectStateCore(input: {
  readonly parsed: UrlLike;
  readonly loc: string;
  readonly status: number;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
}): RedirectState {
  const { parsed, loc, status, method, headers, body } = input;
  const next = parseUrl(loc, parsed.href);
  const dropBody = status === 303 || ((status === 301 || status === 302) && method === "POST");
  const nextHeaders = assertRedirectAllowedCore(parsed, next, status, headers, dropBody ? undefined : body);
  if (!dropBody) return { url: next.href, method, headers: nextHeaders, body };
  for (const name of Object.keys(nextHeaders))
    if (["content-type", "content-length"].includes(name.toLowerCase())) delete nextHeaders[name];
  return { url: next.href, method: "GET", headers: nextHeaders, body: undefined };
}
