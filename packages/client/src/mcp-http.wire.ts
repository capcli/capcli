import {
  type RawHttpRequest,
  type RawHttpResponse,
  type TlsLabels,
  type TlsOptions,
  assertJsonText,
  decodeUtf8Lossy,
  httpRequireBearer,
} from "@capcli/protocol";
import { formatJsonHttpResponse, loadTlsEnv, readEnvMap, readEnvVar, startPolicyHttpServer } from "@capcli/runtime";
import type { TransportApp } from "./client.types.js";
import { handleMcpLine } from "./mcp-jsonrpc.wire.js";
import type { McpHttpOptions, McpHttpServerHandle } from "./mcp.types.js";

interface McpHttpServeOptions extends McpHttpOptions {
  readonly permitToken?: string | undefined;
  readonly allow_plaintext_non_loopback?: boolean | undefined;
  readonly tls?: TlsOptions | undefined;
}

const TLS_LABELS: TlsLabels = { cert: "CAPCLI_MCP_TLS_CERT", key: "CAPCLI_MCP_TLS_KEY", ca: "CAPCLI_MCP_TLS_CA" };

const mcpJsonRpcError = (status: number, message: string): RawHttpResponse => {
  const base = formatJsonHttpResponse(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }), status);
  return status === 401 ? { ...base, headers: { ...base.headers, "www-authenticate": "Bearer" } } : base;
};

export async function serveMcpHttp(app: TransportApp, options: McpHttpServeOptions): Promise<McpHttpServerHandle> {
  const hostname = options.hostname ?? "127.0.0.1";
  const path = options.path ?? "/mcp";
  const loadedTls =
    options.tls === undefined
      ? loadTlsEnv(readEnvMap(), TLS_LABELS, {
          pairMessage: "CAPCLI_MCP_TLS_CERT and CAPCLI_MCP_TLS_KEY must be set together",
          allowCaOnly: false,
        })
      : undefined;
  const tls: TlsOptions | undefined =
    options.tls ??
    (loadedTls?.cert !== undefined && loadedTls.key !== undefined ? { ...loadedTls, cert: loadedTls.cert, key: loadedTls.key } : undefined);
  const permitToken =
    options.permitToken !== undefined && options.permitToken.length > 0 ? options.permitToken : readEnvVar("CAPCLI_PERMIT");
  const server = startPolicyHttpServer(
    {
      hostname,
      port: options.port ?? 0,
      ...(tls !== undefined ? { tls, tlsLabels: TLS_LABELS, requestCertWhenCa: true } : {}),
      permitToken,
      requireBearer: httpRequireBearer(hostname, tls !== undefined),
      allow_plaintext_non_loopback:
        options.allow_plaintext_non_loopback === true ||
        readEnvVar("CAPCLI_MCP_ALLOW_PLAINTEXT_NONLOOPBACK") === "1" ||
        readEnvVar("CAPCLI_MCP_ALLOW_PLAINTEXT_NONLOOPBACK") === "true",
      httpsMessage: "https mcp bind requires TLS cert/key options",
      plaintextMessage:
        "refusing plaintext non-loopback mcp bind; configure TLS (CAPCLI_MCP_TLS_CERT/CAPCLI_MCP_TLS_KEY) or explicit opt-in CAPCLI_MCP_ALLOW_PLAINTEXT_NONLOOPBACK=1",
    },
    async (ctx) => {
      const req: RawHttpRequest = ctx.req;
      if (req.path !== path) return mcpJsonRpcError(404, "unknown mcp path");
      if (req.headers["origin"] !== undefined) return mcpJsonRpcError(403, "browser origin rejected");
      if (req.method !== "POST") return mcpJsonRpcError(405, "mcp requires POST");
      if (req.headers["content-type"]?.toLowerCase().split(";", 1)[0]?.trim() !== "application/json")
        return mcpJsonRpcError(415, "mcp requires application/json");
      const body = decodeUtf8Lossy(req.body);
      let parseable = true;
      try {
        assertJsonText(body);
      } catch {
        parseable = false;
      }
      const out = await handleMcpLine(app, ctx.bearerToken !== null ? { authHeader: `Bearer ${ctx.bearerToken}` } : undefined, body);
      if (out === null) return { status: 202 };
      return { status: parseable ? 200 : 400, headers: { "content-type": "application/json; charset=utf-8" }, body: out };
    },
    mcpJsonRpcError,
  );
  const hostFmt = hostname.includes(":") ? `[${hostname}]` : hostname;
  return {
    url: `${tls !== undefined ? "https" : "http"}://${hostFmt}:${server.port}${path}`,
    port: server.port,
    stop: () => server.stop(),
  };
}
