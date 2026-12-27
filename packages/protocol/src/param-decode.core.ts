import { unknownArrayOf } from "./object.core.js";
import type { JcsObject } from "./wire.types.js";

export const strParamOfCore = (params: JcsObject, key: string): string => (typeof params[key] === "string" ? params[key] : "");

export const reqStringParamCore = (rec: JcsObject, key: string, label: string, fail: (remedy: string) => never): string => {
  const value = rec[key];
  return typeof value === "string" && value.length > 0 ? value : fail(`${label} ${key} must be a non-empty string`);
};

export const optStrParamOfCore = (params: JcsObject, key: string): string | undefined =>
  typeof params[key] === "string" ? params[key] : undefined;

export const numParamOfCore = (params: JcsObject, key: string, fallback: number): number =>
  typeof params[key] === "number" ? params[key] : fallback;

export const optNumParamOfCore = (params: JcsObject, key: string): number | undefined =>
  typeof params[key] === "number" ? params[key] : undefined;

export const boolParamOfCore = (params: JcsObject, key: string): boolean => params[key] === true;

export const strArrayParamOfCore = (params: JcsObject, key: string): readonly string[] | undefined => {
  const raw: unknown = params[key];
  const items = unknownArrayOf(raw);
  return Array.isArray(raw) ? items.filter((v: unknown): v is string => typeof v === "string") : undefined;
};
