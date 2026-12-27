import { DiagCode, createCapcliError } from "./diagnostics.core.js";
import { isArrayOf, isJcsObject, pickOneOf } from "./object.core.js";
import { suggestionSuffix } from "./suggest.core.js";
import type { DiagnosticCode, JcsObject, JcsValue, SqlScalar } from "./wire.types.js";

const decodeFail = (message: string, code: DiagnosticCode = DiagCode.E_CONTRACT_VIOLATION): never => {
  throw createCapcliError({ code, remedy: message, culprit: code === DiagCode.E_SCHEMA_DRIFT ? "engine" : "caller" });
};

export function reqStr(rec: JcsObject, key: string): string {
  const value = rec[key];
  if (typeof value !== "string") return decodeFail(`${key} must be a string`);
  return value;
}

export function optStr(rec: JcsObject, key: string): string | undefined {
  if (rec[key] === undefined) return undefined;
  return reqStr(rec, key);
}

export function reqNonEmptyStr(rec: JcsObject, key: string): string {
  const value = reqStr(rec, key);
  if (value.length === 0) return decodeFail(`${key} must be a non-empty string`);
  return value;
}

export function reqNum(rec: JcsObject, key: string): number {
  const value = rec[key];
  if (typeof value !== "number" || !Number.isFinite(value) || Object.is(value, -0)) return decodeFail(`${key} must be a finite number`);
  return value;
}

export function optNum(rec: JcsObject, key: string): number | undefined {
  if (rec[key] === undefined) return undefined;
  return reqNum(rec, key);
}

export function reqPosInt(rec: JcsObject, key: string): number {
  const value = reqNum(rec, key);
  if (!Number.isSafeInteger(value) || value < 1) return decodeFail(`${key} must be a positive integer`);
  return value;
}

export function reqNonNegInt(rec: JcsObject, key: string): number {
  const value = reqNum(rec, key);
  if (!Number.isSafeInteger(value) || value < 0) return decodeFail(`${key} must be a non-negative integer`);
  return value;
}

export function reqBool(rec: JcsObject, key: string): boolean {
  const value = rec[key];
  if (typeof value !== "boolean") return decodeFail(`${key} must be a boolean`);
  return value;
}

export function reqStrArr(rec: JcsObject, key: string): readonly string[] {
  const value = rec[key];
  if (!isArrayOf(value) || !value.every((item): item is string => typeof item === "string"))
    return decodeFail(`${key} must be a string array`);
  return value;
}

const enumHitOrFail = <T extends string>(value: string, key: string, values: readonly T[]): T => {
  const hit = pickOneOf(values, value);
  if (hit === undefined) return decodeFail(`${key} must be one of: ${values.join(", ")}`);
  return hit;
};

export function reqEnum<T extends string>(rec: JcsObject, key: string, values: readonly T[]): T {
  return enumHitOrFail(reqStr(rec, key), key, values);
}

export function optEnum<T extends string>(rec: JcsObject, key: string, values: readonly T[]): T | undefined {
  const value = optStr(rec, key);
  return value === undefined ? undefined : enumHitOrFail(value, key, values);
}

export function reqPlainObj(rec: JcsObject, key: string): JcsObject {
  const value = rec[key];
  if (!isJcsObject(value)) return decodeFail(`${key} must be a plain object`);
  return value;
}

export function optPlainObj(rec: JcsObject, key: string): JcsObject | undefined {
  if (rec[key] === undefined) return undefined;
  return reqPlainObj(rec, key);
}

export type ClosedKeysStyle = "key" | "field" | "key-suggest" | "sig";

export interface AssertClosedKeysOptions {
  readonly style?: ClosedKeysStyle | undefined;
  readonly code?: DiagnosticCode | undefined;
}

export function assertClosedKeys(obj: JcsObject, allowed: readonly string[], label: string, opts: AssertClosedKeysOptions = {}): void {
  const style = opts.style ?? "key";
  for (const key of Object.keys(obj)) {
    if (allowed.includes(key)) continue;
    if (style === "sig")
      decodeFail(`${label} has unknown field ${JSON.stringify(key)}; closed schema allows only: ${allowed.join(", ")}`, opts.code);
    if (style === "field") decodeFail(`unknown ${label} field ${JSON.stringify(key)}`, opts.code);
    if (style === "key-suggest") decodeFail(`unknown ${label} key ${JSON.stringify(key)}${suggestionSuffix(key, allowed)}`, opts.code);
    decodeFail(`unknown ${label} key ${JSON.stringify(key)}`, opts.code);
  }
}

export function assertJcsObject(value: unknown): JcsObject {
  if (!isJcsObject(value)) return decodeFail("expected JCS object payload");
  return value;
}

export function reqObjectValueCore(raw: unknown, label: string): JcsObject {
  if (!isJcsObject(raw)) return decodeFail(`${label} must be an object`);
  return raw;
}

