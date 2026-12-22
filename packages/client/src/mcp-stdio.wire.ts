import {
  type JcsObject,
  type JcsValue,
  canonicalizeJcs,
  createCapcliError,
  isJcsObject,
  parseJcs,
  stripBearerPrefix,
  suggestionSuffix,
} from "@capcli/protocol";
import type { TransportApp, TransportInvocationResult } from "@dyffr/contracts";
import { type McpHttpServerHandle, type ServeMcpOptions, buildMcpTools } from "@dyffr/mcp";
import { type McpHttpServeOptions, startMcpHttpServer } from "./mcp-http.wire.js";
import { mcpErrorPayloadCore, prepareMcpToolCallCore, transformMcpToolsCore } from "./mcp-tools.core.js";
import { readStdinLines, writeStdoutFrame } from "./stdio.adapter.js";

export type { McpHttpServeOptions };

type McpId = string | number | null;
type Reply = (resultJson: string) => string;

const contractError = (message: string): Error => createCapcliError("E_CONTRACT_VIOLATION", message, "caller");

const mcpErrorLine = (id: McpId, code: number, message: string): string =>
  canonicalizeJcs({ jsonrpc: "2.0", id, error: { code, message, data: { code: "E_CONTRACT_VIOLATION", retryable: false } } });

function assertKnownKeys(obj: JcsObject, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw contractError(`unknown ${label} key ${JSON.stringify(key)}${suggestionSuffix(key, allowed)}`);
  }
}

function assertMetaObject(params: JcsObject): void {
  const meta = params["_meta"];
  if (meta !== undefined && !isJcsObject(meta)) throw contractError("_meta must be an object");
}

function toolErrorReply(reply: Reply, err: Error): string {
  const payload = mcpErrorPayloadCore(err);
  return reply(
    canonicalizeJcs({
      isError: true,
      content: [{ type: "text", text: canonicalizeJcs({ code: payload.code, message: payload.message, retryable: payload.retryable }) }],
      _meta: { outcome: "ERROR", retryable: payload.retryable, code: payload.code },
    }),
  );
}

function toolErrorParts(result: TransportInvocationResult): {
  readonly errorPayload: Record<string, JcsValue>;
  readonly meta: Record<string, JcsValue>;
} {
  const code = result.error?.code ?? result.outcome;
  const retryable = result.error?.retryable ?? (result.outcome === "CONFLICT" || result.outcome === "GATE_TIMEOUT");
  const traceId = result.error?.trace_id;
  const errorPayload: Record<string, JcsValue> = { code, retryable };
  if (result.error?.hint !== undefined) errorPayload["message"] = result.error.hint;
  if (traceId !== undefined && traceId.length > 0) errorPayload["trace_id"] = traceId;
  const meta: Record<string, JcsValue> = { outcome: result.outcome, retryable, code };
  if (traceId !== undefined && traceId.length > 0) meta["trace_id"] = traceId;
  return { errorPayload, meta };
}

function toolResultReply(reply: Reply, result: TransportInvocationResult, format: string): string {
  if (result.outcome === "OK") {
    const text = format === "json" ? (result.frame?.json ?? "{}") : (result.frame?.text ?? "");
    return reply(
      canonicalizeJcs({
        isError: false,
        content: [{ type: "text", text }],
        _meta: { outcome: result.outcome, retryable: false, code: "OK" },
      }),
    );
  }
  const { errorPayload, meta } = toolErrorParts(result);
  return reply(
    canonicalizeJcs({
      isError: true,
      content: [{ type: "text", text: canonicalizeJcs(errorPayload) }],
      _meta: meta,
    }),
  );
}

async function handleMcpToolCall(
  app: TransportApp,
  options: ServeMcpOptions | undefined,
  params: JcsObject,
  reply: Reply,
): Promise<string> {
  try {
    assertKnownKeys(params, ["name", "arguments", "_meta"], "tools/call params");
    assertMetaObject(params);
    const name = params["name"];
    if (typeof name !== "string" || name.length === 0) throw contractError("tools/call name must be a non-empty string");
    const cmd = app.commands.find((candidate) => candidate.name === name);
    if (cmd === undefined)
      throw contractError(
        `unknown tool ${JSON.stringify(name)}${suggestionSuffix(
          name,
          app.commands.map((candidate) => candidate.name),
        )}`,
      );
    const rawArgs = params["arguments"];
    if (rawArgs !== undefined && !isJcsObject(rawArgs)) throw contractError("tools/call arguments must be an object");
    const prepared = prepareMcpToolCallCore(cmd, rawArgs ?? {});
    const result = await app.invoke({
      command: name,
      args: prepared.args,
      sync: prepared.sync,
      traceId: "",
      ...(options?.authHeader !== undefined ? { authHeader: options.authHeader } : {}),
      ...(options?.headers !== undefined ? { headers: options.headers } : {}),
    });
    return toolResultReply(reply, result, prepared.format);
  } catch (err) {
    return toolErrorReply(reply, err instanceof Error ? err : new Error(String(err)));
  }
}

