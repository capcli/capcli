import { UnimplementedError } from "@capcli/protocol";
import type { TransportApp } from "@dyffr/contracts";
import type { McpHttpServerHandle, ServeMcpOptions } from "./mcp.types";

export function serveMcpAdapter(_app: TransportApp, _options?: ServeMcpOptions): Promise<McpHttpServerHandle> {
  throw new UnimplementedError("mcp.serveMcp");
}
