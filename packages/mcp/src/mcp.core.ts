import { UnimplementedError } from "@capcli/protocol";
import type { DyffrTransportApp } from "@dyffr/cli";
import type { McpHttpServerHandle, ServeMcpOptions } from "./mcp.types";

export function serveMcpCore(_app: DyffrTransportApp, _options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
  throw new UnimplementedError("dyffrMcp.serveMcp");
}
