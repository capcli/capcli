import {
  CapcliDomainError,
  DiagCode,
  type HttpTransportResponse,
  type IoExecutionResult,
  type JcsValue,
  type OutboxGeneration,
  type ResourceOpSpec,
  type ResourceSpec,
  createCapcliError,
  normalizeIoReplyCore,
  objectValues,
  parseJcs,
  validateSchemaNode,
} from "@capcli/protocol";
import { encodeBase64, hmacSha256Hex } from "@capcli/runtime";
import type { IoHost, IoOutboxRecordInput, SecretLeakForms } from "./driver.types.js";
import { fetchWithHardenedRedirects } from "./http-egress.wire.js";
import { authorizeOutboxEgress, outboxGenerationOf, settleOnceHost } from "./io-authorize.wire.js";
import { executeIoSimCall } from "./io-sim.wire.js";
import {
  assertIoRateQuotaCore,
  buildIoRequestHeadersCore,
  classifyIoResponse,
  classifyIoTransportFaultCore,
  parseIoReqParamsCore,
  resolveIoTargetUrlCore,
} from "./io.core.js";
import { assertNoVaultLeak, findVaultLeak } from "./secret-leak.core.js";
import { leakFormsListOf } from "./vault.wire.js";

async function failOutbox(
  host: IoHost,
  outboxId: string,
  errorCode: CapcliDomainError["diagnostic"]["code"],
  nowMs: number,
  generation: OutboxGeneration,
  httpStatus?: number,
): Promise<IoExecutionResult> {
  const result: IoExecutionResult = {
    status: "failed",
    error_code: errorCode,
    ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
    reply_payload: normalizeIoReplyCore(false, undefined, errorCode, httpStatus, outboxId),
  };
  await host.settle(outboxId, result, nowMs, generation);
  return result;
}

interface IoCheckInput {
  readonly host: IoHost;
  readonly outboxId: string;
  readonly nowMs: number;
  readonly generation: OutboxGeneration;
}

async function checkUpstreamEchoLeak(
  input: IoCheckInput & {
    readonly permitId: string;
    readonly response: HttpTransportResponse;
    readonly secretForms: readonly SecretLeakForms[];
  },
): Promise<IoExecutionResult | null> {
  const { host, outboxId, permitId, response, secretForms, nowMs, generation } = input;
  const match = findVaultLeak(response.body, secretForms) ?? findVaultLeak(JSON.stringify(response.headers), secretForms);
  if (match === null) return null;
  if (match.confidence === "high" && permitId.length > 0) await host.revokePermit?.(permitId, nowMs);
  return failOutbox(host, outboxId, DiagCode.E_SECRET_LEAK, nowMs, generation);
}

async function checkRateQuota(
  input: IoCheckInput & {
    readonly spec: ResourceSpec;
    readonly minCount: number;
    readonly monthCount: number;
    readonly attempts: number;
    readonly maxAttempts: number;
  },
): Promise<IoExecutionResult | null> {
  const { host, outboxId, spec, minCount, monthCount, attempts, maxAttempts, nowMs, generation } = input;
  try {
    assertIoRateQuotaCore(minCount, monthCount, spec.http.rate_limit.calls_per_min, spec.http.rate_limit.calls_per_month);
    return null;
  } catch (err) {
    if (!(err instanceof CapcliDomainError) || err.diagnostic.code !== DiagCode.E_IO_RATE_LIMIT) throw err;
    const limited: IoExecutionResult =
      attempts >= maxAttempts
        ? {
            status: "failed",
            error_code: DiagCode.E_IO_RATE_LIMIT,
            reply_payload: normalizeIoReplyCore(false, undefined, DiagCode.E_IO_RATE_LIMIT, 429, outboxId),
          }
        : {
            status: "retry",
            error_code: DiagCode.E_IO_RATE_LIMIT,
            next_deliver_at: nowMs + 60_000,
            reply_payload: normalizeIoReplyCore(false, undefined, DiagCode.E_IO_RATE_LIMIT, 429, outboxId),
          };
    await host.settle(outboxId, limited, nowMs, generation);
    return limited;
  }
}

