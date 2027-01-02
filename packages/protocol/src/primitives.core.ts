import { createCapcliError } from "./diagnostics.core.js";
import type { JcsObject, JcsValue, LookupResult } from "./wire.types.js";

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

export function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Reflect.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function isJcsObject(value: unknown): value is JcsObject {
  return isPlainRecord(value);
}

export type PatchPhase<TPhase, TPatch extends Partial<Record<string, unknown>>> = {
  readonly [K in keyof TPhase]: K extends keyof TPatch ? TPatch[K] : TPhase[K];
};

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

export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const byteAt = (bytes: Uint8Array, index: number): number => bytes[index] ?? 0;

const b64Char = (index: number): string => B64_ALPHABET[index] ?? "";

function encodeTriplet(bytes: Uint8Array, index: number): string {
  const b0 = byteAt(bytes, index);
  const has1 = index + 1 < bytes.byteLength;
  const has2 = index + 2 < bytes.byteLength;
  const b1 = has1 ? byteAt(bytes, index + 1) : 0;
  const b2 = has2 ? byteAt(bytes, index + 2) : 0;
  const third = has1 ? b64Char(((b1 & 0x0f) << 2) | (has2 ? b2 >> 6 : 0)) : "=";
  const fourth = has2 ? b64Char(b2 & 0x3f) : "=";
  return b64Char(b0 >> 2) + b64Char(((b0 & 0x03) << 4) | (has1 ? b1 >> 4 : 0)) + third + fourth;
}

export function encodeBase64Pure(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 3) out += encodeTriplet(bytes, i);
  return out;
}

export function hexOfBytesCore(bytes: Uint8Array, upper = false): string {
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return upper ? hex.toUpperCase() : hex;
}

export function readU32BeCore(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) | ((bytes[offset + 1] ?? 0) << 16) | ((bytes[offset + 2] ?? 0) << 8) | (bytes[offset + 3] ?? 0)) >>> 0
  );
}

export function writeU32BeCore(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, false);
  return out;
}

export function readU32LeCore(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16) | ((bytes[offset + 3] ?? 0) << 24)) >>> 0
  );
}

export function writeU32LeCore(value: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value >>> 0, true);
  return out;
}

interface TextEncoderLike {
  encode(input?: string): Uint8Array<ArrayBuffer>;
}

interface TextDecoderLike {
  decode(input?: Uint8Array, options?: { readonly stream?: boolean | undefined }): string;
}

declare const TextEncoder: { new (): TextEncoderLike };
declare const TextDecoder: {
  new (label?: string, options?: { readonly fatal?: boolean | undefined }): TextDecoderLike;
};

const UTF8_ENCODER: TextEncoderLike = new TextEncoder();
const UTF8_FATAL_DECODER: TextDecoderLike = new TextDecoder("utf-8", { fatal: true });
const UTF8_LOSSY_DECODER: TextDecoderLike = new TextDecoder();

export function utf8Bytes(text: string): Uint8Array<ArrayBuffer> {
  return UTF8_ENCODER.encode(text);
}

export function decodeUtf8(bytes: Uint8Array): string {
  return UTF8_FATAL_DECODER.decode(bytes);
}

export function decodeUtf8Lossy(bytes: Uint8Array): string {
  return UTF8_LOSSY_DECODER.decode(bytes);
}

export interface Utf8StreamDecoder {
  readonly decode: (chunk?: Uint8Array) => string;
}

export function createUtf8StreamDecoder(): Utf8StreamDecoder {
  const decoder = new TextDecoder();
  return { decode: (chunk?: Uint8Array): string => decoder.decode(chunk, { stream: chunk !== undefined }) };
}

const BLOCKED_SEGMENT_RE = /^(?:__proto__|constructor|prototype)$/;

const ARRAY_INDEX_RE = /^(?:0|[1-9][0-9]*)$/;

const stripJsonPathPrefix = (pathExpr: string): string => {
  if (pathExpr === "$") return "";
  if (pathExpr.startsWith("$.")) return pathExpr.slice(2);
  return pathExpr;
};

const isValidDotPath = (path: string): boolean =>
  path.length > 0 && !path.startsWith(".") && !path.endsWith(".") && !path.includes("..") && path.length <= 256;

const stepDotPath = (current: JcsValue, segment: string): LookupResult<JcsValue> => {
  if (BLOCKED_SEGMENT_RE.test(segment)) return { found: false };
  if (Array.isArray(current)) {
    const items: readonly JcsValue[] = current;
    if (!ARRAY_INDEX_RE.test(segment)) return { found: false };
    const index = Number(segment);
    const item: JcsValue | undefined = index < items.length ? items[index] : undefined;
    return item === undefined ? { found: false } : { found: true, value: item };
  }
  if (!isJcsObject(current) || !Object.hasOwn(current, segment)) return { found: false };
  const next: JcsValue | undefined = current[segment];
  return next === undefined ? { found: false } : { found: true, value: next };
};

