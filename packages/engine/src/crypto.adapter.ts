import { encodeBase64PureCore } from "@capcli/protocol";

const PEM_EDGE_RE = /-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s+/g;
const HEX_RE = /^[0-9a-fA-F]*$/;

export function sha256HexAdapter(data: string): string {
  return new Bun.CryptoHasher("sha256").update(data, "utf8").digest("hex");
}

export function sha256BytesAdapter(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

export function hmacSha256HexAdapter(key: string, message: string): string {
  return new Bun.CryptoHasher("sha256", key).update(message, "utf8").digest("hex");
}

export function hmacSha256BytesAdapter(keyBytes: Uint8Array, message: string): Uint8Array {
  return new Uint8Array(new Bun.CryptoHasher("sha256", keyBytes).update(message, "utf8").digest());
}

export function timingSafeEqBufAdapter(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

export function encodeBase64Adapter(data: string): string {
  return encodeBase64PureCore(new TextEncoder().encode(data));
}

export function encodeBase64BytesAdapter(bytes: Uint8Array): string {
  return encodeBase64PureCore(bytes);
}

export function decodeBase64Adapter(encoded: string): Uint8Array {
  const bin = atob(encoded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

export function decodeBase64TextAdapter(encoded: string): string {
  return new TextDecoder("utf-8", { fatal: true }).decode(decodeBase64Adapter(encoded));
}

export function decodeHexAdapter(encoded: string): Uint8Array {
  if (encoded.length % 2 !== 0 || !HEX_RE.test(encoded)) return new Uint8Array();
  const out = new Uint8Array(encoded.length / 2);
  for (let i = 0; i < encoded.length; i += 2) out[i / 2] = Number.parseInt(encoded.slice(i, i + 2), 16);
  return out;
}

export async function verifyEd25519Adapter(publicKey: string, signedPayload: string, signature: Uint8Array): Promise<boolean> {
  try {
    const spki = decodeBase64Adapter(publicKey.replace(PEM_EDGE_RE, ""));
    const key = await crypto.subtle.importKey("spki", new Uint8Array(spki), { name: "Ed25519" }, false, ["verify"]);
    return await crypto.subtle.verify("Ed25519", key, new Uint8Array(signature), new TextEncoder().encode(signedPayload));
  } catch {
    return false;
  }
}
