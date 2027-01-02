import { parseJsonTrustedValue, parseJsonValue } from "./decode.core.js";
import { CapcliDomainError, createCapcliError } from "./diagnostics.core.js";
import type { ViewPagination } from "./engine.types.js";
import { cmpLex, fromEntries, isArrayOf, isJcsObject, objectEntries } from "./record.core.js";
import type { HashFn, JcsObject, JcsValue } from "./wire.types.js";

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

const assertValidNum = (n: number): number => {
  if (!Number.isFinite(n) || Object.is(n, -0))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "invalid JCS number", culprit: "caller" });
  return n;
};
const assertValidStr = (s: string): string => {
  if (LONE_SURROGATE_RE.test(s))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "lone UTF-16 surrogate in JCS string", culprit: "caller" });
  return s;
};

const assertEnterContainer = (value: WeakKey, path: readonly WeakKey[], depth: number): void => {
  if (depth > MAX_JCS_DEPTH)
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: `JCS depth exceeds ${MAX_JCS_DEPTH}`,
      culprit: "caller",
      measured: depth,
      ceiling: MAX_JCS_DEPTH,
    });
  if (path.includes(value)) throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "cyclic JCS value", culprit: "caller" });
};

interface JcsWalk<T> {
  readonly leaf: (value: unknown) => T | undefined;
  readonly array: (items: readonly T[]) => T;
  readonly object: (entries: readonly (readonly [string, T])[]) => T;
}

function walkJcs<T>(value: unknown, path: readonly WeakKey[], depth: number, walk: JcsWalk<T>): T {
  const leaf = walk.leaf(value);
  if (leaf !== undefined) return leaf;
  if (typeof value !== "object" || value === null)
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `unsupported JCS type ${typeof value}`, culprit: "caller" });
  assertEnterContainer(value, path, depth);
  const childPath: readonly WeakKey[] = [...path, value];
  if (isArrayOf(value)) return walk.array(Array.from(value, (item) => walkJcs(item, childPath, depth + 1, walk)));
  if (!isJcsObject(value))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "expected plain JCS object", culprit: "caller" });
  return walk.object(
    objectEntries(value).map(([k, v]): readonly [string, T] => [assertValidStr(k), walkJcs(v, childPath, depth + 1, walk)]),
  );
}

const encodeLeaf = (value: unknown): string | undefined => {
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value === "string") return JSON.stringify(assertValidStr(value));
  if (typeof value === "number") return JSON.stringify(assertValidNum(value));
  return undefined;
};

function encodeNode(value: unknown, path: readonly WeakKey[], depth: number): string {
  return walkJcs<string>(value, path, depth, {
    leaf: encodeLeaf,
    array: (items) => `[${items.join(",")}]`,
    object: (entries) =>
      `{${[...entries]
        .sort(([a], [b]) => cmpLex(a, b))
        .map(([k, v]) => `${JSON.stringify(k)}:${v}`)
        .join(",")}}`,
  });
}

const normalizeLeaf = (value: unknown): JcsValue | undefined => {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return assertValidStr(value);
  if (typeof value === "number") return assertValidNum(value);
  return undefined;
};

function normalizeNode(value: unknown, path: readonly WeakKey[], depth: number): JcsValue {
  return walkJcs<JcsValue>(value, path, depth, {
    leaf: normalizeLeaf,
    array: (items) => [...items],
    object: (entries) => fromEntries(entries),
  });
}

export const canonicalizeJcs = (value: unknown): string => encodeNode(value, [], 0);

export const assertStrictJcs = (value: unknown): JcsValue => normalizeNode(value, [], 0);

const parseJsonNormalized = (raw: string, trusted: boolean): JcsValue => {
  if (typeof raw !== "string") throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "expected JSON string", culprit: "caller" });
  let parsed: JcsValue;
  try {
    parsed = trusted ? parseJsonTrustedValue(raw) : parseJsonValue(raw);
  } catch (err) {
    if (err instanceof CapcliDomainError) throw err;
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "invalid JSON", culprit: "caller" });
  }
  return normalizeNode(parsed, [], 0);
};

export function parseJcs(raw: string): JcsValue {
  return parseJsonNormalized(raw, false);
}

export function parseJcsTrusted(raw: string): JcsValue {
  return parseJsonNormalized(raw, true);
}

export function parseJcsObjectCore(raw: string, label: string): JcsObject {
  const doc = parseJcs(raw);
  if (!isJcsObject(doc))
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `${label} must be a JSON object`, culprit: "caller" });
  return doc;
}

export function computeViewResultHashCore(
  items: readonly JcsObject[],
  pagination: ViewPagination,
  volatile_cols: readonly string[],
  sha256Hex: HashFn,
): string {
  const vol = new Set(volatile_cols);
  const scrubbed = items.map((row) => fromEntries(objectEntries(row).filter(([k]) => !vol.has(k))));
  return sha256Hex(
    canonicalizeJcs({ items: scrubbed, pagination: { has_more: pagination.has_more, next_cursor: pagination.next_cursor } }),
  );
}
