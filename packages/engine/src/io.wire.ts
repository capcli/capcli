import { type EndpointBinding, type ResourceSpec, UnimplementedError } from "@capcli/protocol";
import { assertStrictJcs } from "@capcli/sdk";
import type { IoExecutionResult, ReconcileIoInput } from "./driver.types";
import {
  assertSafeEgressHostCore,
  computeRetryAfterDeliverAtCore,
  normalizeIoReplyCore,
  reconcileAmbiguousIoCore,
  resolveIoTargetUrlCore,
} from "./io.core";
import { assertNoVaultLeakCore } from "./privacy.core";
import type { EngineStoreHandle } from "./store.types";

export function executeIoOutboxItem(
  _store: EngineStoreHandle,
  _outboxId: string,
  binding: EndpointBinding,
  vaultSecret: string,
  spec: ResourceSpec,
): Promise<IoExecutionResult> {
  const targetUrl = resolveIoTargetUrlCore(binding.baseUrl, spec.id, {}, binding.egressHosts);
  assertSafeEgressHostCore(targetUrl);
  computeRetryAfterDeliverAtCore(0, null);
  assertNoVaultLeakCore("", [vaultSecret]);
  return Promise.reject(new UnimplementedError("io.executeOutbox"));
}

export function reconcileAmbiguousIo(_store: EngineStoreHandle, input: ReconcileIoInput): boolean {
  const normalizedPayload = assertStrictJcs(input.payload ?? null);
  normalizeIoReplyCore(input.resolution === "ok", normalizedPayload, undefined, undefined, input.ioId);
  return reconcileAmbiguousIoCore(input, normalizedPayload);
}
