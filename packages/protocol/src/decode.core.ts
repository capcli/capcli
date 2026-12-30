import { DiagCode, createCapcliError } from "./diagnostics.core.js";
import { isArrayOf, isJcsObject, objectEntries, pickOneOf } from "./object.core.js";
import { suggestionSuffix } from "./suggest.core.js";
import type { Culprit, DiagnosticCode, JcsObject, JcsValue, SqlScalar } from "./wire.types.js";

export type DecodeFail = (message: string) => never;

export interface DecodeOpts {
  readonly label?: string | undefined;
  readonly code?: DiagnosticCode | undefined;
  readonly culprit?: Culprit | undefined;
  readonly fail?: DecodeFail | undefined;
}

export interface OptStrOpts extends DecodeOpts {
  readonly nonEmpty?: boolean | undefined;
  readonly nullable?: boolean | undefined;
  readonly nullMessage?: string | undefined;
}

export interface IntDecodeOpts extends DecodeOpts {
  readonly min?: number | undefined;
  readonly max?: number | undefined;
}

const failWith = (opts: DecodeOpts, message: string): never => {
  if (opts.fail !== undefined) return opts.fail(message);
  const code = opts.code ?? DiagCode.E_CONTRACT_VIOLATION;
  throw createCapcliError({
    code,
    remedy: message,
    culprit: opts.culprit ?? (code === DiagCode.E_SCHEMA_DRIFT ? "engine" : "caller"),
  });
};

const labelOf = (key: string, opts: DecodeOpts): string => opts.label ?? key;

export function optField<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  const out: { [P in K]?: V } = {};
  if (value !== undefined) Object.defineProperty(out, key, { value, enumerable: true });
  return out;
}

export function reqStr(rec: JcsObject, key: string, opts: DecodeOpts = {}): string {
  const value = rec[key];
  if (typeof value !== "string") return failWith(opts, `${labelOf(key, opts)} must be a string`);
  return value;
}

export function optStr(rec: JcsObject, key: string, opts: OptStrOpts = {}): string | undefined {
  const value = rec[key];
  if (value === undefined || (opts.nullable === true && value === null)) return undefined;
  if (value === null && opts.nullMessage !== undefined) return failWith(opts, opts.nullMessage);
  const label = labelOf(key, opts);
  if (typeof value !== "string" || (opts.nonEmpty === true && value.length === 0))
    return failWith(opts, `${label} must be a ${opts.nonEmpty === true ? "non-empty " : ""}string`);
  return value;
}

export function reqNonEmptyStr(rec: JcsObject, key: string, opts: DecodeOpts = {}): string {
  const value = rec[key];
  if (typeof value !== "string" || value.length === 0) return failWith(opts, `${labelOf(key, opts)} must be a non-empty string`);
  return value;
}

export function reqNum(rec: JcsObject, key: string, opts: DecodeOpts = {}): number {
  const value = rec[key];
  if (typeof value !== "number" || !Number.isFinite(value) || Object.is(value, -0))
    return failWith(opts, `${labelOf(key, opts)} must be a finite number`);
  return value;
}

export function optNum(rec: JcsObject, key: string, opts: DecodeOpts = {}): number | undefined {
  if (rec[key] === undefined) return undefined;
  return reqNum(rec, key, opts);
}

export function reqInt(rec: JcsObject, key: string, opts: IntDecodeOpts = {}): number {
  const label = labelOf(key, opts);
  const value = rec[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || Object.is(value, -0))
    return failWith(opts, `${label} must be an integer`);
  if (opts.min !== undefined && value < opts.min) return failWith(opts, `${label} must be an integer >= ${opts.min}`);
  if (opts.max !== undefined && value > opts.max) return failWith(opts, `${label} must be an integer <= ${opts.max}`);
  return value;
}

export function optInt(rec: JcsObject, key: string, opts: IntDecodeOpts = {}): number | undefined {
  if (rec[key] === undefined) return undefined;
  return reqInt(rec, key, opts);
}

export function reqNonNegInt(rec: JcsObject, key: string, opts: DecodeOpts = {}): number {
  const value = reqNum(rec, key, opts);
  if (!Number.isSafeInteger(value) || value < 0) return failWith(opts, `${labelOf(key, opts)} must be a non-negative integer`);
  return value;
}

export function reqBool(rec: JcsObject, key: string, opts: DecodeOpts = {}): boolean {
  const value = rec[key];
  if (typeof value !== "boolean") return failWith(opts, `${labelOf(key, opts)} must be a boolean`);
  return value;
}

export function optBool(rec: JcsObject, key: string, opts: DecodeOpts = {}): boolean | undefined {
  if (rec[key] === undefined) return undefined;
  return reqBool(rec, key, opts);
}

