import { DiagCode, createCapcliError } from "./diagnostics.core.js";
import { fromEntries, isArrayOf, isJcsObject, mapRecordValuesCore, objectEntries, pickOneOf } from "./object.core.js";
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

const reqTyped = <T extends JcsValue>(
  rec: JcsObject,
  key: string,
  opts: DecodeOpts,
  typeName: string,
  guard: (value: JcsValue) => value is T,
): T => {
  const value = rec[key];
  if (value === undefined || !guard(value)) return failWith(opts, `${labelOf(key, opts)} must be a ${typeName}`);
  return value;
};

export function reqStr(rec: JcsObject, key: string, opts: DecodeOpts = {}): string {
  return reqTyped(rec, key, opts, "string", (value): value is string => typeof value === "string");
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
  return reqTyped(rec, key, opts, "boolean", (value): value is boolean => typeof value === "boolean");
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

export interface AssertClosedKeysOptions {
  readonly code?: DiagnosticCode | undefined;
  readonly fail?: DecodeFail | undefined;
}

export function assertClosedKeys(obj: JcsObject, allowed: readonly string[], label: string, opts: AssertClosedKeysOptions = {}): void {
  for (const key of Object.keys(obj)) {
    if (allowed.includes(key)) continue;
    const allows = allowed.length === 0 ? "closed schema allows no keys" : `closed schema allows only: ${allowed.join(", ")}`;
    failWith(opts, `unknown ${label} key ${JSON.stringify(key)}${suggestionSuffix(key, allowed)}; ${allows}`);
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

export interface StructFieldBase {
  readonly optional?: boolean | undefined;
  readonly nullable?: boolean | undefined;
  readonly label?: string | undefined;
}

export type StructFieldSpec =
  | (StructFieldBase & { readonly kind: "string"; readonly non_empty?: boolean | undefined })
  | (StructFieldBase & { readonly kind: "int"; readonly min?: number | undefined; readonly max?: number | undefined })
  | (StructFieldBase & { readonly kind: "number"; readonly min?: number | undefined; readonly max?: number | undefined })
  | (StructFieldBase & { readonly kind: "boolean" })
  | (StructFieldBase & { readonly kind: "enum"; readonly values: readonly string[] })
  | (StructFieldBase & { readonly kind: "array"; readonly items: StructFieldSpec })
  | (StructFieldBase & { readonly kind: "struct"; readonly fields: StructSpec })
  | (StructFieldBase & { readonly kind: "record"; readonly values: StructFieldSpec })
  | (StructFieldBase & { readonly kind: "object" })
  | (StructFieldBase & { readonly kind: "jcs" })
  | (StructFieldBase & {
      readonly kind: "custom";
      readonly decode: (value: JcsValue, label: string, fail: DecodeFail) => unknown;
    });

export type StructSpec = Readonly<Record<string, StructFieldSpec>>;

type StructFieldValue<F> = F extends { readonly kind: "string" }
  ? string
  : F extends { readonly kind: "int" | "number" }
    ? number
    : F extends { readonly kind: "boolean" }
      ? boolean
      : F extends { readonly kind: "enum"; readonly values: readonly (infer V)[] }
        ? V
        : F extends { readonly kind: "array"; readonly items: infer I }
          ? readonly StructFieldValue<I>[]
          : F extends { readonly kind: "struct"; readonly fields: infer S }
            ? S extends StructSpec
              ? StructOf<S>
              : never
            : F extends { readonly kind: "record"; readonly values: infer I }
              ? Readonly<Record<string, StructFieldValue<I>>>
              : F extends { readonly kind: "object" }
                ? JcsObject
                : F extends { readonly kind: "jcs" }
                  ? JcsValue
                  : F extends { readonly kind: "custom"; readonly decode: (...args: never[]) => infer R }
                    ? R
                    : never;

type StructNullable<F, V> = F extends { readonly nullable: true } ? V | null : V;

type StructRequiredKeys<S extends StructSpec> = {
  [K in keyof S]: S[K] extends { readonly optional: true } ? never : K;
}[keyof S];

type StructOptionalKeys<S extends StructSpec> = {
  [K in keyof S]: S[K] extends { readonly optional: true } ? K : never;
}[keyof S];

export type StructOf<S extends StructSpec> = {
  readonly [K in StructRequiredKeys<S>]: StructNullable<S[K], StructFieldValue<S[K]>>;
} & {
  readonly [K in StructOptionalKeys<S>]?: StructNullable<S[K], StructFieldValue<S[K]>>;
};

export interface DecodeStructOpts extends DecodeOpts {
  readonly label?: string | undefined;
}

const structFailOf =
  (opts: DecodeStructOpts): DecodeFail =>
  (message) =>
    failWith(opts, message);

interface StructValueCtx {
  readonly rec: JcsObject;
  readonly key: string;
  readonly label: string;
  readonly opts: DecodeStructOpts;
  readonly fieldOpts: DecodeOpts;
}

function decodeScalarValue(field: StructFieldSpec, ctx: StructValueCtx): unknown {
  const { rec, key, label, fieldOpts } = ctx;
  if (field.kind === "string") {
    if (field.optional === true) return optStr(rec, key, { ...fieldOpts, nonEmpty: field.non_empty });
    return field.non_empty === true ? reqNonEmptyStr(rec, key, fieldOpts) : reqStr(rec, key, fieldOpts);
  }
  if (field.kind === "int")
    return field.optional === true
      ? optInt(rec, key, { ...fieldOpts, min: field.min, max: field.max })
      : reqInt(rec, key, { ...fieldOpts, min: field.min, max: field.max });
  if (field.kind === "number") {
    const value = field.optional === true ? optNum(rec, key, fieldOpts) : reqNum(rec, key, fieldOpts);
    if (value !== undefined && field.min !== undefined && value < field.min)
      return failWith(fieldOpts, `${label} must be a number >= ${field.min}`);
    if (value !== undefined && field.max !== undefined && value > field.max)
      return failWith(fieldOpts, `${label} must be a number <= ${field.max}`);
    return value;
  }
  if (field.kind === "boolean") return field.optional === true ? optBool(rec, key, fieldOpts) : reqBool(rec, key, fieldOpts);
  if (field.kind === "enum")
    return field.optional === true ? optEnum(rec, key, field.values, fieldOpts) : reqEnum(rec, key, field.values, fieldOpts);
  if (field.kind === "object") return field.optional === true ? optObj(rec, key, fieldOpts) : reqObj(rec, key, fieldOpts);
  return failWith(fieldOpts, `${label} has unknown field kind`);
}

function decodeCompositeValue(field: StructFieldSpec, raw: JcsValue, ctx: StructValueCtx): unknown {
  const { label, opts, fieldOpts } = ctx;
  if (field.kind === "jcs") return raw;
  if (field.kind === "custom") return field.decode(raw, label, structFailOf(fieldOpts));
  if (field.kind === "struct") return decodeStruct(raw, field.fields, { ...opts, label });
  if (field.kind === "array") {
    if (!isArrayOf(raw)) return failWith(fieldOpts, `${label} must be an array`);
    return raw.map((item, index) => decodeStructValue({ item }, "item", { ...field.items, optional: false }, `${label}[${index}]`, opts));
  }
  if (field.kind !== "record") return failWith(fieldOpts, `${label} has unknown field kind`);
  if (!isJcsObject(raw)) return failWith(fieldOpts, `${label} must be an object`);
  return fromEntries(
    objectEntries(raw).map(([entryKey, entry]) => [
      entryKey,
      decodeStructValue({ item: entry }, "item", { ...field.values, optional: false }, `${label}.${entryKey}`, opts),
    ]),
  );
}

const SCALAR_KINDS: readonly StructFieldSpec["kind"][] = Object.freeze(["string", "int", "number", "boolean", "enum", "object"]);

function decodeStructValue(rec: JcsObject, key: string, field: StructFieldSpec, label: string, opts: DecodeStructOpts): unknown {
  const ctx: StructValueCtx = { rec, key, label, opts, fieldOpts: { label, code: opts.code, culprit: opts.culprit, fail: opts.fail } };
  const raw = rec[key];
  if (raw === null && field.nullable === true) return null;
  if (SCALAR_KINDS.includes(field.kind)) return decodeScalarValue(field, ctx);
  if (raw === undefined) return field.optional === true ? undefined : failWith(ctx.fieldOpts, `${label} is required`);
  return decodeCompositeValue(field, raw, ctx);
}

export function decodeStruct<const S extends StructSpec>(raw: unknown, spec: S, failOrOpts?: DecodeFail | DecodeStructOpts): StructOf<S>;
export function decodeStruct(
  raw: unknown,
  spec: StructSpec,
  failOrOpts?: DecodeFail | DecodeStructOpts,
): Readonly<Record<string, unknown>> {
  const opts: DecodeStructOpts = typeof failOrOpts === "function" ? { fail: failOrOpts } : (failOrOpts ?? {});
  const label = opts.label ?? "struct";
  if (!isJcsObject(raw)) return failWith(opts, `${label} must be a plain object`);
  assertClosedKeys(raw, Object.keys(spec), label, opts);
  const out: Record<string, unknown> = {};
  for (const [key, field] of objectEntries(spec)) {
    const fieldLabel = field.label ?? `${label} ${key}`;
    if (raw[key] === null && field.nullable === true) {
      out[key] = null;
      continue;
    }
    const value = decodeStructValue(raw, key, field, fieldLabel, opts);
    if (value !== undefined) out[key] = value;
  }
  return Object.freeze(out);
}

export function optionalRecordSpecCore<T>(mapValue: (key: string, value: JcsValue) => T): {
  readonly kind: "custom";
  readonly optional: true;
  readonly decode: (value: JcsValue) => Readonly<Record<string, T>> | undefined;
} {
  return { kind: "custom", optional: true, decode: (value) => mapRecordValuesCore(value, mapValue) };
}
