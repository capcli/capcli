import { type CapcliDomainError, DiagCode, FROZEN_LIMITS, createCapcliError } from "@capcli/protocol";

export interface RpcInvokeOptions {
  readonly timeoutMs?: number | undefined;
  readonly waitDeadline?: boolean | undefined;
}

export const resolveRpcTimeoutMs = (opts: RpcInvokeOptions | undefined): number => opts?.timeoutMs ?? FROZEN_LIMITS.RPC_TIMEOUT_MS;

/** Request never reached the daemon; safe to retry verbatim. */
export const upstreamRetryable = (message: string): CapcliDomainError =>
  createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: message, culprit: "engine", retryable: true });

/** Connection lost after the request was sent; outcome unknown. */
export const rpcAmbiguous = (endpoint: string, detail: string): CapcliDomainError =>
  createCapcliError({
    code: DiagCode.E_IO_AMBIGUOUS,
    remedy: `rpc connection to ${endpoint} ${detail} after request was sent; outcome unknown`,
    culprit: "engine",
  });
