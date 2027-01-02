import type { VerbResult } from "./cli.types.js";
import { type DecodeOpts, decodeStruct, optField } from "./decode.core.js";
import { CapcliDomainError, DIAGNOSTIC_CODES, DIAGNOSTIC_META, DiagCode, EXIT_CODES, createCapcliError } from "./diagnostics.core.js";
import type { WaitOutcome } from "./system.types.js";
import type { CaughtFailure, Diagnostic, DiagnosticCode, ExitCode, RpcErrorPayload, SnapshotFrame, SyncFrameShape } from "./wire.types.js";
import type { TransportInvocationResult, TransportOutcome } from "./wire.types.js";

export const getDiagnosticExitCode = (code: DiagnosticCode): ExitCode => DIAGNOSTIC_META[code].exit_code;

export const findDiagnosticCode = (raw: string): DiagnosticCode | undefined => DIAGNOSTIC_CODES.find((code) => code === raw);

export const isDiagnosticCode = (raw: string): raw is DiagnosticCode => DIAGNOSTIC_CODES.some((code) => code === raw);

const RETRYABLE_DIAGNOSTICS: readonly DiagnosticCode[] = [
  DiagCode.E_STALE_FENCE,
  DiagCode.E_CAS_DRIFT,
  DiagCode.E_IO_RATE_LIMIT,
  DiagCode.E_TXN_TIMEOUT,
];

const EXIT_OUTCOME_MAP: Readonly<Record<ExitCode, (code: DiagnosticCode) => TransportOutcome>> = {
  [EXIT_CODES.OK]: () => "OK",
  [EXIT_CODES.ERROR]: () => "ERROR",
  [EXIT_CODES.CONFLICT]: () => "CONFLICT",
  [EXIT_CODES.GATE_OR_LEAK]: (c) => (c === DiagCode.E_WORKER_TIMEOUT ? "GATE_TIMEOUT" : "ERROR"),
  [EXIT_CODES.PARKED]: (c) => (c === DiagCode.E_IO_AMBIGUOUS ? "AMBIGUOUS_COMMIT" : "ERROR"),
};

export function decodeRpcErrorPayload(raw: unknown, opts: DecodeOpts = {}): RpcErrorPayload {
  const payload = decodeStruct(
    raw,
    {
      code: { kind: "string", non_empty: true },
      message: { kind: "string" },
      retryable: { kind: "boolean" },
      trace_id: { kind: "string", optional: true },
      retry_after_ms: { kind: "number", optional: true },
      expected: { kind: "string", optional: true },
      actual: { kind: "string", optional: true },
      op_id: { kind: "string", optional: true },
    },
    { label: "rpc error", code: DiagCode.E_IO_UPSTREAM, culprit: "engine", ...opts },
  );
  if (payload.retry_after_ms !== undefined && payload.retry_after_ms < 0)
    throw createCapcliError({
      code: opts.code ?? DiagCode.E_IO_UPSTREAM,
      remedy: "rpc error retry_after_ms must be non-negative",
      culprit: opts.culprit ?? "engine",
    });
  return payload;
}

export function errorOfRpcPayload(raw: unknown): CapcliDomainError {
  const payload = decodeRpcErrorPayload(raw);
  const code = findDiagnosticCode(payload.code);
  return createCapcliError({
    code: code ?? DiagCode.E_IO_UPSTREAM,
    remedy: code === undefined ? `rpc error code ${payload.code} is not a diagnostic code` : payload.message,
    culprit: "engine",
    retryable: payload.retryable,
    ...(payload.trace_id !== undefined ? { trace_id: payload.trace_id } : {}),
    ...(payload.retry_after_ms !== undefined ? { retry_after_ms: payload.retry_after_ms } : {}),
    ...optField("expected", payload.expected),
    ...optField("actual", payload.actual),
    ...(payload.op_id !== undefined ? { op_id: payload.op_id } : {}),
  });
}

export interface ToErrorPayloadOpts extends Pick<RpcErrorPayload, "trace_id" | "retry_after_ms" | "expected" | "actual" | "op_id"> {
  readonly retryable?: boolean | undefined;
  readonly message?: string | undefined;
}

export function toErrorPayload(err: unknown, opts: ToErrorPayloadOpts = {}): RpcErrorPayload {
  if (!(err instanceof CapcliDomainError))
    return {
      code: DiagCode.E_IO_UPSTREAM,
      message: opts.message ?? (err instanceof Error ? err.message : String(err)),
      retryable: opts.retryable ?? false,
      ...optField("trace_id", opts.trace_id),
      ...optField("retry_after_ms", opts.retry_after_ms),
      ...optField("expected", opts.expected),
      ...optField("actual", opts.actual),
      ...optField("op_id", opts.op_id),
    };
  const diagnostic = err.diagnostic;
  return {
    code: diagnostic.code,
    message: opts.message ?? diagnostic.remedy,
    retryable: opts.retryable ?? diagnostic.retryable ?? RETRYABLE_DIAGNOSTICS.includes(diagnostic.code),
    ...optField("trace_id", diagnostic.trace_id ?? opts.trace_id),
    ...optField("retry_after_ms", opts.retry_after_ms ?? diagnostic.retry_after_ms),
    ...optField("expected", opts.expected ?? diagnostic.expected),
    ...optField("actual", opts.actual ?? diagnostic.actual),
    ...optField("op_id", opts.op_id ?? diagnostic.op_id),
  };
}