async function finalizeIoResponse(
  host: IoHost,
  outboxId: string,
  opSpec: ResourceOpSpec,
  response: HttpTransportResponse,
  nowMs: number,
  attempts: number,
  maxAttempts: number,
  generation: OutboxGeneration,
): Promise<IoExecutionResult> {
  const baseResult = classifyIoResponse(
    response.status,
    opSpec.delivery,
    nowMs,
    response.headers["retry-after"] ?? null,
    undefined,
    attempts,
    maxAttempts,
  );
  let parsedBody: JcsValue | undefined;
  if (baseResult.status === "done" && response.body.length > 0) {
    try {
      parsedBody = parseJcs(response.body);
    } catch {
      return failOutbox(host, outboxId, DiagCode.E_CONTRACT_VIOLATION, nowMs, generation, response.status);
    }
  }
  if (baseResult.status === "done") {
    const resErrors = validateSchemaNode(opSpec.res, parsedBody ?? null);
    if (resErrors.length > 0) {
      return failOutbox(host, outboxId, DiagCode.E_CONTRACT_VIOLATION, nowMs, generation, response.status);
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
  await host.settle(outboxId, result, nowMs, generation);
  return result;
}

async function advanceAtMostOnceLease(host: IoHost, delivery: ResourceOpSpec["delivery"]): Promise<void> {
  if (delivery !== "at_most_once") return;
  await host.flushAtMostOnce?.();
}

const isTerminalFetchError = (err: Error): err is CapcliDomainError =>
  err instanceof CapcliDomainError &&
  (err.diagnostic.code === DiagCode.E_IO_SSRF ||
    err.diagnostic.code === DiagCode.E_EGRESS_OVERFLOW ||
    err.diagnostic.code === DiagCode.E_PERMIT_REVOKED);

type IoRealCallInput = Omit<IoOutboxRecordInput, "simMode"> & { readonly opSpec: ResourceOpSpec };

interface PreparedIoRequest {
  readonly targetUrl: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | undefined;
  readonly secretForms: readonly SecretLeakForms[];
}

const prepareIoRequest = (input: IoRealCallInput): PreparedIoRequest => {
  const { host, binding, spec, opSpec, record } = input;
  const secrets = host.vaultSecrets(spec.vault_refs);
  const secretForms = leakFormsListOf(host.leakFormsCache, objectValues(secrets));
  const targetUrl = resolveIoTargetUrlCore(binding.base_url, opSpec.path, parseIoReqParamsCore(record.row.req_json), binding.egress_hosts, {
    https_only: binding.allow_http !== true,
    allow_loopback: binding.allow_http === true,
  });
  assertNoVaultLeak(record.row.req_json, secretForms);
  const headers = buildIoRequestHeadersCore(
    spec.http.auth,
    secrets,
    opSpec.idempotency_header,
    record.row.idempotency_key,
    hmacSha256Hex,
    encodeBase64,
  );
  return {
    targetUrl,
    headers,
    body: opSpec.method === "GET" || opSpec.method === "DELETE" ? undefined : record.row.req_json,
    secretForms,
  };
};

class AuthorizeWithheld extends Error {
  readonly causeError: unknown;
  constructor(causeError: unknown) {
    super("authorize withheld");
    this.causeError = causeError;
  }
}

async function fetchIoResponse(input: IoRealCallInput, prepared: PreparedIoRequest): Promise<IoExecutionResult> {
  const { host, binding, opSpec, record, nowMs } = input;
  const outboxId = record.row.id;
  const limits = host.limits();
  let response: HttpTransportResponse;
  try {
    response = await fetchWithHardenedRedirects(
      {
        url: prepared.targetUrl,
        method: opSpec.method,
        headers: prepared.headers,
        body: prepared.body,
        https_only: binding.allow_http !== true,
        egress_hosts: binding.egress_hosts,
        maxBytes: limits.max_call_egress_bytes,
        timeoutMs: limits.timeout_ms,
      },
      {
        allow_loopback: binding.allow_http === true,
        authorize: async () => {
          try {
            await authorizeOutboxEgress(host, outboxId);
          } catch (err) {
            if (err instanceof CapcliDomainError && err.diagnostic.code === DiagCode.E_PERMIT_REVOKED) throw err;
            throw new AuthorizeWithheld(err);
          }
        },
      },
    );
  } catch (err) {
    if (err instanceof AuthorizeWithheld) throw err;
    if (err instanceof Error && isTerminalFetchError(err))
      return failOutbox(host, outboxId, err.diagnostic.code, nowMs, outboxGenerationOf(record));
    const fault = classifyIoTransportFaultCore({
      delivery: opSpec.delivery,
      attempts: record.row.attempts,
      maxAttempts: limits.max_attempts,
      nowMs,
      outboxId,
    });
    await host.settle(outboxId, fault, nowMs, outboxGenerationOf(record));
    return fault;
  }
  const leaked = await checkUpstreamEchoLeak({
    host,
    outboxId,
    permitId: record.permitId,
    response,
    secretForms: prepared.secretForms,
    nowMs,
    generation: outboxGenerationOf(record),
  });
  return (
    leaked ??
    finalizeIoResponse(host, outboxId, opSpec, response, nowMs, record.row.attempts, limits.max_attempts, outboxGenerationOf(record))
  );
}

const settleFailure = async (
  host: IoHost,
  outboxId: string,
  err: unknown,
  nowMs: number,
  generation: OutboxGeneration,
): Promise<{ readonly result: IoExecutionResult }> => ({
  result: await failOutbox(
    host,
    outboxId,
    err instanceof CapcliDomainError ? err.diagnostic.code : DiagCode.E_IO_UPSTREAM,
    nowMs,
    generation,
  ),
});

async function executeIoRealCall(input: IoRealCallInput): Promise<{ readonly result: IoExecutionResult }> {
  const { host, spec, opSpec, record, nowMs } = input;
  const outboxId = record.row.id;
  let prepared: PreparedIoRequest;
  try {
    const limited = await checkRateQuota({
      host,
      outboxId,
      spec,
      minCount: record.minCount,
      monthCount: record.monthCount,
      attempts: record.row.attempts,
      maxAttempts: host.limits().max_attempts,
      nowMs,
      generation: outboxGenerationOf(record),
    });
    if (limited !== null) return { result: limited };
    prepared = prepareIoRequest(input);
    await advanceAtMostOnceLease(host, opSpec.delivery);
  } catch (err) {
    return settleFailure(host, outboxId, err, nowMs, outboxGenerationOf(record));
  }
  try {
    return { result: await fetchIoResponse(input, prepared) };
  } catch (err) {
    if (err instanceof AuthorizeWithheld) throw err.causeError;
    return settleFailure(host, outboxId, err, nowMs, outboxGenerationOf(record));
  }
}

export function executeIoOutboxRecord(input: IoOutboxRecordInput): Promise<{ readonly result: IoExecutionResult }> {
  const { record, binding, spec, simMode, nowMs } = input;
  const host = settleOnceHost(input.host);
  const opSpec = Object.hasOwn(spec.operations, record.row.op) ? spec.operations[record.row.op] : undefined;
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
