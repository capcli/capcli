import {
  type DiagnosticCode,
  type EndpointBinding,
  type HttpAuthSpec,
  type IoDeliveryMode,
  type IoExecutionResult,
  type IoReply,
  type JcsObject,
  type JcsValue,
  type ResourceSpec,
  type SimMode,
  createCapcliError,
} from "@capcli/protocol";
import { hmacSha256Hex, isJcsObject, parseJcs } from "@capcli/sdk";
import type { IoOutboxQuotaRecord } from "./driver.types";

const BLOCKED_HOST_SUFFIXES = [".localhost", ".local", ".internal"];
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const CRLF_RE = /[\r\n\0]/;

const hostMatchesAllowlist = (host: string, allow: readonly string[]): boolean =>
  allow.some((entry) => {
    const norm = entry.toLowerCase();
    return norm.startsWith("*.") ? host.endsWith(norm.slice(1)) && host.length > norm.length - 1 : host === norm;
  });

const parseIpv4Octets = (ip: string): readonly number[] | null => {
  const m = IPV4_RE.exec(ip);
  if (m === null) return null;
  const octs = m.slice(1, 5).map(Number);
  return octs.length === 4 && octs.every((n) => n >= 0 && n <= 255) ? octs : null;
};

const isBlockedIpv4 = (octs: readonly number[]): boolean => {
  const [a = 0, b = 0] = octs;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
};

export function assertSafeIpLiteralCore(rawIp: string): void {
  const ip = rawIp.replace(/^\[|\]$/g, "").toLowerCase();
  const v4 = parseIpv4Octets(ip);
  if (v4 !== null) {
    if (isBlockedIpv4(v4)) throw createCapcliError("E_IO_SSRF", `blocked egress ip ${rawIp}`, "caller");
    return;
  }
  if (ip.includes(":")) {
    if (
      ip === "::" ||
      ip === "::1" ||
      ip.startsWith("fe8") ||
      ip.startsWith("fe9") ||
      ip.startsWith("fea") ||
      ip.startsWith("feb") ||
      ip.startsWith("fc") ||
      ip.startsWith("fd") ||
      ip.startsWith("ff")
    ) {
      throw createCapcliError("E_IO_SSRF", `blocked egress ipv6 ${rawIp}`, "caller");
    }
    if (ip.startsWith("::ffff:")) {
      const tail = ip.slice(7);
      const mapped = parseIpv4Octets(tail);
      if (mapped !== null) {
        if (isBlockedIpv4(mapped)) throw createCapcliError("E_IO_SSRF", `blocked mapped egress ip ${rawIp}`, "caller");
        return;
      }
      const parts = tail.split(":");
      if (parts.length === 2) {
        const hi = Number.parseInt(parts[0] ?? "0", 16);
        const lo = Number.parseInt(parts[1] ?? "0", 16);
        if (isBlockedIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff])) {
          throw createCapcliError("E_IO_SSRF", `blocked mapped egress ipv6 ${rawIp}`, "caller");
        }
      }
    }
  }
}

const parseRetryAfterMs = (header: string | null, nowMs: number): number => {
  if (header === null || header.trim().length === 0) return 5_000;
  const secs = Number(header);
  const raw = Number.isFinite(secs) ? secs * 1_000 : Date.parse(header) - nowMs;
  return Number.isFinite(raw) ? Math.max(1_000, Math.min(300_000, Math.round(raw))) : 5_000;
};

export function resolveIoTargetUrlCore(baseUrl: string, pathTemplate: string, params: JcsObject, egressHosts: readonly string[]): string {
  const base = new URL(baseUrl);
  if (base.protocol !== "https:" && base.protocol !== "http:")
    throw createCapcliError("E_IO_SSRF", `disallowed protocol ${base.protocol}`, "caller");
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

export function assertSafeEgressHostCore(urlStr: string): void {
  const u = new URL(urlStr);
  if (u.protocol !== "https:" && u.protocol !== "http:")
    throw createCapcliError("E_IO_SSRF", `disallowed protocol ${u.protocol}`, "caller");
  if (u.username.length > 0 || u.password.length > 0) throw createCapcliError("E_IO_SSRF", "userinfo disallowed in egress URL", "caller");
  const host = u.hostname.toLowerCase();
  if (
    host.length === 0 ||
    host === "localhost" ||
    BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s)) ||
    /^(?:0x[0-9a-f]+|\d+)$/.test(host)
  ) {
    throw createCapcliError("E_IO_SSRF", `blocked egress host ${host}`, "caller");
  }
  assertSafeIpLiteralCore(host);
}

export function normalizeIoReplyCore(
  ok: boolean,
  data?: JcsValue,
  errorCode?: DiagnosticCode,
  httpStatus?: number,
  ioId?: string,
): IoReply {
  return {
    ok,
    ...(data !== undefined ? { data } : {}),
    ...(errorCode !== undefined ? { error_code: errorCode } : {}),
    ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
    ...(ioId !== undefined ? { io_id: ioId } : {}),
  };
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
): Readonly<Record<string, string>> {
  const secret = secrets[auth.vaultRef];
  if (secret === undefined || secret.length === 0)
    throw createCapcliError("E_MISSING_SECRET", `missing vault secret ${auth.vaultRef}`, "caller");
  if (CRLF_RE.test(secret) || CRLF_RE.test(idempotencyKey) || (idempotencyHeader !== undefined && CRLF_RE.test(idempotencyHeader))) {
    throw createCapcliError("E_CONTRACT_VIOLATION", "CRLF forbidden in request headers", "caller");
  }
  const authHdr: Readonly<Record<HttpAuthSpec["type"], Readonly<Record<string, string>>>> = {
    bearer: { authorization: `Bearer ${secret}` },
    basic: { authorization: `Basic ${Buffer.from(secret, "utf8").toString("base64")}` },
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
): IoExecutionResult {
  if (status >= 200 && status < 300) return { status: "done", http_status: status };
  if (status === 429)
    return {
      status: "retry",
      http_status: status,
      error_code: "E_IO_RATE_LIMIT",
      next_deliver_at: nowMs + parseRetryAfterMs(retryAfterHeader, nowMs),
    };
  if (status >= 500) {
    if (delivery === "at_most_once") return { status: "ambiguous", http_status: status, error_code: "E_IO_AMBIGUOUS" };
    return {
      status: "retry",
      http_status: status,
      error_code: "E_IO_UPSTREAM",
      next_deliver_at: nowMs + parseRetryAfterMs(retryAfterHeader, nowMs),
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
