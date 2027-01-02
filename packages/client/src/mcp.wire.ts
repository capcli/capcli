import {
  CapcliDomainError,
  type CliJsonSchema,
  DiagCode,
  type JcsObject,
  type JcsValue,
  type OutputFormat,
  type RawHttpRequest,
  type RawHttpResponse,
  type RpcErrorPayload,
  type TlsLabels,
  type TlsOptions,
  type TransportApp,
  type TransportCommandSpec,
  type TransportInvocationResult,
  allowedSyncWireKeysCore,
  assertClosedKeys,
  assertJsonText,
  canonicalizeJcs,
  contractError,
  decodeStruct,
  decodeUtf8Lossy,
  httpRequireBearer,
  isArrayOf,
  isJcsObject,
  parseJcs,
  resolveCommandSpec,
  suggestionSuffix,
  toErrorPayload,
  validateMcpArgsCore,
  wireStr,
} from "@capcli/protocol";
import {
  formatJsonHttpResponse,
  loadTlsEnv,
  readEnvMap,
  readEnvVar,
  readStdinLines,
  startPolicyHttpServer,
  writeStdoutText,
} from "@capcli/runtime";
import type { AxisFlags, TransportInvocationInput, TransportProgressEvent } from "@dyffr/contracts";
import { HELP_ENV_LINES, helpPageJsonCore, pageHelpTextCore, renderHelpTextCore } from "./cli-help.core.js";
import type { McpHttpOptions, McpHttpServerHandle, ServeMcpOptions } from "./client.types.js";

interface PreparedMcpCall {
  readonly args: JcsObject;
  readonly sync: AxisFlags;
  readonly format: OutputFormat;
  readonly help: boolean;
}

const SYNC_SCHEMA_PROPS: Readonly<Record<string, CliJsonSchema>> = {
  format: {
    type: "string",
    enum: ["compact", "json", "human"],
    description: "output format; honored: json returns JSON text, compact/human return text",
  },
  fields: { type: "array", items: { type: "string" }, description: "selected fields as string[]" },
  budget: { type: "integer", description: "sync frame token budget, integer 1..500; help page size with help:true" },
  after: { type: "string", description: "pagination cursor; with help:true, decimal help line offset" },
  since: { type: "string", description: "sync since cursor" },
  have: { type: "string", description: "sync have cursor" },
  repair: { type: "string", description: "sync repair subtree prefix token" },
  if_state: { type: "string", description: "conditional state guard" },
};

export interface McpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: CliJsonSchema & { readonly type: "object"; readonly properties: Readonly<Record<string, CliJsonSchema>> };
}

export function transformMcpTools(commands: readonly TransportCommandSpec[]): readonly McpTool[] {
  return commands.map((cmd) => {
    const verb = resolveCommandSpec(cmd.name)?.verb ?? "query";
    const sync_props: Record<string, CliJsonSchema> = {};
    for (const key of allowedSyncWireKeysCore(verb, cmd.kind)) {
      const prop = SYNC_SCHEMA_PROPS[key];
      if (prop !== undefined) sync_props[key] = prop;
    }
    return {
      name: cmd.name,
      description: cmd.description ?? `${cmd.kind} ${cmd.name}`,
      inputSchema: {
        type: "object",
        properties: { ...cmd.input_schema.properties, _sync: { type: "object", properties: sync_props, additionalProperties: false } },
        additionalProperties: false,
      },
    };
  });
}

export function prepareMcpToolCall(cmd: TransportCommandSpec, raw_args: JcsObject): PreparedMcpCall {
  const verb = resolveCommandSpec(cmd.name)?.verb;
  if (verb === undefined) throw contractError(`unknown tool ${JSON.stringify(cmd.name)}`);
  const { args, sync } = validateMcpArgsCore(verb, cmd.arg_keys, cmd.kind, raw_args);
  const format: OutputFormat = sync["format"] === "json" || sync["format"] === "human" ? sync["format"] : "compact";
  const fields_raw = sync["fields"];
  const axis: AxisFlags = {
    format,
    ...(wireStr(sync, "since") !== undefined ? { since: wireStr(sync, "since") } : {}),
    ...(wireStr(sync, "have") !== undefined ? { have: wireStr(sync, "have") } : {}),
    ...(wireStr(sync, "repair") !== undefined ? { repair: wireStr(sync, "repair") } : {}),
    ...(isArrayOf<JcsValue>(fields_raw) ? { fields: fields_raw.filter((f): f is string => typeof f === "string") } : {}),
    ...(typeof sync["budget"] === "number" ? { budget: sync["budget"] } : {}),
    ...(wireStr(sync, "after") !== undefined ? { after: wireStr(sync, "after") } : {}),
    ...(wireStr(sync, "ifState") !== undefined ? { ifState: wireStr(sync, "ifState") } : {}),
  };
  return { args, sync: axis, format, help: args["help"] === true };
}

