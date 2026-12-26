import {
  CapcliDomainError,
  DiagCode,
  type EndpointBinding,
  type HttpTransportResponse,
  type IoExecutionResult,
  type IoOutboxQuotaRecord,
  type ResourceOpSpec,
  type ResourceSpec,
  type SimMode,
  createCapcliError,
  objectValues,
  parseJcs,
  validateSchemaNode,
} from "@capcli/protocol";
import { hmacSha256Hex } from "@capcli/runtime";
import type { IoHost } from "./driver.types.js";
import { fetchWithHardenedRedirects } from "./http-egress.wire.js";
import { executeIoSimCall } from "./io-sim.wire.js";
import {
  assertIoRateQuotaCore,
  buildIoRequestHeadersCore,
  classifyIoResponse,
  classifyIoTransportFaultCore,
  normalizeIoReplyCore,
  parseIoReqParamsCore,
  resolveIoTargetUrlCore,
} from "./io.core.js";
import { assertNoVaultLeak, findVaultLeakCore } from "./secret-leak.core.js";

async function failOutbox(
  host: IoHost,
  outboxId: string,
  errorCode: CapcliDomainError["diagnostic"]["code"],
  nowMs: number,
  httpStatus?: number,
): Promise<IoExecutionResult> {
  const result: IoExecutionResult = {
    status: "failed",
    error_code: errorCode,
    ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
    reply_payload: normalizeIoReplyCore(false, undefined, errorCode, httpStatus, outboxId),
  };
  await host.settle(outboxId, result, nowMs);
  return result;
}

async function checkUpstreamEchoLeak(input: {
  readonly host: IoHost;
  readonly outboxId: string;
  readonly permitId: string;
  readonly response: HttpTransportResponse;
  readonly secretValues: readonly string[];
  readonly nowMs: number;
}): Promise<IoExecutionResult | null> {
  const { host, outboxId, permitId, response, secretValues, nowMs } = input;
  const match = findVaultLeakCore(response.body, secretValues) ?? findVaultLeakCore(JSON.stringify(response.headers), secretValues);
  if (match === null) return null;
  // Embedded host revokes directly; over IPC the E_SECRET_LEAK settle makes
  // the kernel quarantine/revoke (permit id never crosses to io-server).
  if (match.confidence === "high" && permitId.length > 0) await host.revokePermit?.(permitId, nowMs);
  return failOutbox(host, outboxId, DiagCode.E_SECRET_LEAK, nowMs);
}

async function checkRateQuota(input: {
  readonly host: IoHost;
  readonly outboxId: string;
  readonly spec: ResourceSpec;
  readonly minCount: number;
  readonly monthCount: number;
  readonly nowMs: number;
}): Promise<IoExecutionResult | null> {
  const { host, outboxId, spec, minCount, monthCount, nowMs } = input;
  try {
    assertIoRateQuotaCore(minCount, monthCount, spec.http.rate_limit.calls_per_min, spec.http.rate_limit.calls_per_month);
    return null;
  } catch (err) {
    if (!(err instanceof CapcliDomainError) || err.diagnostic.code !== DiagCode.E_IO_RATE_LIMIT) throw err;
    const limited: IoExecutionResult = {
      status: "retry",
      error_code: DiagCode.E_IO_RATE_LIMIT,
      next_deliver_at: nowMs + 60_000,
      reply_payload: normalizeIoReplyCore(false, undefined, DiagCode.E_IO_RATE_LIMIT, 429, outboxId),
    };
    await host.settle(outboxId, limited, nowMs);
    return limited;
  }
}

async function finalizeIoResponse(
  host: IoHost,
  outboxId: string,
  opSpec: ResourceOpSpec,
  response: HttpTransportResponse,
  nowMs: number,
): Promise<IoExecutionResult> {
  const baseResult = classifyIoResponse(response.status, opSpec.delivery, nowMs, response.headers["retry-after"] ?? null);
  let parsedBody: ReturnType<typeof parseJcs> | undefined;
  if (baseResult.status === "done" && response.body.length > 0) {
    try {
      parsedBody = parseJcs(response.body);
    } catch {
      return failOutbox(host, outboxId, DiagCode.E_CONTRACT_VIOLATION, nowMs, response.status);
    }
  }
  if (baseResult.status === "done") {
    const resErrors = validateSchemaNode(opSpec.res, parsedBody ?? null);
    if (resErrors.length > 0) {
      return failOutbox(host, outboxId, DiagCode.E_CONTRACT_VIOLATION, nowMs, response.status);
    }
  }
  let result: IoExecutionResult;
  if (baseResult.status === "done") {
    result = {
      status: "done",
      http_status: response.status,
      reply_payload: normalizeIoReplyCore(true, parsedBody, undefined, response.status, outboxId),
    };
  } else if (baseResult.status === "retry") {
    result = {
      status: "retry",
      http_status: response.status,
      error_code: baseResult.error_code,
      next_deliver_at: baseResult.next_deliver_at,
      reply_payload: normalizeIoReplyCore(false, undefined, baseResult.error_code, response.status, outboxId),
    };
  } else {
    result = {
      status: baseResult.status,
      http_status: response.status,
      error_code: baseResult.error_code,
      reply_payload: normalizeIoReplyCore(false, undefined, baseResult.error_code, response.status, outboxId),
    };
  }
  await host.settle(outboxId, result, nowMs);
  return result;
}

