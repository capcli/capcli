import {
  CapcliDomainError,
  DEFAULT_SYSTEM_LIMITS,
  DIAGNOSTIC_CODE_SECRET_LEAK,
  type EndpointBinding,
  type EngineStoreHandle,
  type IoExecutionResult,
  type MirrorConfig,
  type MirrorLease,
  type ReconcileIoInput,
  type ResourceOpSpec,
  type ResourceSpec,
  type SimMode,
  assertStrictJcs,
  createCapcliError,
  parseJcs,
} from "@capcli/protocol";
import { hmacSha256HexAdapter } from "./crypto.adapter";
import { assertAllSettledCore, computeWorkerBatchSizeCore } from "./dispatch.core";
import type { IoOutboxQuotaRecord } from "./driver.types";
import { fetchWithHardenedRedirectsAdapter } from "./http.adapter";
import {
  assertIoRateQuotaCore,
  buildIoRequestHeadersCore,
  classifyIoResponseCore,
  classifyIoTransportFaultCore,
  normalizeIoReplyCore,
  parseIoReqParamsCore,
  resolveIoTargetUrlCore,
  resolveOutboxEndpointCore,
} from "./io.core";
import { validateSchemaNodeCore } from "./json-schema.core";
import { refreshMirrorHeartbeat, shipWalChunks } from "./mirror.wire";
import { assertNoVaultLeakCore } from "./privacy.core";
import { nowMsAdapter } from "./runtime.adapter";
import { revokePermitAdapter } from "./sqlite-governance.adapter";
import {
  claimPendingIoOutboxIdsAdapter,
  markIoOutboxResultAdapter,
  readIoOutboxItemAdapter,
  reconcileAmbiguousIoAdapter,
} from "./sqlite-outbox.adapter";
import { deriveStateDirFromDbPathCore } from "./store.core";
import { readInstanceConfig } from "./store.wire";
import { resolveVaultSecretsAdapter } from "./vault.adapter";

/** Unified secret-leak policy: revoke the permit, fail the outbox row terminal, emit reply. */
function applySecretLeakPolicy(store: EngineStoreHandle, outboxId: string, permitId: string, nowMs: number): IoExecutionResult {
  revokePermitAdapter(store, permitId, nowMs);
  const poisoned: IoExecutionResult = {
    status: "failed",
    error_code: DIAGNOSTIC_CODE_SECRET_LEAK,
    reply_payload: normalizeIoReplyCore(false, undefined, DIAGNOSTIC_CODE_SECRET_LEAK, undefined, outboxId),
  };
  markIoOutboxResultAdapter(store, outboxId, poisoned, nowMs);
  return poisoned;
}

function checkUpstreamEchoLeak(
  store: EngineStoreHandle,
  outboxId: string,
  permitId: string,
  body: string,
  secretValues: readonly string[],
  nowMs: number,
): IoExecutionResult | null {
  try {
    assertNoVaultLeakCore(body, secretValues);
    return null;
  } catch (err) {
    if (!(err instanceof CapcliDomainError) || err.diagnostic.code !== DIAGNOSTIC_CODE_SECRET_LEAK) throw err;
    return applySecretLeakPolicy(store, outboxId, permitId, nowMs);
  }
}

