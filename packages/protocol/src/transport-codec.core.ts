import {
  CLI_COMMAND_SPECS,
  CLI_FLAG_SPECS,
  TRANSPORT_FLAG_SPECS,
  positionalKeysForCore,
  specAppliesToVerb,
  specForWireKeyCore,
} from "./cli-spec.core.js";
import { validateCliFlagValueCore, validateVerbArgs } from "./cli-validate.core.js";
import type { CapcliVerb, CliFlagSpec, CliJsonSchema, TransportCommandSpec } from "./cli.types.js";
import { canonicalizeJcs, parseJcs } from "./codec.core.js";
import { TRANSPORT_HEADERS, suggestionSuffix } from "./constants.core.js";
import { assertClosedKeys, optObjValue } from "./decode.core.js";
import { CapcliDomainError, DiagCode, EXIT_CODES, contractError, createCapcliError } from "./diagnostics.core.js";
import { decodeRpcErrorPayload } from "./errors.core.js";
import { fromEntries, isArrayOf, isJcsObject, objectEntries, objectValues, stripUndefined } from "./primitives.core.js";
import type { ExitCode, JcsObject, JcsValue, RpcErrorPayload, SyncFrameShape, TransportInvocationResult } from "./wire.types.js";
import type { TransportOutcome } from "./wire.types.js";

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
  let parsed: ReturnType<typeof parseJcs>;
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

const headerSpecFor = (key: string): CliFlagSpec | undefined => CLI_FLAG_SPECS.find((spec) => spec.header_key === key);

function validatedHeaderValue(
  verb: CapcliVerb,
  key: string,
  raw: JcsValue,
  argsWire: Record<string, JcsValue>,
): readonly [string, JcsValue] | undefined {
  if (raw === null) throw contractError(`header ${JSON.stringify(key)} must not be null; omit it instead`);
  if (typeof raw !== "string") throw contractError(`header ${JSON.stringify(key)} must be a string`);
  if (key === TRANSPORT_HEADERS.TTY || key === TRANSPORT_HEADERS.EXPLICIT_FORMAT) {
    if (raw !== "0" && raw !== "1") throw contractError(`header ${JSON.stringify(key)} must be "0" or "1"`);
    return undefined;
  }
  const spec = headerSpecFor(key);
  if (spec === undefined)
    throw contractError(`unknown header ${JSON.stringify(key)}${suggestionSuffix(key, objectValues(TRANSPORT_HEADERS))}`);
  if (!specAppliesToVerb(spec, verb)) throw contractError(`flag ${spec.cli_flag} is invalid for ${verb}`);
  const value = validateCliFlagValueCore(spec, raw, verb);
  const argValue = argsWire[spec.wire_key];
  if (argValue !== undefined && canonicalizeJcs(argValue) !== canonicalizeJcs(value))
    throw contractError(`conflicting ${spec.cli_flag} argument and ${key} header; supply only one value`);
  return [spec.wire_key, value];
}

function validatedHeadersCore(
  verb: CapcliVerb,
  headers: JcsObject | undefined,
  argsWire: Record<string, JcsValue>,
): Record<string, JcsValue> {
  const rawHeaders: unknown = headers ?? {};
  if (!isJcsObject(rawHeaders)) throw contractError("headers must be an object");
  return Object.fromEntries(
    objectEntries(rawHeaders).flatMap(([key, raw]) => {
      const entry = validatedHeaderValue(verb, key, raw, argsWire);
      return entry === undefined ? [] : [entry];
    }),
  );
}

export const SYNC_ARG_KEYS_CORE: Readonly<Record<string, string>> = Object.fromEntries(
  TRANSPORT_FLAG_SPECS.map((spec) => [spec.wire_key, spec.wire_key]),
);

const UNSUPPORTED_SYNC_KEYS: Readonly<Record<"mcp" | "transport", readonly string[]>> = {
  mcp: ["plan", "allow_racy_cas", "op_id", "until", "timeout"],
  transport: ["op_id", "plan", "allow_racy_cas", "until", "timeout_ms", "progress_fd"],
};

export function allowedSyncWireKeysCore(verb: CapcliVerb, kind: string): readonly string[] {
  const keys = ["format", "fields", "budget", "after"];
  if (kind === "query") keys.push("since", "have", "repair");
  if (verb === "emit") keys.push("if_state");
  return keys;
}

