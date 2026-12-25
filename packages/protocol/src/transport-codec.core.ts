import { assertClosedKeys, optNonNegNumField, optObjectValueCore, optStrField } from "./decode.core.js";
import { CapcliDomainError, DiagCode, EXIT_CODES, createCapcliError } from "./diagnostics.core.js";
import { parseJcs } from "./jcs.core.js";
import { isArrayOf, isJcsObject, objectEntries, objectValues, stripUndefined } from "./object.core.js";
import type {
  ExitCode,
  JcsObject,
  JcsValue,
  SyncFrameShape,
  TransportErrorPayload,
  TransportInvocationResult,
  TransportOutcome,
} from "./wire.types.js";

/**
 * Single generic RPC transport codec: wire envelope build, result-frame
 * decode, transport-result encode/decode, bearer binding, and RPC error
 * lines. `TransportErrorPayload.hint` is optional on both sides.
 */

export interface WireEnvelopeInput {
  readonly command: string;
  readonly args: Readonly<Record<string, JcsValue>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly sync: JcsObject;
  readonly traceId: string;
  readonly authHeader: string | null;
}

export function buildWireEnvelopeCore(kind: string, envelopeFields: JcsObject, input: WireEnvelopeInput): JcsObject {
  const headers: Record<string, JcsValue> = { ...input.headers };
  return {
    kind,
    ...envelopeFields,
    input: stripUndefined({
      command: input.command,
      args: input.args,
      headers,
      sync: input.sync,
      traceId: input.traceId,
      authHeader: input.authHeader,
    }),
  };
}

const envelopeFail = (detail: string): never => {
  throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `invalid RPC transport envelope: ${detail}`, culprit: "engine" });
};

function parseWireEnvelopeCore(raw: string, allowedKeys: readonly string[], label: string): JcsObject {
  let parsed: ReturnType<typeof parseJcs>;
  try {
    parsed = parseJcs(raw);
  } catch {
    return envelopeFail(`${label} is not valid JSON`);
  }
  if (!isJcsObject(parsed)) return envelopeFail(`${label} is not a JSON object`);
  try {
    assertClosedKeys(parsed, allowedKeys, label, { code: DiagCode.E_IO_UPSTREAM });
  } catch (err) {
    if (err instanceof CapcliDomainError) return envelopeFail(err.diagnostic.remedy);
    throw err;
  }
  return parsed;
}

export interface DecodeResultFrameOpts {
  readonly allowedKeys: readonly string[];
  readonly label: string;
  readonly outcomeExitCodes: Readonly<Record<string, number>>;
}

const assertOutcomeExit = (obj: JcsObject, opts: DecodeResultFrameOpts): string => {
  const outcome = obj["outcome"];
  const exitCode = obj["exitCode"];
  const outcomes = objectValues(opts.outcomeExitCodes).filter((v): v is number => typeof v === "number");
  if (typeof outcome !== "string" || opts.outcomeExitCodes[outcome] === undefined || typeof exitCode !== "number") {
    return envelopeFail(`${opts.label} has missing or unknown outcome/exitCode`);
  }
  if (!outcomes.includes(exitCode)) return envelopeFail(`${opts.label} exitCode ${exitCode} is not a known exit code`);
  return outcome;
};

const assertErrorPresence = (obj: JcsObject, outcome: string): void => {
  const error = obj["error"];
  if (outcome === "OK" && error !== undefined) envelopeFail("OK outcome carries an error");
  if (outcome !== "OK" && error === undefined) envelopeFail(`${outcome} outcome carries no error`);
};

const assertFrameShape = (obj: JcsObject): void => {
  const frame = obj["frame"];
  if (frame === undefined) return;
  if (!isJcsObject(frame)) {
    envelopeFail("frame is not an object");
    return;
  }
  const json = frame["json"];
  if (typeof json !== "string") {
    envelopeFail("frame.json is not a string");
    return;
  }
  try {
    parseJcs(json);
  } catch {
    envelopeFail("frame.json is not valid JSON");
  }
};

const assertRenderEntities = (obj: JcsObject): void => {
  const entities = obj["renderEntities"];
  if (entities !== undefined && (!isArrayOf(entities) || !entities.every(isJcsObject))) envelopeFail("renderEntities is corrupt");
};

export function decodeResultFrameCore(raw: string, opts: DecodeResultFrameOpts): JcsObject {
  const obj = parseWireEnvelopeCore(raw, opts.allowedKeys, opts.label);
  const outcome = assertOutcomeExit(obj, opts);
  assertErrorPresence(obj, outcome);
  assertFrameShape(obj);
  assertRenderEntities(obj);
  return obj;
}

const errorObjectOf = (error: TransportErrorPayload): JcsObject => {
  const errOut: Record<string, JcsValue> = {};
  for (const [k, v] of objectEntries(error)) {
    if (v !== undefined) errOut[k] = v;
  }
  return errOut;
};

