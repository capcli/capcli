import { TOKEN_CAGE } from "./constants.core.js";
import { assertClosedKeys } from "./decode.core.js";
import { CapcliDomainError, DiagCode, EXIT_CODES, contractFail, createCapcliError } from "./diagnostics.core.js";
import { decodeRpcErrorPayload } from "./errors.core.js";
import { parseJcs, stripUndefined } from "./jcs.core.js";
import { isArrayOf, isJcsObject, objectEntries, objectValues } from "./record.core.js";
import type {
  ExitCode,
  JcsObject,
  JcsValue,
  RpcErrorPayload,
  SyncFrameShape,
  TransportInvocationResult,
  TransportOutcome,
} from "./wire.types.js";

const upstreamError = (remedy: string): CapcliDomainError => createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy, culprit: "engine" });

export interface WireEnvelopeInput {
  readonly command: string;
  readonly args: Readonly<Record<string, JcsValue>>;
  readonly headers: Readonly<Record<string, string>>;
  readonly sync: JcsObject;
  readonly trace_id: string;
  readonly auth_header: string | null;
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
      trace_id: input.trace_id,
      auth_header: input.auth_header,
    }),
  };
}

function parseWireEnvelopeCore(raw: string, allowed_keys: readonly string[], label: string): JcsObject {
  let parsed: JcsValue;
  try {
    parsed = parseJcs(raw);
  } catch {
    throw upstreamError(`invalid RPC transport envelope: ${label} is not valid JSON`);
  }
  if (!isJcsObject(parsed)) throw upstreamError(`invalid RPC transport envelope: ${label} is not a JSON object`);
  wrapTransportDecode(
    () => assertClosedKeys(parsed, allowed_keys, label, { code: DiagCode.E_IO_UPSTREAM }),
    (remedy) => `invalid RPC transport envelope: ${remedy}`,
  );
  return parsed;
}

export interface DecodeResultFrameOpts {
  readonly allowed_keys: readonly string[];
  readonly label: string;
  readonly outcome_exit_codes: Readonly<Record<string, number>>;
}

export function decodeResultFrameCore(raw: string, opts: DecodeResultFrameOpts): JcsObject {
  const obj = parseWireEnvelopeCore(raw, opts.allowed_keys, opts.label);
  const outcome = obj["outcome"];
  const exit_code = obj["exit_code"];
  if (typeof outcome !== "string" || opts.outcome_exit_codes[outcome] === undefined || typeof exit_code !== "number")
    throw upstreamError(`invalid RPC transport envelope: ${opts.label} has missing or unknown outcome/exit_code`);
  if (!objectValues(opts.outcome_exit_codes).includes(exit_code))
    throw upstreamError(`invalid RPC transport envelope: ${opts.label} exit_code ${exit_code} is not a known exit code`);
  if (outcome === "OK" && obj["error"] !== undefined) throw upstreamError("invalid RPC transport envelope: OK outcome carries an error");
  if (outcome !== "OK" && obj["error"] === undefined)
    throw upstreamError(`invalid RPC transport envelope: ${outcome} outcome carries no error`);
  const frame = obj["frame"];
  if (frame !== undefined) {
    if (!isJcsObject(frame)) throw upstreamError("invalid RPC transport envelope: frame is not an object");
    if (typeof frame["json"] !== "string") throw upstreamError("invalid RPC transport envelope: frame.json is not a string");
    try {
      parseJcs(frame["json"]);
    } catch {
      throw upstreamError("invalid RPC transport envelope: frame.json is not valid JSON");
    }
  }
  const entities = obj["render_entities"];
  if (entities !== undefined && (!isArrayOf(entities) || !entities.every(isJcsObject)))
    throw upstreamError("invalid RPC transport envelope: render_entities is corrupt");
  return obj;
}

const errorObjectOf = (error: RpcErrorPayload): JcsObject => stripUndefined({ ...error });