async function advanceAtMostOnceLease(host: IoHost, delivery: ResourceOpSpec["delivery"]): Promise<void> {
  if (delivery !== "at_most_once") return;
  await host.flushAtMostOnce?.();
}

const isTerminalFetchError = (err: Error): err is CapcliDomainError =>
  err instanceof CapcliDomainError && (err.diagnostic.code === DiagCode.E_IO_SSRF || err.diagnostic.code === DiagCode.E_EGRESS_OVERFLOW);

interface IoRealCallInput {
  readonly host: IoHost;
  readonly binding: EndpointBinding;
  readonly spec: ResourceSpec;
  readonly opSpec: ResourceOpSpec;
  readonly record: IoOutboxQuotaRecord;
  readonly nowMs: number;
}

async function executeIoRealCall(input: IoRealCallInput): Promise<{ readonly result: IoExecutionResult }> {
  const { host, binding, spec, opSpec, record, nowMs } = input;
  const outboxId = record.row.id;
  const limits = host.limits();
  try {
    const limited = await checkRateQuota({ host, outboxId, spec, minCount: record.minCount, monthCount: record.monthCount, nowMs });
    if (limited !== null) return { result: limited };
    const secrets = host.vaultSecrets(spec.vault_refs);
    const secretValues = objectValues(secrets);
    const targetUrl = resolveIoTargetUrlCore(
      binding.base_url,
      opSpec.path,
      parseIoReqParamsCore(record.row.req_json),
      binding.egress_hosts,
      { httpsOnly: binding.allow_http !== true, allowLoopback: binding.allow_http === true },
    );
    assertNoVaultLeak(record.row.req_json, secretValues);
    const headers = buildIoRequestHeadersCore(
      spec.http.auth,
      secrets,
      opSpec.idempotency_header,
      record.row.idempotency_key,
      hmacSha256Hex,
    );
    await advanceAtMostOnceLease(host, opSpec.delivery);
    const body = opSpec.method === "GET" || opSpec.method === "DELETE" ? undefined : record.row.req_json;
    let response: HttpTransportResponse;
    try {
      response = await fetchWithHardenedRedirects(
        {
          url: targetUrl,
          method: opSpec.method,
          headers,
          body,
          httpsOnly: binding.allow_http !== true,
          egressHosts: binding.egress_hosts,
          maxBytes: limits.max_call_egress_bytes,
          timeoutMs: limits.timeout_ms,
        },
        { allowLoopback: binding.allow_http === true },
      );
    } catch (err) {
      if (err instanceof Error && isTerminalFetchError(err)) {
        return { result: await failOutbox(host, outboxId, err.diagnostic.code, nowMs) };
      }
      const fault = classifyIoTransportFaultCore({
        delivery: opSpec.delivery,
        attempts: record.row.attempts,
        maxAttempts: limits.max_attempts,
        nowMs,
        outboxId,
      });
      await host.settle(outboxId, fault, nowMs);
      return { result: fault };
    }
    const leaked = await checkUpstreamEchoLeak({ host, outboxId, permitId: record.permitId, response, secretValues, nowMs });
    return { result: leaked ?? (await finalizeIoResponse(host, outboxId, opSpec, response, nowMs)) };
  } catch (err) {
    const result = await failOutbox(host, outboxId, err instanceof CapcliDomainError ? err.diagnostic.code : DiagCode.E_IO_UPSTREAM, nowMs);
    return { result };
  }
}

export function executeIoOutboxRecord(input: {
  readonly host: IoHost;
  readonly record: IoOutboxQuotaRecord;
  readonly binding: EndpointBinding;
  readonly spec: ResourceSpec;
  readonly simMode: SimMode;
  readonly nowMs: number;
}): Promise<{ readonly result: IoExecutionResult }> {
  const { host, record, binding, spec, simMode, nowMs } = input;
  const opSpec = spec.operations[record.row.op];
  if (opSpec === undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unknown io op ${spec.id}.${record.row.op}`,
      culprit: "engine",
    });
  if (simMode === "dry-run" || simMode === "mock") {
    return executeIoSimCall({ host, record, spec, opSpec, simMode, nowMs });
  }
  if (simMode === "prod-only" && host.env() !== "prod") {
    throw createCapcliError({
      code: DiagCode.E_ENV_MISMATCH,
      remedy: `io ${spec.id}.${record.row.op} blocked by prod-only sim mode`,
      culprit: "caller",
    });
  }
  return executeIoRealCall({ host, binding, spec, opSpec, record, nowMs });
}