export function reqStrArr(rec: JcsObject, key: string, opts: DecodeOpts = {}): readonly string[] {
  const value = rec[key];
  if (!isArrayOf(value) || !value.every((item): item is string => typeof item === "string"))
    return failWith(opts, `${labelOf(key, opts)} must be a string array`);
  return value;
}

export function optStrArr(rec: JcsObject, key: string, opts: DecodeOpts = {}): readonly string[] | undefined {
  if (rec[key] === undefined) return undefined;
  return reqStrArr(rec, key, opts);
}

export function reqObjArr(rec: JcsObject, key: string, opts: DecodeOpts = {}): readonly JcsObject[] {
  const value = rec[key];
  if (!isArrayOf(value) || !value.every(isJcsObject)) return failWith(opts, `${labelOf(key, opts)} must be object[]`);
  return value;
}

export function reqRecordOf(rec: JcsObject, key: string, opts: DecodeOpts = {}): readonly (readonly [string, JcsObject])[] {
  return objectEntries(reqObj(rec, key, opts)).map(([entryKey, value]) => {
    if (!isJcsObject(value)) return failWith(opts, `${labelOf(key, opts)}.${entryKey} must be a plain object`);
    return [entryKey, value] as const;
  });
}

const enumHitOrFail = <T extends string>(value: string, key: string, values: readonly T[], opts: DecodeOpts): T => {
  const hit = pickOneOf(values, value);
  if (hit === undefined) return failWith(opts, `${labelOf(key, opts)} must be one of: ${values.join(", ")}`);
  return hit;
};

export function reqEnum<T extends string>(rec: JcsObject, key: string, values: readonly T[], opts: DecodeOpts = {}): T {
  return enumHitOrFail(reqStr(rec, key, opts), key, values, opts);
}

export function optEnum<T extends string>(rec: JcsObject, key: string, values: readonly T[], opts: DecodeOpts = {}): T | undefined {
  const value = optStr(rec, key, opts);
  return value === undefined ? undefined : enumHitOrFail(value, key, values, opts);
}

export function reqObj(rec: JcsObject, key: string, opts: DecodeOpts = {}): JcsObject {
  const value = rec[key];
  if (!isJcsObject(value)) return failWith(opts, `${labelOf(key, opts)} must be a plain object`);
  return value;
}

export function optObj(rec: JcsObject, key: string, opts: DecodeOpts = {}): JcsObject | undefined {
  if (rec[key] === undefined) return undefined;
  return reqObj(rec, key, opts);
}

export function reqObjValue(raw: unknown, label: string, opts: DecodeOpts = {}): JcsObject {
  if (!isJcsObject(raw)) return failWith(opts, `${label} must be an object`);
  return raw;
}

export function optObjValue(raw: unknown, label: string, opts: DecodeOpts = {}): JcsObject | undefined {
  if (raw === undefined) return undefined;
  return reqObjValue(raw, label, opts);
}

export type ClosedKeysStyle = "key" | "field" | "key-suggest" | "sig";

export interface AssertClosedKeysOptions {
  readonly style?: ClosedKeysStyle | undefined;
  readonly code?: DiagnosticCode | undefined;
  readonly fail?: DecodeFail | undefined;
}

export function assertClosedKeys(obj: JcsObject, allowed: readonly string[], label: string, opts: AssertClosedKeysOptions = {}): void {
  const style = opts.style ?? "key";
  const decodeOpts: DecodeOpts = { code: opts.code, fail: opts.fail };
  for (const key of Object.keys(obj)) {
    if (allowed.includes(key)) continue;
    if (style === "sig")
      failWith(decodeOpts, `${label} has unknown field ${JSON.stringify(key)}; closed schema allows only: ${allowed.join(", ")}`);
    if (style === "field") failWith(decodeOpts, `unknown ${label} field ${JSON.stringify(key)}`);
    if (style === "key-suggest") failWith(decodeOpts, `unknown ${label} key ${JSON.stringify(key)}${suggestionSuffix(key, allowed)}`);
    failWith(decodeOpts, `unknown ${label} key ${JSON.stringify(key)}`);
  }
}

export function assertJcsObject(value: unknown, opts: DecodeOpts = {}): JcsObject {
  if (!isJcsObject(value)) return failWith(opts, "expected JCS object payload");
  return value;
}

export function reqSqlStr(v: SqlScalar | undefined, key?: string): string {
  if (typeof v !== "string")
    return failWith({ code: DiagCode.E_SCHEMA_DRIFT }, `corrupt sqlite text column${key === undefined ? "" : ` ${key}`}`);
  return v;
}

export function reqSqlNum(v: SqlScalar | undefined, key?: string): number {
  if (typeof v !== "number" || !Number.isFinite(v))
    return failWith({ code: DiagCode.E_SCHEMA_DRIFT }, `corrupt sqlite numeric column${key === undefined ? "" : ` ${key}`}`);
  return v;
}

