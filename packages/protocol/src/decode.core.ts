import { createCapcliError } from "./errors.core.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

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

export function reqEnum(rec: JcsObject, key: string, values: readonly string[]): string {
  const value = reqStr(rec, key);
  if (!values.includes(value)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be one of: ${values.join(", ")}`);
  return value;
}

function isJcsPlainObject(value: JcsValue | undefined): value is JcsObject {
  if (value === null || typeof value !== "object") return false;
  const proto: object | null = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function reqPlainObj(rec: JcsObject, key: string): JcsObject {
  const value = rec[key];
  if (!isJcsPlainObject(value)) throw createCapcliError("E_CONTRACT_VIOLATION", `${key} must be a plain object`);
  return value;
}

export function optPlainObj(rec: JcsObject, key: string): JcsObject | undefined {
  if (rec[key] === undefined) return undefined;
  return reqPlainObj(rec, key);
}

export function isJcsValueValue(value: JcsValue | object | bigint | symbol, depth = 0): value is JcsValue {
  if (depth > 64) return false;
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0);
  if (typeof value !== "object") return false;
  if (Array.isArray(value)) return value.every((item) => isJcsValueValue(item, depth + 1));
  const proto: object | null = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  return Object.values(value).every((item) => isJcsValueValue(item, depth + 1));
}
