import { SHA256_HEX_RE, suggestionSuffix } from "./constants.core.js";
import { DiagCode, contractFail, createCapcliError, errorMessageOfCore } from "./diagnostics.core.js";
import type { IoReply } from "./engine.types.js";
import { fromEntries, isArrayOf, isJcsObject, mapRecordValuesCore, objectEntries, pickOneOf } from "./primitives.core.js";
import type { Culprit, DiagnosticCode, JcsObject, JcsValue, PreconditionDecodeOpts, SignalPrecondition } from "./wire.types.js";
import type { ViewFenceSpec, ViewFenceWindow } from "./wire.types.js";

export type DecodeFail = (message: string) => never;

export interface DecodeOpts {
  readonly label?: string | undefined;
  readonly code?: DiagnosticCode | undefined;
  readonly culprit?: Culprit | undefined;
  readonly fail?: DecodeFail | undefined;
}

export interface OptStrOpts extends DecodeOpts {
  readonly non_empty?: boolean | undefined;
  readonly nullable?: boolean | undefined;
  readonly null_message?: string | undefined;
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
  if (value === null && opts.null_message !== undefined) return failWith(opts, opts.null_message);
  const label = labelOf(key, opts);
  if (typeof value !== "string" || (opts.non_empty === true && value.length === 0))
    return failWith(opts, `${label} must be a ${opts.non_empty === true ? "non-empty " : ""}string`);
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

export function assertClosedKeys(obj: JcsObject, allowed: readonly string[], label: string, opts: DecodeOpts = {}): void {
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

const MAX_JSON_DEPTH = 64;

export function assertNoDuplicateJsonKeys(raw: string): void {
  const stack: (Set<string> | null)[] = [];
  const path: string[] = [];
  let expectKey = false;
  let pos = 0;
  while (pos < raw.length) {
    const ch = raw[pos] ?? "";
    if (ch === '"') {
      let end = pos + 1;
      for (;;) {
        if (end >= raw.length) failWith({}, `invalid JSON at ${end}: unterminated string`);
        const c = raw[end] ?? "";
        if (c === '"') break;
        if (c === "\\") end += 2;
        else if (c < " ") failWith({}, `invalid JSON at ${end}: control character in string`);
        else end += 1;
      }
      const top = stack[stack.length - 1];
      if (top !== undefined && top !== null && expectKey) {
        const key: JcsValue = parseJsonTyped(raw.slice(pos, end + 1));
        if (typeof key !== "string") failWith({}, "expected JSON string");
        else {
          if (top.has(key)) failWith({}, `duplicate JSON key $.${[...path, key].join(".")}`);
          top.add(key);
          path.push(key);
        }
        expectKey = false;
      }
      pos = end + 1;
    } else if (ch === "{" || ch === "[") {
      if (stack.length >= MAX_JSON_DEPTH) failWith({}, `invalid JSON: depth exceeds ${MAX_JSON_DEPTH}`);
      stack.push(ch === "{" ? new Set<string>() : null);
      expectKey = ch === "{";
      pos += 1;
    } else if (ch === "}" || ch === "]") {
      stack.pop();
      if (path.length > stack.length) path.pop();
      pos += 1;
    } else if (ch === "," || ch === ":") {
      const top = stack[stack.length - 1];
      if (top !== undefined && top !== null) expectKey = ch === ",";
      if (ch === "," && path.length > stack.length) path.pop();
      pos += 1;
    } else pos += 1;
  }
}

interface StructFieldBase {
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

const structFailOf =
  (opts: DecodeOpts): DecodeFail =>
  (message) =>
    failWith(opts, message);

interface StructValueCtx {
  readonly rec: JcsObject;
  readonly key: string;
  readonly label: string;
  readonly opts: DecodeOpts;
  readonly field_opts: DecodeOpts;
}

function decodeScalarValue(field: StructFieldSpec, ctx: StructValueCtx): unknown {
  const { rec, key, label, field_opts } = ctx;
  if (field.kind === "string") {
    if (field.optional === true) return optStr(rec, key, { ...field_opts, non_empty: field.non_empty });
    return field.non_empty === true ? reqNonEmptyStr(rec, key, field_opts) : reqStr(rec, key, field_opts);
  }
  if (field.kind === "int")
    return field.optional === true
      ? optInt(rec, key, { ...field_opts, min: field.min, max: field.max })
      : reqInt(rec, key, { ...field_opts, min: field.min, max: field.max });
  if (field.kind === "number") {
    const value = field.optional === true ? optNum(rec, key, field_opts) : reqNum(rec, key, field_opts);
    if (value !== undefined && field.min !== undefined && value < field.min)
      return failWith(field_opts, `${label} must be a number >= ${field.min}`);
    if (value !== undefined && field.max !== undefined && value > field.max)
      return failWith(field_opts, `${label} must be a number <= ${field.max}`);
    return value;
  }
  if (field.kind === "boolean") return field.optional === true ? optBool(rec, key, field_opts) : reqBool(rec, key, field_opts);
  if (field.kind === "enum")
    return field.optional === true ? optEnum(rec, key, field.values, field_opts) : reqEnum(rec, key, field.values, field_opts);
  if (field.kind === "object") return field.optional === true ? optObj(rec, key, field_opts) : reqObj(rec, key, field_opts);
  return failWith(field_opts, `${label} has unknown field kind`);
}

function decodeCompositeValue(field: StructFieldSpec, raw: JcsValue, ctx: StructValueCtx): unknown {
  const { label, opts, field_opts } = ctx;
  if (field.kind === "jcs") return raw;
  if (field.kind === "custom") return field.decode(raw, label, structFailOf(field_opts));
  if (field.kind === "struct") return decodeStruct(raw, field.fields, { ...opts, label });
  if (field.kind === "array") {
    if (!isArrayOf(raw)) return failWith(field_opts, `${label} must be an array`);
    return raw.map((item, index) => decodeStructValue({ item }, "item", { ...field.items, optional: false }, `${label}[${index}]`, opts));
  }
  if (field.kind !== "record") return failWith(field_opts, `${label} has unknown field kind`);
  if (!isJcsObject(raw)) return failWith(field_opts, `${label} must be an object`);
  return fromEntries(
    objectEntries(raw).map(([entryKey, entry]) => [
      entryKey,
      decodeStructValue({ item: entry }, "item", { ...field.values, optional: false }, `${label}.${entryKey}`, opts),
    ]),
  );
}

const SCALAR_KINDS: readonly StructFieldSpec["kind"][] = Object.freeze(["string", "int", "number", "boolean", "enum", "object"]);

function decodeStructValue(rec: JcsObject, key: string, field: StructFieldSpec, label: string, opts: DecodeOpts): unknown {
  const ctx: StructValueCtx = { rec, key, label, opts, field_opts: { label, code: opts.code, culprit: opts.culprit, fail: opts.fail } };
  const raw = rec[key];
  if (raw === null && field.nullable === true) return null;
  if (SCALAR_KINDS.includes(field.kind)) return decodeScalarValue(field, ctx);
  if (raw === undefined) return field.optional === true ? undefined : failWith(ctx.field_opts, `${label} is required`);
  return decodeCompositeValue(field, raw, ctx);
}

export function decodeStruct<const S extends StructSpec>(
  raw: unknown,
  spec: S,
  failOrOpts?: DecodeFail | DecodeOpts,
): string extends keyof S ? Readonly<Record<string, unknown>> : StructOf<S>;
export function decodeStruct(raw: unknown, spec: StructSpec, failOrOpts?: DecodeFail | DecodeOpts): Readonly<Record<string, unknown>> {
  const opts: DecodeOpts = typeof failOrOpts === "function" ? { fail: failOrOpts } : (failOrOpts ?? {});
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

const wrapDecode = <T>(opts: PreconditionDecodeOpts | undefined, fn: () => T): T => {
  const code = opts?.code ?? "E_CONTRACT_VIOLATION";
  const culprit = opts?.culprit ?? "caller";
  try {
    return fn();
  } catch (err) {
    if (code === "E_CONTRACT_VIOLATION" && culprit === "caller") throw err;
    throw createCapcliError({ code, remedy: errorMessageOfCore(err), culprit });
  }
};

export function decodeViewFenceWindow(raw: JcsValue, label = "window", opts?: PreconditionDecodeOpts): ViewFenceWindow {
  return wrapDecode(opts, () =>
    Object.freeze(
      decodeStruct(
        raw,
        {
          key_cell: { kind: "string", optional: true },
          after_key: { kind: "string", optional: true },
          cut_key: { kind: "string", optional: true },
          fields: { kind: "array", optional: true, items: { kind: "string" } },
        },
        { label },
      ),
    ),
  );
}

export function decodeViewFence(raw: JcsValue, label = "view_fence", opts?: PreconditionDecodeOpts): ViewFenceSpec {
  return wrapDecode(opts, () => {
    const obj = decodeStruct(
      raw,
      {
        view_id: { kind: "string", non_empty: true },
        params: { kind: "object" },
        expected_result_sha256: { kind: "string", non_empty: true },
        window: {
          kind: "custom",
          optional: true,
          decode: (value: JcsValue): ViewFenceWindow => decodeViewFenceWindow(value, `${label}.window`),
        },
      },
      { label },
    );
    if (opts?.require_sha64 !== false && !SHA256_HEX_RE.test(obj.expected_result_sha256))
      contractFail(`${label}.expected_result_sha256 must be 64-char lowercase hex`);
    return Object.freeze({
      view_id: obj.view_id,
      params: obj.params,
      expected_result_sha256: obj.expected_result_sha256,
      ...optField("window", obj.window),
    });
  });
}

export function decodePrecondition(raw: JcsValue, label = "precondition", opts?: PreconditionDecodeOpts): SignalPrecondition {
  return wrapDecode(opts, () => {
    const obj = decodeStruct(
      raw,
      {
        expected_epoch: { kind: "int", min: 0, optional: true },
        view_fence: {
          kind: "custom",
          optional: true,
          decode: (value: JcsValue): ViewFenceSpec => decodeViewFence(value, `${label}.view_fence`, { require_sha64: opts?.require_sha64 }),
        },
      },
      { label },
    );
    return Object.freeze({ ...optField("expected_epoch", obj.expected_epoch), ...optField("view_fence", obj.view_fence) });
  });
}

export function normalizeIoReplyCore(
  ok: boolean,
  data?: JcsValue,
  error_code?: DiagnosticCode,
  http_status?: number,
  io_id?: string,
): IoReply {
  const meta = {
    ...(http_status !== undefined ? { http_status } : {}),
    ...(io_id !== undefined ? { io_id } : {}),
  };
  return ok
    ? { ok: true, data: data === undefined ? null : data, ...meta }
    : { ok: false, error_code: error_code ?? DiagCode.E_IO_UPSTREAM, ...meta };
}
