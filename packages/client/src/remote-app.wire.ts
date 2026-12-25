import {
  FROZEN_LIMITS,
  TRANSPORT_CAPABILITIES,
  type TransportInvocationResult,
  buildTransportCommands,
  stripBearerPrefix,
} from "@capcli/protocol";
import { newTraceId } from "@capcli/runtime";
import { deliverBlobPutResult, deliverRemoteResult } from "./output-delivery.wire.js";
import { buildTransportRpcLine } from "./rpc-arg-resolve.wire.js";
import { handleRemoteBlobPut } from "./rpc-blob.wire.js";
import { invokeRpcControlVerb, invokeRpcSocket, uploadBlob } from "./rpc-client.wire.js";
import { READ_ONLY_COMMANDS, mapSurfaceFailure, reconcileTransportFailure, withClientCorrId } from "./rpc-corr.wire.js";
import { RPC_WAIT_TIMEOUT_MS } from "./rpc-socket-client.wire.js";
import type { TransportApp, TransportInvocationInput } from "./transport.types.js";
import { handleRemoteOkResult } from "./worktree-sync.wire.js";

/** Remote daemon as a client-canonical TransportApp over RPC. */
export function createRemoteTransportApp(endpoint: string, permitToken: string | undefined, workspaceDir: string): TransportApp {
  return {
    name: "capcli",
    version: FROZEN_LIMITS.PROTOCOL_VERSION,
    capabilities: TRANSPORT_CAPABILITIES,
    commands: buildTransportCommands(),
    invoke: async (rawInput: TransportInvocationInput): Promise<TransportInvocationResult> => {
      const input = withClientCorrId(rawInput);
      try {
        const reqToken = stripBearerPrefix(input.authHeader) ?? permitToken;
        if (input.command === "data" && input.args["sub"] === "blob-put" && typeof input.args["arg"] === "string") {
          const blob = await handleRemoteBlobPut(
            (scopeKey, bytes, mime) => uploadBlob(endpoint, reqToken, scopeKey, bytes, mime),
            workspaceDir,
            input,
            input.args["arg"],
          );
          return deliverBlobPutResult(input, blob, workspaceDir);
        }
        const line = await buildTransportRpcLine(endpoint, reqToken, workspaceDir, input);
        const waitDeadline = input.args["wait"] === true;
        const raw = await invokeRpcSocket(
          endpoint,
          line,
          waitDeadline ? { timeoutMs: RPC_WAIT_TIMEOUT_MS, waitDeadline: true } : undefined,
        );
        return await deliverRemoteResult(input, raw, workspaceDir, READ_ONLY_COMMANDS.includes(input.command), (res, clientFiles) =>
          handleRemoteOkResult({
            invokeControlVerb: invokeRpcControlVerb,
            endpoint,
            reqToken,
            workspaceDir,
            input,
            res,
            clientFiles,
          }),
        );
      } catch (error) {
        return mapSurfaceFailure(reconcileTransportFailure(error instanceof Error ? error : null, input), input.traceId || newTraceId());
      }
    },
  };
}