export function validatedSyncValueCore(syncKey: string, raw: JcsValue, label: "_sync" | "sync"): JcsValue {
  const spec = TRANSPORT_FLAG_SPECS.find((candidate) => candidate.wire_key === syncKey);
  if (spec === undefined) throw contractError(`unknown ${label} key ${JSON.stringify(syncKey)}`);
  return validateCliFlagValueCore(spec, raw, syncKey === "if_state" ? "emit" : "query", { strict: true });
}

export interface SyncObjectSpec {
  readonly verb: CapcliVerb;
  readonly kind: string;
  readonly mode: "mcp" | "transport";
}

function assertSyncKeyKnown(spec: SyncObjectSpec, key: string): string {
  if (UNSUPPORTED_SYNC_KEYS[spec.mode].includes(key))
    throw contractError(`unsupported ${spec.mode === "mcp" ? "_sync" : "sync"} key ${JSON.stringify(key)}`);
  if (spec.mode === "transport") {
    if (SYNC_ARG_KEYS_CORE[key] === undefined)
      throw contractError(`unknown sync key ${JSON.stringify(key)}${suggestionSuffix(key, Object.keys(SYNC_ARG_KEYS_CORE))}`);
    return key;
  }
  const allowed = allowedSyncWireKeysCore(spec.verb, spec.kind);
  if (!allowed.includes(key))
    throw contractError(`unknown _sync key ${JSON.stringify(key)} for ${spec.verb}${suggestionSuffix(key, allowed)}`);
  return SYNC_ARG_KEYS_CORE[key] ?? key;
}

export function validateSyncObjectCore(spec: SyncObjectSpec, rawSync: unknown): Record<string, JcsValue> {
  const label = spec.mode === "mcp" ? "_sync" : "sync";
  if (spec.mode === "mcp" && rawSync === undefined) return {};
  if (spec.mode === "mcp" && rawSync === null) throw contractError("_sync must not be null; omit it instead");
  const raw = rawSync ?? {};
  if (!isJcsObject(raw)) throw contractError(`${label} must be an object`);
  const sync: Record<string, JcsValue> = {};
  for (const [key, value] of objectEntries(raw)) {
    if (spec.mode === "transport" && value === undefined) continue;
    if (value === null) throw contractError(`${label}.${key} must not be null; omit it instead`);
    const syncKey = assertSyncKeyKnown(spec, key);
    sync[syncKey] = validatedSyncValueCore(syncKey, value, label);
  }
  return sync;
}

export function mergeSyncArgsCore(
  sync: Record<string, JcsValue>,
  validatedArgs: Record<string, JcsValue>,
  mode: "mcp" | "transport",
): { readonly args: Record<string, JcsValue>; readonly sync: Record<string, JcsValue> } {
  const label = mode === "mcp" ? "_sync" : "sync";
  const merged: Record<string, JcsValue> = { ...sync };
  const args: Record<string, JcsValue> = mode === "mcp" ? {} : validatedArgs;
  const entries: readonly (readonly [string, JcsValue])[] =
    mode === "mcp"
      ? objectEntries(validatedArgs)
      : objectEntries(SYNC_ARG_KEYS_CORE).flatMap(([argKey]) => {
          const raw = validatedArgs[argKey];
          return raw === undefined ? [] : [[argKey, raw] as const];
        });
  for (const [key, raw] of entries) {
    const syncKey = SYNC_ARG_KEYS_CORE[key];
    if (syncKey === undefined) {
      args[key] = raw;
      continue;
    }
    const value = validatedSyncValueCore(syncKey, raw, label);
    const existing = merged[syncKey];
    if (existing !== undefined && canonicalizeJcs(existing) !== canonicalizeJcs(value))
      throw contractError(`conflicting ${key} argument and ${label}.${mode === "mcp" ? key : syncKey}; supply only one value`);
    merged[syncKey] = value;
  }
  return { args, sync: merged };
}

function assertKnownArgKey(verb: CapcliVerb, key: string, allowed: ReadonlySet<string>): void {
  if (allowed.has(key)) return;
  const elsewhere = CLI_FLAG_SPECS.find((spec) => spec.wire_key === key && spec.cli_only !== true);
  if (elsewhere !== undefined) throw contractError(`flag ${elsewhere.cli_flag} is invalid for ${verb}`);
  throw contractError(`unknown ${verb} argument ${JSON.stringify(key)}${suggestionSuffix(key, [...allowed])}`);
}

