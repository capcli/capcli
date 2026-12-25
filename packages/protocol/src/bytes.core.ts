import { DiagCode, createCapcliError } from "./diagnostics.core.js";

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

/** Structural reader seam: adapters inject the platform stream reader; collect logic stays pure. */
export interface CappedByteReader {
  readonly read: () => Promise<{ readonly done: boolean; readonly value?: Uint8Array | undefined }>;
  readonly cancel: () => Promise<unknown>;
}

/**
 * Collect a byte stream up to `maxBytes`; overflow calls `onOverflow` (if any)
 * then throws E_EGRESS_OVERFLOW with measured/ceiling. The reader is always
 * cancelled on exit (done, overflow, or read failure); cancel errors are ignored.
 */
export async function collectCappedBytes(
  reader: CappedByteReader,
  maxBytes: number,
  overflowMessage: string,
  onOverflow?: () => void,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        onOverflow?.();
        throw createCapcliError({
          code: DiagCode.E_EGRESS_OVERFLOW,
          remedy: overflowMessage,
          culprit: "engine",
          measured: total,
          ceiling: maxBytes,
        });
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return concatBytes(chunks);
}
