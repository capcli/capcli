import { UnimplementedError, type WebhookIngressInput, type WebhookIngressResult, type WebhookServerHandle } from "@capcli/contracts";
import type { HttpTransportResponse } from "./driver.types";

export function executeHardenedFetchAdapter(
  _url: string,
  _method: string,
  _headers: Readonly<Record<string, string>>,
  _body: string,
): Promise<HttpTransportResponse> {
  throw new UnimplementedError("http.executeFetch");
}

export function startBunWebhookServerAdapter(
  _addr: string,
  _onWebhook: (resourceId: string, input: WebhookIngressInput) => WebhookIngressResult,
  _onMetrics: () => string,
): Promise<WebhookServerHandle> {
  throw new UnimplementedError("http.startWebhookServer");
}