export function toRpcErrorLine<Frame extends SyncFrameShape>(result: TransportInvocationResult<Frame>): JcsObject {
  const out: Record<string, JcsValue> = { outcome: result.outcome, exitCode: result.exitCode };
  if (result.error !== undefined) out["error"] = errorObjectOf(result.error);
  return out;
}

export type ReceiptOutFrame = Omit<SyncFrameShape, "kind"> & { readonly kind: "snapshot" };

/** Snapshot receipt frame pointing at a written out-file; token carried when present. */
export function receiptOutFrame(outFile: string, token: string | null): ReceiptOutFrame {
  return {
    kind: "snapshot",
    token,
    text: `out=${JSON.stringify(outFile)}`,
    json: JSON.stringify(token === null ? { out: outFile } : { out: outFile, token }),
  };
}

export function encodeTransportResult<Frame extends SyncFrameShape>(
  res: TransportInvocationResult<Frame>,
  clientFiles?: Readonly<Record<string, string>> | undefined,
): JcsObject {
  const out: Record<string, JcsValue> = { outcome: res.outcome, exitCode: res.exitCode };
  if (res.error !== undefined) out["error"] = errorObjectOf(res.error);
  if (res.renderEntities !== undefined) out["renderEntities"] = [...res.renderEntities];
  if (res.frame !== undefined) out["frame"] = { kind: res.frame.kind, token: res.frame.token, text: res.frame.text, json: res.frame.json };
  if (clientFiles !== undefined) out["clientFiles"] = { ...clientFiles };
  return out;
}

const OUTCOME_EXIT_CODES: Readonly<Record<TransportOutcome, ExitCode>> = {
  OK: EXIT_CODES.OK,
  ERROR: EXIT_CODES.ERROR,
  CONFLICT: EXIT_CODES.CONFLICT,
  GATE_TIMEOUT: EXIT_CODES.GATE_OR_LEAK,
  AMBIGUOUS_COMMIT: EXIT_CODES.PARKED,
};

const responseFail = (detail: string): never => {
  throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: detail, culprit: "engine" });
};

const outcomeExitConsistent = (outcome: TransportOutcome, exitCode: ExitCode): boolean => {
  if (outcome === "ERROR") return exitCode !== EXIT_CODES.OK && exitCode !== EXIT_CODES.CONFLICT;
  return exitCode === OUTCOME_EXIT_CODES[outcome];
};

function isTransportOutcome(value: JcsValue | undefined): value is TransportOutcome {
  return typeof value === "string" && Object.hasOwn(OUTCOME_EXIT_CODES, value);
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

function isFrameKind(value: JcsValue | undefined): value is SyncFrameShape["kind"] {
  return value === "plan" || value === "unchanged" || value === "delta" || value === "snapshot" || value === "ambiguous";
}

function toTransportError(raw: JcsValue | undefined): TransportErrorPayload | undefined {
  let val: JcsObject | undefined;
  try {
    val = optObjectValueCore(raw, "error");
    if (val === undefined) return undefined;
    assertClosedKeys(val, ["code", "retryable", "trace_id", "hint", "retry_after_ms", "expected", "actual", "op_id"], "transport error");
    optNonNegNumField(val, "retry_after_ms", "error.retry_after_ms");
    for (const key of ["expected", "actual", "op_id", "hint"]) optStrField(val, key, `error.${key}`);
  } catch (err) {
    if (err instanceof CapcliDomainError) return responseFail(`invalid RPC transport response: ${err.diagnostic.remedy}`);
    throw err;
  }
  const code = val["code"];
  if (typeof code !== "string" || code.length === 0) return responseFail("error.code must be a non-empty string");
  if (val["retryable"] !== true && val["retryable"] !== false) return responseFail("error.retryable must be a boolean");
  if (typeof val["trace_id"] !== "string") return responseFail("error.trace_id must be a string");
  return { code, retryable: val["retryable"], trace_id: val["trace_id"], ...transportErrorOptionals(val) };
}

function transportErrorOptionals(val: JcsObject): Pick<TransportErrorPayload, "hint" | "retry_after_ms" | "expected" | "actual" | "op_id"> {
  const retryAfterMs = val["retry_after_ms"];
  return {
    ...(typeof val["hint"] === "string" ? { hint: val["hint"] } : {}),
    ...(typeof retryAfterMs === "number" ? { retry_after_ms: retryAfterMs } : {}),
    ...(typeof val["expected"] === "string" ? { expected: val["expected"] } : {}),
    ...(typeof val["actual"] === "string" ? { actual: val["actual"] } : {}),
    ...(typeof val["op_id"] === "string" ? { op_id: val["op_id"] } : {}),
  };
}

function toTransportFrame(raw: JcsValue | undefined): SyncFrameShape | undefined {
  let frameRaw: JcsObject | undefined;
  try {
    frameRaw = optObjectValueCore(raw, "frame");
    if (frameRaw === undefined) return undefined;
    assertClosedKeys(frameRaw, ["kind", "token", "text", "json"], "transport frame");
  } catch (err) {
    if (err instanceof CapcliDomainError) return responseFail(`invalid RPC transport response: ${err.diagnostic.remedy}`);
    throw err;
  }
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
    return responseFail("corrupt RPC transport frame");
  }
  return { kind, token, text, json };
}

