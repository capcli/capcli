export { runCliMain } from "./channel.wire.js";
export type { ExtractedShellArgs } from "@capcli/client";
export { runInitVerb } from "./init.wire.js";
export { dispatchVerb, runUpCommand } from "./lifecycle.wire.js";
export { runCapcliMcpServer } from "./mcp-channel.wire.js";
export { createRemoteTransportApp, invokeRpcControlVerb } from "@capcli/client";
export { resolveRpcEndpoint } from "@capcli/client";
