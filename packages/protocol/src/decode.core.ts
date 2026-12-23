import { createCapcliError } from "./diagnostics.core.js";
import type { DiagnosticInput } from "./diagnostics.types.js";
import { isArrayOf, isJcsObject, pickOneOf, suggestionSuffix } from "./primitives.core.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

export function reqStr(rec: JcsObject, key: string): string {
  const value = rec[key];
  if (typeof value !== "string") throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `${key} must be a string` });
  return value;
}

export function optStr(rec: JcsObject, key: string): string | undefined {
  const value = rec[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `${key} must be a string` });
  return value;
}

export function reqNonEmptyStr(rec: JcsObject, key: string): string {
  const value = reqStr(rec, key);
  if (value.length === 0) throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `${key} must be a non-empty string` });
  return value;
}

export function reqNum(rec: JcsObject, key: string): number {
  const value = rec[key];
  if (typeof value !== "number" || !Number.isFinite(value) || Object.is(value, -0))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `${key} must be a finite number` });
  return value;
}

export function optNum(rec: JcsObject, key: string): number | undefined {
  const value = rec[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || Object.is(value, -0))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `${key} must be a finite number` });
  return value;
}

export function reqPosInt(rec: JcsObject, key: string): number {
  const value = reqNum(rec, key);
  if (!Number.isSafeInteger(value) || value < 1)
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `${key} must be a positive integer` });
  return value;
}

export function reqNonNegInt(rec: JcsObject, key: string): number {
  const value = reqNum(rec, key);
  if (!Number.isSafeInteger(value) || value < 0)
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `${key} must be a non-negative integer` });
  return value;
}

export function reqBool(rec: JcsObject, key: string): boolean {
  const value = rec[key];
  if (typeof value !== "boolean") throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `${key} must be a boolean` });
  return value;
}

export function reqStrArr(rec: JcsObject, key: string): readonly string[] {
  const value = rec[key];
  if (!isArrayOf(value) || !value.every((item): item is string => typeof item === "string"))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `${key} must be a string array` });
  return value;
}

export function reqEnum<T extends string>(rec: JcsObject, key: string, values: readonly T[]): T {
  const value = reqStr(rec, key);
  const hit = pickOneOf(values, value);
  if (hit === undefined) throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `${key} must be one of: ${values.join(", ")}` });
  return hit;
}

export function optEnum<T extends string>(rec: JcsObject, key: string, values: readonly T[]): T | undefined {
  const value = optStr(rec, key);
  if (value === undefined) return undefined;
  const hit = pickOneOf(values, value);
  if (hit === undefined) throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `${key} must be one of: ${values.join(", ")}` });
  return hit;
}

export function reqPlainObj(rec: JcsObject, key: string): JcsObject {
  const value = rec[key];
  if (!isJcsObject(value)) throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `${key} must be a plain object` });
  return value;
}

export function optPlainObj(rec: JcsObject, key: string): JcsObject | undefined {
  if (rec[key] === undefined) return undefined;
  return reqPlainObj(rec, key);
}

export type DecodeFail = (message: string) => never;
export type ClosedKeysStyle = "key" | "field" | "key-suggest" | "sig";

export function assertClosedKeys(
  obj: JcsObject,
  allowed: readonly string[],
  label: string,
  fail: DecodeFail,
  style?: ClosedKeysStyle | undefined,
): void;
export function assertClosedKeys(
  obj: JcsObject,
  allowed: readonly string[],
  label: string,
  error: DiagnosticInput,
  style?: ClosedKeysStyle | undefined,
): void;
export function assertClosedKeys(
  obj: JcsObject,
  allowed: readonly string[],
  label: string,
  failOrError: DecodeFail | DiagnosticInput,
  style: ClosedKeysStyle = "key",
): void {
  const fail: DecodeFail =
    typeof failOrError === "function"
      ? failOrError
      : (message: string): never => {
          throw createCapcliError({ ...failOrError, remedy: message });
        };
  for (const key of Object.keys(obj)) {
    if (allowed.includes(key)) continue;
    if (style === "sig") fail(`${label} has unknown field ${JSON.stringify(key)}; closed schema allows only: ${allowed.join(", ")}`);
    if (style === "field") fail(`unknown ${label} field ${JSON.stringify(key)}`);
    if (style === "key-suggest") fail(`unknown ${label} key ${JSON.stringify(key)}${suggestionSuffix(key, allowed)}`);
    fail(`unknown ${label} key ${JSON.stringify(key)}`);
  }
}

export function reqObjectValueCore(raw: JcsValue | undefined, label: string, fail: DecodeFail): JcsObject {
  if (!isJcsObject(raw)) return fail(`${label} must be an object`);
  return raw;
}

export function optObjectValueCore(raw: JcsValue | undefined, label: string, fail: DecodeFail): JcsObject | undefined {
  if (raw === undefined) return undefined;
  return reqObjectValueCore(raw, label, fail);
}

export interface ReqStrFieldOpts {
  readonly nonEmpty?: boolean | undefined;
  readonly article?: boolean | undefined;
}

export function reqStrField(rec: JcsObject, key: string, label: string, fail: DecodeFail, opts: ReqStrFieldOpts = {}): string {
  const value = rec[key];
  if (typeof value !== "string" || (opts.nonEmpty === true && value.length === 0))
    return fail(`${label} must be ${opts.article === false ? "" : "a "}${opts.nonEmpty === true ? "non-empty " : ""}string`);
  return value;
}

export interface OptStrFieldOpts {
  readonly nonEmpty?: boolean | undefined;
  readonly article?: boolean | undefined;
  readonly nullable?: boolean | undefined;
  readonly nullMessage?: string | undefined;
}

export function optStrField(rec: JcsObject, key: string, label: string, fail: DecodeFail, opts: OptStrFieldOpts = {}): string | undefined {
  const value = rec[key];
  if (value === undefined || (opts.nullable === true && value === null)) return undefined;
  if (value === null && opts.nullMessage !== undefined) return fail(opts.nullMessage);
  if (typeof value !== "string" || (opts.nonEmpty === true && value.length === 0))
    return fail(`${label} must be ${opts.article === false ? "" : "a "}${opts.nonEmpty === true ? "non-empty " : ""}string`);
  return value;
}

export function reqBoolField(rec: JcsObject, key: string, label: string, fail: DecodeFail, article = false): boolean {
  const value = rec[key];
  if (typeof value !== "boolean") return fail(`${label} must be ${article ? "a " : ""}boolean`);
  return value;
}

export function optBoolField(rec: JcsObject, key: string, label: string, fail: DecodeFail, article = false): boolean | undefined {
  if (rec[key] === undefined) return undefined;
  return reqBoolField(rec, key, label, fail, article);
}

export function reqEnumField<T extends string>(rec: JcsObject, key: string, modes: readonly T[], label: string, fail: DecodeFail): T {
  const raw = rec[key];
  const hit = typeof raw === "string" ? pickOneOf(modes, raw) : undefined;
  if (hit === undefined) return fail(`invalid ${label} ${JSON.stringify(raw)}; valid values: ${modes.join("|")}`);
  return hit;
}

export function optNonNegNumField(rec: JcsObject, key: string, label: string, fail: DecodeFail): number | undefined {
  const value = rec[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return fail(`${label} must be a non-negative number`);
  return value;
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
  if (typeof value !== "string") throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "expected JSON string" });
  return value;
}
