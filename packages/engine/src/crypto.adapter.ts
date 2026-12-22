import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { createCapcliError, encodeBase64PureCore } from "@capcli/protocol";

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

const pemToBase64Der = (pem: string): string => pem.replace(PEM_EDGE_RE, "");

export function signEd25519SyncAdapter(privateKeyPem: string, payload: string): string {
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== "ed25519") throw createCapcliError("E_CONTRACT_VIOLATION", "bundle signing key is not Ed25519", "caller");
  return encodeBase64BytesAdapter(new Uint8Array(sign(null, new TextEncoder().encode(payload), key)));
}

const publicKeyObject = (publicKey: string): ReturnType<typeof createPublicKey> => {
  const trimmed = publicKey.trim();
  if (trimmed.includes("BEGIN PUBLIC KEY")) return createPublicKey(trimmed);
  return createPublicKey({ key: decodeBase64Adapter(trimmed), format: "der", type: "spki" });
};

export function verifyEd25519SyncAdapter(publicKey: string, payload: string, signatureBase64: string): boolean {
  try {
    const key = publicKeyObject(publicKey);
    if (key.asymmetricKeyType !== "ed25519") return false;
    return verify(null, new TextEncoder().encode(payload), key, decodeBase64Adapter(signatureBase64));
  } catch {
    return false;
  }
}

export function generateEd25519KeyPairAdapter(): {
  readonly privateKeyPem: string;
  readonly publicKeyPem: string;
  readonly publicKeyBase64: string;
} {
  const pair = generateKeyPairSync("ed25519");
  const privateKeyPem = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const publicKeyPem = pair.publicKey.export({ format: "pem", type: "spki" }).toString();
  return { privateKeyPem, publicKeyPem, publicKeyBase64: pemToBase64Der(publicKeyPem) };
}

export function deriveEd25519PublicKeyAdapter(privateKeyPem: string): {
  readonly publicKeyPem: string;
  readonly publicKeyBase64: string;
} {
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== "ed25519") throw createCapcliError("E_CONTRACT_VIOLATION", "bundle signing key is not Ed25519", "caller");
  const publicKeyPem = createPublicKey(key).export({ format: "pem", type: "spki" }).toString();
  return { publicKeyPem, publicKeyBase64: pemToBase64Der(publicKeyPem) };
}

export function normalizeEd25519PublicKeyAdapter(publicKey: string): string {
  const key = publicKeyObject(publicKey);
  if (key.asymmetricKeyType !== "ed25519")
    throw createCapcliError("E_CONTRACT_VIOLATION", "pinned bundle public key is not Ed25519", "caller");
  return pemToBase64Der(key.export({ format: "pem", type: "spki" }).toString());
}