export function classifyErrorInstance(err: Error | null, fallbackMessage: string): CaughtFailure {
  if (err instanceof CapcliDomainError) return { kind: "capcli", diagnostic: err.diagnostic, exit_code: err.exit_code };
  return { kind: "other", message: fallbackMessage };
}

const buildErr = (
  code: DiagnosticCode,
  message: string,
  trace_id: string,
  retryable: boolean,
  details?: Pick<RpcErrorPayload, "retry_after_ms" | "expected" | "actual" | "op_id">,
): RpcErrorPayload => ({
  code,
  message,
  retryable,
  trace_id: trace_id,
  ...optField("retry_after_ms", details?.retry_after_ms),
  ...optField("expected", details?.expected),
  ...optField("actual", details?.actual),
  ...optField("op_id", details?.op_id),
});

export const formatErrLineCore = (
  code: string,
  remedy: string,
  span?: { readonly file: string; readonly line: number; readonly col: number },
  next_command?: string,
): string => {
  const path = span !== undefined ? ` path="${span.file}:${span.line}:${span.col}"` : "";
  const fullRemedy = next_command !== undefined && next_command.length > 0 ? `${remedy} (${next_command})` : remedy;
  return `! err=${code}${path} remedy=${JSON.stringify(fullRemedy)}`;
};