const assertArgNotNull = (verb: CapcliVerb, key: string, raw: JcsValue | undefined): void => {
  if (raw === null) throw contractError(`${verb} argument ${JSON.stringify(key)} must not be null; omit it instead`);
};

function validatedWireValue(verb: CapcliVerb, key: string, raw: JcsValue, positional_keys: ReadonlySet<string>): JcsValue {
  const spec = specForWireKeyCore(verb, key);
  if (spec !== undefined && !positional_keys.has(key)) return validateCliFlagValueCore(spec, raw, verb, { strict: true });
  if (typeof raw !== "string" || raw.length === 0)
    throw contractError(`${verb} argument ${JSON.stringify(key)} must be a non-empty string`);
  return spec === undefined ? raw : validateCliFlagValueCore(spec, raw, verb, { strict: true });
}

export interface WireArgsSpec {
  readonly allowed_keys: ReadonlySet<string>;
  readonly skip_keys: readonly string[];
  readonly known_first: boolean;
}

export function validateWireArgsCore(verb: CapcliVerb, rawArgs: JcsObject, spec: WireArgsSpec): Record<string, JcsValue> {
  if (spec.known_first) {
    for (const key of Object.keys(rawArgs)) {
      assertKnownArgKey(verb, key, spec.allowed_keys);
      assertArgNotNull(verb, key, rawArgs[key]);
    }
  }
  const positional_keys = new Set(positionalKeysForCore(verb));
  const wire: Record<string, JcsValue> = {};
  for (const [key, raw] of objectEntries(rawArgs)) {
    if (!spec.known_first) assertKnownArgKey(verb, key, spec.allowed_keys);
    if (spec.skip_keys.includes(key)) continue;
    if (!spec.known_first) assertArgNotNull(verb, key, raw);
    if (spec.known_first && raw === undefined) continue;
    wire[key] = validatedWireValue(verb, key, raw, positional_keys);
  }
  return wire;
}

export interface HelpOnlySpec {
  readonly mode: "mcp" | "transport";
  readonly args: JcsObject;
  readonly sync_keys: readonly string[];
  readonly header_keys: readonly string[];
}

export function assertHelpOnlyWireCore(verb: CapcliVerb, spec: HelpOnlySpec): void {
  const allowedArgs: ReadonlySet<string> = new Set(["help", "format", "budget", "after", ...(spec.mode === "mcp" ? ["_sync"] : [])]);
  const extraArg = Object.keys(spec.args).find((key) => !allowedArgs.has(key) && spec.args[key] !== false);
  const extraHeader = spec.header_keys.find((key) => key !== TRANSPORT_HEADERS.TTY && key !== TRANSPORT_HEADERS.EXPLICIT_FORMAT);
  const extraSync = spec.sync_keys.find((key) => key !== "format" && key !== "budget" && key !== "after");
  const label = spec.mode === "mcp" ? "_sync" : "sync";
  const offender = extraArg ?? extraHeader ?? (extraSync !== undefined ? `${label}.${extraSync}` : undefined);
  if (offender !== undefined)
    throw contractError(
      `--help must be the only action flag besides --format for ${verb}; remove ${offender}; page help with ${label}.after and ${label}.budget`,
    );
}

const REQUIRED_FIRST_POSITIONAL_VERBS: readonly CapcliVerb[] = ["query", "permit", "data", "emit"];

function transportPositional(verb: CapcliVerb, args: JcsObject): readonly string[] {
  const positional: string[] = [];
  let gap = false;
  for (const key of positionalKeysForCore(verb)) {
    const value = args[key];
    if (value === undefined) {
      gap = true;
      continue;
    }
    if (gap) {
      if (positional.length === 0 && REQUIRED_FIRST_POSITIONAL_VERBS.includes(verb)) return [];
      throw contractError(`missing positional argument before ${JSON.stringify(key)} for ${verb}`);
    }
    if (typeof value === "string" && value.length > 0) positional.push(value);
  }
  return positional;
}

export interface TransportArgsInput {
  readonly args: JcsObject;
  readonly sync?: unknown;
  readonly headers?: JcsObject | undefined;
}