type McpId = string | number | null;
type Reply = (resultJson: string) => string;

const mcpPayload = (err: unknown): RpcErrorPayload =>
  toErrorPayload(err, err instanceof CapcliDomainError ? {} : { message: "mcp tool call failed" });

const mcpErrorLine = (id: McpId, code: number, message: string): string =>
  canonicalizeJcs({ jsonrpc: "2.0", id, error: { code, message, data: { code: DiagCode.E_CONTRACT_VIOLATION, retryable: false } } });

const optObjectField = (label: string) =>
  ({
    kind: "custom",
    optional: true,
    decode: (raw: JcsValue): JcsObject => {
      if (!isJcsObject(raw)) throw contractError(`${label} must be an object`);
      return raw;
    },
  }) as const;

const assertMetaObject = (params: JcsObject): void => {
  decodeStruct(params, { _meta: optObjectField("_meta") }, { label: "params" });
};

function toolErrorReply(reply: Reply, err: unknown): string {
  const payload = mcpPayload(err);
  return reply(
    canonicalizeJcs({
      isError: true,
      content: [{ type: "text", text: canonicalizeJcs({ code: payload.code, message: payload.message, retryable: payload.retryable }) }],
      _meta: { outcome: "ERROR", retryable: payload.retryable, code: payload.code },
    }),
  );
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
  const code = result.error?.code ?? result.outcome;
  const retryable = result.error?.retryable ?? (result.outcome === "CONFLICT" || result.outcome === "GATE_TIMEOUT");
  const trace_id = result.error?.trace_id;
  const error_payload: Record<string, JcsValue> = { code, retryable };
  const optional: readonly (readonly [string, JcsValue | undefined])[] = [
    ["message", result.error?.message],
    ["trace_id", trace_id !== undefined && trace_id.length > 0 ? trace_id : undefined],
    ["retry_after_ms", result.error?.retry_after_ms],
    ["expected", result.error?.expected],
    ["actual", result.error?.actual],
    ["op_id", result.error?.op_id],
  ];
  for (const [key, value] of optional) if (value !== undefined) error_payload[key] = value;
  const meta: Record<string, JcsValue> = { outcome: result.outcome, retryable, code };
  if (trace_id !== undefined && trace_id.length > 0) meta["trace_id"] = trace_id;
  return reply(canonicalizeJcs({ isError: true, content: [{ type: "text", text: canonicalizeJcs(error_payload) }], _meta: meta }));
}

function helpResultReply(reply: Reply, verb_name: string, prepared: PreparedMcpCall): string {
  const verb = resolveCommandSpec(verb_name)?.verb;
  const page = pageHelpTextCore(renderHelpTextCore({ verb, envLines: HELP_ENV_LINES }), prepared.sync.after, prepared.sync.budget);
  const help = page.text.slice(0, page.text.lastIndexOf("\n"));
  const text = prepared.format === "json" ? helpPageJsonCore(verb, help, page) : page.text;
  return reply(
    canonicalizeJcs({ isError: false, content: [{ type: "text", text }], _meta: { outcome: "OK", retryable: false, code: "OK" } }),
  );
}

async function handleMcpToolCall(
  app: TransportApp<TransportInvocationInput, TransportProgressEvent>,
  options: ServeMcpOptions | undefined,
  params: JcsObject,
  reply: Reply,
): Promise<string> {
  try {
    const decoded = decodeStruct(
      params,
      {
        name: { kind: "string", non_empty: true, label: "tools/call name" },
        arguments: optObjectField("tools/call arguments"),
        _meta: optObjectField("_meta"),
      },
      { label: "tools/call params" },
    );
    const name = decoded.name;
    const cmd = app.commands.find((candidate) => candidate.name === name);
    if (cmd === undefined)
      throw contractError(
        `unknown tool ${JSON.stringify(name)}${suggestionSuffix(
          name,
          app.commands.map((candidate) => candidate.name),
        )}`,
      );
    const prepared = prepareMcpToolCall(cmd, decoded.arguments ?? {});
    if (prepared.help) return helpResultReply(reply, name, prepared);
    const result = await app.invoke({
      command: name,
      args: prepared.args,
      sync: prepared.sync,
      traceId: "",
      ...(options?.auth_header !== undefined ? { authHeader: options.auth_header } : {}),
      ...(options?.headers !== undefined ? { headers: options.headers } : {}),
    });
    return toolResultReply(reply, result, prepared.format);
  } catch (err) {
    return toolErrorReply(reply, err);
  }
}

