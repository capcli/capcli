import { createCapcliError } from "./diagnostics.core.js";
import { FROZEN_LIMITS } from "./limits.core.js";
import { ENTITY_ID_RE, FIELD_PATH_RE, SHA256_HEX_RE, SNAPSHOT_ID_RE } from "./patterns.core.js";
import type { EndpointRef, VaultRef } from "./resource.types.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

export function hasOwn(obj: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

export function cmpLex(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

export function pickOneOf<T extends string>(values: readonly T[], raw: string): T | undefined {
  return values.find((value) => value === raw);
}

export function isJcsObject(
  value: object | string | number | boolean | bigint | symbol | null | undefined,
): value is Readonly<Record<string, JcsValue>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: object | null = Reflect.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const MAX_JCS_DEPTH = 64;

const LONE_SURROGATE_RE: RegExp = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function isValidNode(
  value: JcsValue | object | bigint | symbol,
  seen: WeakSet<object>,
  path: readonly object[],
  depth: number,
): value is JcsValue {
  if (depth > MAX_JCS_DEPTH) return false;
  if (value === null) return true;
  if (typeof value === "string") return !LONE_SURROGATE_RE.test(value);
  if (typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0);
  if (typeof value !== "object" || seen.has(value) || path.includes(value)) return false;
  const childPath: readonly object[] = [...path, value];
  if (isArrayOf(value)) return value.every((item) => isValidNode(item, seen, childPath, depth + 1));
  if (!isJcsObject(value)) return false;
  return objectEntries(value).every(([k, v]) => !LONE_SURROGATE_RE.test(k) && isValidNode(v, seen, childPath, depth + 1));
}

export function isValidJcsValueCore(
  value: JcsValue | object | bigint | symbol,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
): value is JcsValue {
  return isValidNode(value, seen, [], depth);
}

export function stripUndefined<T extends object>(obj: T): JcsObject {
  const out: Record<string, JcsObject[string]> = {};
  for (const entry of objectEntries(obj)) {
    const key = entry[0];
    const value = entry[1];
    if (value !== undefined && isValidJcsValueCore(value)) out[key] = value;
  }
  return out;
}

export function objectEntries<T>(obj: Readonly<Record<string, T>>): (readonly [string, T])[];
export function objectEntries<T extends object>(obj: T): (readonly [string, T[keyof T]])[];
export function objectEntries(obj: Readonly<Record<string, JcsValue | object>>): (readonly [string, JcsValue | object])[] {
  return Object.entries(obj);
}

export function objectValues<T>(obj: Readonly<Record<string, T>>): T[];
export function objectValues<T extends object>(obj: T): T[keyof T][];
export function objectValues(obj: Readonly<Record<string, JcsValue | object>>): (JcsValue | object)[] {
  return Object.values(obj);
}

export function fromEntries<T>(entries: Iterable<readonly [string, T]>): Record<string, T> {
  return Object.fromEntries(entries);
}

export function isJcsArray(value: JcsValue | object): value is readonly JcsValue[] {
  return Array.isArray(value);
}

export function isArrayOf<T>(value: T | readonly T[] | object): value is readonly T[] {
  return Array.isArray(value);
}

export function isPartitionKeyCore(value: string): boolean {
  return value.length <= 128 && /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(value);
}

export function assertEntityId(value: string, label: string): string {
  if (!ENTITY_ID_RE.test(value))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid ${label} ${JSON.stringify(value)}` });
  return value;
}

export function assertFieldPath(value: string, label: string): string {
  if (!FIELD_PATH_RE.test(value))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `invalid ${label} ${JSON.stringify(value)}` });
  return value;
}

export function assertSha256Hex(digest: string, culprit: "engine" | "cell" | "caller" = "caller"): string {
  if (!SHA256_HEX_RE.test(digest)) throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "invalid sha256 hex digest", culprit });
  return digest;
}

export function assertBundleSha64(digest: string, culprit: "engine" | "cell" | "caller" = "caller"): string {
  if (!SHA256_HEX_RE.test(digest)) {
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: "bundle sha256 must be the full 64-char lowercase hex digest",
      culprit,
    });
  }
  return digest;
}

export function assertSnapshotId(value: string): string {
  if (!SNAPSHOT_ID_RE.test(value))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `unsafe snapshot id ${value}`, culprit: "engine" });
  return value;
}

export const isVaultRef = (value: string): value is VaultRef => value.startsWith("vault://") && value.length > 8;

export const isEndpointRef = (value: string): value is EndpointRef => value.startsWith("endpoint://") && value.length > 11;

export function hasCtrlChar(value: string, allowedChars = ""): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x202a && code <= 0x202e) return true;
    if (code >= 0x2066 && code <= 0x2069) return true;
    if (code === 0x7f) return true;
    if (code <= 0x1f && !allowedChars.includes(value.charAt(i))) return true;
  }
  return false;
}

const hasUnsafePathPrefix = (rawPath: string): boolean =>
  hasCtrlChar(rawPath) || rawPath.includes("\\") || rawPath.startsWith("/") || /^[a-zA-Z]:/.test(rawPath);

const hasUnsafePathSegment = (clean: string): boolean =>
  clean.length === 0 || clean.split("/").some((seg) => seg === "" || seg === "." || seg === ".." || seg !== seg.trim());

export function assertSafeRelativePath(rawPath: string): string {
  if (hasUnsafePathPrefix(rawPath) || rawPath.length > FROZEN_LIMITS.MAX_RELATIVE_PATH_CHARS) {
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `unsafe relative path ${JSON.stringify(rawPath)}`, culprit: "caller" });
  }
  const clean = rawPath.replace(/^(?:\.\/)+/, "");
  if (hasUnsafePathSegment(clean)) {
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: `invalid relative path ${JSON.stringify(rawPath)}`,
      culprit: "caller",
    });
  }
  return clean;
}

export function relativePathEscapes(rel: string, allowEqual: boolean): boolean {
  if (rel === "") return !allowEqual;
  return rel.startsWith("..") || rel.startsWith("/") || /^[a-zA-Z]:/.test(rel);
}

export function confinedTarget(absRootDir: string, rawRelPath: string): string {
  const clean = assertSafeRelativePath(rawRelPath);
  const root = absRootDir.length > 1 ? absRootDir.replace(/\/+$/, "") : absRootDir;
  const target = root === "/" ? `/${clean}` : `${root}/${clean}`;
  const rel = target.slice(root === "/" ? 1 : root.length + 1);
  if (relativePathEscapes(rel, false))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `path escapes confinement ${rawRelPath}`, culprit: "engine" });
  return target;
}
const editDistance = (a: string, b: string): number => {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row.push(Math.min((prev[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost));
    }
    prev = row;
  }
  return prev[b.length] ?? Number.MAX_SAFE_INTEGER;
};

export function didYouMean(input: string, candidates: readonly string[]): string | undefined {
  const clean = input.replace(/^--/, "").toLowerCase();
  if (clean.length < 3) return undefined;
  let best: string | undefined;
  let bestDist = Number.MAX_SAFE_INTEGER;
  let prefix: string | undefined;
  for (const cand of candidates) {
    const bare = cand.replace(/^--/, "").toLowerCase();
    if (bare === clean) return cand;
    if (bare.startsWith(clean) && (prefix === undefined || cand.length < prefix.length)) prefix = cand;
    if (bare[0] !== clean[0]) continue;
    const dist = editDistance(clean, bare);
    if (dist < bestDist) {
      bestDist = dist;
      best = cand;
    }
  }
  if (bestDist <= Math.max(2, Math.floor(clean.length / 3))) return best;
  return prefix;
}

export const suggestionSuffix = (input: string, candidates: readonly string[]): string => {
  const hit = didYouMean(input, candidates);
  return hit !== undefined && hit !== input ? `; did you mean ${hit}?` : "";
};
