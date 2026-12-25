import {
  CapcliDomainError,
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type EndpointBinding,
  type IoExecutionResult,
  type MirrorLease,
  type ResourceOpSpec,
  type ResourceSpec,
  type SimMode,
  createCapcliError,
  objectValues,
  parseJcs,
  validateSchemaNode,
} from "@capcli/protocol";
import { hmacSha256Hex } from "@capcli/runtime";
import type { IoOutboxQuotaRecord, MirrorBinding } from "./driver.types.js";
import type { HttpTransportResponse } from "./driver.types.js";
import { type ExecutionContext, loadExecutionContext } from "./execution-context.wire.js";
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
import { refreshMirrorHeartbeat, shipWalChunks } from "./mirror.wire.js";
import { revokePermitRow } from "./permit.repo.js";
import { assertNoVaultLeak, findVaultLeakCore } from "./secret-leak.core.js";
import type { EngineStore } from "./store.types.js";
import { markIoOutboxResult } from "./turn-commit.wire.js";

function failOutbox(
  store: EngineStore,
  outboxId: string,
  errorCode: CapcliDomainError["diagnostic"]["code"],
  nowMs: number,
  httpStatus?: number,
): IoExecutionResult {
  const result: IoExecutionResult = {
    status: "failed",
    error_code: errorCode,
    ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
    reply_payload: normalizeIoReplyCore(false, undefined, errorCode, httpStatus, outboxId),
  };
  markIoOutboxResult(store, outboxId, result, nowMs);
  return result;
}

function checkUpstreamEchoLeak(input: {
  readonly store: EngineStore;
  readonly outboxId: string;
  readonly permitId: string;
  readonly response: HttpTransportResponse;
  readonly secretValues: readonly string[];
  readonly nowMs: number;
}): IoExecutionResult | null {
  const { store, outboxId, permitId, response, secretValues, nowMs } = input;
  const match = findVaultLeakCore(response.body, secretValues) ?? findVaultLeakCore(JSON.stringify(response.headers), secretValues);
  if (match === null) return null;
  if (match.confidence === "high") revokePermitRow(store, permitId, nowMs);
  return failOutbox(store, outboxId, DiagCode.E_SECRET_LEAK, nowMs);
}

function checkRateQuota(input: {
  readonly store: EngineStore;
  readonly outboxId: string;
  readonly spec: ResourceSpec;
  readonly minCount: number;
  readonly monthCount: number;
  readonly nowMs: number;
}): IoExecutionResult | null {
  const { store, outboxId, spec, minCount, monthCount, nowMs } = input;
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
    markIoOutboxResult(store, outboxId, limited, nowMs);
    return limited;
  }
}

