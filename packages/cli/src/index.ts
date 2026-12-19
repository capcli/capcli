export { runCapcliMcpServer, runCliMain } from "./channel.wire";
export type { ExtractedShellArgs } from "./cli.types";
export { runInitVerb } from "./init.wire";
export { dispatchVerb, runUpCommand } from "./lifecycle.wire";
export { createRemoteTransportApp, invokeRpcControlVerb, resolveRpcEndpoint } from "./rpc-client.wire";
