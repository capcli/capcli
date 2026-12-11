import { type ResourceSpec, UnimplementedError } from "@capcli/protocol";
import type { WebhookIngressInput, WebhookIngressResult, WebhookServerHandle } from "./driver.types";
import { validateWebhookScopeCore } from "./permit.core";
import type { EngineStoreHandle } from "./store.types";
import {
  buildWebhookSignaturePayloadCore,
  extractWebhookFieldsCore,
  formatMetricsPrometheusCore,
  handleWebhookIngressCore,
} from "./webhook.core";

export function handleWebhookIngress(
  _store: EngineStoreHandle,
  resource: ResourceSpec,
  input: WebhookIngressInput,
  secrets: readonly string[],
): WebhookIngressResult {
  if (resource.webhook !== undefined) {
    buildWebhookSignaturePayloadCore(resource.webhook.scheme, input.headers, input.rawBody);
    const extracted = extractWebhookFieldsCore(input.rawBody, resource.webhook.scopeKey, resource.webhook.scopeKeyFrom);
    validateWebhookScopeCore(extracted.scopeKey);
  }
  return handleWebhookIngressCore(resource, input, secrets);
}

export function renderPrometheusMetrics(_store: EngineStoreHandle): string {
  return formatMetricsPrometheusCore({
    quarantined_cells: 0,
    dlq_depth: 0,
    ambiguous_io: 0,
    wal_bytes: 0,
    free_disk_pct: 100,
    secret_leaks: 0,
  });
}

export function startWebhookServer(
  _store: EngineStoreHandle,
  _addr: string,
  _resources: readonly ResourceSpec[],
): Promise<WebhookServerHandle> {
  return Promise.reject(new UnimplementedError("webhook.startServer"));
}
