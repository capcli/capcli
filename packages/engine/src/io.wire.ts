import type { EndpointBinding, ResourceSpec } from "@capcli/protocol";
import { assertStrictJcs, deriveTurnUuid } from "@capcli/sdk";
import type { IoExecutionResult, ReconcileIoInput } from "./driver.types";
import {
  assertSafeEgressHostCore,
  computeRetryAfterDeliverAtCore,
  executeIoOutboxCore,
  reconcileAmbiguousIoCore,
  resolveIoTargetUrlCore,
} from "./io.core";
import { assertNoVaultLeakCore } from "./privacy.core";
import type { EngineStoreHandle } from "./store.types";

export async function executeIoOutboxItem(
  store: EngineStoreHandle,
  outboxId: string,
  binding: EndpointBinding,
  vaultSecret: string,
  spec: ResourceSpec,
): Promise<IoExecutionResult> {
  const targetUrl = resolveIoTargetUrlCore(binding.baseUrl, spec.id, {}, binding.egressHosts);
  assertSafeEgressHostCore(targetUrl);
  assertNoVaultLeakCore(deriveTurnUuid(store.dbPath, outboxId, 0), [vaultSecret]);
  computeRetryAfterDeliverAtCore(0, null);
  return executeIoOutboxCore(store.dbPath, outboxId, binding, vaultSecret, spec);
}

export function reconcileAmbiguousIo(store: EngineStoreHandle, input: ReconcileIoInput): boolean {
  return reconcileAmbiguousIoCore(store.dbPath, input, assertStrictJcs(input.payload ?? null));
}
