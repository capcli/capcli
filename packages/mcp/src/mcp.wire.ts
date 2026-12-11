import { UnimplementedError } from "@capcli/protocol";
import type { DyffrTransportApp } from "@dyffr/cli";
import { formatMcpToolResultCore, parseMcpSyncArgsCore } from "./mcp.core";
import type { McpHttpServerHandle, ServeMcpOptions } from "./mcp.types";

export function serveMcp(_app: DyffrTransportApp, _options?: ServeMcpOptions): Promise<McpHttpServerHandle | undefined> {
  parseMcpSyncArgsCore({});
  formatMcpToolResultCore({ exit: 0 });
  return Promise.reject(new UnimplementedError("dyffrMcp.serveMcp"));
}
