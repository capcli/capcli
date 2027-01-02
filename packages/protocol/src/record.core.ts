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

export function isJcsObject(value: unknown): value is JcsObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Reflect.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export type PatchPhase<TPhase, TPatch extends Partial<Record<string, unknown>>> = {
  readonly [K in keyof TPhase]: K extends keyof TPatch ? TPatch[K] : TPhase[K];
};

export function objectEntries<T extends Partial<Record<keyof T, unknown>>>(obj: T): (readonly [keyof T & string, T[keyof T]])[];
export function objectEntries<T>(obj: Readonly<Record<string, T>>): (readonly [string, T])[];
export function objectEntries(obj: Readonly<Record<string, unknown>>): (readonly [string, unknown])[] {
  return Object.entries(obj);
}

export function objectValues<T>(obj: Readonly<Record<string, T>>): T[];
export function objectValues<T extends Partial<Record<keyof T, unknown>>>(obj: T): T[keyof T][];
export function objectValues(obj: Readonly<Record<string, unknown>>): unknown[] {
  return Object.values(obj);
}

export function fromEntries<K extends string, T>(entries: Iterable<readonly [K, T]>): Record<K, T>;
export function fromEntries(entries: Iterable<readonly [string, unknown]>): Record<string, unknown> {
  return Object.fromEntries(entries);
}

export function isArrayOf<T>(value: unknown): value is readonly T[] {
  return Array.isArray(value);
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