const failFrame = (text: string, err: RpcErrorPayload): SnapshotFrame => ({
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
  trace_id: string,
): TransportInvocationResult<SnapshotFrame> {
  const remedy = nextToken !== null ? `${message}; retry with --if-state ${nextToken}` : message;
  const error = buildErr(code, remedy, trace_id, RETRYABLE_DIAGNOSTICS.includes(code));
  const errLine = formatErrLineCore(code, remedy);
  const text = divergenceText.length > 0 ? `${divergenceText}\n${errLine}` : errLine;
  return { outcome: "CONFLICT", exit_code: EXIT_CODES.CONFLICT, error, frame: failFrame(text, error) };
}

function mapOtherFailure(message: string, trace_id: string): TransportInvocationResult<SnapshotFrame> {
  const error = buildErr(DiagCode.E_IO_UPSTREAM, message, trace_id, false);
  return {
    outcome: "ERROR",
    exit_code: EXIT_CODES.ERROR,
    error,
    frame: failFrame(formatErrLineCore(DiagCode.E_IO_UPSTREAM, message), error),
  };
}

const detailValue = (diagnostic: Diagnostic, key: "expected" | "actual", numericKey: "ceiling" | "measured"): string | undefined => {
  const text = diagnostic[key];
  if (text !== undefined) return text;
  const numeric = diagnostic[numericKey];
  return numeric !== undefined ? String(numeric) : undefined;
};

const expectedDetail = (diagnostic: Diagnostic): Pick<RpcErrorPayload, "expected"> => {
  const value = detailValue(diagnostic, "expected", "ceiling");
  return value !== undefined ? { expected: value } : {};
};
const actualDetail = (diagnostic: Diagnostic): Pick<RpcErrorPayload, "actual"> => {
  const value = detailValue(diagnostic, "actual", "measured");
  return value !== undefined ? { actual: value } : {};
};

function mapCapcliFailure(
  failure: Extract<CaughtFailure, { readonly kind: "capcli" }>,
  trace_id: string,
): TransportInvocationResult<SnapshotFrame> {
  const next_command = failure.diagnostic.next_command;
  const isInspectNext = next_command !== undefined && (next_command.startsWith("capcli inspect ") || next_command.startsWith("inspect "));
  const hint = isInspectNext ? `${failure.diagnostic.remedy} (${next_command} for full trace)` : failure.diagnostic.remedy;
  const details: Pick<RpcErrorPayload, "retry_after_ms" | "expected" | "actual" | "op_id"> = {
    ...(failure.diagnostic.retry_after_ms !== undefined ? { retry_after_ms: failure.diagnostic.retry_after_ms } : {}),
    ...expectedDetail(failure.diagnostic),
    ...actualDetail(failure.diagnostic),
    ...(failure.diagnostic.op_id !== undefined ? { op_id: failure.diagnostic.op_id } : {}),
  };
  const err = buildErr(
    failure.diagnostic.code,
    hint,
    failure.diagnostic.trace_id ?? trace_id,
    failure.diagnostic.retryable ?? RETRYABLE_DIAGNOSTICS.includes(failure.diagnostic.code),
    details,
  );
  const frame = failFrame(
    formatErrLineCore(failure.diagnostic.code, failure.diagnostic.remedy, failure.diagnostic.span, failure.diagnostic.next_command),
    err,
  );
  const outcome = EXIT_OUTCOME_MAP[failure.exit_code]?.(failure.diagnostic.code) ?? "ERROR";
  return { outcome, exit_code: failure.exit_code, error: err, frame };
}

export function mapTransportFailure(failure: CaughtFailure, trace_id: string): TransportInvocationResult<SnapshotFrame> {
  if (failure.kind === "other") return mapOtherFailure(failure.message, trace_id);
  return mapCapcliFailure(failure, trace_id);
}

export function buildTransportOkResult<Frame extends SyncFrameShape = SyncFrameShape>(
  result: VerbResult<Frame>,
  renderedText: string,
  trace_id?: string,
): TransportInvocationResult<Frame | SnapshotFrame> {
  if (result.failure !== undefined) {
    const failure = result.failure;
    const error = buildErr(failure.code, failure.remedy, trace_id ?? "", failure.retryable ?? RETRYABLE_DIAGNOSTICS.includes(failure.code));
    const errLine = formatErrLineCore(failure.code, failure.remedy, undefined, failure.next_command);
    const text = renderedText.length > 0 ? `${renderedText}\n${errLine}` : errLine;
    return {
      outcome: EXIT_OUTCOME_MAP[failure.exit_code]?.(failure.code) ?? "ERROR",
      exit_code: failure.exit_code,
      error,
      frame: { kind: "snapshot", token: null, text, json: JSON.stringify({ ...result.data, ...error }) },
      render_entities: result.render_entities,
    };
  }
  const frame: Frame | SnapshotFrame =
    result.sync_frame !== undefined
      ? result.sync_frame
      : { kind: "snapshot", token: null, text: renderedText, json: JSON.stringify(result.data) };
  return {
    outcome: "OK",
    exit_code: EXIT_CODES.OK,
    frame,
    render_entities: result.render_entities,
  };
}

export interface WaitFailureProjection {
  readonly failure?: VerbResult["failure"];
  readonly error_code?: DiagnosticCode | undefined;
  readonly reason?: string | undefined;
}

function mapTerminalWaitFailure(outcome: WaitOutcome, signalId: string, corr_id: string): WaitFailureProjection {
  const first = outcome.failures[0];
  const failedSignalId = first?.signal_id ?? signalId;
  const code =
    first?.error_code !== undefined
      ? (findDiagnosticCode(first.error_code) ?? DiagCode.E_CONTRACT_VIOLATION)
      : DiagCode.E_CONTRACT_VIOLATION;
  const extra = outcome.failures.length > 1 ? `; ${outcome.failures.length} failed signals` : "";
  const remedy = `${first?.reason ?? `signal ${outcome.status} during emit --wait`} (signal ${failedSignalId})${extra}`;
  const next_command =
    outcome.status === "dead_lettered" ? `capcli emit --replay-dlq ${failedSignalId} --dry-run` : `capcli inspect ${corr_id}`;
  return {
    error_code: code,
    ...(first?.reason !== undefined ? { reason: first.reason } : {}),
    failure: { code, exit_code: getDiagnosticExitCode(code), remedy, next_command },
  };
}

export function mapWaitFailure(outcome: WaitOutcome, signalId: string, corr_id: string): WaitFailureProjection {
  if (outcome.status === "settled") return {};
  if (outcome.status === "dead_lettered" || outcome.status === "rejected") return mapTerminalWaitFailure(outcome, signalId, corr_id);
  const nextDeliver = outcome.next_deliver_at !== undefined ? `; next_deliver_at=${outcome.next_deliver_at}` : "";
  const reasonPart = outcome.reason !== undefined ? `; reason=${outcome.reason}` : "";
  const retryPart = outcome.retry_after_ms !== undefined ? `; retry_after_ms=${outcome.retry_after_ms}` : "";
  const leasePart = outcome.lease_expires_at !== undefined ? `; lease_expires_at=${outcome.lease_expires_at}` : "";
  const remedy = `emit --wait ${outcome.status}; signal ${signalId} not settled${reasonPart}${retryPart}${leasePart}${nextDeliver}; inspect corr before retry`;
  return {
    error_code: DiagCode.E_WAIT_PARKED,
    failure: {
      code: DiagCode.E_WAIT_PARKED,
      exit_code: EXIT_CODES.PARKED,
      remedy,
      next_command: `capcli inspect ${corr_id}`,
      retryable: false,
    },
  };
}
