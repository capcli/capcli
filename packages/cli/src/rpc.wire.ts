import type { EngineStoreHandle } from "@capcli/engine";
import { type CliEnvelope, UnimplementedError } from "@capcli/protocol";
import type { RpcFrame, RpcServerHandle } from "./surface.types";

export function resolveRpcEndpoint(cliEnv?: string, envEndpoint?: string, rootEndpoint?: string): string {
  const fromEnv = cliEnv !== undefined ? process.env[cliEnv] : undefined;
  return envEndpoint ?? fromEnv ?? rootEndpoint ?? ".capcli/public/capcli.sock";
}

export function invokeRpcVerb(_endpoint: string, _frame: RpcFrame, _permitToken?: string): Promise<CliEnvelope> {
  return Promise.reject(new UnimplementedError("rpc.invoke"));
}

export function startDaemonRpcListener(_store: EngineStoreHandle, _socketPath: string, _httpsAddr?: string): Promise<RpcServerHandle> {
  return Promise.reject(new UnimplementedError("rpc.startListener"));
}
