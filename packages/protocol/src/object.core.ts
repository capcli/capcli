import type { JcsObject, JcsValue } from "./wire.types.js";

export function hasOwn(obj: unknown, key: PropertyKey): boolean {
  return (typeof obj === "object" && obj !== null) || typeof obj === "function" ? Object.prototype.hasOwnProperty.call(obj, key) : false;
}

const reflectGet: <T extends Exclude<WeakKey, symbol>>(target: T, key: string) => unknown = Reflect.get;

export function propertyValueCore(value: unknown, key: string): unknown {
  if ((typeof value === "object" && value !== null) || typeof value === "function") return reflectGet(value, key);
  return undefined;
}

export function cmpLex(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

export function pickOneOf<T extends string>(values: readonly T[], raw: string): T | undefined {
  return values.find((value) => value === raw);
}

export function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Reflect.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isJcsObject(value: unknown): value is JcsObject {
  return isPlainRecord(value);
}

export const frozen = <const T extends Record<string, unknown>>(value: T): Readonly<T> => Object.freeze(value);

export type PatchPhase<TPhase, TPatch extends Partial<Record<string, unknown>>> = {
  readonly [K in keyof TPhase]: K extends keyof TPatch ? TPatch[K] : TPhase[K];
};

const MAX_JCS_DEPTH = 64;

const LONE_SURROGATE_RE: RegExp = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function isValidNode(value: unknown, path: readonly WeakKey[], depth: number): value is JcsValue {
  if (depth > MAX_JCS_DEPTH) return false;
  if (value === null) return true;
  if (typeof value === "string") return !LONE_SURROGATE_RE.test(value);
  if (typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0);
  if (typeof value !== "object" || path.includes(value)) return false;
  const childPath: readonly WeakKey[] = [...path, value];
  return isArrayOf<unknown>(value)
    ? value.every((item) => isValidNode(item, childPath, depth + 1))
    : isJcsObject(value) && objectEntries(value).every(([k, v]) => !LONE_SURROGATE_RE.test(k) && isValidNode(v, childPath, depth + 1));
}

export function isValidJcsValueCore(value: unknown): value is JcsValue {
  return isValidNode(value, [], 0);
}

export function stripUndefined<T extends Partial<Record<keyof T, unknown>>>(obj: T): JcsObject {
  const out: Record<string, JcsValue> = {};
  for (const [key, value] of objectEntries(obj)) {
    if (value !== undefined && isValidJcsValueCore(value)) out[key] = value;
  }
  return out;
}

export function objectEntries<T>(obj: Readonly<Record<string, T>>): (readonly [string, T])[];
export function objectEntries<T extends Partial<Record<keyof T, unknown>>>(obj: T): (readonly [string, T[keyof T]])[];
export function objectEntries(obj: Readonly<Record<string, unknown>>): (readonly [string, unknown])[] {
  return Object.entries(obj);
}

export function objectValues<T>(obj: Readonly<Record<string, T>>): T[];
export function objectValues<T extends Partial<Record<keyof T, unknown>>>(obj: T): T[keyof T][];
export function objectValues(obj: Readonly<Record<string, unknown>>): unknown[] {
  return Object.values(obj);
}

export function fromEntries<T>(entries: Iterable<readonly [string, T]>): Record<string, T> {
  return Object.fromEntries(entries);
}

export function isArrayOf<T>(value: unknown): value is readonly T[] {
  return Array.isArray(value);
}

export function toJcsValue(value: unknown): JcsValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0) ? value : null;
  if (isArrayOf<unknown>(value)) return value.map((item) => toJcsValue(item));
  if (!isJcsObject(value)) return null;
  const out: Record<string, JcsValue> = {};
  for (const [key, entry] of objectEntries(value)) {
    if (entry !== undefined) out[key] = toJcsValue(entry);
  }
  return out;
}

export const unknownArrayOf = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

export function sortRecordEntries<T>(rec: Readonly<Record<string, T>>): readonly (readonly [string, T])[] {
  return objectEntries(rec).sort(([a], [b]) => cmpLex(a, b));
}

export function sortRecord<T>(rec: Readonly<Record<string, T>>): Readonly<Record<string, T>> {
  return fromEntries(sortRecordEntries(rec));
}

export const mapRecordValuesCore = <T>(
  raw: JcsValue,
  mapValue: (key: string, value: JcsValue) => T,
): Readonly<Record<string, T>> | undefined =>
  isJcsObject(raw) ? fromEntries(objectEntries(raw).map(([key, value]) => [key, mapValue(key, value)])) : undefined;
