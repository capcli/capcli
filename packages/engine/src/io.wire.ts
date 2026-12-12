import type { EndpointBinding, ResourceSpec, SimMode } from "@capcli/protocol";
import { assertStrictJcs } from "@capcli/sdk";
import type { IoExecutionResult, ReconcileIoInput } from "./driver.types";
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
import { assertNoVaultLeakCore } from "./privacy.core";
import { markIoOutboxResultAdapter, readIoOutboxItemAdapter, reconcileAmbiguousIoAdapter } from "./sqlite-ops.adapter";
import type { EngineStoreHandle } from "./store.types";
import { createEngineError } from "./store.wire";

export async function executeIoOutboxItem(
  store: EngineStoreHandle,
  outboxId: string,
  binding: EndpointBinding,
  spec: ResourceSpec,
  simMode: SimMode,
): Promise<IoExecutionResult> {
  const { row, minCount, monthCount } = readIoOutboxItemAdapter(store, outboxId);
  const opSpec = spec.operations[row.op];
  if (opSpec === undefined) throw createEngineError("E_CONTRACT_VIOLATION", `unknown io op ${spec.id}.${row.op}`);
  if (simMode === "dry-run" || (simMode === "mock" && opSpec.simMock !== undefined)) {
    const dryRes: IoExecutionResult = { status: "done", http_status: 200 };
    markIoOutboxResultAdapter(store, outboxId, dryRes);
    return dryRes;
  }
  assertIoRateQuotaCore(minCount, monthCount, spec.http.rateLimit.callsPerMin, spec.http.rateLimit.callsPerMonth);
  const secrets = resolveVaultSecretsAdapter(spec.vault_refs);
  const secretValues = Object.values(secrets);
  const targetUrl = resolveIoTargetUrlCore(binding.baseUrl, opSpec.path, parseIoReqParamsCore(row.req_json), binding.egressHosts);
  assertSafeEgressHostCore(targetUrl);
  assertNoVaultLeakCore(row.req_json, secretValues);
  const headers = buildIoRequestHeadersCore(spec.http.auth, secrets, opSpec.idempotencyHeader, row.idempotency_key);
  const response = await executeHardenedFetchAdapter(targetUrl, opSpec.method, headers, row.req_json);
  assertNoVaultLeakCore(response.body, secretValues);
  const result = classifyIoResponseCore(response.status, opSpec.delivery, nowMsAdapter(), response.headers["retry-after"] ?? null);
  markIoOutboxResultAdapter(store, outboxId, result);
  return result;
}

export function reconcileAmbiguousIo(store: EngineStoreHandle, input: ReconcileIoInput): boolean {
  const normalizedPayload = assertStrictJcs(input.payload ?? null);
  normalizeIoReplyCore(input.resolution === "ok", normalizedPayload, undefined, undefined, input.ioId);
  return reconcileAmbiguousIoAdapter(store, input, normalizedPayload);
}