function runIoSimulation(
  store: EngineStoreHandle,
  outboxId: string,
  opSpec: ResourceOpSpec,
  simMode: SimMode,
  nowMs: number,
): IoExecutionResult {
  const mockData = simMode === "mock" ? opSpec.simMock : undefined;
  if (simMode === "mock") {
    const resErrors = validateSchemaNodeCore(opSpec.res, mockData ?? null);
    if (resErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", resErrors[0] ?? "simMock schema mismatch", "cell");
  }
  const dryRes: IoExecutionResult = {
    status: "done",
    http_status: 200,
    reply_payload: normalizeIoReplyCore(true, mockData, undefined, 200, outboxId),
  };
  markIoOutboxResultAdapter(store, outboxId, dryRes, nowMs);
  return dryRes;
}

async function executeIoRealCall(
  store: EngineStoreHandle,
  outboxId: string,
  binding: EndpointBinding,
  spec: ResourceSpec,
  opSpec: ResourceOpSpec,
  row: IoOutboxQuotaRecord["row"],
  permitId: string,
  minCount: number,
  monthCount: number,
  nowMs: number,
  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
): Promise<{ readonly result: IoExecutionResult; readonly mirror?: MirrorLease | undefined }> {
  // Every failure path below marks the row terminal `failed` — no stranded `in_flight` rows.
  try {
    try {
      assertIoRateQuotaCore(minCount, monthCount, spec.http.rateLimit.callsPerMin, spec.http.rateLimit.callsPerMonth);
    } catch (err) {
      if (!(err instanceof CapcliDomainError) || err.diagnostic.code !== "E_IO_RATE_LIMIT") throw err;
      const limited: IoExecutionResult = {
        status: "retry",
        error_code: "E_IO_RATE_LIMIT",
        next_deliver_at: nowMs + 60_000,
        reply_payload: normalizeIoReplyCore(false, undefined, "E_IO_RATE_LIMIT", 429, outboxId),
      };
      markIoOutboxResultAdapter(store, outboxId, limited, nowMs);
      return { result: limited, mirror: mirror?.lease };
    }
    const secrets = resolveVaultSecretsAdapter(spec.vault_refs, deriveStateDirFromDbPathCore(store.dbPath));
    const secretValues = Object.values(secrets);
    const targetUrl = resolveIoTargetUrlCore(binding.baseUrl, opSpec.path, parseIoReqParamsCore(row.req_json), binding.egressHosts);
    assertNoVaultLeakCore(row.req_json, secretValues);
    const headers = buildIoRequestHeadersCore(spec.http.auth, secrets, opSpec.idempotencyHeader, row.idempotency_key, hmacSha256HexAdapter);
    let nextLease =
      opSpec.delivery === "at_most_once" && mirror !== undefined
        ? await shipWalChunks(mirror.config, store.dbPath, mirror.lease, nowMs)
        : mirror?.lease;
    if (opSpec.delivery === "at_most_once" && mirror !== undefined && nextLease !== undefined) {
      nextLease = await refreshMirrorHeartbeat(mirror.config, nextLease, nowMs);
    }
    const reqBody = opSpec.method === "GET" || opSpec.method === "DELETE" ? undefined : row.req_json;
    let response: Awaited<ReturnType<typeof fetchWithHardenedRedirectsAdapter>>;
    try {
      response = await fetchWithHardenedRedirectsAdapter({
        url: targetUrl,
        method: opSpec.method,
        headers,
        body: reqBody,
        httpsOnly: false,
        egressHosts: binding.egressHosts,
        maxBytes: DEFAULT_SYSTEM_LIMITS.max_call_egress_bytes,
        timeoutMs: DEFAULT_SYSTEM_LIMITS.timeout_ms,
      });
    } catch (err) {
      const fault = classifyIoTransportFaultCore(
        opSpec.delivery,
        row.attempts,
        DEFAULT_SYSTEM_LIMITS.max_attempts,
        nowMs,
        outboxId,
        err instanceof Error ? err.message : String(err),
      );
      markIoOutboxResultAdapter(store, outboxId, fault, nowMs);
      return { result: fault, mirror: nextLease };
    }
    const leaked = checkUpstreamEchoLeak(store, outboxId, permitId, response.body, secretValues, nowMs);
    if (leaked !== null) return { result: leaked, mirror: nextLease };
    const baseResult = classifyIoResponseCore(response.status, opSpec.delivery, nowMs, response.headers["retry-after"] ?? null);
    let parsedBody: ReturnType<typeof parseJcs> | undefined;
    if (baseResult.status === "done" && response.body.length > 0) {
      try {
        parsedBody = parseJcs(response.body);
      } catch {
        const badBody: IoExecutionResult = {
          status: "failed",
          http_status: response.status,
          error_code: "E_CONTRACT_VIOLATION",
          reply_payload: normalizeIoReplyCore(false, undefined, "E_CONTRACT_VIOLATION", response.status, outboxId),
        };
        markIoOutboxResultAdapter(store, outboxId, badBody, nowMs);
        return { result: badBody, mirror: nextLease };
      }
    }
    if (baseResult.status === "done") {
      const resErrors = validateSchemaNodeCore(opSpec.res, parsedBody ?? null);
      if (resErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", resErrors[0] ?? "io response schema mismatch", "engine");
    }
    const replyPayload = normalizeIoReplyCore(baseResult.status === "done", parsedBody, baseResult.error_code, response.status, outboxId);
    const result: IoExecutionResult = { ...baseResult, reply_payload: replyPayload };
    markIoOutboxResultAdapter(store, outboxId, result, nowMs);
    return { result, mirror: nextLease };
  } catch (err) {
    const errorCode = err instanceof CapcliDomainError ? err.diagnostic.code : "E_IO_UPSTREAM";
    const failed: IoExecutionResult = {
      status: "failed",
      error_code: errorCode,
      reply_payload: normalizeIoReplyCore(false, undefined, errorCode, undefined, outboxId),
    };
    markIoOutboxResultAdapter(store, outboxId, failed, nowMs);
    throw err;
  }
}

function executeIoOutboxRecord(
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
    if (simMode === "mock" && opSpec.simMock === undefined) {
      throw createCapcliError("E_CONTRACT_VIOLATION", `missing simMock for ${spec.id}.${record.row.op} in mock mode`, "cell");
    }
    return Promise.resolve({ result: runIoSimulation(store, record.row.id, opSpec, simMode, nowMs), mirror: mirror?.lease });
  }
  if (simMode === "prod-only" && readInstanceConfig(store).env !== "prod") {
    throw createCapcliError("E_ENV_MISMATCH", `io ${spec.id}.${record.row.op} blocked by prod-only sim mode`, "caller");
  }
  return executeIoRealCall(
    store,
    record.row.id,
    binding,
    spec,
    opSpec,
    record.row,
    record.permitId,
    record.minCount,
    record.monthCount,
    nowMs,
    mirror,
  );
}

export async function executeIoOutboxItem(
  store: EngineStoreHandle,
  outboxId: string,
  binding: EndpointBinding,
  spec: ResourceSpec,
  simMode: SimMode,
  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
  nowMs: number = nowMsAdapter(),
): Promise<IoExecutionResult> {
  const res = await executeIoOutboxRecord(store, readIoOutboxItemAdapter(store, outboxId, nowMs), binding, spec, simMode, nowMs, mirror);
  return res.result;
}

function resolveOutboxTarget(
  store: EngineStoreHandle,
  outboxId: string,
  resources: Readonly<Record<string, ResourceSpec>>,
  endpoints: Readonly<Record<string, EndpointBinding>>,
  simMode: SimMode,
  nowMs: number,
) {
  const record = readIoOutboxItemAdapter(store, outboxId, nowMs);
  return { record, ...resolveOutboxEndpointCore(record, resources, endpoints, simMode) };
}

export async function runIoOutboxTick(
  store: EngineStoreHandle,
  resources: Readonly<Record<string, ResourceSpec>>,
  mirror?: { readonly config: MirrorConfig; readonly lease: MirrorLease },
  nowMs: number = nowMsAdapter(),
): Promise<{ readonly processed: number; readonly mirror?: MirrorLease | undefined }> {
  const config = readInstanceConfig(store);
  const ids = claimPendingIoOutboxIdsAdapter(store, nowMs, computeWorkerBatchSizeCore(config.max_workers));
  if (mirror === undefined) {
    const settled = await Promise.allSettled(
      ids.map(async (id) => {
        const item = resolveOutboxTarget(store, id, resources, config.endpoints, config.sim.mode, nowMs);
        return executeIoOutboxRecord(store, item.record, item.binding, item.spec, config.sim.mode, nowMs);
      }),
    );
    assertAllSettledCore(settled, "io outbox");
    return { processed: ids.length };
  }
  let lease = mirror.lease;
  for (const id of ids) {
    const item = resolveOutboxTarget(store, id, resources, config.endpoints, config.sim.mode, nowMs);
    const res = await executeIoOutboxRecord(store, item.record, item.binding, item.spec, config.sim.mode, nowMs, {
      config: mirror.config,
      lease,
    });
    if (res.mirror !== undefined) lease = res.mirror;
  }
  return { processed: ids.length, mirror: lease };
}

export function reconcileAmbiguousIo(store: EngineStoreHandle, input: ReconcileIoInput): boolean {
  const normalizedPayload = assertStrictJcs(input.payload ?? null);
  const normalizedReply = normalizeIoReplyCore(input.resolution === "ok", normalizedPayload, undefined, undefined, input.ioId);
  return reconcileAmbiguousIoAdapter(store, input, normalizedReply, nowMsAdapter());
}
