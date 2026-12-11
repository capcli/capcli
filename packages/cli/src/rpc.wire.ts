import type { EngineStoreHandle } from "@capcli/engine";
import type { CliEnvelope } from "@capcli/protocol";
import { buildRpcHandshakeCore, dispatchRpcClientCore, resolveRpcEndpointCore } from "./flags.core";
import type { RpcFrame, RpcServerHandle } from "./surface.types";

export function resolveRpcEndpoint(cliEnv?: string, envEndpoint?: string, rootEndpoint?: string): string {
  return resolveRpcEndpointCore(cliEnv, envEndpoint, rootEndpoint);
}

export async function invokeRpcVerb(endpoint: string, frame: RpcFrame, permitToken?: string): Promise<CliEnvelope> {
  return dispatchRpcClientCore(endpoint, frame, permitToken);
}

export async function startDaemonRpcListener(store: EngineStoreHandle, socketPath: string, httpsAddr?: string): Promise<RpcServerHandle> {
  return buildRpcHandshakeCore(store.dbPath, socketPath, httpsAddr);
}
