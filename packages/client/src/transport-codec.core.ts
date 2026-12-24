import {
  DiagCode,
  EXIT_CODES,
  type ExitCode,
  type JcsObject,
  type JcsValue,
  TRANSPORT_HEADERS,
  type TransportErrorPayload,
  type TransportInvocationResult,
  assertClosedKeys,
  buildWireEnvelopeCore,
  createCapcliError,
  decodeResultFrameCore,
  isArrayOf,
  isJcsObject,
  objectEntries,
  optNonNegNumField,
  optObjectValueCore,
  optStrField,
  stripUndefined,
} from "@capcli/protocol";
import {
  type FramePayload,
  OUTCOME_TO_EXIT_CODE,
  type TransportFrameKind,
  type TransportInvocationInput,
  type TransportOutcome,
} from "@dyffr/contracts";

const invalidRpcResponse = (detail: string): never => {
  throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: detail, culprit: "engine" });
};

const outcomeExitConsistent = (outcome: TransportOutcome, exitCode: ExitCode): boolean => {
  if (outcome === "OK") return exitCode === OUTCOME_TO_EXIT_CODE.OK;
  if (outcome === "CONFLICT") return exitCode === OUTCOME_TO_EXIT_CODE.CONFLICT;
  if (outcome === "GATE_TIMEOUT") return exitCode === OUTCOME_TO_EXIT_CODE.GATE_TIMEOUT;
  if (outcome === "AMBIGUOUS_COMMIT") return exitCode === OUTCOME_TO_EXIT_CODE.AMBIGUOUS_COMMIT;
  return exitCode !== OUTCOME_TO_EXIT_CODE.OK && exitCode !== OUTCOME_TO_EXIT_CODE.CONFLICT;
};

function isTransportOutcome(value: JcsValue | undefined): value is TransportOutcome {
  return typeof value === "string" && Object.hasOwn(OUTCOME_TO_EXIT_CODE, value);
}

function isExitCode(value: JcsValue | undefined): value is ExitCode {
  return (
    value === EXIT_CODES.OK ||
    value === EXIT_CODES.ERROR ||
    value === EXIT_CODES.CONFLICT ||
    value === EXIT_CODES.GATE_OR_LEAK ||
    value === EXIT_CODES.PARKED
  );
}

function isFrameKind(value: JcsValue | undefined): value is TransportFrameKind {
  return value === "plan" || value === "unchanged" || value === "delta" || value === "snapshot" || value === "ambiguous";
}

function assertTransportErrorShape(
  val: JcsObject,
): asserts val is JcsObject & { readonly code: string; readonly retryable: boolean; readonly trace_id: string; readonly hint: string } {
  assertClosedKeys(
    val,
    ["code", "retryable", "trace_id", "hint", "retry_after_ms", "expected", "actual", "op_id"],
    "transport error",
    invalidRpcResponse,
  );
  for (const key of ["code", "hint"]) {
    const field = val[key];
    if (typeof field !== "string" || field.length === 0) invalidRpcResponse(`error.${key} must be a non-empty string`);
  }
  if (val["retryable"] !== true && val["retryable"] !== false) invalidRpcResponse("error.retryable must be a boolean");
  if (typeof val["trace_id"] !== "string") invalidRpcResponse("error.trace_id must be a string");
  optNonNegNumField(val, "retry_after_ms", "error.retry_after_ms", invalidRpcResponse);
  for (const key of ["expected", "actual", "op_id"]) optStrField(val, key, `error.${key}`, invalidRpcResponse);
}

function toTransportError(raw: JcsValue | undefined): TransportErrorPayload | undefined {
  const val = optObjectValueCore(raw, "error", invalidRpcResponse);
  if (val === undefined) return undefined;
  assertTransportErrorShape(val);
  const retryAfterMs = val["retry_after_ms"];
  return {
    code: val["code"],
    retryable: val["retryable"],
    trace_id: val["trace_id"],
    hint: val["hint"],
    ...(typeof retryAfterMs === "number" ? { retry_after_ms: retryAfterMs } : {}),
    ...(typeof val["expected"] === "string" ? { expected: val["expected"] } : {}),
    ...(typeof val["actual"] === "string" ? { actual: val["actual"] } : {}),
    ...(typeof val["op_id"] === "string" ? { op_id: val["op_id"] } : {}),
  };
}

