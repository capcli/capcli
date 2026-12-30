import { assertClosedKeys, optObjValue } from "./decode.core.js";
import { CapcliDomainError, DiagCode, EXIT_CODES, createCapcliError } from "./diagnostics.core.js";
import { decodeRpcErrorPayload } from "./errors.core.js";
import { parseJcs } from "./jcs.core.js";
import { isArrayOf, isJcsObject, objectEntries, objectValues, stripUndefined } from "./object.core.js";
import type {
  ExitCode,
  JcsObject,
  JcsValue,
  RpcErrorPayload,
  SyncFrameShape,
  TransportInvocationResult,
  TransportOutcome,
} from "./wire.types.js";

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

function parseWireEnvelopeCore(raw: string, allowedKeys: readonly string[], label: string): JcsObject {
  let parsed: ReturnType<typeof parseJcs>;
  try {
    parsed = parseJcs(raw);
  } catch {
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `invalid RPC transport envelope: ${label} is not valid JSON`,
      culprit: "engine",
    });
  }
  if (!isJcsObject(parsed))
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `invalid RPC transport envelope: ${label} is not a JSON object`,
      culprit: "engine",
    });
  wrapTransportDecode(
    () => assertClosedKeys(parsed, allowedKeys, label, { code: DiagCode.E_IO_UPSTREAM }),
    (remedy) => `invalid RPC transport envelope: ${remedy}`,
  );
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
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `invalid RPC transport envelope: ${opts.label} has missing or unknown outcome/exitCode`,
      culprit: "engine",
    });
  }
  if (!outcomes.includes(exitCode))
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `invalid RPC transport envelope: ${opts.label} exitCode ${exitCode} is not a known exit code`,
      culprit: "engine",
    });
  return outcome;
};

const assertErrorPresence = (obj: JcsObject, outcome: string): void => {
  const error = obj["error"];
  if (outcome === "OK" && error !== undefined)
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: "invalid RPC transport envelope: OK outcome carries an error",
      culprit: "engine",
    });
  if (outcome !== "OK" && error === undefined)
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `invalid RPC transport envelope: ${outcome} outcome carries no error`,
      culprit: "engine",
    });
};

const assertFrameShape = (obj: JcsObject): void => {
  const frame = obj["frame"];
  if (frame === undefined) return;
  if (!isJcsObject(frame))
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: "invalid RPC transport envelope: frame is not an object",
      culprit: "engine",
    });
  const json = frame["json"];
  if (typeof json !== "string")
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: "invalid RPC transport envelope: frame.json is not a string",
      culprit: "engine",
    });
  try {
    parseJcs(json);
  } catch {
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: "invalid RPC transport envelope: frame.json is not valid JSON",
      culprit: "engine",
    });
  }
};

const assertRenderEntities = (obj: JcsObject): void => {
  const entities = obj["renderEntities"];
  if (entities !== undefined && (!isArrayOf(entities) || !entities.every(isJcsObject)))
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: "invalid RPC transport envelope: renderEntities is corrupt",
      culprit: "engine",
    });
};

export function decodeResultFrameCore(raw: string, opts: DecodeResultFrameOpts): JcsObject {
  const obj = parseWireEnvelopeCore(raw, opts.allowedKeys, opts.label);
  const outcome = assertOutcomeExit(obj, opts);
  assertErrorPresence(obj, outcome);
  assertFrameShape(obj);
  assertRenderEntities(obj);
  return obj;
}

const errorObjectOf = (error: RpcErrorPayload): JcsObject => {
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

function wrapTransportDecode<T>(
  fn: () => T,
  remedyOf: (remedy: string) => string = (remedy) => `invalid RPC transport response: ${remedy}`,
): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof CapcliDomainError)
      throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: remedyOf(err.diagnostic.remedy), culprit: "engine" });
    throw err;
  }
}

function decodeTransportPart(raw: JcsValue | undefined, key: string, validate: (val: JcsObject) => void): JcsObject | undefined {
  return wrapTransportDecode(() => {
    const val = optObjValue(raw, key);
    if (val === undefined) return undefined;
    validate(val);
    return val;
  });
}

function toTransportError(raw: JcsValue | undefined): RpcErrorPayload | undefined {
  if (raw === undefined) return undefined;
  return wrapTransportDecode(() => decodeRpcErrorPayload(raw));
}

function toTransportFrame(raw: JcsValue | undefined): SyncFrameShape | undefined {
  const frameRaw = decodeTransportPart(raw, "frame", (obj) => {
    assertClosedKeys(obj, ["kind", "token", "text", "json"], "transport frame");
  });
  if (frameRaw === undefined) return undefined;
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
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: "corrupt RPC transport frame", culprit: "engine" });
  }
  return { kind, token, text, json };
}

function assertOutcomeConsistent(obj: JcsObject): readonly [TransportOutcome, ExitCode] {
  const outcome = obj["outcome"];
  const exitCode = obj["exitCode"];
  if (!isTransportOutcome(outcome))
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: "missing or unknown outcome", culprit: "engine" });
  if (!isExitCode(exitCode) || !outcomeExitConsistent(outcome, exitCode))
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `invalid RPC transport response: outcome ${outcome} inconsistent with exitCode ${String(exitCode)}`,
      culprit: "engine",
    });
  return [outcome, exitCode];
}

function parseClientFiles(raw: JcsValue | undefined): Record<string, string> {
  const clientFiles: Record<string, string> = {};
  if (raw === undefined) return clientFiles;
  if (!isJcsObject(raw))
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: "corrupt RPC transport clientFiles", culprit: "engine" });
  for (const [k, v] of objectEntries(raw)) {
    if (typeof v !== "string")
      throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `corrupt clientFiles entry ${k}`, culprit: "engine" });
    clientFiles[k] = v;
  }
  return clientFiles;
}

export interface DecodedTransportResult {
  readonly result: TransportInvocationResult;
  readonly clientFiles: Readonly<Record<string, string>>;
}

export function decodeTransportResult(raw: string): DecodedTransportResult {
  const obj = wrapTransportDecode(
    () =>
      decodeResultFrameCore(raw, {
        allowedKeys: ["outcome", "exitCode", "error", "frame", "renderEntities", "clientFiles"],
        label: "transport response",
        outcomeExitCodes: OUTCOME_EXIT_CODES,
      }),
    (remedy) => remedy.replace("invalid RPC transport envelope: ", "invalid RPC transport response: "),
  );
  const [outcome, exitCode] = assertOutcomeConsistent(obj);
  const error = toTransportError(obj["error"]);
  const frame = toTransportFrame(obj["frame"]);
  if (outcome === "OK" && frame === undefined)
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: "invalid RPC transport response: OK outcome carries no frame",
      culprit: "engine",
    });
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