const MCP_PROTOCOL_VERSIONS: readonly string[] = ["2024-11-05", "2025-03-26", "2025-06-18"];

function assertInitializeParams(params: JcsObject): string {
  const decoded = decodeStruct(
    params,
    {
      protocolVersion: { kind: "string", non_empty: true, label: "initialize protocolVersion" },
      capabilities: optObjectField("initialize capabilities"),
      clientInfo: optObjectField("initialize clientInfo"),
      _meta: optObjectField("_meta"),
    },
    { label: "initialize params" },
  );
  const protocol_version = decoded.protocolVersion;
  if (!MCP_PROTOCOL_VERSIONS.includes(protocol_version))
    throw contractError(
      `unsupported initialize protocolVersion ${JSON.stringify(protocol_version)}; supported: ${MCP_PROTOCOL_VERSIONS.join(", ")}`,
    );
  if (decoded.clientInfo !== undefined) {
    decodeStruct(
      decoded.clientInfo,
      {
        name: { kind: "string", optional: true, non_empty: true, label: "initialize clientInfo.name" },
        version: { kind: "string", optional: true, non_empty: true, label: "initialize clientInfo.version" },
        title: { kind: "string", optional: true, non_empty: true, label: "initialize clientInfo.title" },
      },
      { label: "initialize clientInfo" },
    );
  }
  return protocol_version;
}

async function dispatchMcpMethod(
  app: TransportApp<TransportInvocationInput, TransportProgressEvent>,
  options: ServeMcpOptions | undefined,
  method: string,
  params: JcsObject,
  id: McpId,
  reply: Reply,
): Promise<string> {
  try {
    if (method === "initialize")
      return reply(
        canonicalizeJcs({
          protocolVersion: assertInitializeParams(params),
          capabilities: { tools: {} },
          serverInfo: { name: app.name, version: String(app.version) },
        }),
      );
    if (method === "ping") {
      assertClosedKeys(params, ["_meta"], "ping params", { code: DiagCode.E_CONTRACT_VIOLATION });
      assertMetaObject(params);
      return reply("{}");
    }
    if (method === "tools/list") {
      assertClosedKeys(params, ["_meta", "cursor"], "tools/list params", { code: DiagCode.E_CONTRACT_VIOLATION });
      assertMetaObject(params);
      if (params["cursor"] !== undefined) throw contractError("tools/list cursor pagination is not supported; omit cursor");
      return reply(JSON.stringify({ tools: transformMcpTools(app.commands) }));
    }
    if (method === "tools/call") return await handleMcpToolCall(app, options, params, reply);
    return mcpErrorLine(id, -32601, `method not found ${method}`);
  } catch (err) {
    return mcpErrorLine(id, -32602, mcpPayload(err).message);
  }
}

export async function handleMcpLine(
  app: TransportApp<TransportInvocationInput, TransportProgressEvent>,
  options: ServeMcpOptions | undefined,
  line: string,
): Promise<string | null> {
  let raw: JcsValue;
  try {
    raw = parseJcs(line);
  } catch {
    return mcpErrorLine(null, -32700, "parse error");
  }
  if (!isJcsObject(raw)) return mcpErrorLine(null, -32600, "invalid request: expected a JSON-RPC object");
  if (raw["id"] === undefined) return null;
  const raw_id = raw["id"];
  if (!(raw_id === null || typeof raw_id === "string" || (typeof raw_id === "number" && Number.isFinite(raw_id))))
    return mcpErrorLine(null, -32600, "invalid request: id must be a string, number, or null");
  const id: McpId = raw_id;
  try {
    assertClosedKeys(raw, ["jsonrpc", "id", "method", "params"], "JSON-RPC request", { code: DiagCode.E_CONTRACT_VIOLATION });
  } catch (err) {
    return mcpErrorLine(id, -32600, mcpPayload(err).message);
  }
  if (raw["jsonrpc"] !== undefined && raw["jsonrpc"] !== "2.0") return mcpErrorLine(id, -32600, 'invalid request: jsonrpc must be "2.0"');
  if (typeof raw["method"] !== "string" || raw["method"].length === 0)
    return mcpErrorLine(id, -32600, "invalid request: method must be a non-empty string");
  if (raw["params"] !== undefined && !isJcsObject(raw["params"]))
    return mcpErrorLine(id, -32602, "invalid params: params must be an object");
  const params: JcsObject = isJcsObject(raw["params"]) ? raw["params"] : {};
  const reply: Reply = (resultJson) => `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${resultJson}}`;
  return dispatchMcpMethod(app, options, String(raw["method"]), params, id, reply);
}

