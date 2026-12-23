import { stripBearerPrefix } from "@capcli/protocol";
import type { TransportApp } from "@dyffr/contracts";
import { serveMcpHttpAdapter } from "./mcp-http.wire.js";
import { handleMcpLine } from "./mcp-jsonrpc.wire.js";
import type { McpHttpServerHandle, ServeMcpOptions } from "./mcp.types.js";
import { readStdinLines, writePrimaryFrame } from "./stdio.adapter.js";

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
    if (out !== null) writePrimaryFrame(out);
  }
  return undefined;
}
