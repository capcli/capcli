import { createCapcliErrorCore } from "./errors.core.js";
import { isPlainObjectCore, pickOneOfCore } from "./primitives.core.js";
import type { JcsObject } from "./wire.types.js";

export function reqStrCore(rec: JcsObject, key: string): string {
  const value = rec[key];
  if (typeof value !== "string") throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `${key} must be a string`);
  return value;
}

export function optStrCore(rec: JcsObject, key: string): string | undefined {
  const value = rec[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `${key} must be a string`);
  return value;
}

export function reqNonEmptyStrCore(rec: JcsObject, key: string): string {
  const value = reqStrCore(rec, key);
  if (value.length === 0) throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `${key} must be a non-empty string`);
  return value;
}

export function reqNumCore(rec: JcsObject, key: string): number {
  const value = rec[key];
  if (typeof value !== "number" || !Number.isFinite(value) || Object.is(value, -0))
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `${key} must be a finite number`);
  return value;
}

export function optNumCore(rec: JcsObject, key: string): number | undefined {
  const value = rec[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || Object.is(value, -0))
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `${key} must be a finite number`);
  return value;
}

export function reqPosIntCore(rec: JcsObject, key: string): number {
  const value = reqNumCore(rec, key);
  if (!Number.isSafeInteger(value) || value < 1) throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `${key} must be a positive integer`);
  return value;
}

export function reqNonNegIntCore(rec: JcsObject, key: string): number {
  const value = reqNumCore(rec, key);
  if (!Number.isSafeInteger(value) || value < 0)
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `${key} must be a non-negative integer`);
  return value;
}

export function reqBoolCore(rec: JcsObject, key: string): boolean {
  const value = rec[key];
  if (typeof value !== "boolean") throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `${key} must be a boolean`);
  return value;
}

export function reqStrArrCore(rec: JcsObject, key: string): readonly string[] {
  const value = rec[key];
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string"))
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `${key} must be a string array`);
  return value;
}

export function reqEnumCore<T extends string>(rec: JcsObject, key: string, values: readonly T[]): T {
  const value = reqStrCore(rec, key);
  const hit = pickOneOfCore(values, value);
  if (hit === undefined) throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `${key} must be one of: ${values.join(", ")}`);
  return hit;
}

export function optEnumCore<T extends string>(rec: JcsObject, key: string, values: readonly T[]): T | undefined {
  const value = optStrCore(rec, key);
  if (value === undefined) return undefined;
  const hit = pickOneOfCore(values, value);
  if (hit === undefined) throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `${key} must be one of: ${values.join(", ")}`);
  return hit;
}

export function reqPlainObjCore(rec: JcsObject, key: string): JcsObject {
  const value = rec[key];
  if (!isPlainObjectCore(value)) throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `${key} must be a plain object`);
  return value;
}

export function optPlainObjCore(rec: JcsObject, key: string): JcsObject | undefined {
  if (rec[key] === undefined) return undefined;
  return reqPlainObjCore(rec, key);
}
