import { zstdDecompressSync } from "node:zlib";
import { assertByteCapCore, egressOverflowError, propertyValueCore } from "@capcli/protocol";

export function zstdCompressBytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(Bun.zstdCompressSync(bytes));
}

const zstdDecompressCappedSync: (bytes: Uint8Array, opts: { readonly maxOutputLength: number }) => Uint8Array = zstdDecompressSync;

const MAX_ZLIB_OUTPUT_BYTES = 4_294_967_296;

export function zstdDecompressBytesCapped(bytes: Uint8Array, maxBytes: number): Uint8Array {
  assertByteCapCore(maxBytes, "zstd decompress");
  let out: Uint8Array;
  try {
    out = zstdDecompressCappedSync(bytes, { maxOutputLength: Math.min(Math.max(maxBytes, 1), MAX_ZLIB_OUTPUT_BYTES) });
  } catch (err) {
    if (typeof err === "object" && err !== null && propertyValueCore(err, "code") === "ERR_BUFFER_TOO_LARGE")
      throw egressOverflowError(`decompressed bytes exceed ${maxBytes}`, maxBytes + 1, maxBytes);
    throw err;
  }
  if (out.byteLength > maxBytes) throw egressOverflowError(`decompressed bytes exceed ${maxBytes}`, out.byteLength, maxBytes);
  return new Uint8Array(out);
}