export function optObjectValueCore(raw: unknown, label: string): JcsObject | undefined {
  if (raw === undefined) return undefined;
  return reqObjectValueCore(raw, label);
}

export interface ReqStrFieldOpts {
  readonly nonEmpty?: boolean | undefined;
  readonly article?: boolean | undefined;
}

const strFieldValue = (value: JcsValue | undefined, label: string, opts: ReqStrFieldOpts): string => {
  if (typeof value !== "string" || (opts.nonEmpty === true && value.length === 0))
    return decodeFail(`${label} must be ${opts.article === false ? "" : "a "}${opts.nonEmpty === true ? "non-empty " : ""}string`);
  return value;
};

export function reqStrField(rec: JcsObject, key: string, label: string, opts: ReqStrFieldOpts = {}): string {
  return strFieldValue(rec[key], label, opts);
}

export interface OptStrFieldOpts {
  readonly nonEmpty?: boolean | undefined;
  readonly article?: boolean | undefined;
  readonly nullable?: boolean | undefined;
  readonly nullMessage?: string | undefined;
}

export function optStrField(rec: JcsObject, key: string, label: string, opts: OptStrFieldOpts = {}): string | undefined {
  const value = rec[key];
  if (value === undefined || (opts.nullable === true && value === null)) return undefined;
  if (value === null && opts.nullMessage !== undefined) return decodeFail(opts.nullMessage);
  return strFieldValue(value, label, opts);
}

export function reqBoolField(rec: JcsObject, key: string, label: string, article = false): boolean {
  const value = rec[key];
  if (typeof value !== "boolean") return decodeFail(`${label} must be ${article ? "a " : ""}boolean`);
  return value;
}

export function optBoolField(rec: JcsObject, key: string, label: string, article = false): boolean | undefined {
  if (rec[key] === undefined) return undefined;
  return reqBoolField(rec, key, label, article);
}

export function reqEnumField<T extends string>(rec: JcsObject, key: string, modes: readonly T[], label: string): T {
  const raw = rec[key];
  const hit = typeof raw === "string" ? pickOneOf(modes, raw) : undefined;
  if (hit === undefined) return decodeFail(`invalid ${label} ${JSON.stringify(raw)}; valid values: ${modes.join("|")}`);
  return hit;
}

export function optNonNegNumField(rec: JcsObject, key: string, label: string): number | undefined {
  const value = rec[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return decodeFail(`${label} must be a non-negative number`);
  return value;
}

export function optIntField(rec: JcsObject, key: string, label: string, min: number): number | undefined {
  const value = rec[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) return decodeFail(`${label} must be an integer >= ${min}`);
  return value;
}

export function reqSqlStr(v: SqlScalar | undefined, key?: string): string {
  if (typeof v !== "string") return decodeFail(`corrupt sqlite text column${key === undefined ? "" : ` ${key}`}`, DiagCode.E_SCHEMA_DRIFT);
  return v;
}

export function reqSqlNum(v: SqlScalar | undefined, key?: string): number {
  if (typeof v !== "number" || !Number.isFinite(v))
    return decodeFail(`corrupt sqlite numeric column${key === undefined ? "" : ` ${key}`}`, DiagCode.E_SCHEMA_DRIFT);
  return v;
}

export function reqSqlBlob(v: SqlScalar | undefined, key?: string): Uint8Array {
  if (!(v instanceof Uint8Array))
    return decodeFail(`corrupt sqlite blob column${key === undefined ? "" : ` ${key}`}`, DiagCode.E_SCHEMA_DRIFT);
  return v;
}

const parseJsonTyped: (raw: string) => JcsValue = JSON.parse;

export function parseJsonValue(raw: string): JcsValue {
  return parseJsonTyped(raw);
}

export function assertJsonText(raw: string): void {
  parseJsonTyped(raw);
}

export function parseJsonString(raw: string): string {
  const value = parseJsonTyped(raw);
  if (typeof value !== "string") return decodeFail("expected JSON string");
  return value;
}

const MAX_JSON_DEPTH = 64;

interface JsonFrame {
  readonly keys: Set<string> | null;
  expectKey: boolean;
}

const scanStringEnd = (raw: string, pos: number): number => {
  if (pos >= raw.length) return decodeFail(`invalid JSON at ${pos}: unterminated string`);
  const ch = raw[pos] ?? "";
  if (ch === '"') return pos + 1;
  if (ch === "\\") return scanStringEnd(raw, pos + 2);
  if (ch < " ") return decodeFail(`invalid JSON at ${pos}: control character in string`);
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
  if (top.keys.has(key)) decodeFail(`duplicate JSON key $.${[...st.path, key].join(".")}`);
  top.keys.add(key);
  return { st: { ...st, path: [...st.path, key] }, pos: end };
};

const scanOpen = (st: JsonScanState, ch: string, pos: number): JsonScanStep => {
  if (st.stack.length >= MAX_JSON_DEPTH) decodeFail(`invalid JSON: depth exceeds ${MAX_JSON_DEPTH}`);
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
