import { createCapcliError } from "./errors.core.js";
import { isPlainObject, pickOneOf } from "./validators.core.js";
import type { JcsObject } from "./wire.types.js";

export function reqStr(rec: JcsObject, key: string): string {
  const value = rec[key];
  if (typeof value !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be a string`);
  return value;
}

export function optStr(rec: JcsObject, key: string): string | undefined {
  const value = rec[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be a string`);
  return value;
}

export function reqNonEmptyStr(rec: JcsObject, key: string): string {
  const value = reqStr(rec, key);
  if (value.length === 0) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be a non-empty string`);
  return value;
}

export function reqNum(rec: JcsObject, key: string): number {
  const value = rec[key];
  if (typeof value !== "number" || !Number.isFinite(value) || Object.is(value, -0))
    throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be a finite number`);
  return value;
}

export function optNum(rec: JcsObject, key: string): number | undefined {
  const value = rec[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || Object.is(value, -0))
    throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be a finite number`);
  return value;
}

export function reqPosInt(rec: JcsObject, key: string): number {
  const value = reqNum(rec, key);
  if (!Number.isSafeInteger(value) || value < 1) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be a positive integer`);
  return value;
}

export function reqNonNegInt(rec: JcsObject, key: string): number {
  const value = reqNum(rec, key);
  if (!Number.isSafeInteger(value) || value < 0) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be a non-negative integer`);
  return value;
}

export function reqBool(rec: JcsObject, key: string): boolean {
  const value = rec[key];
  if (typeof value !== "boolean") throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be a boolean`);
  return value;
}

export function reqStrArr(rec: JcsObject, key: string): readonly string[] {
  const value = rec[key];
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string"))
    throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be a string array`);
  return value;
}

export function reqEnum<T extends string>(rec: JcsObject, key: string, values: readonly T[]): T {
  const value = reqStr(rec, key);
  const hit = pickOneOf(values, value);
  if (hit === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be one of: ${values.join(", ")}`);
  return hit;
}

export function optEnum<T extends string>(rec: JcsObject, key: string, values: readonly T[]): T | undefined {
  const value = optStr(rec, key);
  if (value === undefined) return undefined;
  const hit = pickOneOf(values, value);
  if (hit === undefined) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be one of: ${values.join(", ")}`);
  return hit;
}

export function reqPlainObj(rec: JcsObject, key: string): JcsObject {
  const value = rec[key];
  if (!isPlainObject(value)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be a plain object`);
  return value;
}

export function optPlainObj(rec: JcsObject, key: string): JcsObject | undefined {
  if (rec[key] === undefined) return undefined;
  return reqPlainObj(rec, key);
}
