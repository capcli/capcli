import {
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes as nodeRandomBytes,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";
import { type BearerAuthResult, DiagCode, createCapcliError, strictBearerToken, utf8Bytes } from "@capcli/protocol";
import type { WriteAtomicBytesFn } from "./runtime.types.js";

export function randomBytes(length: number): Uint8Array {
  return new Uint8Array(nodeRandomBytes(length));
}

export function timingSafeTokenEq(a: string, b: string): boolean {
  const da = new Bun.CryptoHasher("sha256").update(a, "utf8").digest();
  const db = new Bun.CryptoHasher("sha256").update(b, "utf8").digest();
  return timingSafeEqual(da, db);
}

export function timingSafeEqBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

export function classifyBearerAuth(
  headers: Readonly<Record<string, string>>,
  opts: { readonly requireBearer: boolean; readonly expectedToken?: string | undefined },
): BearerAuthResult {
  const bearer = strictBearerToken(headers);
  if (headers["authorization"] !== undefined && bearer === null) return { kind: "malformed" };
  if (opts.requireBearer && bearer === null) return { kind: "required" };
  if (
    bearer !== null &&
    opts.expectedToken !== undefined &&
    opts.expectedToken.length > 0 &&
    !timingSafeTokenEq(bearer, opts.expectedToken)
  )
    return { kind: "mismatch" };
  return { kind: "ok", token: bearer };
}

export const sha256Hex: (data: string) => string = (data) => new Bun.CryptoHasher("sha256").update(data, "utf8").digest("hex");

export const sha256Bytes: (bytes: Uint8Array) => string = (bytes) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

export const hmacSha256Hex: (key: string, message: string) => string = (key, message) =>
  new Bun.CryptoHasher("sha256", key).update(message, "utf8").digest("hex");

export const hmacSha256Bytes: (keyBytes: Uint8Array, message: string) => Uint8Array = (keyBytes, message) =>
  new Uint8Array(new Bun.CryptoHasher("sha256", keyBytes).update(message, "utf8").digest());

export interface Aes256GcmSealed {
  readonly ciphertext: Uint8Array;
  readonly authTag: Uint8Array;
}

export function aes256GcmEncrypt(
  key: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  opts?: { readonly aad?: Uint8Array | undefined; readonly authTagLength?: number | undefined },
): Aes256GcmSealed {
  const cipher = createCipheriv("aes-256-gcm", key, nonce, { authTagLength: opts?.authTagLength ?? 16 });
  if (opts?.aad !== undefined) cipher.setAAD(opts.aad);
  const ciphertext = new Uint8Array(Buffer.concat([cipher.update(plaintext), cipher.final()]));
  return { ciphertext, authTag: new Uint8Array(cipher.getAuthTag()) };
}

export function aes256GcmDecrypt(
  key: Uint8Array,
  nonce: Uint8Array,
  ciphertext: Uint8Array,
  authTag: Uint8Array,
  opts?: { readonly aad?: Uint8Array | undefined },
): Uint8Array {
  const decipher = createDecipheriv("aes-256-gcm", key, nonce, { authTagLength: authTag.byteLength });
  if (opts?.aad !== undefined) decipher.setAAD(opts.aad);
  decipher.setAuthTag(authTag);
  return new Uint8Array(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
}

export function encodeBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

export function decodeBase64(encoded: string): Uint8Array<ArrayBuffer> {
  let bin: string;
  try {
    bin = atob(encoded);
  } catch {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "value is not valid base64", culprit: "caller" });
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

const HEX_RE = /^[0-9a-fA-F]*$/;

export function decodeHex(encoded: string): Uint8Array<ArrayBuffer> {
  if (encoded.length % 2 !== 0 || !HEX_RE.test(encoded)) return new Uint8Array();
  const out = new Uint8Array(encoded.length / 2);
  for (let i = 0; i < encoded.length; i += 2) out[i / 2] = Number.parseInt(encoded.slice(i, i + 2), 16);
  return out;
}

const PEM_EDGE_RE = /-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s+/g;

const malformedSigningKey = (): never => {
  throw createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy:
      "bundle signing key is malformed; expected an Ed25519 private key in PKCS8 PEM form (CAPCLI_BUNDLE_SIGNING_KEY or <state>/private/keys/bundle-signing.key)",
    culprit: "caller",
  });
};

const malformedPublicKey = (): never => {
  throw createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy: "bundle public key is malformed; expected an Ed25519 public key as base64 SPKI DER or PEM (CAPCLI_BUNDLE_PUBKEY)",
    culprit: "caller",
  });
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

const pemToBase64Der = (pem: string): string => pem.replace(PEM_EDGE_RE, "");

export function signEd25519Sync(privateKeyPem: string, payload: string): string {
  const key = privateKeyObject(privateKeyPem);
  return encodeBase64(new Uint8Array(sign(null, utf8Bytes(payload), key)));
}

const publicKeyObject = (publicKey: string): ReturnType<typeof createPublicKey> => {
  const trimmed = publicKey.trim();
  try {
    const key = trimmed.includes("BEGIN PUBLIC KEY")
      ? createPublicKey(trimmed)
      : createPublicKey({ key: decodeBase64(trimmed.replace(/\s+/g, "")), format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ed25519") return malformedPublicKey();
    return key;
  } catch (err) {
    if (err instanceof Error && err.name === "CapcliDomainError") {
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: "bundle public key is malformed; expected an Ed25519 public key as base64 SPKI DER or PEM (CAPCLI_BUNDLE_PUBKEY)",
        culprit: "caller",
      });
    }
    return malformedPublicKey();
  }
};

export function verifyEd25519Sync(publicKey: string, payload: string, signatureBase64: string): boolean {
  const key = publicKeyObject(publicKey);
  try {
    return verify(null, utf8Bytes(payload), key, decodeBase64(signatureBase64));
  } catch {
    return false;
  }
}

export interface Ed25519KeyPair {
  readonly privateKeyPem: string;
  readonly publicKeyPem: string;
  readonly publicKeyBase64: string;
}

export function generateEd25519KeyPairSync(): Ed25519KeyPair {
  const pair = generateKeyPairSync("ed25519");
  const privateKeyPem = pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const publicKeyPem = pair.publicKey.export({ format: "pem", type: "spki" }).toString();
  return { privateKeyPem, publicKeyPem, publicKeyBase64: pemToBase64Der(publicKeyPem) };
}

export function deriveEd25519PublicKeySync(privateKeyPem: string): {
  readonly publicKeyPem: string;
  readonly publicKeyBase64: string;
} {
  const key = privateKeyObject(privateKeyPem);
  const publicKeyPem = createPublicKey(key).export({ format: "pem", type: "spki" }).toString();
  return { publicKeyPem, publicKeyBase64: pemToBase64Der(publicKeyPem) };
}

export function normalizeEd25519PublicKeySync(publicKey: string): string {
  const key = publicKeyObject(publicKey);
  return pemToBase64Der(key.export({ format: "pem", type: "spki" }).toString());
}

interface PrivateKeyFileDeps {
  readonly writeAtomicBytes: WriteAtomicBytesFn;
  readonly assertPrivateKeyFileMode: (keyPath: string, label: string) => void;
}

export function writePrivateKeyFileAtomicWithDeps(deps: PrivateKeyFileDeps, keyPath: string, pem: string): void {
  deps.writeAtomicBytes(keyPath, utf8Bytes(pem), { mode: 0o600, dirMode: 0o700 });
  deps.assertPrivateKeyFileMode(keyPath, "private key");
}
