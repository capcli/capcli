export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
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

export function encodeBase64PureCore(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.byteLength; i += 3) {
    const b0 = bytes[i] ?? 0;
    const has1 = i + 1 < bytes.byteLength;
    const has2 = i + 2 < bytes.byteLength;
    const b1 = has1 ? (bytes[i + 1] ?? 0) : 0;
    const b2 = has2 ? (bytes[i + 2] ?? 0) : 0;
    out += B64_ALPHABET[b0 >> 2] ?? "";
    out += B64_ALPHABET[((b0 & 0x03) << 4) | (has1 ? b1 >> 4 : 0)] ?? "";
    out += has1 ? (B64_ALPHABET[((b1 & 0x0f) << 2) | (has2 ? b2 >> 6 : 0)] ?? "") : "=";
    out += has2 ? (B64_ALPHABET[b2 & 0x3f] ?? "") : "=";
  }
  return out;
}
