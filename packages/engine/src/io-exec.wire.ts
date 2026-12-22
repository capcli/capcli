import {
  CapcliDomainError,
  DEFAULT_SYSTEM_LIMITS,
  DIAGNOSTIC_CODE_SECRET_LEAK,
  type EndpointBinding,
  type EngineStoreHandle,
  type IoExecutionResult,
  type MirrorConfig,
  type MirrorLease,
  type ResourceOpSpec,
  type ResourceSpec,
  type SimMode,
  createCapcliError,
  parseJcs,
  validateSchemaNode,
} from "@capcli/protocol";
import { hmacSha256HexAdapter } from "./crypto.adapter.js";
import type { IoOutboxQuotaRecord } from "./driver.types.js";
import type { HttpTransportResponse } from "./engine-registry.types.js";
import { fetchWithHardenedRedirectsAdapter } from "./http-egress.wire.js";
import { readInstanceConfig } from "./instance-sync.wire.js";
import { executeIoSimCall } from "./io-sim.wire.js";
import {
  assertIoRateQuotaCore,
  assertSafeIpLiteralCore,
  buildIoRequestHeadersCore,
  classifyIoResponseCore,
  classifyIoTransportFaultCore,
  normalizeIoReplyCore,
  parseIoReqParamsCore,
  resolveIoTargetUrlCore,
} from "./io.core.js";
import { refreshMirrorHeartbeat, shipWalChunks } from "./mirror.wire.js";
import { assertNoVaultLeakCore, findVaultLeakCore } from "./privacy-leak.core.js";
import { parseDateMsAdapter } from "./runtime.adapter.js";
import { markIoOutboxResult } from "./sqlite-outbox.wire.js";
import { revokePermitRow } from "./sqlite-permits.wire.js";
import { deriveStateDirFromDbPathCore } from "./store.core.js";
import { readActiveRegistryJson } from "./store.wire.js";
import { readCappedStreamAdapter } from "./stream.adapter.js";
import { resolveVaultSecrets } from "./vault.wire.js";

const HTTP_DEPS = { assertSafeIp: assertSafeIpLiteralCore, readCappedStream: readCappedStreamAdapter };

