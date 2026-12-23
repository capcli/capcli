import {
  DiagCode,
  FROZEN_LIMITS,
  type RawHttpRequest,
  type RawHttpResponse,
  type RawHttpTlsOptions,
  assertHttpBindPolicy,
  assertJsonText,
  createCapcliError,
  decodeUtf8Lossy,
  formatRawHttpResponse,
  hostHeaderOk,
  httpRequireBearer,
  parseRawHttpRequest,
  strictBearerToken,
} from "@capcli/protocol";
import { classifyBearerAuth, materializeTlsOptions, readEnvMap, readEnvVar, readTlsEnvValues, startRawHttpServer } from "@capcli/runtime";
import type { McpHttpOptions, McpHttpServerHandle } from "./mcp.types.js";

export interface McpHttpServeOptions extends McpHttpOptions {
  readonly permitToken?: string | undefined;
  readonly allowPlaintextNonLoopback?: boolean | undefined;
  readonly tls?: RawHttpTlsOptions | undefined;
}

interface McpBind {
  readonly hostname: string;
  readonly port: number;
  readonly path: string;
  readonly tls: RawHttpTlsOptions | undefined;
  readonly permitToken: string | undefined;
  readonly requireBearer: boolean;
}

type OnLine = (line: string, authHeader: string | undefined) => Promise<string | null>;

const jsonError = (status: number, message: string): RawHttpResponse => ({
  status,
  headers: { "content-type": "application/json", ...(status === 401 ? { "www-authenticate": "Bearer" } : {}) },
  body: JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }),
});

const materializeTls = (tls: RawHttpTlsOptions): RawHttpTlsOptions =>
  materializeTlsOptions(tls, {
    labels: { cert: "CAPCLI_MCP_TLS_CERT", key: "CAPCLI_MCP_TLS_KEY", ca: "CAPCLI_MCP_TLS_CA" },
    noFollow: true,
    requestCertWhenCa: true,
  });

function envTls(): RawHttpTlsOptions | undefined {
  const values = readTlsEnvValues(
    readEnvMap(),
    { cert: "CAPCLI_MCP_TLS_CERT", key: "CAPCLI_MCP_TLS_KEY", ca: "CAPCLI_MCP_TLS_CA" },
    { pairMessage: "CAPCLI_MCP_TLS_CERT and CAPCLI_MCP_TLS_KEY must be set together", allowCaOnly: false },
  );
  if (values?.cert === undefined || values.key === undefined) return undefined;
  return { cert: values.cert, key: values.key, ...(values.ca !== undefined ? { ca: values.ca } : {}) };
}

const allowPlaintext = (options: McpHttpServeOptions): boolean =>
  options.allowPlaintextNonLoopback === true ||
  readEnvVar("CAPCLI_MCP_ALLOW_PLAINTEXT_NONLOOPBACK") === "1" ||
  readEnvVar("CAPCLI_MCP_ALLOW_PLAINTEXT_NONLOOPBACK") === "true";

const resolvePermitToken = (options: McpHttpServeOptions): string | undefined =>
  options.permitToken !== undefined && options.permitToken.length > 0 ? options.permitToken : readEnvVar("CAPCLI_PERMIT");

function resolveMcpBind(options: McpHttpServeOptions): McpBind {
  const hostname = options.hostname ?? "127.0.0.1";
  const tls = options.tls ?? envTls();
  const permitToken = resolvePermitToken(options);
  assertHttpBindPolicy({
    hostname,
    tlsPresent: tls !== undefined,
    allowPlaintextNonLoopback: allowPlaintext(options),
    httpsMessage: "https mcp bind requires TLS cert/key options",
    plaintextMessage: `refusing plaintext non-loopback mcp bind ${hostname}; configure TLS (CAPCLI_MCP_TLS_CERT/CAPCLI_MCP_TLS_KEY) or explicit opt-in CAPCLI_MCP_ALLOW_PLAINTEXT_NONLOOPBACK=1`,
  });
  const requireBearer = httpRequireBearer(hostname, tls !== undefined);
  if (requireBearer && (permitToken === undefined || permitToken.length === 0)) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "non-loopback or TLS mcp bind requires a permit token for bearer auth; pass --permit or set CAPCLI_PERMIT",
      culprit: "caller",
    });
  }
  return { hostname, port: options.port ?? 0, path: options.path ?? "/mcp", tls, permitToken, requireBearer };
}

function mcpAuthError(req: RawHttpRequest, bind: McpBind): RawHttpResponse | null {
  const auth = classifyBearerAuth(req.headers, { requireBearer: bind.requireBearer, expectedToken: bind.permitToken });
  if (auth.kind === "malformed") return jsonError(401, "Authorization header must be Bearer <permit-token>");
  if (auth.kind === "required") return jsonError(401, "Authorization Bearer permit token required");
  if (auth.kind === "mismatch") return jsonError(401, "Authorization Bearer token does not match permit token");
  return null;
}

async function handleMcpHttpRequest(req: RawHttpRequest, serverPort: number, bind: McpBind, onLine: OnLine): Promise<RawHttpResponse> {
  if (!hostHeaderOk(req.headers["host"], bind.hostname, serverPort)) return jsonError(403, "host header rejected");
  if (req.path !== bind.path) return jsonError(404, "unknown mcp path");
  if (req.headers["origin"] !== undefined) return jsonError(403, "browser origin rejected");
  if (req.method !== "POST") return jsonError(405, "mcp requires POST");
  const authError = mcpAuthError(req, bind);
  if (authError !== null) return authError;
  if (req.headers["content-type"]?.toLowerCase().split(";", 1)[0]?.trim() !== "application/json") {
    return jsonError(415, "mcp requires application/json");
  }
  const body = decodeUtf8Lossy(req.body);
  let parseable = true;
  try {
    assertJsonText(body);
  } catch {
    parseable = false;
  }
  const bearer = strictBearerToken(req.headers);
  const out = await onLine(body, bearer !== null ? `Bearer ${bearer}` : undefined);
  if (out === null) return { status: 202 };
  return { status: parseable ? 200 : 400, headers: { "content-type": "application/json; charset=utf-8" }, body: out };
}

export async function startMcpHttpServer(options: McpHttpServeOptions, onLine: OnLine): Promise<McpHttpServerHandle> {
  const bind = resolveMcpBind(options);
  const server = startRawHttpServer(
    {
      hostname: bind.hostname,
      port: bind.port,
      maxBodyBytes: FROZEN_LIMITS.MAX_RPC_BYTES,
      maxConnections: 32,
      ...(bind.tls !== undefined ? { tls: materializeTls(bind.tls) } : {}),
    },
    (req, serverPort) => handleMcpHttpRequest(req, serverPort, bind, onLine),
    (status, message) => jsonError(status, message),
    { parse: parseRawHttpRequest, format: formatRawHttpResponse },
  );
  const hostFmt = bind.hostname.includes(":") ? `[${bind.hostname}]` : bind.hostname;
  return {
    url: `${bind.tls !== undefined ? "https" : "http"}://${hostFmt}:${server.port}${bind.path}`,
    port: server.port,
    stop: () => server.stop(),
  };
}
