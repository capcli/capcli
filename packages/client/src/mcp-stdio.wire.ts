import { readStdinLines } from "@capcli/runtime";
import { handleMcpLine } from "./mcp-jsonrpc.wire.js";
import type { ServeMcpOptions } from "./mcp.types.js";
import { writePrimaryFrame } from "./stdio.wire.js";
import type { TransportApp } from "./transport.types.js";

/** Stdio MCP only; HTTP routing lives in `main-shell.wire.ts`. */
export async function serveMcpStdio(app: TransportApp, options?: ServeMcpOptions): Promise<void> {
  for await (const line of readStdinLines()) {
    const out = await handleMcpLine(app, options, line);
    if (out !== null) writePrimaryFrame(out);
  }
}
