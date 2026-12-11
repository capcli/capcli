import type { DyffrTransportApp } from "@dyffr/cli";
import { type McpHttpServerHandle, type ServeMcpOptions, serveMcp } from "@dyffr/mcp";

export async function runCapcliMcpServer(app: DyffrTransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
  return serveMcp(app, options);
}