export function validateTransportArgs(verb: CapcliVerb, input: TransportArgsInput): Record<string, JcsValue> {
  if (!isJcsObject(input.args)) throw contractError(`${verb} arguments must be an object`);
  const allowed_keys = new Set([
    ...positionalKeysForCore(verb),
    ...CLI_FLAG_SPECS.filter((spec) => spec.cli_only !== true && specAppliesToVerb(spec, verb)).map((spec) => spec.wire_key),
  ]);
  const argsWire = validateWireArgsCore(verb, input.args, { allowed_keys, skip_keys: [], known_first: true });
  const headerWire = validatedHeadersCore(verb, input.headers, argsWire);
  const sync = mergeSyncArgsCore(validateSyncObjectCore({ verb, kind: "", mode: "transport" }, input.sync), argsWire, "transport").sync;
  if (input.args["help"] === true) {
    const rawSync: unknown = input.sync ?? {};
    assertHelpOnlyWireCore(verb, {
      mode: "transport",
      args: input.args,
      sync_keys: isJcsObject(rawSync) ? Object.keys(rawSync) : [],
      header_keys: Object.keys(input.headers ?? {}),
    });
    return sync;
  }
  if (verb === "emit" && input.args["fixture"] !== undefined && input.args["payload"] !== undefined)
    throw contractError("cannot supply both explicit payload and --fixture; payload comes from the fixture");
  const wire: JcsObject = { ...headerWire, ...argsWire };
  validateVerbArgs(verb, transportPositional(verb, input.args), wire);
  return sync;
}

export interface McpArgsResult {
  readonly args: Record<string, JcsValue>;
  readonly sync: Record<string, JcsValue>;
}

export function validateMcpArgsCore(verb: CapcliVerb, arg_keys: readonly string[], kind: string, rawArgs: JcsObject): McpArgsResult {
  const sync = validateSyncObjectCore({ verb, kind, mode: "mcp" }, rawArgs["_sync"]);
  const validated = validateWireArgsCore(verb, rawArgs, {
    allowed_keys: new Set([...arg_keys, "_sync"]),
    skip_keys: ["_sync"],
    known_first: false,
  });
  if (validated["help"] === true)
    assertHelpOnlyWireCore(verb, { mode: "mcp", args: rawArgs, sync_keys: Object.keys(sync), header_keys: [] });
  return mergeSyncArgsCore(sync, validated, "mcp");
}

const PROP_DESCRIPTIONS: Readonly<Record<string, string>> = {
  format: "output format; honored: json returns JSON text, compact/human return text (same as _sync.format)",
  help: "paged verb help; only action flag besides format; page with _sync.after=<line offset> and _sync.budget=<tokens>",
  budget: "sync frame token budget, integer 1..500 (same as _sync.budget)",
  fields: "selected fields as string[] (same as _sync.fields)",
  params:
    "query params as a JSON object string; params.limit is an integer 1..200; reserved cursor/cursor_priority/offset/after/scope_key/cut_key rejected",
  payload: "emit payload as a JSON object string",
};
const toPropSchema = (spec: CliFlagSpec): CliJsonSchema => ({
  type: spec.integer === true ? "integer" : spec.kind === "string_list" ? "array" : spec.kind,
  description: PROP_DESCRIPTIONS[spec.wire_key] ?? spec.description,
  ...(spec.kind === "string_list" ? { items: { type: "string" } } : {}),
  ...(spec.enum_values !== undefined ? { enum: spec.enum_values } : {}),
});
export function buildTransportCommands(): readonly TransportCommandSpec[] {
  return CLI_COMMAND_SPECS.filter((c) => c.kind === "query" || c.kind === "mutate").map((cmd) => {
    const props: Record<string, CliJsonSchema> = fromEntries([
      ...cmd.positional_keys
        .filter((k) => k !== "arg" || cmd.verb === "permit" || cmd.verb === "data")
        .map((k): readonly [string, CliJsonSchema] => [k, { type: "string", description: PROP_DESCRIPTIONS[k] ?? `${cmd.verb} ${k}` }]),
      ...CLI_FLAG_SPECS.filter((f) => f.cli_only !== true && f.wire_only !== true && specAppliesToVerb(f, cmd.verb)).map(
        (f) => [f.wire_key, toPropSchema(f)] as const,
      ),
    ]);
    return {
      name: cmd.verb,
      kind: cmd.kind === "mutate" ? "mutate" : "query",
      description: cmd.description,
      input_schema: { type: "object", properties: props, required: cmd.required_wire_keys, additionalProperties: false },
      require_op_id: false,
      arg_keys: Object.keys(props),
    };
  });
}
