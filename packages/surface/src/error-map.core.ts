import {
  CapcliDomainError,
  type DiagnosticCode,
  EXIT_CODES,
  type ExitCode,
  type JcsObject,
  type JcsValue,
  getDiagnosticExitCode,
} from "@capcli/protocol";
import type { DyffrErrorDetails, FramePayload, TransportErrorPayload, TransportInvocationResult } from "@dyffr/contracts";
import type { CaughtFailure, VerbResult } from "./surface.types";

const VIEWSIG_DIAG_MAP: Readonly<Record<string, DiagnosticCode>> = {
  CAS_CONFLICT: "E_STALE_FENCE",
  HIDDEN_TARGET: "E_HIDDEN_TARGET",
  FIELD_MASKED: "E_FIELD_MASKED",
  SCOPE_MISMATCH: "E_SCOPE_DENIED",
};

export const mapViewSigCodeCore = (code: string): DiagnosticCode => VIEWSIG_DIAG_MAP[code] ?? "E_CONTRACT_VIOLATION";

const RETRYABLE_DIAGNOSTICS: readonly DiagnosticCode[] = ["E_STALE_FENCE", "E_CAS_DRIFT", "E_IO_RATE_LIMIT", "E_TXN_TIMEOUT"];

export function classifyErrorInstanceCore(
  err: Error | null,
  fallbackMessage: string,
  isViewSig: boolean,
  dyffrError?: { readonly code: string; readonly retryable: boolean; readonly details: DyffrErrorDetails },
): CaughtFailure {
  if (err instanceof CapcliDomainError) return { kind: "capcli", diagnostic: err.diagnostic, exitCode: err.exitCode };
  if (dyffrError !== undefined) {
    const mappedCode = isViewSig ? mapViewSigCodeCore(dyffrError.code) : null;
    return {
      kind: "dyffr",
      mappedCode,
      code: mappedCode ?? dyffrError.code,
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

export function buildDivergenceConflictCore(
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
  [EXIT_CODES.GATE_OR_LEAK]: (c) => (c === "E_WORKER_TIMEOUT" ? "GATE_TIMEOUT" : "ERROR"),
  [EXIT_CODES.PARKED]: (c) => (c === "E_IO_AMBIGUOUS" ? "AMBIGUOUS_COMMIT" : "ERROR"),
};

type DyffrFailure = Extract<CaughtFailure, { readonly kind: "dyffr" }>;
type CapcliFailure = Extract<CaughtFailure, { readonly kind: "capcli" }>;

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
  const error = buildErr("E_IO_UPSTREAM", message, traceId, false);
  return {
    outcome: "ERROR",
    exitCode: EXIT_CODES.ERROR,
    error,
    frame: failFrame(formatErrLine("E_IO_UPSTREAM", message), error),
  };
}

function mapCapcliFailure(failure: CapcliFailure, traceId: string): TransportInvocationResult {
  const nextCmd = failure.diagnostic.next_command;
  const isInspectNext = nextCmd !== undefined && (nextCmd.startsWith("capcli inspect ") || nextCmd.startsWith("inspect "));
  const hint = isInspectNext ? `${nextCmd} for full trace` : failure.diagnostic.remedy;
  const details: DyffrErrorDetails = {
    ...(failure.diagnostic.ceiling !== undefined ? { expected: String(failure.diagnostic.ceiling) } : {}),
    ...(failure.diagnostic.measured !== undefined ? { actual: String(failure.diagnostic.measured) } : {}),
    ...(failure.diagnostic.op_id !== undefined ? { opId: failure.diagnostic.op_id } : {}),
  };
  const err = buildErr(failure.diagnostic.code, hint, traceId, RETRYABLE_DIAGNOSTICS.includes(failure.diagnostic.code), details);
  const frame = failFrame(
    formatErrLine(failure.diagnostic.code, failure.diagnostic.remedy, failure.diagnostic.span, failure.diagnostic.next_command),
    err,
  );
  const outcome = EXIT_OUTCOME_MAP[failure.exitCode]?.(failure.diagnostic.code) ?? "ERROR";
  return { outcome, exitCode: failure.exitCode, error: err, frame };
}

export function mapTransportFailureCore(failure: CaughtFailure, traceId: string): TransportInvocationResult {
  if (failure.kind === "dyffr") return mapDyffrFailure(failure, traceId);
  if (failure.kind === "other") return mapOtherFailure(failure.message, traceId);
  return mapCapcliFailure(failure, traceId);
}

export function buildTransportOkResultCore(result: VerbResult, renderedText: string): TransportInvocationResult {
  const frame: FramePayload =
    result.syncFrame !== undefined
      ? result.syncFrame
      : { kind: "snapshot", token: null, text: renderedText, json: JSON.stringify(result.data) };
  return {
    outcome: "OK",
    exitCode: EXIT_CODES.OK,
    frame,
    renderEntities: result.entities,
  };
}

export function toRpcErrorLine(result: TransportInvocationResult): JcsObject {
  const out: Record<string, JcsValue> = { outcome: result.outcome, exitCode: result.exitCode };
  if (result.error !== undefined) {
    const errOut: Record<string, JcsValue> = {};
    for (const [k, v] of Object.entries(result.error)) {
      if (v !== undefined) errOut[k] = v;
    }
    out["error"] = errOut;
  }
  return out;
}
