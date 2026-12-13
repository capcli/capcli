import { type JcsObject, type PrometheusSnapshot, UnimplementedError, type WebhookScheme } from "@capcli/contracts";

export function buildWebhookSignaturePayloadCore(
  _scheme: WebhookScheme,
  _headers: Readonly<Record<string, string>>,
  _rawBody: string,
): string {
  throw new UnimplementedError("webhook.buildSigPayload");
}

export function extractWebhookFieldsCore(
  _rawBody: string,
  _scopeKey?: string,
  _scopeKeyFrom?: string,
  _partitionKeyFrom?: string,
  _payloadMap?: Readonly<Record<string, string>>,
): { readonly scopeKey: string; readonly partitionKey?: string | undefined; readonly payload: JcsObject } {
  throw new UnimplementedError("webhook.extractFields");
}

export function formatMetricsPrometheusCore(_metrics: PrometheusSnapshot): string {
  throw new UnimplementedError("webhook.metrics");
}

export function assertWebhookSignatureCore(
  _scheme: WebhookScheme,
  _headers: Readonly<Record<string, string>>,
  _signedPayload: string,
  _secrets: readonly string[],
  _toleranceSeconds: number,
  _nowMs: number,
): void {
  throw new UnimplementedError("webhook.assertSignature");
}

export function formatWebhookTargetCore(_baseTarget: string, _partitionKey?: string): string {
  throw new UnimplementedError("webhook.formatTarget");
}
