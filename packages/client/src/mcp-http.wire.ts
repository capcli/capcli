import {
  DiagCode,
  type RawHttpRequest,
  type RawHttpResponse,
  type RawHttpTlsOptions,
  assertJsonText,
  createCapcliError,
  decodeUtf8Lossy,
  httpRequireBearer,
} from "@capcli/protocol";
import { materializeTlsOptions, readEnvMap, readEnvVar, readTlsEnvValues, startPolicyHttpServer } from "@capcli/runtime";
import type { TransportApp } from "@dyffr/contracts";
import { handleMcpLine } from "./mcp-jsonrpc.wire.js";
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

const TLS_LABELS = { cert: "CAPCLI_MCP_TLS_CERT", key: "CAPCLI_MCP_TLS_KEY", ca: "CAPCLI_MCP_TLS_CA" } as const;

const jsonError = (status: number, message: string): RawHttpResponse => ({
  status,
  headers: { "content-type": "application/json", ...(status === 401 ? { "www-authenticate": "Bearer" } : {}) },
  body: JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }),
});

function envTls(): RawHttpTlsOptions | undefined {
  const values = readTlsEnvValues(readEnvMap(), TLS_LABELS, {
    pairMessage: "CAPCLI_MCP_TLS_CERT and CAPCLI_MCP_TLS_KEY must be set together",
    allowCaOnly: false,
  });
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

async function handleMcpHttpRequest(
  req: RawHttpRequest,
  bind: McpBind,
  bearerToken: string | null,
  onLine: (line: string, authHeader: string | undefined) => Promise<string | null>,
): Promise<RawHttpResponse> {
  if (req.path !== bind.path) return jsonError(404, "unknown mcp path");
  if (req.headers["origin"] !== undefined) return jsonError(403, "browser origin rejected");
  if (req.method !== "POST") return jsonError(405, "mcp requires POST");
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
  const out = await onLine(body, bearerToken !== null ? `Bearer ${bearerToken}` : undefined);
  if (out === null) return { status: 202 };
  return { status: parseable ? 200 : 400, headers: { "content-type": "application/json; charset=utf-8" }, body: out };
}

export async function serveMcpHttpAdapter(app: TransportApp, options: McpHttpServeOptions): Promise<McpHttpServerHandle> {
  const bind = resolveMcpBind(options);
  const server = startPolicyHttpServer(
    {
      hostname: bind.hostname,
      port: bind.port,
      ...(bind.tls !== undefined
        ? {
            tls: materializeTlsOptions(bind.tls, { labels: TLS_LABELS, noFollow: true, requestCertWhenCa: true }),
          }
        : {}),
      permitToken: bind.permitToken,
      requireBearer: bind.requireBearer,
      allowPlaintextNonLoopback: allowPlaintext(options),
      httpsMessage: "https mcp bind requires TLS cert/key options",
      plaintextMessage:
        "refusing plaintext non-loopback mcp bind; configure TLS (CAPCLI_MCP_TLS_CERT/CAPCLI_MCP_TLS_KEY) or explicit opt-in CAPCLI_MCP_ALLOW_PLAINTEXT_NONLOOPBACK=1",
    },
    (ctx) =>
      handleMcpHttpRequest(ctx.req, bind, ctx.bearerToken, (line, authHeader) =>
        handleMcpLine(app, authHeader !== undefined ? { authHeader } : undefined, line),
      ),
    jsonError,
  );
  const hostFmt = bind.hostname.includes(":") ? `[${bind.hostname}]` : bind.hostname;
  return {
    url: `${bind.tls !== undefined ? "https" : "http"}://${hostFmt}:${server.port}${bind.path}`,
    port: server.port,
    stop: () => server.stop(),
  };
}
