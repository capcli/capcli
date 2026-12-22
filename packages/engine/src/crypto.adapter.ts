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
  let bin: string;
  try {
    bin = atob(encoded);
  } catch {
    throw createCapcliError("E_CONTRACT_VIOLATION", "value is not valid base64", "caller");
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

const malformedSigningKey = (): never => {
  throw createCapcliError(
    "E_CONTRACT_VIOLATION",
    "bundle signing key is malformed; expected an Ed25519 private key in PKCS8 PEM form (CAPCLI_BUNDLE_SIGNING_KEY or <state>/private/keys/bundle-signing.key)",
    "caller",
  );
};

const malformedPublicKey = (): never => {
  throw createCapcliError(
    "E_CONTRACT_VIOLATION",
    "bundle public key is malformed; expected an Ed25519 public key as base64 SPKI DER or PEM (CAPCLI_BUNDLE_PUBKEY)",
    "caller",
  );
};

const privateKeyObject = (privateKeyPem: string): ReturnType<typeof createPrivateKey> => {
  try {
    const key = createPrivateKey(privateKeyPem);
    if (key.asymmetricKeyType !== "ed25519") return malformedSigningKey();
    return key;
  } catch (err) {
    if (err instanceof Error && err.name === "CapcliDomainError") throw err;
    return malformedSigningKey();
  }
};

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
  const key = privateKeyObject(privateKeyPem);
  return encodeBase64BytesAdapter(new Uint8Array(sign(null, new TextEncoder().encode(payload), key)));
}

const publicKeyObject = (publicKey: string): ReturnType<typeof createPublicKey> => {
  const trimmed = publicKey.trim();
  try {
    const key = trimmed.includes("BEGIN PUBLIC KEY")
      ? createPublicKey(trimmed)
      : createPublicKey({ key: decodeBase64Adapter(trimmed.replace(/\s+/g, "")), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ed25519") return malformedPublicKey();
    return key;
  } catch (err) {
    if (err instanceof Error && err.name === "CapcliDomainError") {
      throw createCapcliError(
        "E_CONTRACT_VIOLATION",
        "bundle public key is malformed; expected an Ed25519 public key as base64 SPKI DER or PEM (CAPCLI_BUNDLE_PUBKEY)",
        "caller",
      );
    }
    return malformedPublicKey();
  }
};

export function verifyEd25519SyncAdapter(publicKey: string, payload: string, signatureBase64: string): boolean {
  const key = publicKeyObject(publicKey);
  try {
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
  const key = privateKeyObject(privateKeyPem);
  const publicKeyPem = createPublicKey(key).export({ format: "pem", type: "spki" }).toString();
  return { publicKeyPem, publicKeyBase64: pemToBase64Der(publicKeyPem) };
}

export function normalizeEd25519PublicKeyAdapter(publicKey: string): string {
  const key = publicKeyObject(publicKey);
  return pemToBase64Der(key.export({ format: "pem", type: "spki" }).toString());
}
