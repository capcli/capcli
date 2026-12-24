import type { ClientFrameResult } from "./presentation.types.js";
import {
  CapcliDomainError,
  DiagCode,
  type DiagnosticCode,
  EXIT_CODES,
  type ExitCode,
  type WaitOutcome,
  findDiagnosticCode,
  getDiagnosticExitCode,
  mapViewSigCode,
} from "@capcli/protocol";
import type { CaughtFailure, VerbResult } from "@capcli/protocol";
import type { DyffrErrorDetails, FramePayload, TransportInvocationResult } from "@dyffr/contracts";

export type ClientCaughtFailure = CaughtFailure<DyffrErrorDetails>;

const DYFFR_DIAG_MAP: Readonly<Record<string, DiagnosticCode>> = {
  INVALID_FLAG: DiagCode.E_CONTRACT_VIOLATION,
  UNKNOWN_FLAG: DiagCode.E_CONTRACT_VIOLATION,
  UNKNOWN_COMMAND: DiagCode.E_CONTRACT_VIOLATION,
  CAPABILITY_DISABLED: DiagCode.E_CONTRACT_VIOLATION,
  IO_ERROR: DiagCode.E_IO_UPSTREAM,
};

export const RETRYABLE_DIAGNOSTICS: readonly DiagnosticCode[] = [
  DiagCode.E_STALE_FENCE,
  DiagCode.E_CAS_DRIFT,
  DiagCode.E_IO_RATE_LIMIT,
  DiagCode.E_TXN_TIMEOUT,
];

export function classifyErrorInstance(
  err: Error | null,
  fallbackMessage: string,
  isViewSig: boolean,
  dyffrError?: { readonly code: string; readonly retryable: boolean; readonly details: DyffrErrorDetails },
): ClientCaughtFailure {
  if (err instanceof CapcliDomainError) return { kind: "capcli", diagnostic: err.diagnostic, exitCode: err.exitCode };
  if (dyffrError !== undefined) {
    const mappedCode = isViewSig ? mapViewSigCode(dyffrError.code) : (DYFFR_DIAG_MAP[dyffrError.code] ?? null);
    return {
      kind: "dyffr",
      mappedCode,
      code: mappedCode ?? findDiagnosticCode(dyffrError.code) ?? DiagCode.E_CONTRACT_VIOLATION,
      retryable: dyffrError.retryable,
      message: fallbackMessage,
      details: dyffrError.details,
    };
  }
  return { kind: "other", message: fallbackMessage };
}

export const EXIT_OUTCOME_MAP: Readonly<Record<ExitCode, (code: DiagnosticCode) => TransportInvocationResult["outcome"]>> = {
  [EXIT_CODES.OK]: () => "OK",
  [EXIT_CODES.ERROR]: () => "ERROR",
  [EXIT_CODES.CONFLICT]: () => "CONFLICT",
  [EXIT_CODES.GATE_OR_LEAK]: (c) => (c === DiagCode.E_WORKER_TIMEOUT ? "GATE_TIMEOUT" : "ERROR"),
  [EXIT_CODES.PARKED]: (c) => (c === DiagCode.E_IO_AMBIGUOUS ? "AMBIGUOUS_COMMIT" : "ERROR"),
};

export interface WaitFailureProjection {
  readonly failure?: ClientFrameResult["failure"];
  readonly error_code?: string | undefined;
  readonly reason?: string | undefined;
}

function mapTerminalWaitFailure(outcome: WaitOutcome, signalId: string, corrId: string): WaitFailureProjection {
  const first = outcome.failures[0];
  const failedSignalId = first?.signal_id ?? signalId;
  const code =
    first?.error_code !== undefined
      ? (findDiagnosticCode(first.error_code) ?? DiagCode.E_CONTRACT_VIOLATION)
      : DiagCode.E_CONTRACT_VIOLATION;
  const extra = outcome.failures.length > 1 ? `; ${outcome.failures.length} failed signals` : "";
  const remedy = `${first?.reason ?? `signal ${outcome.status} during emit --wait`} (signal ${failedSignalId})${extra}`;
  const nextCommand =
    outcome.status === "dead_lettered" ? `capcli emit --replay-dlq ${failedSignalId} --dry-run` : `capcli inspect ${corrId}`;
  return {
    error_code: code,
    ...(first?.reason !== undefined ? { reason: first.reason } : {}),
    failure: { code, exitCode: getDiagnosticExitCode(code), remedy, nextCommand },
  };
}

export function mapWaitFailure(outcome: WaitOutcome, signalId: string, corrId: string): WaitFailureProjection {
  if (outcome.status === "settled") return {};
  if (outcome.status === "dead_lettered" || outcome.status === "rejected") return mapTerminalWaitFailure(outcome, signalId, corrId);
  const nextDeliver = outcome.next_deliver_at !== undefined ? `; next_deliver_at=${outcome.next_deliver_at}` : "";
  const reasonPart = outcome.reason !== undefined ? `; reason=${outcome.reason}` : "";
  const retryPart = outcome.retry_after_ms !== undefined ? `; retry_after_ms=${outcome.retry_after_ms}` : "";
  const leasePart = outcome.lease_expires_at !== undefined ? `; lease_expires_at=${outcome.lease_expires_at}` : "";
  const remedy = `emit --wait ${outcome.status}; signal ${signalId} not settled${reasonPart}${retryPart}${leasePart}${nextDeliver}; inspect corr before retry`;
  return {
    error_code: DiagCode.E_WAIT_PARKED,
    failure: {
      code: DiagCode.E_WAIT_PARKED,
      exitCode: EXIT_CODES.PARKED,
      remedy,
      nextCommand: `capcli inspect ${corrId}`,
      retryable: false,
    },
  };
}
