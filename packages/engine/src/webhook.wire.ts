import type { ResourceSpec } from "@capcli/protocol";
import type { WebhookIngressInput, WebhookIngressResult, WebhookServerHandle } from "./driver.types";
import { nowMsAdapter, resolveVaultSecretsAdapter } from "./fs-vault.adapter";
import { startBunWebhookServerAdapter } from "./http.adapter";
import { validateWebhookScopeCore } from "./permit.core";
import { readPrometheusSnapshotAdapter, recordWebhookSignalAdapter } from "./sqlite-ops.adapter";
import type { EngineStoreHandle } from "./store.types";
import {
  assertWebhookSignatureCore,
  buildWebhookSignaturePayloadCore,
  extractWebhookFieldsCore,
  formatMetricsPrometheusCore,
} from "./webhook.core";

export function handleWebhookIngress(
  store: EngineStoreHandle,
  resource: ResourceSpec,
  input: WebhookIngressInput,
  secrets: readonly string[],
): WebhookIngressResult {
  if (resource.webhook === undefined) return { httpStatus: 400 };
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
  return recordWebhookSignalAdapter(
    store,
    hook.target,
    validateWebhookScopeCore(extracted.scopeKey),
    extracted.partitionKey,
    extracted.payload,
  );
}

export function renderPrometheusMetrics(store: EngineStoreHandle): string {
  return formatMetricsPrometheusCore(readPrometheusSnapshotAdapter(store));
}

export function startWebhookServer(
  store: EngineStoreHandle,
  addr: string,
  resources: readonly ResourceSpec[],
): Promise<WebhookServerHandle> {
  const byId = new Map<string, ResourceSpec>(resources.map((r) => [r.id, r]));
  return startBunWebhookServerAdapter(
    addr,
    (resourceId, input) => {
      const resource = byId.get(resourceId);
      if (resource?.webhook === undefined) return { httpStatus: 400 };
      const refs = Array.isArray(resource.webhook.vaultRef) ? resource.webhook.vaultRef : [resource.webhook.vaultRef];
      const secrets = Object.values(resolveVaultSecretsAdapter(refs));
      return handleWebhookIngress(store, resource, { ...input, nowMs: nowMsAdapter() }, secrets);
    },
    () => renderPrometheusMetrics(store),
  );
}
