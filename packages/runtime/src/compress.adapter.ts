import { zstdDecompressSync } from "node:zlib";
import { DiagCode, createCapcliError } from "@capcli/protocol";

export function zstdCompressBytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(Bun.zstdCompressSync(bytes));
}

export function zstdDecompressBytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(Bun.zstdDecompressSync(bytes));
}

const reflectGet: <T extends Exclude<WeakKey, symbol>>(target: T, key: string) => unknown = Reflect.get;

const zstdDecompressCappedSync: (bytes: Uint8Array, opts: { readonly maxOutputLength: number }) => Uint8Array = zstdDecompressSync;

const MAX_ZLIB_OUTPUT_BYTES = 4_294_967_296;

export function zstdDecompressBytesCapped(bytes: Uint8Array, maxBytes: number): Uint8Array {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `zstd decompress cap must be a non-negative integer, got ${maxBytes}`,
      culprit: "caller",
    });
  let out: Uint8Array;
  try {
    out = zstdDecompressCappedSync(bytes, { maxOutputLength: Math.min(Math.max(maxBytes, 1), MAX_ZLIB_OUTPUT_BYTES) });
  } catch (err) {
    if (typeof err === "object" && err !== null && reflectGet(err, "code") === "ERR_BUFFER_TOO_LARGE")
      throw createCapcliError({
        code: DiagCode.E_EGRESS_OVERFLOW,
        remedy: `decompressed bytes exceed ${maxBytes}`,
        culprit: "engine",
        measured: maxBytes + 1,
        ceiling: maxBytes,
      });
    throw err;
  }
  if (out.byteLength > maxBytes)
    throw createCapcliError({
      code: DiagCode.E_EGRESS_OVERFLOW,
      remedy: `decompressed bytes exceed ${maxBytes}`,
      culprit: "engine",
      measured: out.byteLength,
      ceiling: maxBytes,
    });
  return new Uint8Array(out);
}