export function toRpcErrorLine<Frame extends SyncFrameShape>(result: TransportInvocationResult<Frame>): JcsObject {
  const out: Record<string, JcsValue> = { outcome: result.outcome, exit_code: result.exit_code };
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
  client_files?: Readonly<Record<string, string>> | undefined,
): JcsObject {
  return stripUndefined({
    ...toRpcErrorLine(res),
    ...(res.render_entities !== undefined ? { render_entities: [...res.render_entities] } : {}),
    ...(res.frame !== undefined
      ? { frame: { kind: res.frame.kind, token: res.frame.token, text: res.frame.text, json: res.frame.json } }
      : {}),
    ...(client_files !== undefined ? { client_files: { ...client_files } } : {}),
  });
}

const OUTCOME_EXIT_CODES: Readonly<Record<TransportOutcome, ExitCode>> = {
  OK: EXIT_CODES.OK,
  ERROR: EXIT_CODES.ERROR,
  CONFLICT: EXIT_CODES.CONFLICT,
  GATE_TIMEOUT: EXIT_CODES.GATE_OR_LEAK,
  AMBIGUOUS_COMMIT: EXIT_CODES.PARKED,
};

const outcomeExitConsistent = (outcome: TransportOutcome, exit_code: ExitCode): boolean => {
  if (outcome === "ERROR") return exit_code !== EXIT_CODES.OK && exit_code !== EXIT_CODES.CONFLICT;
  return exit_code === OUTCOME_EXIT_CODES[outcome];
};

function isTransportOutcome(value: JcsValue | undefined): value is TransportOutcome {
  return typeof value === "string" && Object.hasOwn(OUTCOME_EXIT_CODES, value);
}

const EXIT_CODE_VALUES: readonly number[] = Object.values(EXIT_CODES);

function isExitCode(value: JcsValue | undefined): value is ExitCode {
  return typeof value === "number" && EXIT_CODE_VALUES.includes(value);
}

const FRAME_KINDS: readonly string[] = ["plan", "unchanged", "delta", "snapshot", "ambiguous"];

function isFrameKind(value: JcsValue | undefined): value is SyncFrameShape["kind"] {
  return typeof value === "string" && FRAME_KINDS.includes(value);
}

function wrapTransportDecode<T>(
  fn: () => T,
  remedyOf: (remedy: string) => string = (remedy) => `invalid RPC transport response: ${remedy}`,
): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof CapcliDomainError) throw upstreamError(remedyOf(err.diagnostic.remedy));
    throw err;
  }
}

