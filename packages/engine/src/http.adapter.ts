import { readFileSync } from "node:fs";
import {
  type RawHttpRequest,
  type RawHttpResponse,
  hostHeaderOk,
  startRawHttpServer,
  strictBearerToken,
  timingSafeTokenEq,
} from "@capcli/client";
import {
  CapcliDomainError,
  FROZEN_LIMITS,
  type WebhookIngressInput,
  type WebhookIngressResult,
  type WebhookServerHandle,
  createCapcliError,
  isLoopbackHost,
  parseBindAddrCore,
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
const metricsAuthorized = (req: RawHttpRequest, loopbackBind: boolean, opts: WebhookServerOptions): boolean => {
  const expected = opts.metricsBearerToken ?? process.env["CAPCLI_METRICS_TOKEN"];
  if (expected === undefined || expected.length === 0) return loopbackBind;
  const given = strictBearerToken(req.headers);
  return given !== null && timingSafeTokenEq(given, expected);
};

const typedHttpError = (status: number, message: string): RawHttpResponse => ({
  status,
  headers: { "content-type": "application/json", ...(status === 401 ? { "www-authenticate": "Bearer" } : {}) },
  body: JSON.stringify({ error: message }),
});
const assertWebhookBindPolicy = (hostname: string, protocol: "http" | "https", opts: WebhookServerOptions): void => {
  if (protocol === "https" && opts.tls === undefined)
    throw createCapcliError("E_CONTRACT_VIOLATION", "https webhook bind requires TLS cert/key options", "caller");
  if (!isLoopbackHost(hostname) && opts.tls === undefined && opts.allowPlaintextNonLoopback !== true)
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `refusing plaintext non-loopback webhook bind ${hostname}; configure TLS or explicit allow-plaintext; CAPCLI_METRICS_TOKEN authenticates /metrics only and does not authorize a non-loopback webhook bind`,
      "caller",
    );
};

type OnWebhook = (resourceId: string, input: WebhookIngressInput) => Promise<WebhookIngressResult>;
async function handleWebhookPost(
  req: RawHttpRequest,
  onWebhook: OnWebhook,
  getMaxWebhookBytes: () => number,
  deps: WebhookServerDeps,
): Promise<RawHttpResponse> {
  const resourceId = req.path.slice("/webhooks/".length);
  if (resourceId.length === 0 || resourceId.includes("/")) return typedHttpError(400, "bad resource");
  if (req.body.byteLength > getMaxWebhookBytes()) return typedHttpError(413, "payload too large");
  let rawBody: string;
  try {
    rawBody = decodeUtf8(req.body);
  } catch {
    return typedHttpError(400, "invalid UTF-8 webhook payload");
  }
  const out = await onWebhook(resourceId, { headers: req.headers, rawBody, nowMs: deps.nowMs() });
  return {
    status: out.httpStatus,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(
      out.signalId !== undefined ? { signal_id: out.signalId, deduplicated: out.deduplicated ?? false } : { status: out.httpStatus },
    ),
  };
}

export async function startBunWebhookServerAdapter(
  addr: string,
  onWebhook: OnWebhook,
  onMetrics: () => string,
  getMaxWebhookBytes: () => number,
  deps: WebhookServerDeps,
  opts: WebhookServerOptions = {},
): Promise<WebhookServerHandle> {
  const { hostname, port, protocol } = parseBindAddrCore(addr, { allowZeroPort: true, allowHttps: true });
  assertWebhookBindPolicy(hostname, protocol, opts);
  const loopbackBind = isLoopbackHost(hostname);
  const server = startRawHttpServer(
    {
      hostname,
      port,
      maxBodyBytes: FROZEN_LIMITS.MAX_RPC_BYTES,
      maxConnections: 32,
      ...(opts.tls !== undefined
        ? {
            tls: {
              cert: tlsMaterial(opts.tls.cert),
              key: tlsMaterial(opts.tls.key),
              ...(opts.tls.ca !== undefined ? { ca: tlsMaterial(opts.tls.ca) } : {}),
            },
          }
        : {}),
    },
    async (req, serverPort) => {
      if (!hostHeaderOk(req.headers["host"], hostname, serverPort)) return typedHttpError(403, "host header rejected");
      if (req.headers["origin"] !== undefined) return typedHttpError(403, "browser origin rejected");
      if (req.method === "GET" && req.path === "/metrics") {
        if (!metricsAuthorized(req, loopbackBind, opts)) return typedHttpError(401, "unauthorized");
        return { status: 200, headers: { "content-type": "text/plain; version=0.0.4" }, body: onMetrics() };
      }
      if (req.method === "POST" && req.path.startsWith("/webhooks/")) {
        try {
          return await handleWebhookPost(req, onWebhook, getMaxWebhookBytes, deps);
        } catch (err) {
          if (err instanceof CapcliDomainError && err.diagnostic.code === "E_EGRESS_OVERFLOW") {
            return typedHttpError(413, "payload too large");
          }
          throw err;
        }
      }
      return typedHttpError(404, "not found");
    },
    (status, message) => typedHttpError(status, message),
  );
  return { addr: `${server.hostname}:${server.port}`, stop: () => server.stop() };
}