export function reqSqlBlob(v: SqlScalar | undefined, key?: string): Uint8Array {
  if (!(v instanceof Uint8Array))
    return failWith({ code: DiagCode.E_SCHEMA_DRIFT }, `corrupt sqlite blob column${key === undefined ? "" : ` ${key}`}`);
  return v;
}

const parseJsonTyped: (raw: string) => JcsValue = JSON.parse;

const assertFiniteJsonNumbers = (value: JcsValue): void => {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Object.is(value, -0)) failWith({}, "invalid JSON number");
    return;
  }
  if (isArrayOf<JcsValue>(value)) {
    for (const item of value) assertFiniteJsonNumbers(item);
    return;
  }
  if (isJcsObject(value)) for (const item of Object.values(value)) assertFiniteJsonNumbers(item);
};

export function parseJsonTrustedValue(raw: string): JcsValue {
  return parseJsonTyped(raw);
}

export function parseJsonValue(raw: string): JcsValue {
  assertNoDuplicateJsonKeys(raw);
  const value = parseJsonTyped(raw);
  assertFiniteJsonNumbers(value);
  return value;
}

export function assertJsonText(raw: string): void {
  parseJsonValue(raw);
}

function parseJsonString(raw: string): string {
  const value = parseJsonTyped(raw);
  if (typeof value !== "string") return failWith({}, "expected JSON string");
  return value;
}

const MAX_JSON_DEPTH = 64;

interface JsonFrame {
  readonly keys: Set<string> | null;
  expectKey: boolean;
}

const scanStringEnd = (raw: string, pos: number): number => {
  if (pos >= raw.length) return failWith({}, `invalid JSON at ${pos}: unterminated string`);
  const ch = raw[pos] ?? "";
  if (ch === '"') return pos + 1;
  if (ch === "\\") return scanStringEnd(raw, pos + 2);
  if (ch < " ") return failWith({}, `invalid JSON at ${pos}: control character in string`);
  return scanStringEnd(raw, pos + 1);
};

interface JsonScanState {
  readonly raw: string;
  readonly stack: readonly JsonFrame[];
  readonly path: readonly string[];
}

interface JsonScanStep {
  readonly st: JsonScanState;
  readonly pos: number;
}

const topFrame = (st: JsonScanState): JsonFrame | undefined => st.stack[st.stack.length - 1];

const scanStringToken = (st: JsonScanState, pos: number): JsonScanStep => {
  const end = scanStringEnd(st.raw, pos + 1);
  const top = topFrame(st);
  if (top === undefined || top.keys === null || !top.expectKey) return { st, pos: end };
  const key: string = parseJsonString(st.raw.slice(pos, end));
  if (top.keys.has(key)) failWith({}, `duplicate JSON key $.${[...st.path, key].join(".")}`);
  top.keys.add(key);
  return { st: { ...st, path: [...st.path, key] }, pos: end };
};

const scanOpen = (st: JsonScanState, ch: string, pos: number): JsonScanStep => {
  if (st.stack.length >= MAX_JSON_DEPTH) failWith({}, `invalid JSON: depth exceeds ${MAX_JSON_DEPTH}`);
  const frame: JsonFrame = { keys: ch === "{" ? new Set<string>() : null, expectKey: ch === "{" };
  return { st: { ...st, stack: [...st.stack, frame] }, pos: pos + 1 };
};

const scanClose = (st: JsonScanState, _ch: string, pos: number): JsonScanStep => {
  const stack = st.stack.slice(0, -1);
  return { st: { ...st, stack, path: st.path.length > stack.length ? st.path.slice(0, -1) : st.path }, pos: pos + 1 };
};

const scanSep = (st: JsonScanState, ch: string, pos: number): JsonScanStep => {
  const top = topFrame(st);
  if (top !== undefined && top.keys !== null) top.expectKey = ch === ",";
  const path = ch === "," && st.path.length > st.stack.length ? st.path.slice(0, -1) : st.path;
  return { st: { ...st, path }, pos: pos + 1 };
};

const SCAN_HANDLERS: Readonly<Record<string, (st: JsonScanState, ch: string, pos: number) => JsonScanStep>> = {
  '"': (st, _ch, pos) => scanStringToken(st, pos),
  "{": scanOpen,
  "[": scanOpen,
  "}": scanClose,
  "]": scanClose,
  ",": scanSep,
  ":": scanSep,
};

export function assertNoDuplicateJsonKeys(raw: string): void {
  let st: JsonScanState = { raw, stack: [], path: [] };
  let pos = 0;
  while (pos < raw.length) {
    const ch = raw[pos] ?? "";
    const handler = SCAN_HANDLERS[ch];
    if (handler === undefined) {
      pos += 1;
    } else {
      const step = handler(st, ch, pos);
      st = step.st;
      pos = step.pos;
    }
  }
}
