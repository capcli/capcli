import { readFileSync } from "node:fs";
import {
  CapcliDomainError,
  type WebhookIngressInput,
  type WebhookIngressResult,
  type WebhookServerHandle,
  createCapcliError,
  isLoopbackHost,
  parseBindAddrCore,
  stripBearerPrefix,
} from "@capcli/protocol";
import type { WebhookServerDeps } from "./engine-registry.types.js";

const decodeUtf8 = (bytes: Uint8Array): string => new TextDecoder("utf-8", { fatal: true }).decode(bytes);

export interface WebhookTlsOptions {
  readonly cert: string;
  readonly key: string;
  readonly ca?: string | undefined;
}
export interface WebhookServerOptions {
  readonly tls?: WebhookTlsOptions | undefined;
  readonly metricsBearerToken?: string | undefined;
  readonly allowPlaintextNonLoopback?: boolean | undefined;
}
const tlsMaterial = (value: string): string => (value.includes("-----BEGIN") ? value : readFileSync(value, "utf8"));
const timingSafeEq = (a: string, b: string): boolean => {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
};
const metricsAuthorized = (req: Request, loopbackBind: boolean, opts: WebhookServerOptions): boolean => {
  if (loopbackBind) return true;
  const expected = opts.metricsBearerToken ?? process.env["CAPCLI_METRICS_TOKEN"];
  const given = stripBearerPrefix(req.headers.get("authorization") ?? undefined);
  return expected !== undefined && expected.length > 0 && given !== undefined && timingSafeEq(given, expected);
};
const assertWebhookBindPolicy = (hostname: string, protocol: "http" | "https", opts: WebhookServerOptions): void => {
  if (protocol === "https" && opts.tls === undefined)
    throw createCapcliError("E_CONTRACT_VIOLATION", "https webhook bind requires TLS cert/key options", "caller");
  if (!isLoopbackHost(hostname) && opts.tls === undefined && opts.allowPlaintextNonLoopback !== true)
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `refusing plaintext non-loopback webhook bind ${hostname}; configure TLS or explicit allow-plaintext`,
      "caller",
    );
};

type OnWebhook = (resourceId: string, input: WebhookIngressInput) => Promise<WebhookIngressResult>;
async function handleWebhookPost(
  req: Request,
  pathname: string,
  onWebhook: OnWebhook,
  getMaxWebhookBytes: () => number,
  deps: WebhookServerDeps,
): Promise<Response> {
  const resourceId = pathname.slice("/webhooks/".length);
  if (resourceId.length === 0 || resourceId.includes("/")) return new Response("bad resource", { status: 400 });
  let bytes: Uint8Array;
  try {
    bytes = await deps.readCappedStream(req.body, getMaxWebhookBytes(), "webhook payload");
  } catch (err) {
    if (err instanceof CapcliDomainError && err.diagnostic.code === "E_EGRESS_OVERFLOW")
      return new Response("payload too large", { status: 413 });
    throw err;
  }
  const headers: Record<string, string> = {};
  req.headers.forEach((v, k) => {
    headers[k.toLowerCase()] = v;
  });
  const out = await onWebhook(resourceId, { headers, rawBody: decodeUtf8(bytes), nowMs: deps.nowMs() });
  return Response.json(
    out.signalId !== undefined ? { signal_id: out.signalId, deduplicated: out.deduplicated ?? false } : { status: out.httpStatus },
    { status: out.httpStatus },
  );
}

export async function startBunWebhookServerAdapter(
  addr: string,
  onWebhook: (resourceId: string, input: WebhookIngressInput) => Promise<WebhookIngressResult>,
  onMetrics: () => string,
  getMaxWebhookBytes: () => number,
  deps: WebhookServerDeps,
  opts: WebhookServerOptions = {},
): Promise<WebhookServerHandle> {
  const { hostname, port, protocol } = parseBindAddrCore(addr, { allowZeroPort: true, allowHttps: true });
  assertWebhookBindPolicy(hostname, protocol, opts);
  const loopbackBind = isLoopbackHost(hostname);
  const server = Bun.serve({
    hostname,
    port,
    ...(opts.tls !== undefined
      ? {
          tls: {
            cert: tlsMaterial(opts.tls.cert),
            key: tlsMaterial(opts.tls.key),
            ...(opts.tls.ca !== undefined ? { ca: tlsMaterial(opts.tls.ca) } : {}),
          },
        }
      : {}),
    fetch: async (req) => {
      const { pathname } = new URL(req.url);
      if (req.method === "GET" && pathname === "/metrics") {
        if (!metricsAuthorized(req, loopbackBind, opts)) return new Response("unauthorized", { status: 401 });
        return new Response(onMetrics(), { status: 200, headers: { "content-type": "text/plain; version=0.0.4" } });
      }
      if (req.method === "POST" && pathname.startsWith("/webhooks/"))
        return handleWebhookPost(req, pathname, onWebhook, getMaxWebhookBytes, deps);
      return new Response("not found", { status: 404 });
    },
  });
  return { addr: `${server.hostname}:${server.port}`, stop: () => Promise.resolve(server.stop(true)) };
}
