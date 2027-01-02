import { contractFail } from "./diagnostics.core.js";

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

export function decodeBase64Pure(encoded: string): Uint8Array<ArrayBuffer> {
  if (encoded.length % 4 !== 0) contractFail("value is not valid base64");
  const padding = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  const bodyLength = encoded.length - padding;
  const out = new Uint8Array((encoded.length / 4) * 3 - padding);
  let written = 0;
  for (let i = 0; i < encoded.length; i += 4) {
    let acc = 0;
    for (let j = 0; j < 4; j += 1) {
      const ch = encoded[i + j] ?? "";
      if (i + j >= bodyLength) {
        if (ch !== "=") contractFail("value is not valid base64");
        acc <<= 6;
        continue;
      }
      const value = B64_ALPHABET.indexOf(ch);
      if (value === -1) contractFail("value is not valid base64");
      acc = (acc << 6) | value;
    }
    if (written < out.length) out[written++] = (acc >> 16) & 0xff;
    if (written < out.length) out[written++] = (acc >> 8) & 0xff;
    if (written < out.length) out[written++] = acc & 0xff;
  }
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