function assertClientInfo(clientInfo: JcsValue | undefined): void {
  if (clientInfo !== undefined && !isJcsObject(clientInfo)) throw contractError("initialize clientInfo must be an object");
  if (!isJcsObject(clientInfo)) return;
  for (const key of ["name", "version", "title"]) {
    const value = clientInfo[key];
    if (value !== undefined && typeof value !== "string") throw contractError(`initialize clientInfo.${key} must be a string`);
  }
}

function assertInitializeParams(params: JcsObject): string {
  assertKnownKeys(params, ["protocolVersion", "capabilities", "clientInfo", "_meta"], "initialize params");
  assertMetaObject(params);
  const protocolVersion = params["protocolVersion"];
  if (protocolVersion !== undefined && (typeof protocolVersion !== "string" || protocolVersion.length === 0))
    throw contractError("initialize protocolVersion must be a non-empty string");
  if (params["capabilities"] !== undefined && !isJcsObject(params["capabilities"]))
    throw contractError("initialize capabilities must be an object");
  assertClientInfo(params["clientInfo"]);
  return typeof protocolVersion === "string" ? protocolVersion : "2024-11-05";
}

function assertListParams(params: JcsObject): void {
  assertKnownKeys(params, ["_meta", "cursor"], "tools/list params");
  assertMetaObject(params);
  if (params["cursor"] !== undefined) throw contractError("tools/list cursor pagination is not supported; omit cursor");
}

async function dispatchMcpMethod(
  app: TransportApp,
  options: ServeMcpOptions | undefined,
  method: string,
  params: JcsObject,
  id: McpId,
  reply: Reply,
): Promise<string> {
  try {
    if (method === "initialize") {
      return reply(
        canonicalizeJcs({
          protocolVersion: assertInitializeParams(params),
          capabilities: { tools: {} },
          serverInfo: { name: app.name, version: String(app.version) },
        }),
      );
    }
    if (method === "ping") {
      assertKnownKeys(params, ["_meta"], "ping params");
      assertMetaObject(params);
      return reply("{}");
    }
    if (method === "tools/list") {
      assertListParams(params);
      return reply(JSON.stringify({ tools: transformMcpToolsCore(app.commands, buildMcpTools(app)) }));
    }
    if (method === "tools/call") return await handleMcpToolCall(app, options, params, reply);
    return mcpErrorLine(id, -32601, `method not found ${method}`);
  } catch (err) {
    return mcpErrorLine(id, -32602, mcpErrorPayloadCore(err instanceof Error ? err : new Error(String(err))).message);
  }
}

const validMcpId = (raw: JcsValue | undefined): raw is McpId =>
  raw === null || typeof raw === "string" || (typeof raw === "number" && Number.isFinite(raw));

function mcpEnvelopeError(raw: JcsObject, id: McpId): string | undefined {
  try {
    assertKnownKeys(raw, ["jsonrpc", "id", "method", "params"], "JSON-RPC request");
  } catch (err) {
    return mcpErrorLine(id, -32600, mcpErrorPayloadCore(err instanceof Error ? err : new Error(String(err))).message);
  }
  if (raw["jsonrpc"] !== undefined && raw["jsonrpc"] !== "2.0") return mcpErrorLine(id, -32600, 'invalid request: jsonrpc must be "2.0"');
  if (typeof raw["method"] !== "string" || raw["method"].length === 0)
    return mcpErrorLine(id, -32600, "invalid request: method must be a non-empty string");
  if (raw["params"] !== undefined && !isJcsObject(raw["params"]))
    return mcpErrorLine(id, -32602, "invalid params: params must be an object");
  return undefined;
}

async function handleMcpLine(app: TransportApp, options: ServeMcpOptions | undefined, line: string): Promise<string | null> {
  let raw: ReturnType<typeof parseJcs>;
  try {
    raw = parseJcs(line);
  } catch {
    return mcpErrorLine(null, -32700, "parse error");
  }
  if (!isJcsObject(raw)) return mcpErrorLine(null, -32600, "invalid request: expected a JSON-RPC object");
  if (raw["id"] === undefined) return null;
  if (!validMcpId(raw["id"])) return mcpErrorLine(null, -32600, "invalid request: id must be a string, number, or null");
  const id: McpId = raw["id"];
  const envelopeError = mcpEnvelopeError(raw, id);
  if (envelopeError !== undefined) return envelopeError;
  const params: JcsObject = isJcsObject(raw["params"]) ? raw["params"] : {};
  const reply: Reply = (resultJson) => `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${resultJson}}`;
  return dispatchMcpMethod(app, options, String(raw["method"]), params, id, reply);
}

export async function serveMcpAdapter(app: TransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
  if (options?.transport === "http") {
    return serveMcpHttpAdapter(app, {
      hostname: options.hostname,
      port: options.port,
      path: options.path,
      permitToken: stripBearerPrefix(options.authHeader),
    });
  }
  for await (const line of readStdinLines()) {
    const out = await handleMcpLine(app, options, line);
    if (out !== null) writeStdoutFrame(out);
  }
  return undefined;
}

export function serveMcpHttpAdapter(app: TransportApp, options: McpHttpServeOptions): Promise<McpHttpServerHandle> {
  return startMcpHttpServer(options, (line, authHeader) => handleMcpLine(app, authHeader !== undefined ? { authHeader } : undefined, line));
}
