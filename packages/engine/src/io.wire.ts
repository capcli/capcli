import {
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
  createCapcliError,
} from "@capcli/protocol";
import { assertStrictJcs, parseJcs } from "@capcli/sdk";
import { computeWorkerBatchSizeCore } from "./dispatch.core";
import type { IoOutboxQuotaRecord } from "./driver.types";
import { nowMsAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
import { executeHardenedFetchAdapter } from "./http.adapter";
import {
  assertIoRateQuotaCore,
  assertSafeEgressHostCore,
  buildIoRequestHeadersCore,
  classifyIoResponseCore,
  normalizeIoReplyCore,
  parseIoReqParamsCore,
  resolveIoTargetUrlCore,
} from "./io.core";
import { validateSchemaNodeCore } from "./json-schema.core";
import { shipWalChunks } from "./mirror.wire";
import { assertNoVaultLeakCore } from "./privacy.core";
import {
  claimPendingIoOutboxIdsAdapter,
  markIoOutboxResultAdapter,
  readIoOutboxItemAdapter,
  reconcileAmbiguousIoAdapter,
} from "./sqlite-ops.adapter";
import { revokePermitAdapter } from "./sqlite-store.adapter";
import { readInstanceConfig } from "./store.wire";

function checkUpstreamEchoLeak(
  store: EngineStoreHandle,
  outboxId: string,
  permitId: string,
  body: string,
  secretValues: readonly string[],
): IoExecutionResult | null {
  try {
    assertNoVaultLeakCore(body, secretValues);
    return null;
  } catch {
    revokePermitAdapter(store, permitId);
    const poisoned: IoExecutionResult = {
      status: "failed",
      error_code: DIAGNOSTIC_CODE_SECRET_LEAK,
      reply_payload: normalizeIoReplyCore(false, undefined, DIAGNOSTIC_CODE_SECRET_LEAK, undefined, outboxId),
    };
    markIoOutboxResultAdapter(store, outboxId, poisoned);
    return poisoned;
  }
}

function runIoSimulation(store: EngineStoreHandle, outboxId: string, opSpec: ResourceOpSpec, simMode: SimMode): IoExecutionResult {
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
  markIoOutboxResultAdapter(store, outboxId, dryRes);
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
  assertIoRateQuotaCore(minCount, monthCount, spec.http.rateLimit.callsPerMin, spec.http.rateLimit.callsPerMonth);
  const secrets = resolveVaultSecretsAdapter(spec.vault_refs);
  const secretValues = Object.values(secrets);
  const targetUrl = resolveIoTargetUrlCore(binding.baseUrl, opSpec.path, parseIoReqParamsCore(row.req_json), binding.egressHosts);
  assertSafeEgressHostCore(targetUrl);
  assertNoVaultLeakCore(row.req_json, secretValues);
  const headers = buildIoRequestHeadersCore(spec.http.auth, secrets, opSpec.idempotencyHeader, row.idempotency_key);
  const nextLease =
    opSpec.delivery === "at_most_once" && mirror !== undefined
      ? await shipWalChunks(mirror.config, store.dbPath, mirror.lease, nowMs)
      : mirror?.lease;
  const reqBody = opSpec.method === "GET" || opSpec.method === "DELETE" ? undefined : row.req_json;
  const response = await executeHardenedFetchAdapter(targetUrl, opSpec.method, headers, reqBody);
  const leaked = checkUpstreamEchoLeak(store, outboxId, permitId, response.body, secretValues);
  if (leaked !== null) return { result: leaked, mirror: nextLease };
  const baseResult = classifyIoResponseCore(response.status, opSpec.delivery, nowMs, response.headers["retry-after"] ?? null);
  const parsedBody = baseResult.status === "done" && response.body.length > 0 ? parseJcs(response.body) : undefined;
  if (baseResult.status === "done") {
    const resErrors = validateSchemaNodeCore(opSpec.res, parsedBody ?? null);
    if (resErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", resErrors[0] ?? "io response schema mismatch", "engine");
  }
  const replyPayload = normalizeIoReplyCore(baseResult.status === "done", parsedBody, baseResult.error_code, response.status, outboxId);
  const result: IoExecutionResult = { ...baseResult, reply_payload: replyPayload };
  markIoOutboxResultAdapter(store, outboxId, result);
  return { result, mirror: nextLease };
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
    return Promise.resolve({ result: runIoSimulation(store, record.row.id, opSpec, simMode), mirror: mirror?.lease });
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
  const res = await executeIoOutboxRecord(store, readIoOutboxItemAdapter(store, outboxId), binding, spec, simMode, nowMs, mirror);
  return res.result;
}

function resolveOutboxTarget(
  store: EngineStoreHandle,
  outboxId: string,
  resources: Readonly<Record<string, ResourceSpec>>,
  endpoints: Readonly<Record<string, EndpointBinding>>,
  simMode: SimMode,
) {
  const record = readIoOutboxItemAdapter(store, outboxId);
  const spec = resources[record.row.resource_id];
  if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${record.row.resource_id}`, "engine");
  const binding = endpoints[spec.http.baseUrlRef.replace(/^endpoint:\/\//, "")];
  if (binding === undefined && simMode !== "mock" && simMode !== "dry-run") {
    throw createCapcliError("E_CONTRACT_VIOLATION", `missing endpoint binding ${spec.http.baseUrlRef}`, "caller");
  }
  return { record, spec, binding: binding ?? { baseUrl: "", egressHosts: [] } };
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
    await Promise.all(
      ids.map((id) => {
        const item = resolveOutboxTarget(store, id, resources, config.endpoints, config.sim.mode);
        return executeIoOutboxRecord(store, item.record, item.binding, item.spec, config.sim.mode, nowMs);
      }),
    );
    return { processed: ids.length };
  }
  let lease = mirror.lease;
  for (const id of ids) {
    const item = resolveOutboxTarget(store, id, resources, config.endpoints, config.sim.mode);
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
  return reconcileAmbiguousIoAdapter(store, input, normalizedReply);
}
