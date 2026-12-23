import {
  CapcliDomainError,
  DiagCode,
  FROZEN_LIMITS,
  type RawHttpRequest,
  type RawHttpResponse,
  type WebhookIngressInput,
  type WebhookIngressResult,
  type WebhookServerHandle,
  assertHttpBindPolicy,
  decodeUtf8,
  formatRawHttpResponse,
  hostHeaderOk,
  isLoopbackHost,
  parseBindAddr,
  parseRawHttpRequest,
  strictBearerToken,
} from "@capcli/protocol";
import { materializeTlsOptions, startRawHttpServer, timingSafeTokenEq } from "@capcli/runtime";
import type { WebhookServerDeps } from "./driver.types.js";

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
const assertWebhookBindPolicy = (hostname: string, protocol: "http" | "https", opts: WebhookServerOptions): void =>
  assertHttpBindPolicy({
    hostname,
    https: protocol === "https",
    tlsPresent: opts.tls !== undefined,
    allowPlaintextNonLoopback: opts.allowPlaintextNonLoopback,
    httpsMessage: "https webhook bind requires TLS cert/key options",
    plaintextMessage: `refusing plaintext non-loopback webhook bind ${hostname}; configure TLS or explicit allow-plaintext; CAPCLI_METRICS_TOKEN authenticates /metrics only and does not authorize a non-loopback webhook bind`,
  });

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

export async function startBunWebhookServerAdapter(input: {
  readonly addr: string;
  readonly onWebhook: OnWebhook;
  readonly onMetrics: () => string;
  readonly getMaxWebhookBytes: () => number;
  readonly deps: WebhookServerDeps;
  readonly opts?: WebhookServerOptions | undefined;
}): Promise<WebhookServerHandle> {
  const { addr, onWebhook, onMetrics, getMaxWebhookBytes, deps, opts = {} } = input;
  const { hostname, port, protocol } = parseBindAddr(addr, { allowZeroPort: true, allowHttps: true });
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
            tls: materializeTlsOptions(opts.tls),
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
          if (err instanceof CapcliDomainError && err.diagnostic.code === DiagCode.E_EGRESS_OVERFLOW) {
            return typedHttpError(413, "payload too large");
          }
          throw err;
        }
      }
      return typedHttpError(404, "not found");
    },
    (status, message) => typedHttpError(status, message),
    { parse: parseRawHttpRequest, format: formatRawHttpResponse },
  );
  return { addr: `${server.hostname}:${server.port}`, stop: () => server.stop() };
}
