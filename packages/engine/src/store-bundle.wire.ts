import type { BundleRow, EngineStoreHandle, JcsObject } from "@capcli/protocol";
import { canonicalizeJcs, createCapcliError, isPlainObject, parseJcs } from "@capcli/protocol";
import { deriveEd25519PublicKeyAdapter, normalizeEd25519PublicKeyAdapter, sha256BytesAdapter } from "./crypto.adapter.js";
import { verifyEd25519SyncAdapter } from "./crypto.adapter.js";
import { readOptionalFileTextAdapter } from "./fs-safe.adapter.js";
import { stderrLogAdapter } from "./runtime.adapter.js";
import { deriveStateDirFromDbPathCore } from "./store.core.js";
import { assertPrivateKeyFileModeAdapter } from "./vault-files.adapter.js";
import { readVaultEnvStrictAdapter } from "./vault.adapter.js";

const sigFail = (msg: string): never => {
  throw createCapcliError("E_SCHEMA_DRIFT", `bundle signature: ${msg}`, "engine");
};
const sigContractFail = (msg: string): never => {
  throw createCapcliError("E_CONTRACT_VIOLATION", `bundle signature: ${msg}`, "caller");
};
const assertClosedSigKeys = (obj: JcsObject, allowed: readonly string[], label: string): void => {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      sigContractFail(`${label} has unknown field ${JSON.stringify(key)}; closed schema allows only: ${allowed.join(", ")}`);
    }
  }
};
const sigStr = (obj: JcsObject, key: string): string =>
  typeof obj[key] === "string" && obj[key].length > 0 ? obj[key] : sigContractFail(`missing ${key}`);
function bundleTrustAnchor(store: EngineStoreHandle): string {
  const pinned = readVaultEnvStrictAdapter(
    "CAPCLI_BUNDLE_PUBKEY",
    "set it to the pinned Ed25519 public key (base64 SPKI DER or PEM) or unset it",
  );
  if (pinned !== undefined) return normalizeEd25519PublicKeyAdapter(pinned);
  const explicitKeyPath = readVaultEnvStrictAdapter(
    "CAPCLI_BUNDLE_SIGNING_KEY",
    "set it to the bundle signing key path or unset it to use <state>/private/keys/bundle-signing.key",
  );
  const keyPath = explicitKeyPath ?? `${deriveStateDirFromDbPathCore(store.dbPath)}/private/keys/bundle-signing.key`;
  const pem = readOptionalFileTextAdapter(keyPath);
  if (pem === null) {
    return sigContractFail(
      explicitKeyPath !== undefined
        ? `bundle signing key not found at CAPCLI_BUNDLE_SIGNING_KEY path ${keyPath}; create it, unset CAPCLI_BUNDLE_SIGNING_KEY, or pin CAPCLI_BUNDLE_PUBKEY`
        : "no pinned bundle public key for hydrate verification (CAPCLI_BUNDLE_PUBKEY, CAPCLI_BUNDLE_SIGNING_KEY, or local private/keys/bundle-signing.key)",
    );
  }
  assertPrivateKeyFileModeAdapter(keyPath, "bundle signing key");
  return deriveEd25519PublicKeyAdapter(pem).publicKeyBase64;
}
function signedFileMap(manifest: JcsObject): ReadonlyMap<string, { readonly sha256: string; readonly size: number }> {
  const entries = manifest["files"];
  if (!Array.isArray(entries)) throw sigContractFail("manifest files must be array");
  const signed = new Map<string, { readonly sha256: string; readonly size: number }>();
  for (const entry of entries) {
    if (!isPlainObject(entry)) sigContractFail("manifest file entry must be object");
    assertClosedSigKeys(entry, ["path", "sha256", "size"], "bundle.sig.json manifest file entry");
    const path = sigStr(entry, "path");
    const size = entry["size"];
    if (path === "bundle.sig.json" || signed.has(path) || typeof size !== "number" || !Number.isSafeInteger(size) || size < 0)
      sigContractFail(`manifest file path/size invalid: ${path}`);
    signed.set(path, { sha256: sigStr(entry, "sha256"), size });
  }
  return signed;
}
function assertSignedFiles(manifest: JcsObject, files: ReadonlyMap<string, Uint8Array>): void {
  const signed = signedFileMap(manifest);
  for (const required of ["registry.json", "contracts.d.ts", "vault_refs.json"])
    if (!signed.has(required)) sigFail(`signed file missing from manifest: ${required}`);
  if (signed.size !== files.size - 1) sigFail("manifest file set does not match hydrated artifacts");
  for (const [path, meta] of signed) {
    const bytes = files.get(path);
    if (bytes === undefined || bytes.byteLength !== meta.size || sha256BytesAdapter(bytes) !== meta.sha256)
      sigFail(`signed file content mismatch: ${path}`);
  }
}
function parseBundleSig(sigBytes: Uint8Array): JcsObject {
  let raw: ReturnType<typeof parseJcs>;
  try {
    raw = parseJcs(new TextDecoder("utf-8", { fatal: true }).decode(sigBytes));
  } catch {
    return sigContractFail("bundle.sig.json is not valid JSON");
  }
  if (!isPlainObject(raw)) return sigContractFail("bundle.sig.json must be object");
  assertClosedSigKeys(raw, ["version", "manifest", "signature", "public_key"], "bundle.sig.json");
  if (raw["version"] !== 2) return sigContractFail("bundle.sig.json version must be 2");
  return raw;
}
const assertUnsignedHydrateAllowed = (bundle: BundleRow, storedEnv: string | undefined, fileEnv: string | undefined): void => {
  if (storedEnv === "prod" || fileEnv === "prod") {
    sigContractFail("unsigned bundle rejected on hydrate in prod; CAPCLI_ALLOW_UNSIGNED_BUNDLE is not honored in prod");
  }
  const allowRaw = readVaultEnvStrictAdapter(
    "CAPCLI_ALLOW_UNSIGNED_BUNDLE",
    "set it to 1 to accept unsigned bundles outside prod, 0 to reject them, or unset it",
  );
  if (allowRaw !== undefined && allowRaw !== "0" && allowRaw !== "1") {
    sigContractFail(`CAPCLI_ALLOW_UNSIGNED_BUNDLE must be 0 or 1 (found ${JSON.stringify(allowRaw)})`);
  }
  if (allowRaw !== "1") {
    sigContractFail("unsigned bundle rejected on hydrate; set CAPCLI_ALLOW_UNSIGNED_BUNDLE=1 to accept legacy unsigned artifacts");
  }
  stderrLogAdapter("bundle_unsigned_accepted", { bundle_sha256: bundle.bundle_sha256 });
  return;
};

