import {
  CapcliDomainError,
  type WebhookIngressInput,
  type WebhookIngressResult,
  type WebhookServerHandle,
  parseBindAddrCore,
} from "@capcli/protocol";
import type { WebhookServerDeps } from "./engine-registry.types.js";

const decodeUtf8 = (bytes: Uint8Array): string => new TextDecoder("utf-8", { fatal: true }).decode(bytes);

export function startBunWebhookServerAdapter(
  addr: string,
  onWebhook: (resourceId: string, input: WebhookIngressInput) => Promise<WebhookIngressResult>,
  onMetrics: () => string,
  getMaxWebhookBytes: () => number,
  deps: WebhookServerDeps,
): Promise<WebhookServerHandle> {
  const { hostname, port } = parseBindAddrCore(addr, { allowZeroPort: true });
  const server = Bun.serve({
    hostname,
    port,
    fetch: async (req) => {
      const { pathname } = new URL(req.url);
      if (req.method === "GET" && pathname === "/metrics") {
        return new Response(onMetrics(), { status: 200, headers: { "content-type": "text/plain; version=0.0.4" } });
      }
      if (req.method === "POST" && pathname.startsWith("/webhooks/")) {
        const resourceId = pathname.slice("/webhooks/".length);
        if (resourceId.length === 0 || resourceId.includes("/")) return new Response("bad resource", { status: 400 });
        let bytes: Uint8Array;
        try {
          bytes = await deps.readCappedStream(req.body, getMaxWebhookBytes(), "webhook payload");
        } catch (err) {
          if (err instanceof CapcliDomainError && err.diagnostic.code === "E_EGRESS_OVERFLOW") {
            return new Response("payload too large", { status: 413 });
          }
          throw err;
        }
        const headers: Record<string, string> = {};
        req.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
        const input: WebhookIngressInput = { headers, rawBody: decodeUtf8(bytes), nowMs: deps.nowMs() };
        const out = await onWebhook(resourceId, input);
        return Response.json(
          out.signalId !== undefined ? { signal_id: out.signalId, deduplicated: out.deduplicated ?? false } : { status: out.httpStatus },
          {
            status: out.httpStatus,
          },
        );
      }
      return new Response("not found", { status: 404 });
    },
  });
  return Promise.resolve({ addr: `${server.hostname}:${server.port}`, stop: () => Promise.resolve(server.stop(true)) });
}
