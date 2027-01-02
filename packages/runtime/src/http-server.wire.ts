import {
  DiagCode,
  FROZEN_LIMITS,
  type RawHttpErrorFormatter,
  type RawHttpRequest,
  type RawHttpResponse,
  type TlsLabels,
  type TlsOptions,
  assertHttpBindPolicy,
  createCapcliError,
  formatJsonHttpError,
  hostHeaderOk,
  httpRequireBearer,
} from "@capcli/protocol";
import { classifyBearerAuth } from "./crypto.adapter.js";
import { startHttpServer } from "./http-server.adapter.js";
import { createSemaphore } from "./semaphore.wire.js";
import { materializeTlsOptions } from "./tls.wire.js";

interface PolicyHttpServerOptions {
  readonly hostname: string;
  readonly port: number;
  readonly https?: boolean | undefined;
  readonly tls?: TlsOptions | undefined;
  readonly tls_labels?: TlsLabels | undefined;
  readonly request_cert_when_ca?: boolean | undefined;
  readonly permit_token?: string | undefined;
  readonly require_bearer?: boolean | undefined;
  readonly allow_plaintext_non_loopback?: boolean | undefined;
  readonly https_message?: string | undefined;
  readonly plaintext_message?: string | undefined;
  readonly max_body_bytes?: number | undefined;
  readonly max_connections?: number | undefined;
}

interface PolicyHttpContext {
  readonly req: RawHttpRequest;
  readonly server_port: number;
  readonly bearer_token: string | null;
}

type PolicyHttpHandler = (ctx: PolicyHttpContext) => Promise<RawHttpResponse>;

interface PolicyHttpServerHandle {
  readonly hostname: string;
  readonly port: number;
  readonly require_bearer: boolean;
  readonly stop: () => Promise<void>;
}

export function formatJsonHttpResponse(body: string, status = 200): RawHttpResponse {
  return { status, headers: { "content-type": "application/json" }, body };
}

export function formatTypedHttpError(status: number, message: string, code?: string): RawHttpResponse {
  const base = formatJsonHttpError(status, message);
  if (code === undefined) return base;
  return { ...base, body: JSON.stringify({ error: message, code }) };
}

const DEFAULT_HTTPS_MESSAGE = "https bind requires TLS cert/key options";
const DEFAULT_PLAINTEXT_MESSAGE = "refusing plaintext non-loopback bind; configure TLS or explicit allow-plaintext";
const DEFAULT_MAX_CONNECTIONS = 32;

export function startPolicyHttpServer(
  opts: PolicyHttpServerOptions,
  handler: PolicyHttpHandler,
  formatErr: RawHttpErrorFormatter,
): PolicyHttpServerHandle {
  const tlsPresent = opts.tls !== undefined;
  assertHttpBindPolicy({
    hostname: opts.hostname,
    https: opts.https === true,
    tls_present: tlsPresent,
    allow_plaintext_non_loopback: opts.allow_plaintext_non_loopback,
    https_message: opts.https_message ?? DEFAULT_HTTPS_MESSAGE,
    plaintext_message: `${opts.plaintext_message ?? DEFAULT_PLAINTEXT_MESSAGE} (bind ${opts.hostname})`,
  });
  const require_bearer = opts.require_bearer ?? httpRequireBearer(opts.hostname, tlsPresent);
  if (require_bearer && (opts.permit_token === undefined || opts.permit_token.length === 0)) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "non-loopback or TLS bind requires a permit token for bearer auth; pass --permit or set CAPCLI_PERMIT",
      culprit: "caller",
    });
  }
  const gate = createSemaphore(opts.max_connections ?? DEFAULT_MAX_CONNECTIONS);
  const server = startHttpServer(
    {
      hostname: opts.hostname,
      port: opts.port,
      max_body_bytes: opts.max_body_bytes ?? FROZEN_LIMITS.MAX_RPC_BYTES,
      ...(tlsPresent
        ? {
            tls: materializeTlsOptions(opts.tls, {
              ...(opts.tls_labels !== undefined ? { labels: opts.tls_labels } : {}),
              ...(opts.request_cert_when_ca === true ? { request_cert_when_ca: true } : {}),
            }),
          }
        : {}),
    },
    async (req, server_port) => {
      if (!hostHeaderOk(req.headers["host"], opts.hostname, server_port)) return formatErr(403, "host header rejected");
      const auth = classifyBearerAuth(req.headers, { requireBearer: require_bearer, expectedToken: opts.permit_token });
      if (auth.kind === "malformed") return formatErr(401, "Authorization header must be Bearer <permit-token>");
      if (auth.kind === "required") return formatErr(401, "Authorization Bearer token required");
      if (auth.kind === "mismatch") return formatErr(401, "Authorization Bearer does not match permit token");
      if (req.headers["origin"] !== undefined) return formatErr(403, "browser origin rejected");
      const release = gate.tryAcquire();
      if (release === null) return formatErr(503, "server saturated");
      try {
        return await handler({ req, server_port, bearer_token: auth.token ?? null });
      } finally {
        release();
      }
    },
    formatErr,
  );
  return {
    hostname: server.hostname,
    port: server.port,
    require_bearer,
    stop: () => server.stop(),
  };
}
