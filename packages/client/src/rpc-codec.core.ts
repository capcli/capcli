import {
  type JcsObject,
  type JcsValue,
  TRANSPORT_HEADERS,
  assertStrictJcs,
  createCapcliError,
  isJcsObject,
  parseJcs,
  stripUndefined,
} from "@capcli/protocol";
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
import { assertJcsObject } from "./policy.core.js";

function isTransportOutcome(value: JcsValue | undefined): value is TransportOutcome {
  return typeof value === "string" && Object.hasOwn(OUTCOME_TO_EXIT_CODE, value);
}

function isTransportExitCode(value: JcsValue | undefined): value is ExitCode {
  return typeof value === "number" && Object.values(OUTCOME_TO_EXIT_CODE).some((code) => code === value);
}

function isFrameKind(value: JcsValue | undefined): value is TransportFrameKind {
  return value === "plan" || value === "unchanged" || value === "delta" || value === "snapshot" || value === "ambiguous";
}

const invalidRpcResponse = (detail: string): Error => createCapcliError("E_IO_UPSTREAM", `invalid RPC transport response: ${detail}`);

function assertKnownResponseKeys(obj: JcsObject, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(obj)) if (!allowed.includes(key)) throw invalidRpcResponse(`unknown ${label} key ${JSON.stringify(key)}`);
}

function assertTransportErrorOptional(val: JcsObject): void {
  const retryAfterMs = val["retry_after_ms"];
  if (retryAfterMs !== undefined && (typeof retryAfterMs !== "number" || !Number.isFinite(retryAfterMs) || retryAfterMs < 0))
    throw invalidRpcResponse("error.retry_after_ms must be a non-negative number");
  for (const key of ["expected", "actual", "op_id"]) {
    if (val[key] !== undefined && typeof val[key] !== "string") throw invalidRpcResponse(`error.${key} must be a string`);
  }
}

function assertTransportErrorShape(
  val: JcsObject,
): asserts val is JcsObject & { readonly code: string; readonly retryable: boolean; readonly trace_id: string; readonly hint: string } {
  assertKnownResponseKeys(val, ["code", "retryable", "trace_id", "hint", "retry_after_ms", "expected", "actual", "op_id"], "error");
  for (const key of ["code", "hint"]) {
    if (typeof val[key] !== "string" || val[key].length === 0) throw invalidRpcResponse(`error.${key} must be a non-empty string`);
  }
  if (typeof val["retryable"] !== "boolean") throw invalidRpcResponse("error.retryable must be a boolean");
  if (typeof val["trace_id"] !== "string") throw invalidRpcResponse("error.trace_id must be a string");
  assertTransportErrorOptional(val);
}

function toTransportError(val: JcsValue | undefined): TransportErrorPayload | undefined {
  if (val === undefined) return undefined;
  if (!isJcsObject(val)) throw invalidRpcResponse("error must be an object");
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

function toTransportFrame(frameRaw: JcsValue | undefined): FramePayload | undefined {
  if (frameRaw === undefined) return undefined;
  if (!isJcsObject(frameRaw)) throw invalidRpcResponse("frame must be an object");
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
  if (!isJcsObject(raw)) throw createCapcliError("E_IO_UPSTREAM", "corrupt RPC transport clientFiles");
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string") throw createCapcliError("E_IO_UPSTREAM", `corrupt clientFiles entry ${k}`);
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
  if (entitiesRaw !== undefined && (!Array.isArray(entitiesRaw) || !entitiesRaw.every(isJcsObject))) {
    throw createCapcliError("E_IO_UPSTREAM", "corrupt RPC transport renderEntities");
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
  if (res.error !== undefined)
    out["error"] = assertStrictJcs(Object.fromEntries(Object.entries(res.error).filter(([, v]) => v !== undefined)));
  if (res.renderEntities !== undefined) out["renderEntities"] = [...res.renderEntities];
  if (res.frame !== undefined) out["frame"] = { ...res.frame };
  if (clientFiles !== undefined) out["clientFiles"] = { ...clientFiles };
  return out;
}
