import { type JcsObject, canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/protocol";
import type { JsonObject, TransportApp } from "@dyffr/contracts";
import {
  type McpHttpOptions,
  type McpHttpServerHandle,
  type ServeMcpOptions,
  buildMcpTools,
  extractSyncArgs,
  mapOutcomeToMcp,
  serveMcp,
  serveMcpHttp,
} from "@dyffr/mcp";
import { readStdinLinesAdapter, writeStdoutFrameAdapter } from "./stdio.adapter.js";

const mcpErrorLine = (id: string | number | null, code: number, message: string): string =>
  canonicalizeJcs({ jsonrpc: "2.0", id, error: { code, message } });

async function handleMcpToolCall(
  app: TransportApp,
  options: ServeMcpOptions | undefined,
  params: JcsObject,
  reply: (resultJson: string) => string,
): Promise<string> {
  const name = typeof params["name"] === "string" ? params["name"] : "";
  const rawArgs: JsonObject = isJcsObject(params["arguments"]) ? params["arguments"] : {};
  const cmd = app.commands.find((c) => c.name === name);
  if (cmd === undefined) {
    return reply(
      canonicalizeJcs({
        isError: true,
        content: [{ type: "text", text: `unknown tool ${name}` }],
        _meta: { outcome: "ERROR", retryable: false },
      }),
    );
  }
  try {
    const { args, sync } = extractSyncArgs(rawArgs, app.capabilities, cmd.kind);
    const result = await app.invoke({
      command: name,
      args,
      sync,
      traceId: "",
      ...(options?.authHeader !== undefined ? { authHeader: options.authHeader } : {}),
      ...(options?.headers !== undefined ? { headers: options.headers } : {}),
    });
    const mapped = mapOutcomeToMcp(result);
    return reply(
      JSON.stringify({
        ...mapped,
        _meta: { outcome: result.outcome, retryable: result.error?.retryable ?? false, trace_id: result.error?.trace_id },
      }),
    );
  } catch (err) {
    return reply(
      canonicalizeJcs({
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        _meta: { outcome: "ERROR", retryable: false },
      }),
    );
  }
}

async function dispatchMcpMethod(
  app: TransportApp,
  options: ServeMcpOptions | undefined,
  method: string,
  params: JcsObject,
  id: string | number | null,
  reply: (resultJson: string) => string,
): Promise<string> {
  if (method === "initialize") {
    return reply(
      canonicalizeJcs({
        protocolVersion: typeof params["protocolVersion"] === "string" ? params["protocolVersion"] : "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: app.name, version: String(app.version) },
      }),
    );
  }
  if (method === "ping") return reply("{}");
  if (method === "tools/list") return reply(JSON.stringify({ tools: buildMcpTools(app) }));
  if (method === "tools/call") return handleMcpToolCall(app, options, params, reply);
  return mcpErrorLine(id, -32601, `method not found ${method}`);
}

async function handleMcpLine(app: TransportApp, options: ServeMcpOptions | undefined, line: string): Promise<string | null> {
  let raw: ReturnType<typeof parseJcs>;
  try {
    raw = parseJcs(line);
  } catch {
    return mcpErrorLine(null, -32700, "parse error");
  }
  if (!isJcsObject(raw) || typeof raw["method"] !== "string") return mcpErrorLine(null, -32600, "invalid request");
  const method = raw["method"];
  if (raw["id"] === undefined) return null;
  const id = typeof raw["id"] === "string" || typeof raw["id"] === "number" ? raw["id"] : null;
  const params: JcsObject = isJcsObject(raw["params"]) ? raw["params"] : {};
  const reply = (resultJson: string): string => `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${resultJson}}`;
  return dispatchMcpMethod(app, options, method, params, id, reply);
}

export async function serveMcpAdapter(app: TransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
  if (options?.transport === "http") return serveMcp(app, options);
  for await (const line of readStdinLinesAdapter()) {
    const out = await handleMcpLine(app, options, line);
    if (out !== null) writeStdoutFrameAdapter(out);
  }
  return undefined;
}

export function serveMcpHttpAdapter(app: TransportApp, options: McpHttpOptions): Promise<McpHttpServerHandle> {
  return serveMcpHttp(app, options);
}
