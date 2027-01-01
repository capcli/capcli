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
import { startHttpServerWithDeps } from "./http-server.adapter.js";
import { createSemaphore } from "./semaphore.wire.js";
import { collectCappedBytes } from "./stream.adapter.js";
import { materializeTlsOptions } from "./tls.wire.js";

interface PolicyHttpServerOptions {
  readonly hostname: string;
  readonly port: number;
  readonly https?: boolean | undefined;
  readonly tls?: TlsOptions | undefined;
  readonly tlsLabels?: TlsLabels | undefined;
  readonly requestCertWhenCa?: boolean | undefined;
  readonly permitToken?: string | undefined;
  readonly requireBearer?: boolean | undefined;
  readonly allow_plaintext_non_loopback?: boolean | undefined;
  readonly httpsMessage?: string | undefined;
  readonly plaintextMessage?: string | undefined;
  readonly maxBodyBytes?: number | undefined;
  readonly maxConnections?: number | undefined;
}

interface PolicyHttpContext {
  readonly req: RawHttpRequest;
  readonly serverPort: number;
  readonly bearerToken: string | null;
}

type PolicyHttpHandler = (ctx: PolicyHttpContext) => Promise<RawHttpResponse>;

interface PolicyHttpServerHandle {
  readonly hostname: string;
  readonly port: number;
  readonly requireBearer: boolean;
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
    tlsPresent,
    allow_plaintext_non_loopback: opts.allow_plaintext_non_loopback,
    httpsMessage: opts.httpsMessage ?? DEFAULT_HTTPS_MESSAGE,
    plaintextMessage: `${opts.plaintextMessage ?? DEFAULT_PLAINTEXT_MESSAGE} (bind ${opts.hostname})`,
  });
  const requireBearer = opts.requireBearer ?? httpRequireBearer(opts.hostname, tlsPresent);
  if (requireBearer && (opts.permitToken === undefined || opts.permitToken.length === 0)) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "non-loopback or TLS bind requires a permit token for bearer auth; pass --permit or set CAPCLI_PERMIT",
      culprit: "caller",
    });
  }
  const gate = createSemaphore(opts.maxConnections ?? DEFAULT_MAX_CONNECTIONS);
  const server = startHttpServerWithDeps(
    collectCappedBytes,
    {
      hostname: opts.hostname,
      port: opts.port,
      maxBodyBytes: opts.maxBodyBytes ?? FROZEN_LIMITS.MAX_RPC_BYTES,
      ...(tlsPresent
        ? {
            tls: materializeTlsOptions(opts.tls, {
              ...(opts.tlsLabels !== undefined ? { labels: opts.tlsLabels } : {}),
              ...(opts.requestCertWhenCa === true ? { requestCertWhenCa: true } : {}),
            }),
          }
        : {}),
    },
    async (req, serverPort) => {
      if (!hostHeaderOk(req.headers["host"], opts.hostname, serverPort)) return formatErr(403, "host header rejected");
      const auth = classifyBearerAuth(req.headers, { requireBearer, expectedToken: opts.permitToken });
      if (auth.kind === "malformed") return formatErr(401, "Authorization header must be Bearer <permit-token>");
      if (auth.kind === "required") return formatErr(401, "Authorization Bearer token required");
      if (auth.kind === "mismatch") return formatErr(401, "Authorization Bearer does not match permit token");
      if (req.headers["origin"] !== undefined) return formatErr(403, "browser origin rejected");
      const release = gate.tryAcquire();
      if (release === null) return formatErr(503, "server saturated");
      try {
        return await handler({ req, serverPort, bearerToken: auth.token ?? null });
      } finally {
        release();
      }
    },
    formatErr,
  );
  return {
    hostname: server.hostname,
    port: server.port,
    requireBearer,
    stop: () => server.stop(),
  };
}
