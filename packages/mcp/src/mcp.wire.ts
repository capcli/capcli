import type { TransportApp } from "@dyffr/contracts";
import { serveMcpAdapter } from "./mcp.adapter";
import type { McpHttpServerHandle, ServeMcpOptions } from "./mcp.types";

export async function serveMcp(app: TransportApp, options?: ServeMcpOptions): Promise<McpHttpServerHandle> {
  return serveMcpAdapter(app, options);
}