export async function serveMcpStdio(
  app: TransportApp<TransportInvocationInput, TransportProgressEvent>,
  options?: ServeMcpOptions,
): Promise<void> {
  for await (const line of readStdinLines()) {
    const out = await handleMcpLine(app, options, line);
    if (out !== null && out.length > 0) writeStdoutText(`${out}\n`);
  }
}

export interface McpHttpServeOptions extends McpHttpOptions {
  readonly permit_token?: string | undefined;
  readonly allow_plaintext_non_loopback?: boolean | undefined;
  readonly tls?: TlsOptions | undefined;
}

const TLS_LABELS: TlsLabels = { cert: "CAPCLI_MCP_TLS_CERT", key: "CAPCLI_MCP_TLS_KEY", ca: "CAPCLI_MCP_TLS_CA" };

const mcpJsonRpcError = (status: number, message: string): RawHttpResponse => {
  const base = formatJsonHttpResponse(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message } }), status);
  return status === 401 ? { ...base, headers: { ...base.headers, "www-authenticate": "Bearer" } } : base;
};

export async function serveMcpHttp(
  app: TransportApp<TransportInvocationInput, TransportProgressEvent>,
  options: McpHttpServeOptions,
): Promise<McpHttpServerHandle> {
  const hostname = options.hostname ?? "127.0.0.1";
  const path = options.path ?? "/mcp";
  const loaded_tls =
    options.tls === undefined
      ? loadTlsEnv(readEnvMap(), TLS_LABELS, {
          pairMessage: "CAPCLI_MCP_TLS_CERT and CAPCLI_MCP_TLS_KEY must be set together",
          allowCaOnly: false,
        })
      : undefined;
  const tls: TlsOptions | undefined =
    options.tls ??
    (loaded_tls?.cert !== undefined && loaded_tls.key !== undefined
      ? { ...loaded_tls, cert: loaded_tls.cert, key: loaded_tls.key }
      : undefined);
  const permit_token =
    options.permit_token !== undefined && options.permit_token.length > 0 ? options.permit_token : readEnvVar("CAPCLI_PERMIT");
  const server = startPolicyHttpServer(
    {
      hostname,
      port: options.port ?? 0,
      ...(tls !== undefined ? { tls, tls_labels: TLS_LABELS, request_cert_when_ca: true } : {}),
      permit_token: permit_token,
      require_bearer: httpRequireBearer(hostname, tls !== undefined),
      allow_plaintext_non_loopback:
        options.allow_plaintext_non_loopback === true ||
        readEnvVar("CAPCLI_MCP_ALLOW_PLAINTEXT_NONLOOPBACK") === "1" ||
        readEnvVar("CAPCLI_MCP_ALLOW_PLAINTEXT_NONLOOPBACK") === "true",
      https_message: "https mcp bind requires TLS cert/key options",
      plaintext_message:
        "refusing plaintext non-loopback mcp bind; configure TLS (CAPCLI_MCP_TLS_CERT/CAPCLI_MCP_TLS_KEY) or explicit opt-in CAPCLI_MCP_ALLOW_PLAINTEXT_NONLOOPBACK=1",
    },
    async (ctx) => {
      const req: RawHttpRequest = ctx.req;
      if (req.path !== path) return mcpJsonRpcError(404, "unknown mcp path");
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
      const out = await handleMcpLine(app, ctx.bearer_token !== null ? { auth_header: `Bearer ${ctx.bearer_token}` } : undefined, body);
      if (out === null) return { status: 202 };
      return { status: parseable ? 200 : 400, headers: { "content-type": "application/json; charset=utf-8" }, body: out };
    },
    mcpJsonRpcError,
  );
  const host_fmt = hostname.includes(":") ? `[${hostname}]` : hostname;
  return {
    url: `${tls !== undefined ? "https" : "http"}://${host_fmt}:${server.port}${path}`,
    port: server.port,
    stop: () => server.stop(),
  };
}
