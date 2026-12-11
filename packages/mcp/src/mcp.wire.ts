import type { DyffrTransportApp } from "@dyffr/cli";
import { serveMcpCore } from "./mcp.core";
import type { McpHttpServerHandle, ServeMcpOptions } from "./mcp.types";

export function serveMcp(app: DyffrTransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
  return serveMcpCore(app, options);
}
