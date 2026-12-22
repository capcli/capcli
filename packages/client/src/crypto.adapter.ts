import { encodeBase64PureCore } from "@capcli/protocol";

export function encodeBase64Value(data: string): string {
  return encodeBase64PureCore(new TextEncoder().encode(data));
}

export function encodeBase64BytesValue(bytes: Uint8Array): string {
  return encodeBase64PureCore(bytes);
}

export function decodeBase64Value(encoded: string): Uint8Array {
  const bin = atob(encoded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export function decodeBase64TextValue(encoded: string): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64Value(encoded));
}

export const sha256BytesValue = (bytes: Uint8Array): string => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

export const sha256HexValue = (data: string): string => new Bun.CryptoHasher("sha256").update(data, "utf8").digest("hex");
