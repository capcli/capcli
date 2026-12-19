import { createHash, createHmac, timingSafeEqual, verify as verifySignature } from "node:crypto";

export function sha256HexAdapter(data: string): string {
  return createHash("sha256").update(data, "utf8").digest("hex");
}

export function sha256BytesAdapter(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function hmacSha256HexAdapter(key: string, message: string): string {
  return createHmac("sha256", key).update(message, "utf8").digest("hex");
}

export function hmacSha256BytesAdapter(keyBytes: Uint8Array, message: string): Uint8Array {
  return new Uint8Array(createHmac("sha256", keyBytes).update(message, "utf8").digest());
}

export function timingSafeEqBufAdapter(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

export function encodeBase64Adapter(data: string): string {
  return Buffer.from(data, "utf8").toString("base64");
}

export function encodeBase64BytesAdapter(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

export function decodeBase64TextAdapter(encoded: string): string {
  return Buffer.from(encoded, "base64").toString("utf8");
}

export function decodeBase64Adapter(encoded: string): Uint8Array {
  return new Uint8Array(Buffer.from(encoded, "base64"));
}

export function decodeHexAdapter(encoded: string): Uint8Array {
  return new Uint8Array(Buffer.from(encoded, "hex"));
}

/** Ed25519 webhook signature verification (injected into webhook.core as a pure dependency). */
export function verifyEd25519Adapter(publicKey: string, signedPayload: string, signature: Uint8Array): boolean {
  try {
    return verifySignature(null, Buffer.from(signedPayload, "utf8"), publicKey, Buffer.from(signature));
  } catch {
    return false;
  }
}
