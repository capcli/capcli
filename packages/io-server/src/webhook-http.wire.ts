import {
  CapcliDomainError,
  type ClockFn,
  DiagCode,
  FROZEN_LIMITS,
  type MetricsAuthOptions,
  type RawHttpRequest,
  type RawHttpResponse,
  type TlsOptions,
  type WebhookIngressInput,
  type WebhookIngressResult,
  type WebhookServerHandle,
  decodeUtf8,
  hostHeaderOk,
  isLoopbackHost,
  parseBindAddr,
  strictBearerToken,
} from "@capcli/protocol";
import { formatTypedHttpError, startPolicyHttpServer, timingSafeTokenEq } from "@capcli/runtime";

export interface WebhookServerOptions extends MetricsAuthOptions {
  readonly tls?: TlsOptions | undefined;
  readonly allow_plaintext_non_loopback?: boolean | undefined;
}

interface WebhookServerDeps {
  readonly nowMs: ClockFn;
}
const metricsAuthorized = (req: RawHttpRequest, loopbackBind: boolean, opts: WebhookServerOptions): boolean => {
  const expected = opts.metrics_token;
  if (expected === undefined || expected.length === 0) return loopbackBind;
  const given = strictBearerToken(req.headers);
  return given !== null && timingSafeTokenEq(given, expected);
};

type OnWebhook = (resourceId: string, input: WebhookIngressInput) => Promise<WebhookIngressResult>;
async function handleWebhookPost(
  req: RawHttpRequest,
  onWebhook: OnWebhook,
  getMaxWebhookBytes: () => number,
  deps: WebhookServerDeps,
): Promise<RawHttpResponse> {
  const resourceId = req.path.slice("/webhooks/".length);
  if (resourceId.length === 0 || resourceId.includes("/")) return formatTypedHttpError(400, "bad resource");
  if (req.body.byteLength > getMaxWebhookBytes()) return formatTypedHttpError(413, "payload too large");
  let rawBody: string;
  try {
    rawBody = decodeUtf8(req.body);
  } catch {
    return formatTypedHttpError(400, "invalid UTF-8 webhook payload");
  }
  const out = await onWebhook(resourceId, { headers: req.headers, raw_body: rawBody, now_ms: deps.nowMs() });
  return {
    status: out.http_status,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(
      out.signal_id !== undefined ? { signal_id: out.signal_id, deduplicated: out.deduplicated ?? false } : { status: out.http_status },
    ),
  };
}

export async function startWebhookHttpServer(input: {
  readonly addr: string;
  readonly onWebhook: OnWebhook;
  readonly onMetrics: () => string;
  readonly getMaxWebhookBytes: () => number;
  readonly deps: WebhookServerDeps;
  readonly opts?: WebhookServerOptions | undefined;
}): Promise<WebhookServerHandle> {
  const { addr, onWebhook, onMetrics, getMaxWebhookBytes, deps, opts = {} } = input;
  const { hostname, port, protocol } = parseBindAddr(addr, { allowZeroPort: true, allowHttps: true });
  const loopbackBind = isLoopbackHost(hostname);
  const server = startPolicyHttpServer(
    {
      hostname,
      port,
      https: protocol === "https",
      ...(opts.tls !== undefined ? { tls: opts.tls } : {}),
      requireBearer: false,
      allow_plaintext_non_loopback: opts.allow_plaintext_non_loopback,
      httpsMessage: "https webhook bind requires TLS cert/key options",
      plaintextMessage:
        "refusing plaintext non-loopback webhook bind; configure TLS or explicit allow-plaintext; CAPCLI_METRICS_TOKEN authenticates /metrics only and does not authorize a non-loopback webhook bind",
      maxBodyBytes: FROZEN_LIMITS.MAX_RPC_BYTES,
      maxConnections: 32,
    },
    async ({ req, serverPort }) => {
      if (!hostHeaderOk(req.headers["host"], hostname, serverPort)) return formatTypedHttpError(403, "host header rejected");
      if (req.headers["origin"] !== undefined) return formatTypedHttpError(403, "browser origin rejected");
      if (req.method === "GET" && req.path === "/metrics") {
        if (!metricsAuthorized(req, loopbackBind, opts)) return formatTypedHttpError(401, "unauthorized");
        return { status: 200, headers: { "content-type": "text/plain; version=0.0.4" }, body: onMetrics() };
      }
      if (req.method === "POST" && req.path.startsWith("/webhooks/")) {
        try {
          return await handleWebhookPost(req, onWebhook, getMaxWebhookBytes, deps);
        } catch (err) {
          if (err instanceof CapcliDomainError && err.diagnostic.code === DiagCode.E_EGRESS_OVERFLOW) {
            return formatTypedHttpError(413, "payload too large");
          }
          throw err;
        }
      }
      return formatTypedHttpError(404, "not found");
    },
    (status, message) => formatTypedHttpError(status, message),
  );
  return { addr: `${server.hostname}:${server.port}`, stop: () => server.stop() };
}
