import { assertSha256Hex } from "./constants.core.js";
import { assertJsonText, parseJsonTrustedValue, parseJsonValue } from "./decode.core.js";
import { CapcliDomainError, contractError, createCapcliError } from "./diagnostics.core.js";
import type { ViewPagination } from "./engine.types.js";
import { cmpLex, decodeUtf8, fromEntries, hexOfBytesCore, isArrayOf, isJcsObject, objectEntries, utf8Bytes } from "./primitives.core.js";
import type { HashFn, HmacFn, JcsObject, JcsValue } from "./wire.types.js";

const MAX_JCS_DEPTH = 64;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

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
  volatileCols: readonly string[],
  sha256Hex: HashFn,
): string {
  const vol = new Set(volatileCols);
  const scrubbed = items.map((row) => fromEntries(objectEntries(row).filter(([k]) => !vol.has(k))));
  return sha256Hex(
    canonicalizeJcs({ items: scrubbed, pagination: { has_more: pagination.has_more, next_cursor: pagination.next_cursor } }),
  );
}

const K: readonly number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be,
  0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa,
  0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85,
  0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3,
  0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f,
  0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

type State = readonly [number, number, number, number, number, number, number, number];

const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));
const at = (arr: readonly number[], i: number): number => arr[i] ?? 0;

function paddedBlocks(data: Uint8Array): Uint8Array {
  const bitLen = data.byteLength * 8;
  const total = Math.ceil((data.byteLength + 9) / 64) * 64;
  const out = new Uint8Array(total);
  out.set(data);
  out[data.byteLength] = 0x80;
  const view = new DataView(out.buffer);
  view.setUint32(total - 4, bitLen >>> 0);
  view.setUint32(total - 8, Math.floor(bitLen / 0x100000000));
  return out;
}

function schedule(block: Uint8Array, offset: number): readonly number[] {
  const view = new DataView(block.buffer, block.byteOffset + offset, 64);
  const w: number[] = Array.from({ length: 64 }, (_, i) => (i < 16 ? view.getUint32(i * 4) : 0));
  for (let i = 16; i < 64; i++) {
    const x = at(w, i - 15);
    const y = at(w, i - 2);
    const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3);
    const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10);
    w[i] = (at(w, i - 16) + s0 + at(w, i - 7) + s1) >>> 0;
  }
  return w;
}

function round(state: State, w: readonly number[], i: number): State {
  const [a, b, c, d, e, f, g, hh] = state;
  const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
  const ch = (e & f) ^ (~e & g);
  const t1 = (hh + s1 + ch + at(K, i) + at(w, i)) >>> 0;
  const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
  const maj = (a & b) ^ (a & c) ^ (b & c);
  const t2 = (s0 + maj) >>> 0;
  return [(t1 + t2) >>> 0, a, b, c, (d + t1) >>> 0, e, f, g];
}

function compress(h: State, block: Uint8Array, offset: number): State {
  const w = schedule(block, offset);
  const end = K.reduce<State>((state, _k, i) => round(state, w, i), h);
  return [
    (h[0] + end[0]) >>> 0,
    (h[1] + end[1]) >>> 0,
    (h[2] + end[2]) >>> 0,
    (h[3] + end[3]) >>> 0,
    (h[4] + end[4]) >>> 0,
    (h[5] + end[5]) >>> 0,
    (h[6] + end[6]) >>> 0,
    (h[7] + end[7]) >>> 0,
  ];
}

function sha256Bytes(data: Uint8Array): Uint8Array {
  const blocks = paddedBlocks(data);
  const initial: State = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const offsets = Array.from({ length: blocks.byteLength / 64 }, (_, i) => i * 64);
  const h = offsets.reduce<State>((state, off) => compress(state, blocks, off), initial);
  const out = new Uint8Array(32);
  const view = new DataView(out.buffer);
  h.forEach((word, i) => view.setUint32(i * 4, word));
  return out;
}

