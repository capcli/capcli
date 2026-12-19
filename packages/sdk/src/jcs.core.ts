import { type JcsObject, type JcsValue, createCapcliError } from "@capcli/protocol";

const MAX_DEPTH = 64;
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const codeUnitCmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const fail = (msg: string, measured?: number, ceiling?: number): never => {
  throw createCapcliError("E_CONTRACT_VIOLATION", msg, "caller", measured, ceiling);
};
const validNum = (n: number): number => (Number.isFinite(n) && !Object.is(n, -0) ? n : fail("invalid JCS number"));
const validStr = (s: string): string => (LONE_SURROGATE.test(s) ? fail("lone UTF-16 surrogate in JCS string") : s);
const enter = (value: object, seen: WeakSet<object>, depth: number): void => {
  if (depth > MAX_DEPTH) fail(`JCS depth exceeds ${MAX_DEPTH}`, depth, MAX_DEPTH);
  if (seen.has(value)) fail("cyclic JCS value");
  seen.add(value);
};
const assertPlain = (value: object): void => {
  const proto: object | null = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) fail("expected plain JCS object");
};

function encodeNode(value: JcsValue | object, seen: WeakSet<object>, depth: number): string {
  if (value === null || typeof value === "boolean") return String(value);
  if (typeof value === "string") return JSON.stringify(validStr(value));
  if (typeof value === "number") return JSON.stringify(validNum(value));
  if (typeof value !== "object") return fail(`unsupported JCS type ${typeof value}`);
  enter(value, seen, depth);
  try {
    if (Array.isArray(value)) return `[${Array.from(value, (item) => encodeNode(item, seen, depth + 1)).join(",")}]`;
    assertPlain(value);
    return `{${Object.entries(value)
      .sort(([a], [b]) => codeUnitCmp(a, b))
      .map(([k, v]) => `${JSON.stringify(validStr(k))}:${encodeNode(v, seen, depth + 1)}`)
      .join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

function normalizeNode(value: JcsValue | object, seen: WeakSet<object>, depth: number): JcsValue {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return validStr(value);
  if (typeof value === "number") return validNum(value);
  if (typeof value !== "object") return fail(`unsupported JCS type ${typeof value}`);
  enter(value, seen, depth);
  try {
    if (Array.isArray(value)) return Array.from(value, (item) => normalizeNode(item, seen, depth + 1));
    assertPlain(value);
    return Object.fromEntries(
      Object.entries(value).map(([k, v]): readonly [string, JcsValue] => [validStr(k), normalizeNode(v, seen, depth + 1)]),
    );
  } finally {
    seen.delete(value);
  }
}

export const canonicalizeJcsCore = (value: JcsValue): string => encodeNode(value, new WeakSet(), 0);
export const canonicalizeEnvelopeCore = (value: object): string => encodeNode(value, new WeakSet(), 0);
export const assertStrictJcsCore = (value: JcsValue | object): JcsValue => normalizeNode(value, new WeakSet(), 0);
export function parseJcsCore(raw: string): JcsValue {
  if (typeof raw !== "string") return fail("expected JSON string");
  let parsed: JcsValue;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return fail(err instanceof Error ? err.message : "invalid JSON");
  }
  return normalizeNode(parsed, new WeakSet(), 0);
}
export const isJcsObjectValueCore = (value: JcsValue | undefined | null): value is JcsObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
