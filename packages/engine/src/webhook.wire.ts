import {
  DEFAULT_SYSTEM_LIMITS,
  type EngineStoreHandle,
  type ResourceSpec,
  type SchemaNode,
  type WebhookIngressInput,
  type WebhookIngressResult,
  type WebhookServerHandle,
} from "@capcli/protocol";
import { admitSignal } from "./dispatch.wire";
import { newEngineUuidAdapter, nowMsAdapter, resolveVaultSecretsAdapter, utf8ByteLengthAdapter } from "./fs-vault.adapter";
import { startBunWebhookServerAdapter } from "./http.adapter";
import { validateWebhookScopeCore } from "./permit.core";
import { readPrometheusSnapshotAdapter } from "./sqlite-ops.adapter";
import { readWebhookPermitAdapter } from "./sqlite-store.adapter";
import {
  assertWebhookSignatureCore,
  buildWebhookSignaturePayloadCore,
  extractWebhookFieldsCore,
  formatMetricsPrometheusCore,
  formatWebhookTargetCore,
} from "./webhook.core";

export function handleWebhookIngress(
  store: EngineStoreHandle,
  resource: ResourceSpec,
  input: WebhookIngressInput,
  secrets: readonly string[],
  targetSchema: SchemaNode,
  requireClean: boolean,
  maxWebhookBytes: number = DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes,
): WebhookIngressResult {
  if (resource.webhook === undefined) return { httpStatus: 400 };
  if (utf8ByteLengthAdapter(input.rawBody) > maxWebhookBytes) return { httpStatus: 413 };
  const permit = readWebhookPermitAdapter(store, resource.id);
  if (permit === null || permit.revoked_at !== null) return { httpStatus: 401 };
  const signedPayload = buildWebhookSignaturePayloadCore(resource.webhook.scheme, input.headers, input.rawBody);
  assertWebhookSignatureCore(
    resource.webhook.scheme,
    input.headers,
    signedPayload,
    secrets,
    resource.webhook.toleranceSeconds,
    input.nowMs,
  );
  const hook = resource.webhook;
  const extracted = extractWebhookFieldsCore(input.rawBody, hook.scopeKey, hook.scopeKeyFrom, hook.partitionKeyFrom, hook.payloadMap);
  const target = formatWebhookTargetCore(hook.target, extracted.partitionKey);
  const admitted = admitSignal(store, {
    target,
    payload: extracted.payload,
    schema: targetSchema,
    permitId: permit.id,
    signalId: newEngineUuidAdapter(),
    taint: permit.taint,
    requireClean,
    scopeKey: validateWebhookScopeCore(extracted.scopeKey),
  });
  return { httpStatus: 202, signalId: admitted.signal_id };
}

export function renderPrometheusMetrics(store: EngineStoreHandle): string {
  return formatMetricsPrometheusCore(readPrometheusSnapshotAdapter(store));
}

export function startWebhookServer(
  store: EngineStoreHandle,
  addr: string,
  entries: readonly { readonly resource: ResourceSpec; readonly targetSchema: SchemaNode; readonly requireClean: boolean }[],
  maxWebhookBytes: number = DEFAULT_SYSTEM_LIMITS.max_webhook_payload_bytes,
): Promise<WebhookServerHandle> {
  const byId = new Map(entries.map((entry) => [entry.resource.id, entry]));
  return startBunWebhookServerAdapter(
    addr,
    (resourceId, input) => {
      const found = byId.get(resourceId);
      if (found?.resource.webhook === undefined) return { httpStatus: 400 };
      const refs = Array.isArray(found.resource.webhook.vaultRef) ? found.resource.webhook.vaultRef : [found.resource.webhook.vaultRef];
      const secrets = Object.values(resolveVaultSecretsAdapter(refs));
      return handleWebhookIngress(
        store,
        found.resource,
        { ...input, nowMs: nowMsAdapter() },
        secrets,
        found.targetSchema,
        found.requireClean,
        maxWebhookBytes,
      );
    },
    () => renderPrometheusMetrics(store),
  );
}