export function verifyHydratedBundleArtifacts(
  store: EngineStoreHandle,
  bundle: BundleRow,
  files: ReadonlyMap<string, Uint8Array>,
  storedEnv: string | undefined,
  fileEnv: string | undefined,
): void {
  const sigBytes = files.get("bundle.sig.json");
  if (sigBytes === undefined) {
    assertUnsignedHydrateAllowed(bundle, storedEnv, fileEnv);
    return;
  }
  const raw = parseBundleSig(sigBytes);
  const manifest = raw["manifest"];
  if (!isPlainObject(manifest)) throw sigContractFail("bundle.sig.json manifest must be object");
  assertClosedSigKeys(manifest, ["version", "bundle_sha256", "registry_sha256", "contracts_sha256", "files"], "bundle.sig.json manifest");
  if (manifest["version"] !== 2) sigContractFail("manifest version must be 2");
  const anchor = bundleTrustAnchor(store);
  if (normalizeEd25519PublicKeyAdapter(sigStr(raw, "public_key")) !== anchor) sigContractFail("bundle signed by unpinned key");
  if (!verifyEd25519SyncAdapter(anchor, canonicalizeJcs(manifest), sigStr(raw, "signature"))) sigContractFail("Ed25519 signature invalid");
  const enc = new TextEncoder();
  const hashes: readonly (readonly [string, string])[] = [
    ["bundle_sha256", bundle.bundle_sha256],
    ["registry_sha256", sha256BytesAdapter(enc.encode(bundle.registry_json))],
    ["contracts_sha256", sha256BytesAdapter(enc.encode(bundle.contracts_dts))],
  ];
  for (const [key, expected] of hashes) if (sigStr(manifest, key) !== expected) sigFail(`${key} mismatch`);
  assertSignedFiles(manifest, files);
}
