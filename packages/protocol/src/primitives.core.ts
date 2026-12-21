import { createCapcliErrorCore } from "./errors.core.js";
import { FROZEN_LIMITS } from "./limits.types.js";
import { ENTITY_ID_RE, FIELD_PATH_RE, SHA256_HEX_RE, SNAPSHOT_ID_RE } from "./patterns.types.js";
import type { EndpointRef, VaultRef } from "./resource.types.js";
import type { JcsValue } from "./wire.types.js";

export function hasOwnCore(obj: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function cmpLexCore(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

export function pickOneOfCore<T extends string>(values: readonly T[], raw: string): T | undefined {
  return values.find((value) => value === raw);
}

export function isPlainObjectCore(
  value: object | string | number | boolean | bigint | symbol | null | undefined,
): value is Readonly<Record<string, JcsValue>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: object | null = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function hasCtrlCharCore(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) return true;
  }
  return false;
}

export function hasForbiddenStringCharCore(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x00 || code === 0x7f || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) return true;
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return true;
  }
  return false;
}

export function isPartitionKeyCore(value: string): boolean {
  return value.length <= 128 && /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(value);
}

export function extractErrCodeCore(err: Error | object | string | number | boolean | null | undefined): string | undefined {
  if (err === null || typeof err !== "object") return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(err, "code");
  const value: JcsValue | object | bigint | symbol = descriptor?.value;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function assertEntityIdCore(value: string, label: string): string {
  if (!ENTITY_ID_RE.test(value)) throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `invalid ${label} ${JSON.stringify(value)}`);
  return value;
}

export function assertFieldPathCore(value: string, label: string): string {
  if (!FIELD_PATH_RE.test(value)) throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `invalid ${label} ${JSON.stringify(value)}`);
  return value;
}

export function assertSha256HexCore(digest: string, culprit: "engine" | "cell" | "caller" = "caller"): string {
  if (!SHA256_HEX_RE.test(digest)) throw createCapcliErrorCore("E_CONTRACT_VIOLATION", "invalid sha256 hex digest", culprit);
  return digest;
}

export function assertBundleSha64Core(digest: string, culprit: "engine" | "cell" | "caller" = "caller"): string {
  if (!SHA256_HEX_RE.test(digest)) {
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", "bundle sha256 must be the full 64-char lowercase hex digest", culprit);
  }
  return digest;
}

export function assertSnapshotIdCore(value: string): string {
  if (!SNAPSHOT_ID_RE.test(value)) throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `unsafe snapshot id ${value}`, "engine");
  return value;
}

const hasUnsafePathPrefix = (rawPath: string): boolean =>
  hasCtrlCharCore(rawPath) || rawPath.includes("\\") || rawPath.startsWith("/") || /^[a-zA-Z]:/.test(rawPath);

const hasUnsafePathSegment = (clean: string): boolean =>
  clean.length === 0 || clean.split("/").some((seg) => seg === "" || seg === "." || seg === ".." || seg !== seg.trim());

export function assertSafeRelativePathCore(rawPath: string): string {
  if (hasUnsafePathPrefix(rawPath) || rawPath.length > FROZEN_LIMITS.MAX_RELATIVE_PATH_CHARS) {
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `unsafe relative path ${JSON.stringify(rawPath)}`, "caller");
  }
  const clean = rawPath.replace(/^(?:\.\/)+/, "");
  if (hasUnsafePathSegment(clean)) {
    throw createCapcliErrorCore("E_CONTRACT_VIOLATION", `invalid relative path ${JSON.stringify(rawPath)}`, "caller");
  }
  return clean;
}

export const isVaultRefCore = (value: string): value is VaultRef => value.startsWith("vault://") && value.length > 8;

export const isEndpointRefCore = (value: string): value is EndpointRef => value.startsWith("endpoint://") && value.length > 11;