export function sha256BytesHexPure(data: Uint8Array): string {
  return hexOfBytesCore(sha256Bytes(data));
}

export function sha256HexPure(data: string): string {
  return hexOfBytesCore(sha256Bytes(utf8Bytes(data)));
}

export function hmacSha256HexPure(key: string, message: string): string {
  const keyBytes = utf8Bytes(key);
  const blockKey = keyBytes.byteLength > 64 ? sha256Bytes(keyBytes) : keyBytes;
  const inner = new Uint8Array(64);
  const outer = new Uint8Array(64);
  for (let i = 0; i < 64; i++) {
    const b = blockKey[i] ?? 0;
    inner[i] = b ^ 0x36;
    outer[i] = b ^ 0x5c;
  }
  const messageBytes = utf8Bytes(message);
  const innerData = new Uint8Array(64 + messageBytes.byteLength);
  innerData.set(inner);
  innerData.set(messageBytes, 64);
  const outerData = new Uint8Array(64 + 32);
  outerData.set(outer);
  outerData.set(sha256Bytes(innerData), 64);
  return hexOfBytesCore(sha256Bytes(outerData));
}

export const deriveTurnUuid = (permit_id: string, signalId: string, opSeq: number, hmacSha256Hex: HmacFn): string => {
  if (permit_id.length === 0 || signalId.length === 0 || !Number.isInteger(opSeq) || opSeq < 0)
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "invalid turn uuid inputs" });
  const hex = assertSha256Hex(hmacSha256Hex(permit_id, canonicalizeJcs(["turn", signalId, opSeq])), "engine");
  const variant = ((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
};

export const deriveIoIdempotencyKey = (permit_id: string, invocationUuid: string, hmacSha256Hex: HmacFn): string => {
  if (permit_id.length === 0 || invocationUuid.length === 0)
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "invalid io idempotency key inputs" });
  return assertSha256Hex(hmacSha256Hex(permit_id, canonicalizeJcs(["io", invocationUuid])), "engine");
};