export function getDotPath(root: JcsValue, pathExpr: string): LookupResult<JcsValue> {
  const path = stripJsonPathPrefix(pathExpr);
  if (pathExpr !== "$" && !isValidDotPath(path)) return { found: false };
  let current: JcsValue = root;
  for (const segment of path.length === 0 ? [] : path.split(".")) {
    const step = stepDotPath(current, segment);
    if (!step.found) return { found: false };
    current = step.value;
  }
  return { found: true, value: current };
}

export function pickJsonField(data: JcsObject, pickPath: string | undefined): JcsValue {
  if (pickPath === undefined || pickPath.length === 0) return data;
  const dot = getDotPath(data, pickPath);
  if (!dot.found) throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `pick path not found: ${pickPath}` });
  return dot.value;
}

const ARRAY_INDEX_SEG_RE = /^[0-9]+$/;

export function normalizeDotPath(path: string, rejectArrayIndex = false): string {
  const stripped = path.startsWith("/") ? path.slice(1) : path;
  const normalized = stripped.replaceAll("/", ".");
  if (rejectArrayIndex && normalized.split(".").some((seg) => ARRAY_INDEX_SEG_RE.test(seg))) {
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: `Array index path "${path}" is forbidden`, culprit: "caller" });
  }
  return normalized;
}

const MS_PER_DAY = 86_400_000;

export const floorDivCore = (a: number, b: number): number => Math.floor(a / b);

export const daysFromCivilCore = (year: number, month: number, day: number): number => {
  const y = month <= 2 ? year - 1 : year;
  const era = floorDivCore(y, 400);
  const yoe = y - era * 400;
  const mp = month > 2 ? month - 3 : month + 9;
  const doy = floorDivCore(153 * mp + 2, 5) + day - 1;
  const doe = yoe * 365 + floorDivCore(yoe, 4) - floorDivCore(yoe, 100) + doy;
  return era * 146_097 + doe - 719_468;
};

const MONTHS: Readonly<Record<string, number>> = {
  Jan: 1,
  Feb: 2,
  Mar: 3,
  Apr: 4,
  May: 5,
  Jun: 6,
  Jul: 7,
  Aug: 8,
  Sep: 9,
  Oct: 10,
  Nov: 11,
  Dec: 12,
};

const DAYS_IN_MONTH: readonly number[] = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

export const isLeapYearCore = (year: number): boolean => year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);

interface HttpDateParts {
  readonly year: number;
  readonly monthName: string;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

const IMF_FIXDATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const RFC850_DATE_RE =
  /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (\d{2})-(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE_RE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) ([ \d]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

const partsOf = (
  day: string | undefined,
  monthName: string | undefined,
  year: number,
  hour: string | undefined,
  minute: string | undefined,
  second: string | undefined,
): HttpDateParts | null =>
  day === undefined || monthName === undefined || hour === undefined || minute === undefined || second === undefined
    ? null
    : { year, monthName, day: Number(day), hour: Number(hour), minute: Number(minute), second: Number(second) };

const matchHttpDate = (raw: string): HttpDateParts | null => {
  const imf = IMF_FIXDATE_RE.exec(raw);
  if (imf !== null) return partsOf(imf[1], imf[2], Number(imf[3]), imf[4], imf[5], imf[6]);
  const rfc850 = RFC850_DATE_RE.exec(raw);
  if (rfc850 !== null) {
    const twoDigitYear = Number(rfc850[3]);
    return partsOf(rfc850[1], rfc850[2], twoDigitYear >= 70 ? 1900 + twoDigitYear : 2000 + twoDigitYear, rfc850[4], rfc850[5], rfc850[6]);
  }
  const asctime = ASCTIME_DATE_RE.exec(raw);
  if (asctime !== null) return partsOf(asctime[2], asctime[1], Number(asctime[6]), asctime[3], asctime[4], asctime[5]);
  return null;
};

export function parseHttpDateMsCore(raw: string): number {
  const parts = matchHttpDate(raw.trim());
  if (parts === null) return Number.NaN;
  const month = MONTHS[parts.monthName];
  if (month === undefined) return Number.NaN;
  const maxDay = month === 2 && isLeapYearCore(parts.year) ? 29 : (DAYS_IN_MONTH[month - 1] ?? 0);
  if (parts.day < 1 || parts.day > maxDay || parts.hour > 23 || parts.minute > 59 || parts.second > 60) return Number.NaN;
  const days = daysFromCivilCore(parts.year, month, parts.day);
  return days * MS_PER_DAY + parts.hour * 3_600_000 + parts.minute * 60_000 + parts.second * 1_000;
}
