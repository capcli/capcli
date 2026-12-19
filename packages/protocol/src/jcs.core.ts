import { createCapcliError } from "./errors.core.js";
import { assertSha256Hex, cmpLex, isPlainObject } from "./validators.core.js";
import type { JcsObject, JcsValue } from "./wire.types.js";

const MAX_JCS_DEPTH = 64;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const jcsFail = (msg: string, measured?: number, ceiling?: number): never => {
  throw createCapcliError("E_CONTRACT_VIOLATION", msg, "caller", measured, ceiling);
};
const assertValidNum = (n: number): number => (Number.isFinite(n) && !Object.is(n, -0) ? n : jcsFail("invalid JCS number"));
const assertValidStr = (s: string): string => (LONE_SURROGATE_RE.test(s) ? jcsFail("lone UTF-16 surrogate in JCS string") : s);

const enterContainer = (value: object, seen: WeakSet<object>, depth: number): void => {
  if (depth > MAX_JCS_DEPTH) jcsFail(`JCS depth exceeds ${MAX_JCS_DEPTH}`, depth, MAX_JCS_DEPTH);
  if (seen.has(value)) jcsFail("cyclic JCS value");
  seen.add(value);
};

function encodeNode(value: JcsValue | object, seen: WeakSet<object>, depth: number): string {
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value === "string") return JSON.stringify(assertValidStr(value));
  if (typeof value === "number") return JSON.stringify(assertValidNum(value));
  if (typeof value !== "object") return jcsFail(`unsupported JCS type ${typeof value}`);
  enterContainer(value, seen, depth);
  try {
    if (Array.isArray(value)) return `[${Array.from(value, (item) => encodeNode(item, seen, depth + 1)).join(",")}]`;
    if (!isPlainObject(value)) return jcsFail("expected plain JCS object");
    return `{${Object.entries(value)
      .sort(([a], [b]) => cmpLex(a, b))
      .map(([k, v]) => `${JSON.stringify(assertValidStr(k))}:${encodeNode(v, seen, depth + 1)}`)
      .join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

function normalizeNode(value: JcsValue | object, seen: WeakSet<object>, depth: number): JcsValue {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return assertValidStr(value);
  if (typeof value === "number") return assertValidNum(value);
  if (typeof value !== "object") return jcsFail(`unsupported JCS type ${typeof value}`);
  enterContainer(value, seen, depth);
  try {
    if (Array.isArray(value)) return Array.from(value, (item) => normalizeNode(item, seen, depth + 1));
    if (!isPlainObject(value)) return jcsFail("expected plain JCS object");
    return Object.fromEntries(
      Object.entries(value).map(([k, v]): readonly [string, JcsValue] => [assertValidStr(k), normalizeNode(v, seen, depth + 1)]),
    );
  } finally {
    seen.delete(value);
  }
}

export function isValidJcsValue(
  value: JcsValue | object | bigint | symbol,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
): value is JcsValue {
  if (depth > MAX_JCS_DEPTH) return false;
  if (value === null) return true;
  if (typeof value === "string") return !LONE_SURROGATE_RE.test(value);
  if (typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value) && !Object.is(value, -0);
  if (typeof value !== "object" || seen.has(value)) return false;
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.every((item) => isValidJcsValue(item, seen, depth + 1));
    if (!isPlainObject(value)) return false;
    return Object.entries(value).every(([k, v]) => !LONE_SURROGATE_RE.test(k) && isValidJcsValue(v, seen, depth + 1));
  } finally {
    seen.delete(value);
  }
}

export const isJcsObject = (value: JcsValue | object | undefined | null): value is JcsObject => isPlainObject(value);

export const canonicalizeJcs = (value: JcsValue | object): string => encodeNode(value, new WeakSet(), 0);

export const assertStrictJcs = (value: JcsValue | object): JcsValue => normalizeNode(value, new WeakSet(), 0);

export function parseJcs(raw: string): JcsValue {
  if (typeof raw !== "string") return jcsFail("expected JSON string");
  let parsed: JcsValue;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return jcsFail(err instanceof Error ? err.message : "invalid JSON");
  }
  return normalizeNode(parsed, new WeakSet(), 0);
}

export const deriveTurnUuidCore = (permitId: string, signalId: string, opSeq: number, sha256: (data: string) => string): string => {
  if (permitId.length === 0 || signalId.length === 0 || !Number.isInteger(opSeq) || opSeq < 0)
    throw createCapcliError("E_CONTRACT_VIOLATION", "invalid turn uuid inputs");
  const hex = assertSha256Hex(sha256(canonicalizeJcs([permitId, signalId, opSeq])), "engine");
  const variant = ((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
};
