import { type ResourceSpec, UnimplementedError } from "@capcli/protocol";
import type { WebhookIngressInput, WebhookIngressResult, WebhookServerHandle } from "./driver.types";

export function buildWebhookSignaturePayloadCore(_scheme: string, _headers: Readonly<Record<string, string>>, _rawBody: string): string {
  throw new UnimplementedError("webhook.buildSigPayload");
}

export function handleWebhookIngressCore(
  _dbPath: string,
  _resource: ResourceSpec,
  _input: WebhookIngressInput,
  _secrets: readonly string[],
): WebhookIngressResult {
  throw new UnimplementedError("webhook.handleIngress");
}

export function formatMetricsPrometheusCore(_dbPath: string): string {
  throw new UnimplementedError("webhook.metrics");
}

export function buildWebhookServerCore(_dbPath: string, _addr: string, _resources: readonly ResourceSpec[]): WebhookServerHandle {
  throw new UnimplementedError("webhook.startServer");
}
