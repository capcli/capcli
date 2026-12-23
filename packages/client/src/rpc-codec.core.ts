import {
  type JcsObject,
  type JcsValue,
  TRANSPORT_HEADERS,
  assertJcsObject,
  buildWireEnvelopeCore,
  decodeResultFrameCore,
  encodeResultFrameCore,
  fromEntries,
  isArrayOf,
  isJcsObject,
  objectEntries,
  objectValues,
  optNonNegNumField,
  optObjectValue,
  optStrField,
  parseJcs,
  reqBoolField,
  reqStrField,
  stripUndefined,
} from "@capcli/protocol";
import {
  type ExitCode,
  OUTCOME_TO_EXIT_CODE,
  type FramePayload,
  type TransportErrorPayload,
  type TransportFrameKind,
  type TransportInvocationInput,
  type TransportInvocationResult,
  type TransportOutcome,
} from "@dyffr/contracts";

const invalidRpcResponse = (detail: string): Error => {
  throw new Error(detail);
};

function isTransportOutcome(value: JcsValue | undefined): value is TransportOutcome {
  return typeof value === "string" && Object.hasOwn(OUTCOME_TO_EXIT_CODE, value);
}

function isFrameKind(value: JcsValue | undefined): value is TransportFrameKind {
  return value === "plan" || value === "unchanged" || value === "delta" || value === "snapshot" || value === "ambiguous";
}

function assertTransportErrorShape(val: JcsObject): asserts val is JcsObject & { readonly code: string; readonly retryable: boolean; readonly trace_id: string; readonly hint: string } {
  for (const key of ["code", "hint"]) {
    if (typeof val[key] !== "string" || (val[key] as string).length === 0) invalidRpcResponse(`error.${key} must be a non-empty string`);
  }
  if (val["retryable"] !== true && val["retryable"] !== false) invalidRpcResponse("error.retryable must be a boolean");
  if (typeof val["trace_id"] !== "string") invalidRpcResponse("error.trace_id must be a string");
  optNonNegNumField(val, "retry_after_ms", "error.retry_after_ms", invalidRpcResponse);
  for (const key of ["expected", "actual", "op_id"]) optStrField(val, key, `error.${key}`, invalidRpcResponse);
}

function toTransportError(raw: JcsValue | undefined): TransportErrorPayload | undefined {
  const val = optObjectValue(raw, "error", invalidRpcResponse);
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
  const frameRaw = optObjectValue(raw, "frame", invalidRpcResponse);
  if (frameRaw === undefined) return undefined;
  if (
    !isFrameKind(frameRaw["kind"]) ||
    !Object.hasOwn(frameRaw, "token") ||
    (frameRaw["token"] !== null && typeof frameRaw["token"] !== "string") ||
    typeof frameRaw["text"] !== "string" ||
    typeof frameRaw["json"] !== "string"
  ) {
    invalidRpcResponse("corrupt RPC transport frame");
  }
  return { kind: frameRaw["kind"], token: frameRaw["token"], text: frameRaw["text"], json: frameRaw["json"] } as FramePayload;
}

export function decodeTransportResult(raw: string): {
  readonly result: TransportInvocationResult;
  readonly clientFiles: Readonly<Record<string, string>>;
} {
  const obj = decodeResultFrameCore(raw, {
    allowedKeys: ["outcome", "exitCode", "error", "frame", "renderEntities", "clientFiles"],
    label: "transport response",
    outcomeExitCodes: OUTCOME_TO_EXIT_CODE,
    fail: (detail) => {
      throw new Error(detail);
    },
  }) as JcsObject & { readonly outcome: TransportOutcome; readonly exitCode: ExitCode };
  if (!isTransportOutcome(obj["outcome"])) invalidRpcResponse("missing or unknown outcome");
  const error = toTransportError(obj["error"]);
  const frame = toTransportFrame(obj["frame"]);
  if (obj["outcome"] === "OK" && frame === undefined) invalidRpcResponse("OK outcome carries no frame");
  const entitiesRaw = obj["renderEntities"];
  const clientFilesRaw = obj["clientFiles"];
  const clientFiles: Record<string, string> = {};
  if (clientFilesRaw !== undefined) {
    if (!isJcsObject(clientFilesRaw)) invalidRpcResponse("corrupt RPC transport clientFiles");
    for (const [k, v] of objectEntries(clientFilesRaw)) {
      if (typeof v !== "string") invalidRpcResponse(`corrupt clientFiles entry ${k}`);
      clientFiles[k] = v;
    }
  }
  return {
    result: {
      outcome: obj["outcome"],
      exitCode: obj["exitCode"],
      error,
      renderEntities: isArrayOf(entitiesRaw) ? (entitiesRaw as readonly JcsObject[]) : undefined,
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
  const headers: Record<string, JcsValue> = { ...input.headers };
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
  return buildWireEnvelopeCore(
    "transport",
    wireArchive,
    {
      command: input.command,
      args,
      headers,
      sync,
      traceId: input.traceId,
      authHeader: input.authHeader ?? permitToken ?? null,
    },
  );
}

export function encodeTransportResult(res: TransportInvocationResult, clientFiles?: Readonly<Record<string, string>>): JcsObject {
  const error = res.error !== undefined ? assertStrictError(res.error) : undefined;
  return encodeResultFrameCore({
    outcome: res.outcome,
    exitCode: res.exitCode,
    ...(error !== undefined ? { error } : {}),
    ...(res.renderEntities !== undefined ? { renderEntities: [...res.renderEntities] } : {}),
    ...(res.frame !== undefined ? { frame: { ...res.frame } } : {}),
    ...(clientFiles !== undefined ? { clientFiles: { ...clientFiles } } : {}),
  });
}

function assertStrictError(err: TransportErrorPayload): JcsObject {
  return assertJcsObject(parseJcs(JSON.stringify(fromEntries(objectEntries({ ...err }).filter(([, v]) => v !== undefined)))));
}

export const TRANSPORT_OUTCOME_EXIT_CODES = OUTCOME_TO_EXIT_CODE;
export const transportOutcomeExitCodes = (): readonly number[] => objectValues(OUTCOME_TO_EXIT_CODE).filter((v) => typeof v === "number");
