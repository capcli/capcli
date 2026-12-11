import type { DyffrTransportApp } from "@dyffr/cli";
import { type McpHttpServerHandle, type ServeMcpOptions, serveMcp } from "@dyffr/mcp";
import { formatCliFooterCore } from "./format.core";

export async function runCapcliMcpServer(app: DyffrTransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
  const transport = options?.transport ?? "stdio";
  const banner = formatCliFooterCore(0, `capcli mcp (${transport})`, (text) => text.length);
  console.error(banner);
  return serveMcp(app, options);
}
