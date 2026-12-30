import {
  DiagCode,
  FROZEN_LIMITS,
  createCapcliError,
  decodeUtf8Lossy,
  ioAmbiguousError,
  socketEndpointPath,
  txnTimeoutError,
  utf8Bytes,
} from "@capcli/protocol";
import { UnixSocketRequestError, unixSocketRequest } from "@capcli/runtime";
import { type RpcInvokeOptions, resolveRpcTimeoutMs } from "./rpc-error.core.js";

export const RPC_WAIT_TIMEOUT_MS = 15_000;

export async function invokeRpcUnixSocket(endpoint: string, lineJson: string, opts?: RpcInvokeOptions): Promise<string> {
  const timeoutMs = resolveRpcTimeoutMs(opts);
  const socketPath = socketEndpointPath(endpoint) ?? endpoint;
  let raw: Uint8Array;
  try {
    raw = await unixSocketRequest(socketPath, utf8Bytes(`${lineJson}\n`), {
      framing: "line",
      timeoutMs,
      connectTimeoutMs: FROZEN_LIMITS.RPC_CONNECT_TIMEOUT_MS,
      maxBytes: FROZEN_LIMITS.MAX_RPC_BYTES,
    });
  } catch (err) {
    if (!(err instanceof UnixSocketRequestError)) throw err;
    const detail = err.cause.message;
    switch (err.phase) {
      case "connect_timeout":
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: `rpc endpoint ${endpoint} connect timed out after ${FROZEN_LIMITS.RPC_CONNECT_TIMEOUT_MS}ms; request not sent; safe to retry`,
          culprit: "engine",
          retryable: true,
        });
      case "timeout":
        if (!err.opened)
          throw createCapcliError({
            code: DiagCode.E_IO_UPSTREAM,
            remedy: `rpc endpoint ${endpoint} timed out before connect; request not sent; safe to retry`,
            culprit: "engine",
            retryable: true,
          });
        if (opts?.waitDeadline === true)
          throw txnTimeoutError(`emit --wait exceeded client deadline ${timeoutMs}ms; signal may still settle; inspect corr before retry`);
        throw createCapcliError({
          code: DiagCode.E_IO_AMBIGUOUS,
          remedy: `rpc connection to ${endpoint} timed out after request was sent; outcome unknown`,
          culprit: "engine",
        });
      case "connect_error":
        throw createCapcliError({
          code: DiagCode.E_IO_UPSTREAM,
          remedy: `rpc endpoint ${endpoint} unreachable; request not sent; safe to retry: ${detail}`,
          culprit: "engine",
          retryable: true,
        });
      case "write_error":
        throw createCapcliError({
          code: DiagCode.E_IO_AMBIGUOUS,
          remedy: `rpc connection to ${endpoint} failed during write: ${detail} after request was sent; outcome unknown`,
          culprit: "engine",
        });
      case "closed":
        throw ioAmbiguousError(`rpc connection to ${endpoint} closed with empty response after request was sent; outcome unknown`);
      case "overflow":
        throw createCapcliError({ code: DiagCode.E_EGRESS_OVERFLOW, remedy: "rpc response exceeds 16MB" });
      default:
        throw createCapcliError({
          code: DiagCode.E_IO_AMBIGUOUS,
          remedy: `rpc connection to ${endpoint} errored: ${detail} after request was sent; outcome unknown`,
          culprit: "engine",
        });
    }
  }
  const body = decodeUtf8Lossy(raw).trim();
  if (body.length === 0)
    throw ioAmbiguousError(`rpc connection to ${endpoint} closed with empty response after request was sent; outcome unknown`);
  return body;
}