function decodeTransportPart(raw: JcsValue | undefined, key: string, validate: (val: JcsObject) => void): JcsObject | undefined {
  return wrapTransportDecode(() => {
    if (raw !== undefined && !isJcsObject(raw)) return contractFail(`${key} must be an object`);
    const val = raw;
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
    throw upstreamError("corrupt RPC transport frame");
  }
  return { kind, token, text, json };
}

function assertOutcomeConsistent(obj: JcsObject): readonly [TransportOutcome, ExitCode] {
  const outcome = obj["outcome"];
  const exit_code = obj["exit_code"];
  if (!isTransportOutcome(outcome)) throw upstreamError("missing or unknown outcome");
  if (!isExitCode(exit_code) || !outcomeExitConsistent(outcome, exit_code))
    throw upstreamError(`invalid RPC transport response: outcome ${outcome} inconsistent with exit_code ${String(exit_code)}`);
  return [outcome, exit_code];
}

function parseClientFiles(raw: JcsValue | undefined): Record<string, string> {
  const client_files: Record<string, string> = {};
  if (raw === undefined) return client_files;
  if (!isJcsObject(raw)) throw upstreamError("corrupt RPC transport client_files");
  for (const [k, v] of objectEntries(raw)) {
    if (typeof v !== "string") throw upstreamError(`corrupt client_files entry ${k}`);
    client_files[k] = v;
  }
  return client_files;
}

export interface DecodedTransportResult {
  readonly result: TransportInvocationResult;
  readonly client_files: Readonly<Record<string, string>>;
}

export function decodeTransportResult(raw: string): DecodedTransportResult {
  const obj = wrapTransportDecode(
    () =>
      decodeResultFrameCore(raw, {
        allowed_keys: ["outcome", "exit_code", "error", "frame", "render_entities", "client_files"],
        label: "transport response",
        outcome_exit_codes: OUTCOME_EXIT_CODES,
      }),
    (remedy) => remedy.replace("invalid RPC transport envelope: ", "invalid RPC transport response: "),
  );
  const [outcome, exit_code] = assertOutcomeConsistent(obj);
  const error = toTransportError(obj["error"]);
  const frame = toTransportFrame(obj["frame"]);
  if (outcome === "OK" && frame === undefined) throw upstreamError("invalid RPC transport response: OK outcome carries no frame");
  const entitiesRaw = obj["render_entities"];
  const client_files = parseClientFiles(obj["client_files"]);
  return {
    result: {
      outcome,
      exit_code,
      error,
      render_entities: isArrayOf(entitiesRaw) ? entitiesRaw.filter(isJcsObject) : undefined,
      frame,
    },
    client_files,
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
  if (tokenConflicts(rawInput["auth_header"], token, eq)) return null;
  const rawArgs = rawInput["args"];
  if (isJcsObject(rawArgs) && tokenConflicts(rawArgs["permit"], token, eq)) return null;
  const auth_header = presentedToken(rawInput["auth_header"]).token === null ? `Bearer ${token}` : rawInput["auth_header"];
  return JSON.stringify({ ...frame, input: { ...rawInput, auth_header } });
}

export function bindBearerToFrame(body: string, token: string | null, eq: TokenEq): string | null {
  if (token === null) return body;
  let parsed: JcsValue;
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

const cageError = (remedy: string, measured: number, ceiling: number): never => {
  throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy, culprit: "caller", measured, ceiling });
};

function enforceCage(tokens: number, tokenCeil: number, bytes: number, byteCeil: number, kind: string): void {
  if (tokens > tokenCeil)
    cageError(`${kind} payload ${tokens} tokens exceeds ${tokenCeil}; re-read with --fields or --out`, tokens, tokenCeil);
  if (bytes > byteCeil) cageError(`${kind} payload ${bytes} bytes exceeds ${byteCeil}; re-read with --fields or --out`, bytes, byteCeil);
}

const CAGE_BOUNDS: Readonly<Record<"status" | "caps" | "leaf" | "skill", readonly [number, number]>> = {
  status: [TOKEN_CAGE.L1_STATUS_TOKENS, TOKEN_CAGE.L1_STATUS_BYTES],
  caps: [TOKEN_CAGE.L2_CAPS_TOKENS, TOKEN_CAGE.L2_CAPS_BYTES],
  leaf: [TOKEN_CAGE.L3_LEAF_TOKENS, TOKEN_CAGE.L3_LEAF_BYTES],
  skill: [TOKEN_CAGE.SKILL_MD_TOKENS, TOKEN_CAGE.L3_LEAF_BYTES],
};

export const estimateTokenCountCore = (utf8Bytes: number): number => Math.ceil(utf8Bytes / 4);

export function assertTokenCage(kind: "status" | "caps" | "leaf" | "skill" | "json", utf8Bytes: number): void {
  if (kind === "json") {
    if (utf8Bytes > TOKEN_CAGE.ENVELOPE_MAX_BYTES)
      cageError(
        `json envelope ${utf8Bytes} bytes exceeds ${TOKEN_CAGE.ENVELOPE_MAX_BYTES}; re-read with --fields or --out`,
        utf8Bytes,
        TOKEN_CAGE.ENVELOPE_MAX_BYTES,
      );
    return;
  }
  const [tokCeil, byteCeil] = CAGE_BOUNDS[kind];
  enforceCage(estimateTokenCountCore(utf8Bytes), tokCeil, utf8Bytes, byteCeil, kind);
}
