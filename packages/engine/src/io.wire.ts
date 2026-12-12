import type { EndpointBinding, ResourceSpec, SimMode } from "@capcli/protocol";
import { assertStrictJcs } from "@capcli/sdk";
import type { IoExecutionResult, ReconcileIoInput } from "./driver.types";
import { nowMsAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
import { executeHardenedFetchAdapter } from "./http.adapter";
import {
  assertIoRateQuotaCore,
  assertSafeEgressHostCore,
  computeRetryAfterDeliverAtCore,
  normalizeIoReplyCore,
  resolveIoTargetUrlCore,
} from "./io.core";
import { assertNoVaultLeakCore } from "./privacy.core";
import { markIoOutboxResultAdapter, readIoOutboxItemAdapter, reconcileAmbiguousIoAdapter } from "./sqlite-ops.adapter";
import type { EngineStoreHandle } from "./store.types";

export async function executeIoOutboxItem(
  store: EngineStoreHandle,
  outboxId: string,
  binding: EndpointBinding,
  spec: ResourceSpec,
  _simMode: SimMode,
): Promise<IoExecutionResult> {
  const { row, minCount, monthCount } = readIoOutboxItemAdapter(store, outboxId);
  assertIoRateQuotaCore(minCount, monthCount, spec.http.rateLimit.callsPerMin, spec.http.rateLimit.callsPerMonth);
  const secrets = resolveVaultSecretsAdapter(spec.vault_refs);
  const targetUrl = resolveIoTargetUrlCore(binding.baseUrl, spec.operations[row.op]?.path ?? "", {}, binding.egressHosts);
  assertSafeEgressHostCore(targetUrl);
  assertNoVaultLeakCore(row.req_json, Object.values(secrets));
  const response = await executeHardenedFetchAdapter(targetUrl, spec.operations[row.op]?.method ?? "POST", {}, row.req_json);
  const retryAfter = response.headers["retry-after"] ?? null;
  const nextDeliverAt = response.status === 429 ? computeRetryAfterDeliverAtCore(nowMsAdapter(), retryAfter) : undefined;
  const result: IoExecutionResult = {
    status: response.status >= 200 && response.status < 300 ? "done" : "retry",
    http_status: response.status,
    next_deliver_at: nextDeliverAt,
  };
  markIoOutboxResultAdapter(store, outboxId, result);
  return result;
}

export function reconcileAmbiguousIo(store: EngineStoreHandle, input: ReconcileIoInput): boolean {
  const normalizedPayload = assertStrictJcs(input.payload ?? null);
  normalizeIoReplyCore(input.resolution === "ok", normalizedPayload, undefined, undefined, input.ioId);
  return reconcileAmbiguousIoAdapter(store, input, normalizedPayload);
}