function finalizeIoResponse(
  store: EngineStore,
  outboxId: string,
  opSpec: ResourceOpSpec,
  response: HttpTransportResponse,
  nowMs: number,
): IoExecutionResult {
  const baseResult = classifyIoResponse(response.status, opSpec.delivery, nowMs, response.headers["retry-after"] ?? null);
  let parsedBody: ReturnType<typeof parseJcs> | undefined;
  if (baseResult.status === "done" && response.body.length > 0) {
    try {
      parsedBody = parseJcs(response.body);
    } catch {
      return failOutbox(store, outboxId, DiagCode.E_CONTRACT_VIOLATION, nowMs, response.status);
    }
  }
  if (baseResult.status === "done") {
    const resErrors = validateSchemaNode(opSpec.res, parsedBody ?? null);
    if (resErrors.length > 0) {
      return failOutbox(store, outboxId, DiagCode.E_CONTRACT_VIOLATION, nowMs, response.status);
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
  markIoOutboxResult(store, outboxId, result, nowMs);
  return result;
}

async function advanceAtMostOnceLease(
  store: EngineStore,
  delivery: ResourceOpSpec["delivery"],
  nowMs: number,
  mirror?: MirrorBinding,
): Promise<MirrorLease | undefined> {
  if (delivery !== "at_most_once" || mirror === undefined) return mirror?.lease;
  const shipped = await shipWalChunks(mirror.config, store.dbPath, mirror.lease, nowMs, mirror.s3);
  return refreshMirrorHeartbeat(mirror.config, shipped, nowMs, mirror.s3);
}

const isTerminalFetchError = (err: Error): err is CapcliDomainError =>
  err instanceof CapcliDomainError && (err.diagnostic.code === DiagCode.E_IO_SSRF || err.diagnostic.code === DiagCode.E_EGRESS_OVERFLOW);

interface IoRealCallInput {
  readonly store: EngineStore;
  readonly exec: ExecutionContext;
  readonly binding: EndpointBinding;
  readonly spec: ResourceSpec;
  readonly opSpec: ResourceOpSpec;
  readonly record: IoOutboxQuotaRecord;
  readonly nowMs: number;
  readonly mirror?: MirrorBinding | undefined;
}

async function executeIoRealCall(
  input: IoRealCallInput,
): Promise<{ readonly result: IoExecutionResult; readonly mirror?: MirrorLease | undefined }> {
  const { store, exec, binding, spec, opSpec, record, nowMs, mirror } = input;
  const outboxId = record.row.id;
  const limits = exec.registry()?.limits ?? DEFAULT_SYSTEM_LIMITS;
  try {
    const limited = checkRateQuota({ store, outboxId, spec, minCount: record.minCount, monthCount: record.monthCount, nowMs });
    if (limited !== null) return { result: limited, mirror: mirror?.lease };
    const secrets = exec.vaultSecrets(spec.vault_refs);
    const secretValues = objectValues(secrets);
    const targetUrl = resolveIoTargetUrlCore(
      binding.base_url,
      opSpec.path,
      parseIoReqParamsCore(record.row.req_json),
      binding.egress_hosts,
      {
        httpsOnly: binding.allow_http !== true,
        allowLoopback: binding.allow_http === true,
      },
    );
    assertNoVaultLeak(record.row.req_json, secretValues);
    const headers = buildIoRequestHeadersCore(
      spec.http.auth,
      secrets,
      opSpec.idempotency_header,
      record.row.idempotency_key,
      hmacSha256Hex,
    );
    const nextLease = await advanceAtMostOnceLease(store, opSpec.delivery, nowMs, mirror);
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
        return { result: failOutbox(store, outboxId, err.diagnostic.code, nowMs), mirror: nextLease };
      }
      const fault = classifyIoTransportFaultCore({
        delivery: opSpec.delivery,
        attempts: record.row.attempts,
        maxAttempts: limits.max_attempts,
        nowMs,
        outboxId,
      });
      markIoOutboxResult(store, outboxId, fault, nowMs);
      return { result: fault, mirror: nextLease };
    }
    const leaked = checkUpstreamEchoLeak({ store, outboxId, permitId: record.permitId, response, secretValues, nowMs });
    return { result: leaked ?? finalizeIoResponse(store, outboxId, opSpec, response, nowMs), mirror: nextLease };
  } catch (err) {
    const result = failOutbox(store, outboxId, err instanceof CapcliDomainError ? err.diagnostic.code : DiagCode.E_IO_UPSTREAM, nowMs);
    return { result, mirror: mirror?.lease };
  }
}

export function executeIoOutboxRecord(input: {
  readonly store: EngineStore;
  readonly record: IoOutboxQuotaRecord;
  readonly binding: EndpointBinding;
  readonly spec: ResourceSpec;
  readonly simMode: SimMode;
  readonly nowMs: number;
  readonly mirror?: MirrorBinding | undefined;
}): Promise<{ readonly result: IoExecutionResult; readonly mirror?: MirrorLease | undefined }> {
  const { store, record, binding, spec, simMode, nowMs, mirror } = input;
  const opSpec = spec.operations[record.row.op];
  if (opSpec === undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unknown io op ${spec.id}.${record.row.op}`,
      culprit: "engine",
    });
  if (simMode === "dry-run" || simMode === "mock") {
    return Promise.resolve(executeIoSimCall({ store, record, spec, opSpec, simMode, nowMs, mirror }));
  }
  const exec = loadExecutionContext(store);
  if (simMode === "prod-only" && exec.config().env !== "prod") {
    throw createCapcliError({
      code: DiagCode.E_ENV_MISMATCH,
      remedy: `io ${spec.id}.${record.row.op} blocked by prod-only sim mode`,
      culprit: "caller",
    });
  }
  return executeIoRealCall({ store, exec, binding, spec, opSpec, record, nowMs, mirror });
}
