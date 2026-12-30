import { DiagCode, FROZEN_LIMITS, createCapcliError, extractErrCode, txnTimeoutError } from "@capcli/protocol";

export interface RpcInvokeOptions {
  readonly timeoutMs?: number | undefined;
  readonly waitDeadline?: boolean | undefined;
}

export const resolveRpcTimeoutMs = (opts: RpcInvokeOptions | undefined): number => opts?.timeoutMs ?? FROZEN_LIMITS.RPC_TIMEOUT_MS;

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

const isWaitDeadline = (opts: RpcInvokeOptions | undefined, error: Error): boolean =>
  opts?.waitDeadline === true && (error.name === "TimeoutError" || error.name === "AbortError");

function classifyTransportError(endpoint: string, error: Error): Error {
  const code = extractErrCode(error) ?? extractErrCode(error.cause);
  if (code !== undefined && CONNECT_CODES.includes(code))
    return createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `rpc endpoint ${endpoint} unreachable; request not sent; safe to retry`,
      culprit: "engine",
      retryable: true,
    });
  const detail = `${error.message} ${error.cause instanceof Error ? error.cause.message : ""}`;
  if (isTlsTransportError(code, detail))
    return createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `rpc TLS to ${endpoint} failed; request not sent; for a self-signed daemon certificate set CAPCLI_RPC_CA to the CA PEM file (CAPCLI_RPC_CERT/CAPCLI_RPC_KEY for mTLS client identity): ${detail.trim()}`,
      culprit: "engine",
      retryable: false,
    });
  return createCapcliError({
    code: DiagCode.E_IO_AMBIGUOUS,
    remedy: `rpc connection to ${endpoint} lost after request was sent; outcome unknown: ${error.message}`,
    culprit: "engine",
  });
}

export function mapRpcHttpError(endpoint: string, err: unknown, opts: RpcInvokeOptions | undefined, timeoutMs: number): Error {
  if (err instanceof Error && err.name === "CapcliDomainError") return err;
  const operator = operatorPhaseOf(err);
  if (operator?.phase === "body")
    return createCapcliError({
      code: DiagCode.E_IO_AMBIGUOUS,
      remedy: `rpc connection to ${endpoint} lost while reading response; outcome unknown`,
      culprit: "engine",
    });
  const error = operator?.cause ?? (err instanceof Error ? err : new Error("unknown rpc transport error"));
  if (isWaitDeadline(opts, error))
    return txnTimeoutError(`emit --wait exceeded client deadline ${timeoutMs}ms; signal may still settle; inspect corr before retry`);
  return classifyTransportError(endpoint, error);
}
