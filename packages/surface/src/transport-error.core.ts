import {
  CapcliDomainError,
  type CaughtFailure,
  DiagCode,
  type DiagnosticCode,
  EXIT_CODES,
  type ExitCode,
  type JcsObject,
  type JcsValue,
  type VerbResult,
  type WaitOutcome,
  findDiagnosticCode,
  getDiagnosticExitCode,
  mapViewSigCode,
  objectEntries,
} from "@capcli/protocol";
import type { DyffrErrorDetails, FramePayload, TransportErrorPayload, TransportInvocationResult } from "@dyffr/contracts";

type SurfaceCaughtFailure = CaughtFailure<DyffrErrorDetails>;

const DYFFR_DIAG_MAP: Readonly<Record<string, DiagnosticCode>> = {
  INVALID_FLAG: DiagCode.E_CONTRACT_VIOLATION,
  UNKNOWN_FLAG: DiagCode.E_CONTRACT_VIOLATION,
  UNKNOWN_COMMAND: DiagCode.E_CONTRACT_VIOLATION,
  CAPABILITY_DISABLED: DiagCode.E_CONTRACT_VIOLATION,
  IO_ERROR: DiagCode.E_IO_UPSTREAM,
};

const RETRYABLE_DIAGNOSTICS: readonly DiagnosticCode[] = [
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
): SurfaceCaughtFailure {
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

const buildErr = (
  code: string,
  message: string,
  traceId: string,
  retryable: boolean,
  details?: DyffrErrorDetails,
): TransportErrorPayload => ({
  code,
  retryable,
  trace_id: traceId,
  hint: message,
  ...(details?.retryAfterMs !== undefined ? { retry_after_ms: details.retryAfterMs } : {}),
  ...(details?.expected !== undefined ? { expected: details.expected } : {}),
  ...(details?.actual !== undefined ? { actual: details.actual } : {}),
  ...(details?.opId !== undefined ? { op_id: details.opId } : {}),
});

const formatErrLine = (
  code: string,
  remedy: string,
  span?: { readonly file: string; readonly line: number; readonly col: number },
  nextCmd?: string,
): string => {
  const path = span !== undefined ? ` path="${span.file}:${span.line}:${span.col}"` : "";
  const fullRemedy = nextCmd !== undefined && nextCmd.length > 0 ? `${remedy} (${nextCmd})` : remedy;
  return `! err=${code}${path} remedy=${JSON.stringify(fullRemedy)}`;
};

const failFrame = (
  text: string,
  err: TransportErrorPayload,
): { readonly kind: "snapshot"; readonly token: null; readonly text: string; readonly json: string } => ({
  kind: "snapshot",
  token: null,
  text,
  json: JSON.stringify(err),
});

export function buildDivergenceConflict(
  code: DiagnosticCode,
  message: string,
  divergenceText: string,
  nextToken: string | null,
  traceId: string,
): TransportInvocationResult {
  const remedy = nextToken !== null ? `${message}; retry with --if-state ${nextToken}` : message;
  const error = buildErr(code, remedy, traceId, RETRYABLE_DIAGNOSTICS.includes(code));
  const errLine = formatErrLine(code, remedy);
  const text = divergenceText.length > 0 ? `${divergenceText}\n${errLine}` : errLine;
  return { outcome: "CONFLICT", exitCode: EXIT_CODES.CONFLICT, error, frame: failFrame(text, error) };
}

const EXIT_OUTCOME_MAP: Readonly<Record<ExitCode, (code: DiagnosticCode) => TransportInvocationResult["outcome"]>> = {
  [EXIT_CODES.OK]: () => "OK",
  [EXIT_CODES.ERROR]: () => "ERROR",
  [EXIT_CODES.CONFLICT]: () => "CONFLICT",
  [EXIT_CODES.GATE_OR_LEAK]: (c) => (c === DiagCode.E_WORKER_TIMEOUT ? "GATE_TIMEOUT" : "ERROR"),
  [EXIT_CODES.PARKED]: (c) => (c === DiagCode.E_IO_AMBIGUOUS ? "AMBIGUOUS_COMMIT" : "ERROR"),
};

type DyffrFailure = Extract<SurfaceCaughtFailure, { readonly kind: "dyffr" }>;
type CapcliFailure = Extract<SurfaceCaughtFailure, { readonly kind: "capcli" }>;

function mapDyffrFailure(failure: DyffrFailure, traceId: string): TransportInvocationResult {
  const exitCode = failure.mappedCode !== null ? getDiagnosticExitCode(failure.mappedCode) : EXIT_CODES.ERROR;
  const hint = failure.details.hint ?? failure.message;
  const error = buildErr(failure.code, hint, traceId, failure.retryable, failure.details);
  return {
    outcome: exitCode === EXIT_CODES.CONFLICT ? "CONFLICT" : "ERROR",
    exitCode,
    error,
    frame: failFrame(formatErrLine(failure.code, hint), error),
  };
}

function mapOtherFailure(message: string, traceId: string): TransportInvocationResult {
  const error = buildErr(DiagCode.E_IO_UPSTREAM, message, traceId, false);
  return {
    outcome: "ERROR",
    exitCode: EXIT_CODES.ERROR,
    error,
    frame: failFrame(formatErrLine(DiagCode.E_IO_UPSTREAM, message), error),
  };
}

function mapCapcliFailure(failure: CapcliFailure, traceId: string): TransportInvocationResult {
  const nextCmd = failure.diagnostic.next_command;
  const isInspectNext = nextCmd !== undefined && (nextCmd.startsWith("capcli inspect ") || nextCmd.startsWith("inspect "));
  const hint = isInspectNext ? `${failure.diagnostic.remedy} (${nextCmd} for full trace)` : failure.diagnostic.remedy;
  const details: DyffrErrorDetails = {
    ...(failure.diagnostic.ceiling !== undefined ? { expected: String(failure.diagnostic.ceiling) } : {}),
    ...(failure.diagnostic.measured !== undefined ? { actual: String(failure.diagnostic.measured) } : {}),
    ...(failure.diagnostic.op_id !== undefined ? { opId: failure.diagnostic.op_id } : {}),
  };
  const err = buildErr(
    failure.diagnostic.code,
    hint,
    traceId,
    failure.diagnostic.retryable ?? RETRYABLE_DIAGNOSTICS.includes(failure.diagnostic.code),
    details,
  );
  const frame = failFrame(
    formatErrLine(failure.diagnostic.code, failure.diagnostic.remedy, failure.diagnostic.span, failure.diagnostic.next_command),
    err,
  );
  const outcome = EXIT_OUTCOME_MAP[failure.exitCode]?.(failure.diagnostic.code) ?? "ERROR";
  return { outcome, exitCode: failure.exitCode, error: err, frame };
}

export function mapTransportFailure(failure: SurfaceCaughtFailure, traceId: string): TransportInvocationResult {
  if (failure.kind === "dyffr") return mapDyffrFailure(failure, traceId);
  if (failure.kind === "other") return mapOtherFailure(failure.message, traceId);
  return mapCapcliFailure(failure, traceId);
}

export function buildTransportOkResult(result: VerbResult, renderedText: string, traceId?: string): TransportInvocationResult {
  if (result.failure !== undefined) {
    const failure = result.failure;
    const error = buildErr(failure.code, failure.remedy, traceId ?? "", failure.retryable ?? RETRYABLE_DIAGNOSTICS.includes(failure.code));
    const errLine = formatErrLine(failure.code, failure.remedy, undefined, failure.nextCommand);
    const text = renderedText.length > 0 ? `${renderedText}\n${errLine}` : errLine;
    return {
      outcome: EXIT_OUTCOME_MAP[failure.exitCode]?.(failure.code) ?? "ERROR",
      exitCode: failure.exitCode,
      error,
      frame: { kind: "snapshot", token: null, text, json: JSON.stringify({ ...result.data, ...error }) },
      renderEntities: result.entities,
    };
  }
  const frame: FramePayload =
    result.syncFrame !== undefined
      ? (result.syncFrame as FramePayload)
      : { kind: "snapshot", token: null, text: renderedText, json: JSON.stringify(result.data) };
  return {
    outcome: "OK",
    exitCode: EXIT_CODES.OK,
    frame,
    renderEntities: result.entities,
  };
}

interface WaitFailureProjection {
  readonly failure?: VerbResult["failure"];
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

export function toRpcErrorLine(result: TransportInvocationResult): JcsObject {
  const out: Record<string, JcsValue> = { outcome: result.outcome, exitCode: result.exitCode };
  if (result.error !== undefined) {
    const errOut: Record<string, JcsValue> = {};
    for (const [k, v] of objectEntries(result.error)) {
      if (v !== undefined) errOut[k] = v;
    }
    out["error"] = errOut;
  }
  return out;
}

export function encodeTransportResult(
  res: TransportInvocationResult,
  clientFiles?: Readonly<Record<string, string>> | undefined,
): JcsObject {
  const out: Record<string, JcsValue> = { outcome: res.outcome, exitCode: res.exitCode };
  if (res.error !== undefined) {
    const errOut: Record<string, JcsValue> = {};
    for (const [k, v] of objectEntries(res.error)) {
      if (v !== undefined) errOut[k] = v;
    }
    out["error"] = errOut;
  }
  if (res.renderEntities !== undefined) out["renderEntities"] = [...(res.renderEntities as readonly JcsObject[])];
  if (res.frame !== undefined) out["frame"] = { ...res.frame };
  if (clientFiles !== undefined) out["clientFiles"] = { ...clientFiles };
  return out;
}
