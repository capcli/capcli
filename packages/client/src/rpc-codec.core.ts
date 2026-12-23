import {
  type DecodeFail,
  DiagCode,
  type JcsObject,
  type JcsValue,
  TRANSPORT_HEADERS,
  assertClosedKeys,
  assertStrictJcs,
  createCapcliError,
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
import { assertJcsObject } from "@capcli/protocol";
import {
  type ExitCode,
  type FramePayload,
  OUTCOME_TO_EXIT_CODE,
  type TransportErrorPayload,
  type TransportFrameKind,
  type TransportInvocationInput,
  type TransportInvocationResult,
  type TransportOutcome,
} from "@dyffr/contracts";

function isTransportOutcome(value: JcsValue | undefined): value is TransportOutcome {
  return typeof value === "string" && Object.hasOwn(OUTCOME_TO_EXIT_CODE, value);
}

function isTransportExitCode(value: JcsValue | undefined): value is ExitCode {
  return typeof value === "number" && objectValues(OUTCOME_TO_EXIT_CODE).some((code) => code === value);
}

function isFrameKind(value: JcsValue | undefined): value is TransportFrameKind {
  return value === "plan" || value === "unchanged" || value === "delta" || value === "snapshot" || value === "ambiguous";
}

const invalidRpcResponse = (detail: string): Error =>
  createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `invalid RPC transport response: ${detail}` });
const rpcFail: DecodeFail = (detail: string): never => {
  throw invalidRpcResponse(detail);
};

function assertKnownResponseKeys(obj: JcsObject, allowed: readonly string[], label: string): void {
  assertClosedKeys(obj, allowed, label, rpcFail);
}

function assertTransportErrorOptional(val: JcsObject): void {
  optNonNegNumField(val, "retry_after_ms", "error.retry_after_ms", rpcFail);
  for (const key of ["expected", "actual", "op_id"]) optStrField(val, key, `error.${key}`, rpcFail);
}

function assertTransportErrorShape(
  val: JcsObject,
): asserts val is JcsObject & { readonly code: string; readonly retryable: boolean; readonly trace_id: string; readonly hint: string } {
  assertKnownResponseKeys(val, ["code", "retryable", "trace_id", "hint", "retry_after_ms", "expected", "actual", "op_id"], "error");
  for (const key of ["code", "hint"]) reqStrField(val, key, `error.${key}`, rpcFail, { nonEmpty: true });
  reqBoolField(val, "retryable", "error.retryable", rpcFail, true);
  reqStrField(val, "trace_id", "error.trace_id", rpcFail);
  assertTransportErrorOptional(val);
}

function toTransportError(raw: JcsValue | undefined): TransportErrorPayload | undefined {
  const val = optObjectValue(raw, "error", rpcFail);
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
  const frameRaw = optObjectValue(raw, "frame", rpcFail);
  if (frameRaw === undefined) return undefined;
  assertKnownResponseKeys(frameRaw, ["kind", "token", "text", "json"], "frame");
  if (
    !isFrameKind(frameRaw["kind"]) ||
    !Object.hasOwn(frameRaw, "token") ||
    (frameRaw["token"] !== null && typeof frameRaw["token"] !== "string") ||
    typeof frameRaw["text"] !== "string" ||
    typeof frameRaw["json"] !== "string"
  ) {
    throw invalidRpcResponse("corrupt RPC transport frame");
  }
  return { kind: frameRaw["kind"], token: frameRaw["token"], text: frameRaw["text"], json: frameRaw["json"] };
}

const decodeClientFiles = (raw: JcsValue | undefined): Readonly<Record<string, string>> => {
  if (raw === undefined) return {};
  if (!isJcsObject(raw)) throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: "corrupt RPC transport clientFiles" });
  const out: Record<string, string> = {};
  for (const [k, v] of objectEntries(raw)) {
    if (typeof v !== "string") throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `corrupt clientFiles entry ${k}` });
    out[k] = v;
  }
  return out;
};