function toTransportFrame(raw: JcsValue | undefined): FramePayload | undefined {
  const frameRaw = optObjectValueCore(raw, "frame", invalidRpcResponse);
  if (frameRaw === undefined) return undefined;
  assertClosedKeys(frameRaw, ["kind", "token", "text", "json"], "transport frame", invalidRpcResponse);
  const kind = frameRaw["kind"];
  const token = frameRaw["token"];
  const text = frameRaw["text"];
  const json = frameRaw["json"];
  if (
    !isFrameKind(kind) ||
    !Object.hasOwn(frameRaw, "token") ||
    (token !== null && typeof token !== "string") ||
    typeof text !== "string" ||
    typeof json !== "string"
  ) {
    return invalidRpcResponse("corrupt RPC transport frame");
  }
  return { kind, token, text, json };
}

export function decodeTransportResult(raw: string): {
  readonly result: TransportInvocationResult<FramePayload>;
  readonly clientFiles: Readonly<Record<string, string>>;
} {
  const obj = decodeResultFrameCore(raw, {
    allowedKeys: ["outcome", "exitCode", "error", "frame", "renderEntities", "clientFiles"],
    label: "transport response",
    outcomeExitCodes: OUTCOME_TO_EXIT_CODE,
    fail: (detail) => invalidRpcResponse(`invalid RPC transport response: ${detail}`),
  });
  const outcome = obj["outcome"];
  const exitCode = obj["exitCode"];
  if (!isTransportOutcome(outcome)) return invalidRpcResponse("missing or unknown outcome");
  if (!isExitCode(exitCode) || !outcomeExitConsistent(outcome, exitCode))
    return invalidRpcResponse(`invalid RPC transport response: outcome ${outcome} inconsistent with exitCode ${String(exitCode)}`);
  const error = toTransportError(obj["error"]);
  const frame = toTransportFrame(obj["frame"]);
  if (outcome === "OK" && frame === undefined) return invalidRpcResponse("invalid RPC transport response: OK outcome carries no frame");
  const entitiesRaw = obj["renderEntities"];
  const clientFilesRaw = obj["clientFiles"];
  const clientFiles: Record<string, string> = {};
  if (clientFilesRaw !== undefined) {
    if (!isJcsObject(clientFilesRaw)) return invalidRpcResponse("corrupt RPC transport clientFiles");
    for (const [k, v] of objectEntries(clientFilesRaw)) {
      if (typeof v !== "string") return invalidRpcResponse(`corrupt clientFiles entry ${k}`);
      clientFiles[k] = v;
    }
  }
  return {
    result: {
      outcome,
      exitCode,
      error,
      renderEntities: isArrayOf(entitiesRaw) ? entitiesRaw.filter(isJcsObject) : undefined,
      frame,
    },
    clientFiles,
  };
}

export function buildWireTransportEnvelope(
  input: TransportInvocationInput,
  args: Record<string, JcsValue>,
  permitToken: string | undefined,
  sessionFromEnv: string | undefined,
  wireArchive: JcsObject,
): JcsObject {
  const headers: Record<string, string> = { ...input.headers };
  if (sessionFromEnv !== undefined && headers[TRANSPORT_HEADERS.SESSION] === undefined) {
    headers[TRANSPORT_HEADERS.SESSION] = sessionFromEnv;
  }
  const sync: Record<string, JcsValue> = stripUndefined({
    format: input.sync.format,
    fields: input.sync.fields !== undefined ? [...input.sync.fields] : undefined,
    since: input.sync.since,
    have: input.sync.have,
    repair: input.sync.repair,
    budget: input.sync.budget,
    after: input.sync.after,
    ifState: input.sync.ifState,
  });
  return buildWireEnvelopeCore("transport", wireArchive, {
    command: input.command,
    args,
    headers,
    sync,
    traceId: input.traceId,
    authHeader: input.authHeader ?? permitToken ?? null,
  });
}
