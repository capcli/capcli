export function zstdCompressBytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(Bun.zstdCompressSync(bytes));
}

export function zstdDecompressBytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(Bun.zstdDecompressSync(bytes));
}