function assertOutcomeConsistent(obj: JcsObject): readonly [TransportOutcome, ExitCode] {
  const outcome = obj["outcome"];
  const exitCode = obj["exitCode"];
  if (!isTransportOutcome(outcome)) return responseFail("missing or unknown outcome");
  if (!isExitCode(exitCode) || !outcomeExitConsistent(outcome, exitCode))
    return responseFail(`invalid RPC transport response: outcome ${outcome} inconsistent with exitCode ${String(exitCode)}`);
  return [outcome, exitCode];
}

function parseClientFiles(raw: JcsValue | undefined): Record<string, string> {
  const clientFiles: Record<string, string> = {};
  if (raw === undefined) return clientFiles;
  if (!isJcsObject(raw)) return responseFail("corrupt RPC transport clientFiles");
  for (const [k, v] of objectEntries(raw)) {
    if (typeof v !== "string") return responseFail(`corrupt clientFiles entry ${k}`);
    clientFiles[k] = v;
  }
  return clientFiles;
}

export interface DecodedTransportResult {
  readonly result: TransportInvocationResult;
  readonly clientFiles: Readonly<Record<string, string>>;
}

export function decodeTransportResult(raw: string): DecodedTransportResult {
  let obj: JcsObject;
  try {
    obj = decodeResultFrameCore(raw, {
      allowedKeys: ["outcome", "exitCode", "error", "frame", "renderEntities", "clientFiles"],
      label: "transport response",
      outcomeExitCodes: OUTCOME_EXIT_CODES,
    });
  } catch (err) {
    if (err instanceof CapcliDomainError)
      return responseFail(err.diagnostic.remedy.replace("invalid RPC transport envelope: ", "invalid RPC transport response: "));
    throw err;
  }
  const [outcome, exitCode] = assertOutcomeConsistent(obj);
  const error = toTransportError(obj["error"]);
  const frame = toTransportFrame(obj["frame"]);
  if (outcome === "OK" && frame === undefined) return responseFail("invalid RPC transport response: OK outcome carries no frame");
  const entitiesRaw = obj["renderEntities"];
  const clientFiles = parseClientFiles(obj["clientFiles"]);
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

type TokenEq = (a: string, b: string) => boolean;

type FrameRecord = Record<string, JcsValue>;

const presentedToken = (raw: JcsValue | undefined): { readonly token: string | null; readonly malformed: boolean } => {
  if (raw === undefined || raw === null || raw === "") return { token: null, malformed: false };
  if (typeof raw !== "string") return { token: null, malformed: true };
  const match = /^Bearer ([^\s]+)$/i.exec(raw);
  if (match?.[1] !== undefined) return { token: match[1], malformed: false };
  if (/^Bearer(\s|$)/i.test(raw) || /\s/.test(raw)) return { token: null, malformed: true };
  return { token: raw, malformed: false };
};

const tokenConflicts = (raw: JcsValue | undefined, token: string, eq: TokenEq): boolean => {
  const presented = presentedToken(raw);
  return presented.malformed || (presented.token !== null && !eq(presented.token, token));
};

function bindControlFrame(frame: JcsObject, token: string, eq: TokenEq): string | null {
  if (tokenConflicts(frame["permit_token"], token, eq)) return null;
  const bound: FrameRecord = { ...frame, permit_token: presentedToken(frame["permit_token"]).token ?? token };
  return JSON.stringify(bound);
}

function bindTransportFrame(frame: JcsObject, token: string, eq: TokenEq): string | null {
  const rawInput = frame["input"];
  if (!isJcsObject(rawInput)) return JSON.stringify(frame);
  if (tokenConflicts(rawInput["authHeader"], token, eq)) return null;
  const rawArgs = rawInput["args"];
  if (isJcsObject(rawArgs) && tokenConflicts(rawArgs["permit"], token, eq)) return null;
  const authHeader = presentedToken(rawInput["authHeader"]).token === null ? `Bearer ${token}` : rawInput["authHeader"];
  return JSON.stringify({ ...frame, input: { ...rawInput, authHeader } });
}

export function bindBearerToFrame(body: string, token: string | null, eq: TokenEq): string | null {
  if (token === null) return body;
  let parsed: ReturnType<typeof parseJcs>;
  try {
    parsed = parseJcs(body);
  } catch {
    return body;
  }
  if (!isJcsObject(parsed)) return body;
  if (parsed["kind"] === "control") return bindControlFrame(parsed, token, eq);
  if (parsed["kind"] === "transport") return bindTransportFrame(parsed, token, eq);
  return body;
}
