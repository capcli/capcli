import type { ResourceSpec } from "@capcli/protocol";
import type { WebhookIngressInput, WebhookIngressResult, WebhookServerHandle } from "./driver.types";
import { validateWebhookScopeCore } from "./permit.core";
import type { EngineStoreHandle } from "./store.types";
import {
  buildWebhookServerCore,
  buildWebhookSignaturePayloadCore,
  formatMetricsPrometheusCore,
  handleWebhookIngressCore,
} from "./webhook.core";

export function handleWebhookIngress(
  store: EngineStoreHandle,
  resource: ResourceSpec,
  input: WebhookIngressInput,
  secrets: readonly string[],
): WebhookIngressResult {
  buildWebhookSignaturePayloadCore(resource.id, input.headers, input.rawBody);
  validateWebhookScopeCore(input.sourceIp);
  return handleWebhookIngressCore(store.dbPath, resource, input, secrets);
}

export function renderPrometheusMetrics(store: EngineStoreHandle): string {
  return formatMetricsPrometheusCore(store.dbPath);
}

export async function startWebhookServer(
  store: EngineStoreHandle,
  addr: string,
  resources: readonly ResourceSpec[],
): Promise<WebhookServerHandle> {
  return buildWebhookServerCore(store.dbPath, addr, resources);
}
