import { type CapcliDomainError, DiagCode, FROZEN_LIMITS, createCapcliError, extractErrCode } from "@capcli/protocol";

export interface RpcInvokeOptions {
  readonly timeoutMs?: number | undefined;
  readonly waitDeadline?: boolean | undefined;
}

export const resolveRpcTimeoutMs = (opts: RpcInvokeOptions | undefined): number => opts?.timeoutMs ?? FROZEN_LIMITS.RPC_TIMEOUT_MS;

export const upstreamRetryable = (message: string): CapcliDomainError =>
  createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: message, culprit: "engine", retryable: true });

export const rpcAmbiguous = (endpoint: string, detail: string): CapcliDomainError =>
  createCapcliError({
    code: DiagCode.E_IO_AMBIGUOUS,
    remedy: `rpc connection to ${endpoint} ${detail}`,
    culprit: "engine",
  });

const CONNECT_CODES: readonly string[] = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"];

const isTlsTransportError = (code: string | undefined, detail: string): boolean =>
  /cert|tls|ssl|self.signed|unable to verify|handshake/i.test(detail) || (code !== undefined && /CERT|TLS|SSL/.test(code));

interface OperatorPhaseShape {
  readonly phase: "request" | "body";
  readonly cause: Error;
}

const operatorPhaseOf = (err: unknown): OperatorPhaseShape | undefined => {
  if (!(err instanceof Error) || !("phase" in err) || !("cause" in err)) return undefined;
  const phase: unknown = err.phase;
  const cause: unknown = err.cause;
  if ((phase !== "request" && phase !== "body") || !(cause instanceof Error)) return undefined;
  return { phase, cause };
};

export const waitDeadlineExceeded = (timeoutMs: number): CapcliDomainError =>
  createCapcliError({
    code: DiagCode.E_TXN_TIMEOUT,
    remedy: `emit --wait exceeded client deadline ${timeoutMs}ms; signal may still settle; inspect corr before retry`,
    culprit: "engine",
    retryable: true,
  });

const isWaitDeadline = (opts: RpcInvokeOptions | undefined, error: Error): boolean =>
  opts?.waitDeadline === true && (error.name === "TimeoutError" || error.name === "AbortError");

const tlsTransportError = (endpoint: string, detail: string): CapcliDomainError =>
  createCapcliError({
    code: DiagCode.E_IO_UPSTREAM,
    remedy: `rpc TLS to ${endpoint} failed; request not sent; for a self-signed daemon certificate set CAPCLI_RPC_CA to the CA PEM file (CAPCLI_RPC_CERT/CAPCLI_RPC_KEY for mTLS client identity): ${detail.trim()}`,
    culprit: "engine",
    retryable: false,
  });

function classifyTransportError(endpoint: string, error: Error): Error {
  const code = extractErrCode(error) ?? extractErrCode(error.cause);
  if (code !== undefined && CONNECT_CODES.includes(code))
    return upstreamRetryable(`rpc endpoint ${endpoint} unreachable; request not sent; safe to retry`);
  const detail = `${error.message} ${error.cause instanceof Error ? error.cause.message : ""}`;
  if (isTlsTransportError(code, detail)) return tlsTransportError(endpoint, detail);
  return rpcAmbiguous(endpoint, `lost after request was sent; outcome unknown: ${error.message}`);
}

export function mapRpcHttpError(endpoint: string, err: unknown, opts: RpcInvokeOptions | undefined, timeoutMs: number): Error {
  if (err instanceof Error && err.name === "CapcliDomainError") return err;
  const operator = operatorPhaseOf(err);
  if (operator?.phase === "body") return rpcAmbiguous(endpoint, "lost while reading response; outcome unknown");
  const error = operator?.cause ?? (err instanceof Error ? err : new Error("unknown rpc transport error"));
  if (isWaitDeadline(opts, error)) return waitDeadlineExceeded(timeoutMs);
  return classifyTransportError(endpoint, error);
}
