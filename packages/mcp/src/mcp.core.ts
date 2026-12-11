import { type JcsObject, UnimplementedError } from "@capcli/protocol";
import type { DyffrInvocationResult } from "@dyffr/cli";
import type { McpCallToolResult, McpSyncArguments } from "./mcp.types";

export function parseMcpSyncArgsCore(_rawArgs: JcsObject): McpSyncArguments {
  throw new UnimplementedError("dyffrMcp.parseSyncArgs");
}

export function formatMcpToolResultCore(_result: DyffrInvocationResult): McpCallToolResult {
  throw new UnimplementedError("dyffrMcp.formatToolResult");
}
