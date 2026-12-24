import type { ClientFrameResult } from "./presentation.types.js";
import {
  DiagCode,
  type DiagnosticCode,
  EXIT_CODES,
  type JcsObject,
  type JcsValue,
  getDiagnosticExitCode,
  objectEntries,
} from "@capcli/protocol";
import type { VerbResult } from "@capcli/protocol";
import type { DyffrErrorDetails, FramePayload, TransportErrorPayload, TransportInvocationResult } from "@dyffr/contracts";
import { type ClientCaughtFailure, EXIT_OUTCOME_MAP, RETRYABLE_DIAGNOSTICS } from "./error-classify.core.js";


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

type DyffrFailure = Extract<ClientCaughtFailure, { readonly kind: "dyffr" }>;
type CapcliFailure = Extract<ClientCaughtFailure, { readonly kind: "capcli" }>;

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

export function mapTransportFailure(failure: ClientCaughtFailure, traceId: string): TransportInvocationResult {
  if (failure.kind === "dyffr") return mapDyffrFailure(failure, traceId);
  if (failure.kind === "other") return mapOtherFailure(failure.message, traceId);
  return mapCapcliFailure(failure, traceId);
}

export function buildTransportOkResult(result: ClientFrameResult, renderedText: string, traceId?: string): TransportInvocationResult {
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
