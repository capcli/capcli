import { createHash, createHmac } from "node:crypto";

/** Lowercase SHA-256 hex digest of UTF-8 input. */
export const sha256HexCore = (data: string): string => createHash("sha256").update(data, "utf8").digest("hex");

/** Lowercase HMAC-SHA256 hex tag for UTF-8 key and message. */
export const hmacSha256HexCore = (key: string, message: string): string => createHmac("sha256", key).update(message, "utf8").digest("hex");

/** Deterministic RFC-4122 v8 UUID derived unambiguously from tuple. */
export function deriveTurnUuidCore(permitId: string, signalId: string, opSeq: number): string {
  const h = sha256HexCore(JSON.stringify([permitId, signalId, opSeq]));
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${((Number.parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0")}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}
