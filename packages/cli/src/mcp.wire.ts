import { type McpHttpServerHandle, type ServeMcpOptions, serveMcp } from "@dyffr/mcp";
import { assertMcpTransportReadyCore } from "./envelope.core";
import { formatCliFooterCore } from "./format.core";
import type { DyffrTransportApp } from "./surface.types";

export async function runCapcliMcpServer(app: DyffrTransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
  assertMcpTransportReadyCore(app.name, options?.transport ?? "stdio");
  const banner = formatCliFooterCore(0, "capcli mcp", (text) => text.length);
  console.error(banner);
  return serveMcp(app, options);
}