const outcomeExitConsistent = (outcome: TransportOutcome, exitCode: ExitCode): boolean => {
  if (outcome === "OK") return exitCode === OUTCOME_TO_EXIT_CODE.OK;
  if (outcome === "CONFLICT") return exitCode === OUTCOME_TO_EXIT_CODE.CONFLICT;
  if (outcome === "GATE_TIMEOUT") return exitCode === OUTCOME_TO_EXIT_CODE.GATE_TIMEOUT;
  if (outcome === "AMBIGUOUS_COMMIT") return exitCode === OUTCOME_TO_EXIT_CODE.AMBIGUOUS_COMMIT;
  return exitCode !== OUTCOME_TO_EXIT_CODE.OK && exitCode !== OUTCOME_TO_EXIT_CODE.CONFLICT;
};

function parseTransportObject(raw: string): JcsObject {
  try {
    return assertJcsObject(parseJcs(raw));
  } catch {
    throw invalidRpcResponse("response is not a JSON object");
  }
}

function validateTransportShape(
  outcome: TransportOutcome,
  error: ReturnType<typeof toTransportError>,
  frame: ReturnType<typeof toTransportFrame>,
): void {
  if (outcome === "OK" && error !== undefined) throw invalidRpcResponse("OK outcome carries an error");
  if (outcome !== "OK" && error === undefined) throw invalidRpcResponse(`${outcome} outcome carries no error`);
  if (outcome === "OK" && frame === undefined) throw invalidRpcResponse("OK outcome carries no frame");
  if (frame === undefined) return;
  try {
    parseJcs(frame.json);
  } catch {
    throw invalidRpcResponse("frame.json is not valid JSON");
  }
}

export function decodeTransportResult(raw: string): {
  readonly result: TransportInvocationResult;
  readonly clientFiles: Readonly<Record<string, string>>;
} {
  const obj = parseTransportObject(raw);
  assertKnownResponseKeys(obj, ["outcome", "exitCode", "error", "frame", "renderEntities", "clientFiles"], "transport response");
  if (!isTransportOutcome(obj["outcome"]) || !isTransportExitCode(obj["exitCode"])) {
    throw invalidRpcResponse("missing or unknown outcome/exitCode");
  }
  if (!outcomeExitConsistent(obj["outcome"], obj["exitCode"])) {
    throw invalidRpcResponse(`outcome ${obj["outcome"]} inconsistent with exitCode ${obj["exitCode"]}`);
  }
  const error = toTransportError(obj["error"]);
  const frame = toTransportFrame(obj["frame"]);
  validateTransportShape(obj["outcome"], error, frame);
  const entitiesRaw = obj["renderEntities"];
  if (entitiesRaw !== undefined && (!isArrayOf(entitiesRaw) || !entitiesRaw.every(isJcsObject))) {
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: "corrupt RPC transport renderEntities" });
  }
  return {
    result: {
      outcome: obj["outcome"],
      exitCode: obj["exitCode"],
      error,
      renderEntities: entitiesRaw,
      frame,
    },
    clientFiles: decodeClientFiles(obj["clientFiles"]),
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
  return {
    kind: "transport",
    ...wireArchive,
    input: { command: input.command, args, headers, sync, traceId: input.traceId, authHeader: input.authHeader ?? permitToken ?? null },
  };
}

export function encodeTransportResult(res: TransportInvocationResult, clientFiles?: Readonly<Record<string, string>>): JcsObject {
  const out: Record<string, JcsValue> = { outcome: res.outcome, exitCode: res.exitCode };
  if (res.error !== undefined) out["error"] = assertStrictJcs(fromEntries(objectEntries(res.error).filter(([, v]) => v !== undefined)));
  if (res.renderEntities !== undefined) out["renderEntities"] = [...res.renderEntities];
  if (res.frame !== undefined) out["frame"] = { ...res.frame };
  if (clientFiles !== undefined) out["clientFiles"] = { ...clientFiles };
  return out;
}
