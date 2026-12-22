import { FROZEN_LIMITS, createCapcliError, isLoopbackHost } from "@capcli/protocol";
import type { McpHttpOptions, McpHttpServerHandle } from "@dyffr/mcp";
import { readOptionalTextFileValue } from "./fs.adapter.js";
import { hostHeaderOk, startRawHttpServer, strictBearerToken, timingSafeTokenEq } from "./http-server.wire.js";
import type { RawHttpRequest, RawHttpResponse, RawHttpTlsOptions } from "./http-server.wire.js";
import { readEnvValue } from "./runtime.adapter.js";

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

const tlsMaterial = (value: string, label: string): string => {
  if (value.includes("-----BEGIN")) return value;
  const read = readOptionalTextFileValue(value);
  if (read === null || read.length === 0) throw createCapcliError("E_NEEDS_INPUT", `${label} file ${value} is unreadable`, "caller");
  return read;
};

const materializeTls = (tls: RawHttpTlsOptions): RawHttpTlsOptions => ({
  cert: tlsMaterial(tls.cert, "CAPCLI_MCP_TLS_CERT"),
  key: tlsMaterial(tls.key, "CAPCLI_MCP_TLS_KEY"),
  ...(tls.ca !== undefined ? { ca: tlsMaterial(tls.ca, "CAPCLI_MCP_TLS_CA"), requestCert: true } : {}),
});

function envTls(): RawHttpTlsOptions | undefined {
  const cert = readEnvValue("CAPCLI_MCP_TLS_CERT");
  const key = readEnvValue("CAPCLI_MCP_TLS_KEY");
  const ca = readEnvValue("CAPCLI_MCP_TLS_CA");
  if ((cert === undefined || cert.length === 0) !== (key === undefined || key.length === 0)) {
    throw createCapcliError("E_NEEDS_INPUT", "CAPCLI_MCP_TLS_CERT and CAPCLI_MCP_TLS_KEY must be set together", "caller");
  }
  if (cert === undefined || cert.length === 0 || key === undefined || key.length === 0) return undefined;
  return { cert, key, ...(ca !== undefined && ca.length > 0 ? { ca } : {}) };
}

const allowPlaintext = (options: McpHttpServeOptions): boolean =>
  options.allowPlaintextNonLoopback === true ||
  readEnvValue("CAPCLI_MCP_ALLOW_PLAINTEXT_NONLOOPBACK") === "1" ||
  readEnvValue("CAPCLI_MCP_ALLOW_PLAINTEXT_NONLOOPBACK") === "true";

const resolvePermitToken = (options: McpHttpServeOptions): string | undefined =>
  options.permitToken !== undefined && options.permitToken.length > 0 ? options.permitToken : readEnvValue("CAPCLI_PERMIT");

function resolveMcpBind(options: McpHttpServeOptions): McpBind {
  const hostname = options.hostname ?? "127.0.0.1";
  const tls = options.tls ?? envTls();
  const loopback = isLoopbackHost(hostname);
  const permitToken = resolvePermitToken(options);
  if (!loopback && tls === undefined && !allowPlaintext(options)) {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `refusing plaintext non-loopback mcp bind ${hostname}; configure TLS (CAPCLI_MCP_TLS_CERT/CAPCLI_MCP_TLS_KEY) or explicit opt-in CAPCLI_MCP_ALLOW_PLAINTEXT_NONLOOPBACK=1`,
      "caller",
    );
  }
  const requireBearer = !loopback || tls !== undefined;
  if (requireBearer && (permitToken === undefined || permitToken.length === 0)) {
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      "non-loopback or TLS mcp bind requires a permit token for bearer auth; pass --permit or set CAPCLI_PERMIT",
      "caller",
    );
  }
  return { hostname, port: options.port ?? 0, path: options.path ?? "/mcp", tls, permitToken, requireBearer };
}

function mcpAuthError(req: RawHttpRequest, bind: McpBind): RawHttpResponse | null {
  const bearer = strictBearerToken(req.headers);
  if (req.headers["authorization"] !== undefined && bearer === null) {
    return jsonError(401, "Authorization header must be Bearer <permit-token>");
  }
  if (bind.requireBearer && bearer === null) return jsonError(401, "Authorization Bearer permit token required");
  if (bearer !== null && bind.permitToken !== undefined && bind.permitToken.length > 0 && !timingSafeTokenEq(bearer, bind.permitToken)) {
    return jsonError(401, "Authorization Bearer token does not match permit token");
  }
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
  const body = new TextDecoder().decode(req.body);
  let parseable = true;
  try {
    JSON.parse(body);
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
  );
  const hostFmt = bind.hostname.includes(":") ? `[${bind.hostname}]` : bind.hostname;
  return {
    url: `${bind.tls !== undefined ? "https" : "http"}://${hostFmt}:${server.port}${bind.path}`,
    port: server.port,
    stop: () => server.stop(),
  };
}
