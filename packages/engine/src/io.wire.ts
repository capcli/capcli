import {
  DIAGNOSTIC_CODE_SECRET_LEAK,
  type EndpointBinding,
  type EngineStoreHandle,
  type IoExecutionResult,
  type MirrorConfig,
  type MirrorHead,
  type ReconcileIoInput,
  type ResourceOpSpec,
  type ResourceSpec,
  type SimMode,
  createCapcliError,
} from "@capcli/contracts";
import { assertStrictJcs, parseJcs } from "@capcli/sdk";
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
import { readRuntimeMetaAdapter } from "./sqlite-store.adapter";
import { parseRuntimeInstanceConfigCore } from "./store.core";

function checkUpstreamEchoLeak(
  store: EngineStoreHandle,
  outboxId: string,
  body: string,
  secretValues: readonly string[],
): IoExecutionResult | null {
  try {
    assertNoVaultLeakCore(body, secretValues);
    return null;
  } catch {
    const poisoned: IoExecutionResult = {
      status: "failed",
      error_code: DIAGNOSTIC_CODE_SECRET_LEAK,
      reply_payload: normalizeIoReplyCore(false, { detail: "secret leak redacted" }, DIAGNOSTIC_CODE_SECRET_LEAK, undefined, outboxId),
    };
    markIoOutboxResultAdapter(store, outboxId, poisoned);
    return poisoned;
  }
}

function runIoSimulation(store: EngineStoreHandle, outboxId: string, opSpec: ResourceOpSpec, simMode: SimMode): IoExecutionResult {
  const mockData = simMode === "mock" ? opSpec.simMock : undefined;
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
  row: ReturnType<typeof readIoOutboxItemAdapter>["row"],
  minCount: number,
  monthCount: number,
  mirror?: { readonly config: MirrorConfig; readonly head: MirrorHead },
): Promise<IoExecutionResult> {
  assertIoRateQuotaCore(minCount, monthCount, spec.http.rateLimit.callsPerMin, spec.http.rateLimit.callsPerMonth);
  const secrets = resolveVaultSecretsAdapter(spec.vault_refs);
  const secretValues = Object.values(secrets);
  const targetUrl = resolveIoTargetUrlCore(binding.baseUrl, opSpec.path, parseIoReqParamsCore(row.req_json), binding.egressHosts);
  assertSafeEgressHostCore(targetUrl);
  assertNoVaultLeakCore(row.req_json, secretValues);
  const headers = buildIoRequestHeadersCore(spec.http.auth, secrets, opSpec.idempotencyHeader, row.idempotency_key);
  if (opSpec.delivery === "at_most_once" && mirror !== undefined) {
    await shipWalChunks(mirror.config, store.dbPath, mirror.head);
  }
  const response = await executeHardenedFetchAdapter(targetUrl, opSpec.method, headers, row.req_json);
  const leaked = checkUpstreamEchoLeak(store, outboxId, response.body, secretValues);
  if (leaked !== null) return leaked;
  const baseResult = classifyIoResponseCore(response.status, opSpec.delivery, nowMsAdapter(), response.headers["retry-after"] ?? null);
  const parsedBody = response.body.length > 0 ? parseJcs(response.body) : undefined;
  if (baseResult.status === "done") {
    const resErrors = validateSchemaNodeCore(opSpec.res, parsedBody ?? null);
    if (resErrors.length > 0) throw createCapcliError("E_CONTRACT_VIOLATION", resErrors[0] ?? "io response schema mismatch", "engine");
  }
  const replyPayload = normalizeIoReplyCore(baseResult.status === "done", parsedBody, baseResult.error_code, response.status, outboxId);
  const result: IoExecutionResult = { ...baseResult, reply_payload: replyPayload };
  markIoOutboxResultAdapter(store, outboxId, result);
  return result;
}

export async function executeIoOutboxItem(
  store: EngineStoreHandle,
  outboxId: string,
  binding: EndpointBinding,
  spec: ResourceSpec,
  simMode: SimMode,
  mirror?: { readonly config: MirrorConfig; readonly head: MirrorHead },
): Promise<IoExecutionResult> {
  const { row, minCount, monthCount } = readIoOutboxItemAdapter(store, outboxId);
  const opSpec = spec.operations[row.op];
  if (opSpec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown io op ${spec.id}.${row.op}`, "engine");
  if (simMode === "dry-run" || simMode === "mock") {
    if (simMode === "mock" && opSpec.simMock === undefined) {
      throw createCapcliError("E_CONTRACT_VIOLATION", `missing simMock for ${spec.id}.${row.op} in mock mode`, "cell");
    }
    return runIoSimulation(store, outboxId, opSpec, simMode);
  }
  return executeIoRealCall(store, outboxId, binding, spec, opSpec, row, minCount, monthCount, mirror);
}

export async function runIoOutboxTick(
  store: EngineStoreHandle,
  resources: Readonly<Record<string, ResourceSpec>>,
  mirror?: { readonly config: MirrorConfig; readonly head: MirrorHead },
): Promise<number> {
  const config = parseRuntimeInstanceConfigCore(readRuntimeMetaAdapter(store).instance_config_json);
  const ids = claimPendingIoOutboxIdsAdapter(store, nowMsAdapter(), 16);
  for (const outboxId of ids) {
    const { row } = readIoOutboxItemAdapter(store, outboxId);
    const spec = resources[row.resource_id];
    if (spec === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `unknown resource ${row.resource_id}`, "engine");
    const endpointKey = spec.http.baseUrlRef.replace(/^endpoint:\/\//, "");
    const binding = config.endpoints[endpointKey];
    if (binding === undefined && config.sim.mode !== "mock" && config.sim.mode !== "dry-run") {
      throw createCapcliError("E_MISSING_SECRET", `missing endpoint binding ${spec.http.baseUrlRef}`, "caller");
    }
    await executeIoOutboxItem(store, outboxId, binding ?? { baseUrl: "", egressHosts: [] }, spec, config.sim.mode, mirror);
  }
  return ids.length;
}

export function reconcileAmbiguousIo(store: EngineStoreHandle, input: ReconcileIoInput): boolean {
  const normalizedPayload = assertStrictJcs(input.payload ?? null);
  const normalizedReply = normalizeIoReplyCore(input.resolution === "ok", normalizedPayload, undefined, undefined, input.ioId);
  return reconcileAmbiguousIoAdapter(store, input, normalizedReply);
}
