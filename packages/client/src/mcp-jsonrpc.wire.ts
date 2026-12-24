import {
  type DecodeFail,
  DiagCode,
  type JcsObject,
  type JcsValue,
  type TransportInvocationResult,
  assertClosedKeys,
  canonicalizeJcs,
  contractError,
  isJcsObject,
  optObjectValueCore,
  optStrField,
  parseJcs,
  reqStrField,
  suggestionSuffix,
} from "@capcli/protocol";
import type { FramePayload, TransportApp } from "@dyffr/contracts";
import { mcpErrorPayloadCore, prepareMcpToolCallCore, transformMcpToolsCore } from "./mcp-tools.core.js";
import type { ServeMcpOptions } from "./mcp.types.js";

type McpId = string | number | null;
type Reply = (resultJson: string) => string;

const fail: DecodeFail = (message: string): never => {
  throw contractError(message);
};

const mcpErrorLine = (id: McpId, code: number, message: string): string =>
  canonicalizeJcs({ jsonrpc: "2.0", id, error: { code, message, data: { code: DiagCode.E_CONTRACT_VIOLATION, retryable: false } } });

function assertMetaObject(params: JcsObject): void {
  optObjectValueCore(params["_meta"], "_meta", fail);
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

function toolErrorParts(result: TransportInvocationResult<FramePayload>): {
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

function toolResultReply(reply: Reply, result: TransportInvocationResult<FramePayload>, format: string): string {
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
    assertClosedKeys(
      params,
      ["name", "arguments", "_meta"],
      "tools/call params",
      { code: DiagCode.E_CONTRACT_VIOLATION, culprit: "caller", remedy: "" },
      "key-suggest",
    );
    assertMetaObject(params);
    const name = reqStrField(params, "name", "tools/call name", fail, { nonEmpty: true });
    const cmd = app.commands.find((candidate) => candidate.name === name);
    if (cmd === undefined)
      throw contractError(
        `unknown tool ${JSON.stringify(name)}${suggestionSuffix(
          name,
          app.commands.map((candidate) => candidate.name),
        )}`,
      );
    const rawArgs = optObjectValueCore(params["arguments"], "tools/call arguments", fail);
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

function assertClientInfo(raw: JcsValue | undefined): void {
  const clientInfo = optObjectValueCore(raw, "initialize clientInfo", fail);
  if (clientInfo === undefined) return;
  for (const key of ["name", "version", "title"]) optStrField(clientInfo, key, `initialize clientInfo.${key}`, fail);
}

function assertInitializeParams(params: JcsObject): string {
  assertClosedKeys(
    params,
    ["protocolVersion", "capabilities", "clientInfo", "_meta"],
    "initialize params",
    { code: DiagCode.E_CONTRACT_VIOLATION, culprit: "caller", remedy: "" },
    "key-suggest",
  );
  assertMetaObject(params);
  const protocolVersion = optStrField(params, "protocolVersion", "initialize protocolVersion", fail, { nonEmpty: true });
  optObjectValueCore(params["capabilities"], "initialize capabilities", fail);
  assertClientInfo(params["clientInfo"]);
  return protocolVersion ?? "2024-11-05";
}

function assertListParams(params: JcsObject): void {
  assertClosedKeys(
    params,
    ["_meta", "cursor"],
    "tools/list params",
    { code: DiagCode.E_CONTRACT_VIOLATION, culprit: "caller", remedy: "" },
    "key-suggest",
  );
  assertMetaObject(params);
  if (params["cursor"] !== undefined) throw contractError("tools/list cursor pagination is not supported; omit cursor");
}

async function dispatchMcpMethod(input: {
  readonly app: TransportApp;
  readonly options: ServeMcpOptions | undefined;
  readonly method: string;
  readonly params: JcsObject;
  readonly id: McpId;
  readonly reply: Reply;
}): Promise<string> {
  const { app, options, method, params, id, reply } = input;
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
      assertClosedKeys(
        params,
        ["_meta"],
        "ping params",
        { code: DiagCode.E_CONTRACT_VIOLATION, culprit: "caller", remedy: "" },
        "key-suggest",
      );
      assertMetaObject(params);
      return reply("{}");
    }
    if (method === "tools/list") {
      assertListParams(params);
      return reply(JSON.stringify({ tools: transformMcpToolsCore(app.commands) }));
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
    assertClosedKeys(
      raw,
      ["jsonrpc", "id", "method", "params"],
      "JSON-RPC request",
      { code: DiagCode.E_CONTRACT_VIOLATION, culprit: "caller", remedy: "" },
      "key-suggest",
    );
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

export async function handleMcpLine(app: TransportApp, options: ServeMcpOptions | undefined, line: string): Promise<string | null> {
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
  return dispatchMcpMethod({ app, options, method: String(raw["method"]), params, id, reply });
}