const SIGNATURES: Readonly<Record<string, readonly (readonly number[])[]>> = {
  "application/pdf": [[0x25, 0x50, 0x44, 0x46, 0x2d]],
  "image/png": [[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  "image/jpeg": [[0xff, 0xd8, 0xff]],
  "image/gif": [
    [0x47, 0x49, 0x46, 0x38, 0x37, 0x61],
    [0x47, 0x49, 0x46, 0x38, 0x39, 0x61],
  ],
  "image/bmp": [[0x42, 0x4d]],
  "image/x-icon": [[0x00, 0x00, 0x01, 0x00]],
  "image/tiff": [
    [0x49, 0x49, 0x2a, 0x00],
    [0x4d, 0x4d, 0x00, 0x2a],
  ],
  "application/zip": [
    [0x50, 0x4b, 0x03, 0x04],
    [0x50, 0x4b, 0x05, 0x06],
    [0x50, 0x4b, 0x07, 0x08],
  ],
  "application/gzip": [[0x1f, 0x8b]],
  "application/x-gzip": [[0x1f, 0x8b]],
  "audio/mpeg": [[0x49, 0x44, 0x33]],
  "audio/wav": [[0x52, 0x49, 0x46, 0x46]],
  "audio/x-wav": [[0x52, 0x49, 0x46, 0x46]],
  "image/webp": [[0x52, 0x49, 0x46, 0x46]],
};

const ZIP_FAMILY: readonly string[] = [
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.oasis.opendocument.text",
  "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.oasis.opendocument.presentation",
  "application/java-archive",
  "application/epub+zip",
];

const hasPrefix = (bytes: Uint8Array, prefix: readonly number[], offset = 0): boolean =>
  prefix.every((byte, idx) => bytes[offset + idx] === byte);

const asciiAt = (bytes: Uint8Array, offset: number, text: string): boolean =>
  hasPrefix(
    bytes,
    [...text].map((ch) => ch.charCodeAt(0)),
    offset,
  );

function sniffKnownMimeCore(bytes: Uint8Array): string | null {
  for (const [mime, signatures] of objectEntries(SIGNATURES)) {
    if (mime === "image/webp" || mime === "audio/wav" || mime === "audio/x-wav") continue;
    if (signatures.some((sig) => hasPrefix(bytes, sig))) return mime;
  }
  if (asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WEBP")) return "image/webp";
  if (asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "WAVE")) return "audio/wav";
  if (asciiAt(bytes, 4, "ftyp")) return "video/mp4";
  return null;
}

function decodeTextCore(bytes: Uint8Array): string | null {
  try {
    return decodeUtf8(bytes);
  } catch {
    return null;
  }
}

const DETECTED_REQUIRED: Readonly<Record<string, string>> = {
  "image/webp": "image/webp",
  "audio/wav": "audio/wav",
  "audio/x-wav": "audio/wav",
  "video/mp4": "video/mp4",
};

function assertSignatureMimeCore(bytes: Uint8Array, declared: string, detected: string | null): void {
  const required = DETECTED_REQUIRED[declared];
  if (required !== undefined && detected !== required)
    throw contractError(
      `blob mime mismatch: declared ${declared} but content sniffs as ${detected ?? "unknown binary"}; pass the correct --mime or fix the file`,
    );
  const signatures = SIGNATURES[declared] ?? (ZIP_FAMILY.includes(declared) ? SIGNATURES["application/zip"] : undefined);
  if (signatures !== undefined && !signatures.some((sig) => hasPrefix(bytes, sig)))
    throw contractError(
      `blob mime mismatch: declared ${declared} but content sniffs as ${detected ?? "unknown binary"}; pass the correct --mime or fix the file`,
    );
}

const isJsonMime = (declared: string): boolean => declared === "application/json" || declared.endsWith("+json");
const isXmlMime = (declared: string): boolean =>
  declared === "application/xml" || declared === "image/svg+xml" || declared.endsWith("+xml");
const isTextMime = (declared: string): boolean => declared.startsWith("text/") || isJsonMime(declared) || isXmlMime(declared);

function assertTextMimeCore(bytes: Uint8Array, declared: string, detected: string | null): void {
  const text = decodeTextCore(bytes);
  if (text === null || bytes.includes(0))
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: `blob mime mismatch: declared ${declared} but content sniffs as ${detected ?? "binary data"}; pass the correct --mime or fix the file`,
      culprit: "caller",
    });
  if (detected !== null)
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: `blob mime mismatch: declared ${declared} but content sniffs as ${detected}; pass the correct --mime or fix the file`,
      culprit: "caller",
    });
  if (isJsonMime(declared)) {
    try {
      assertJsonText(text);
    } catch {
      throw createCapcliError({
        code: "E_CONTRACT_VIOLATION",
        remedy: `blob mime mismatch: declared ${declared} but content sniffs as invalid JSON text; pass the correct --mime or fix the file`,
        culprit: "caller",
      });
    }
  }
  if (isXmlMime(declared) && !text.trimStart().startsWith("<"))
    throw createCapcliError({
      code: "E_CONTRACT_VIOLATION",
      remedy: `blob mime mismatch: declared ${declared} but content sniffs as non-XML text; pass the correct --mime or fix the file`,
      culprit: "caller",
    });
}

export function assertBlobMimeMatches(bytes: Uint8Array, mime: string): void {
  const declared = (mime.split(";")[0] ?? "").trim().toLowerCase();
  if (declared.length === 0)
    throw createCapcliError({ code: "E_CONTRACT_VIOLATION", remedy: "blob mime must be a non-empty mime type", culprit: "caller" });
  const detected = sniffKnownMimeCore(bytes);
  assertSignatureMimeCore(bytes, declared, detected);
  if (isTextMime(declared)) assertTextMimeCore(bytes, declared, detected);
}