function failOutbox(
  store: EngineStoreHandle,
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

function checkUpstreamEchoLeak(
  store: EngineStoreHandle,
  outboxId: string,
  permitId: string,
  response: HttpTransportResponse,
  secretValues: readonly string[],
  nowMs: number,
): IoExecutionResult | null {
  const match = findVaultLeakCore(response.body, secretValues) ?? findVaultLeakCore(JSON.stringify(response.headers), secretValues);
  if (match === null) return null;
  if (match.confidence === "high") revokePermitRow(store, permitId, nowMs);
  return failOutbox(store, outboxId, DIAGNOSTIC_CODE_SECRET_LEAK, nowMs);
}

function checkRateQuota(
  store: EngineStoreHandle,
  outboxId: string,
  spec: ResourceSpec,
  minCount: number,
  monthCount: number,
  nowMs: number,
): IoExecutionResult | null {
  try {
    assertIoRateQuotaCore(minCount, monthCount, spec.http.rateLimit.callsPerMin, spec.http.rateLimit.callsPerMonth);
    return null;
  } catch (err) {
    if (!(err instanceof CapcliDomainError) || err.diagnostic.code !== "E_IO_RATE_LIMIT") throw err;
    const limited: IoExecutionResult = {
      status: "retry",
      error_code: "E_IO_RATE_LIMIT",
      next_deliver_at: nowMs + 60_000,
      reply_payload: normalizeIoReplyCore(false, undefined, "E_IO_RATE_LIMIT", 429, outboxId),
    };
    markIoOutboxResult(store, outboxId, limited, nowMs);
    return limited;
  }
}

function finalizeIoResponse(
  store: EngineStoreHandle,
  outboxId: string,
  opSpec: ResourceOpSpec,
  response: HttpTransportResponse,
  nowMs: number,
): IoExecutionResult {
  const baseResult = classifyIoResponseCore(
    response.status,
    opSpec.delivery,
    nowMs,
    response.headers["retry-after"] ?? null,
    parseDateMsAdapter,
  );
  let parsedBody: ReturnType<typeof parseJcs> | undefined;
  if (baseResult.status === "done" && response.body.length > 0) {
    try {
      parsedBody = parseJcs(response.body);
    } catch {
      return failOutbox(store, outboxId, "E_CONTRACT_VIOLATION", nowMs, response.status);
    }
  }
  if (baseResult.status === "done") {
    const resErrors = validateSchemaNode(opSpec.res, parsedBody ?? null);
    if (resErrors.length > 0) {
      return failOutbox(store, outboxId, "E_CONTRACT_VIOLATION", nowMs, response.status);
    }
  }
  const result: IoExecutionResult = {
    ...baseResult,
    reply_payload: normalizeIoReplyCore(baseResult.status === "done", parsedBody, baseResult.error_code, response.status, outboxId),
  };
  markIoOutboxResult(store, outboxId, result, nowMs);
  return result;
}

async function advanceAtMostOnceLease(
  store: EngineStoreHandle,
  delivery: ResourceOpSpec["delivery"],
  nowMs: number,
  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
): Promise<MirrorLease | undefined> {
  if (delivery !== "at_most_once" || mirror === undefined) return mirror?.lease;
  const shipped = await shipWalChunks(mirror.config, store.dbPath, mirror.lease, nowMs);
  return refreshMirrorHeartbeat(mirror.config, shipped, nowMs);
}

async function executeIoRealCall(
  store: EngineStoreHandle,
  binding: EndpointBinding,
  spec: ResourceSpec,
  opSpec: ResourceOpSpec,
  record: IoOutboxQuotaRecord,
  nowMs: number,
  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
): Promise<{ readonly result: IoExecutionResult; readonly mirror?: MirrorLease | undefined }> {
  const outboxId = record.row.id;
  const limits = readActiveRegistryJson(store)?.limits ?? DEFAULT_SYSTEM_LIMITS;
  try {
    const limited = checkRateQuota(store, outboxId, spec, record.minCount, record.monthCount, nowMs);
    if (limited !== null) return { result: limited, mirror: mirror?.lease };
    const secrets = resolveVaultSecrets(spec.vault_refs, deriveStateDirFromDbPathCore(store.dbPath), nowMs, {
      backend: readInstanceConfig(store).vault.backend,
    });
    const secretValues = Object.values(secrets);
    const targetUrl = resolveIoTargetUrlCore(binding.baseUrl, opSpec.path, parseIoReqParamsCore(record.row.req_json), binding.egressHosts, {
      httpsOnly: binding.allowHttp !== true,
    });
    assertNoVaultLeakCore(record.row.req_json, secretValues);
    const headers = buildIoRequestHeadersCore(
      spec.http.auth,
      secrets,
      opSpec.idempotencyHeader,
      record.row.idempotency_key,
      hmacSha256HexAdapter,
    );
    const nextLease = await advanceAtMostOnceLease(store, opSpec.delivery, nowMs, mirror);
    const body = opSpec.method === "GET" || opSpec.method === "DELETE" ? undefined : record.row.req_json;
    let response: HttpTransportResponse;
    try {
      response = await fetchWithHardenedRedirectsAdapter(
        {
          url: targetUrl,
          method: opSpec.method,
          headers,
          body,
          httpsOnly: binding.allowHttp !== true,
          egressHosts: binding.egressHosts,
          maxBytes: limits.max_call_egress_bytes,
          timeoutMs: limits.timeout_ms,
        },
        HTTP_DEPS,
      );
    } catch (err) {
      const fault = classifyIoTransportFaultCore(
        opSpec.delivery,
        record.row.attempts,
        limits.max_attempts,
        nowMs,
        outboxId,
        err instanceof Error ? err.message : String(err),
      );
      markIoOutboxResult(store, outboxId, fault, nowMs);
      return { result: fault, mirror: nextLease };
    }
    const leaked = checkUpstreamEchoLeak(store, outboxId, record.permitId, response, secretValues, nowMs);
    return { result: leaked ?? finalizeIoResponse(store, outboxId, opSpec, response, nowMs), mirror: nextLease };
  } catch (err) {
    failOutbox(store, outboxId, err instanceof CapcliDomainError ? err.diagnostic.code : "E_IO_UPSTREAM", nowMs);
    throw err;
  }
}

export function executeIoOutboxRecord(
  store: EngineStoreHandle,
  record: IoOutboxQuotaRecord,
  binding: EndpointBinding,
  spec: ResourceSpec,
  simMode: SimMode,
  nowMs: number,
  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
): Promise<{ readonly result: IoExecutionResult; readonly mirror?: MirrorLease | undefined }> {
  const opSpec = spec.operations[record.row.op];
  if (opSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown io op ${spec.id}.${record.row.op}`, "engine");
  if (simMode === "dry-run" || simMode === "mock") {
    return Promise.resolve(executeIoSimCall(store, record, spec, opSpec, simMode, nowMs, mirror));
  }
  if (simMode === "prod-only" && readInstanceConfig(store).env !== "prod") {
    throw createCapcliError("E_ENV_MISMATCH", `io ${spec.id}.${record.row.op} blocked by prod-only sim mode`, "caller");
  }
  return executeIoRealCall(store, binding, spec, opSpec, record, nowMs, mirror);
}
