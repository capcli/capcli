import { type JcsObject, type JcsValue, canonicalizeJcs, cmpLex, createCapcliError, isPlainObject, parseJcs } from "@capcli/protocol";
import type { BundleFilesInput, BundleTrustDeps } from "./bundle-manifest.types.js";

export interface BundleManifestFile {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
}

export interface BundleManifestV2 {
  readonly version: 2;
  readonly bundle_sha256: string;
  readonly registry_sha256: string;
  readonly contracts_sha256: string;
  readonly files: readonly BundleManifestFile[];
}

export interface BundleSigFile {
  readonly version: 2;
  readonly manifest: BundleManifestV2;
  readonly signature: string;
  readonly public_key: string;
}

const BUNDLE_SIG_FILENAME = "bundle.sig.json";

const SHA256_RE = /^[0-9a-f]{64}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function sigFail(msg: string): never {
  throw createCapcliError("E_SCHEMA_DRIFT", `bundle signature: ${msg}`, "engine");
}

function sigContractFail(msg: string): never {
  throw createCapcliError("E_CONTRACT_VIOLATION", `bundle signature: ${msg}`, "caller");
}

const assertClosedKeys = (obj: JcsObject, allowed: readonly string[], label: string): void => {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key))
      sigContractFail(`${label} has unknown field ${JSON.stringify(key)}; closed schema allows only: ${allowed.join(", ")}`);
  }
};

export function buildBundleManifestCore(
  bundleSha256: string,
  registryBytes: Uint8Array,
  contractsBytes: Uint8Array,
  files: Readonly<Record<string, Uint8Array>>,
  sha256Bytes: (bytes: Uint8Array) => string,
): BundleManifestV2 {
  const entries = Object.entries(files)
    .filter(([path]) => path !== BUNDLE_SIG_FILENAME)
    .map(([path, bytes]): BundleManifestFile => ({ path, sha256: sha256Bytes(bytes), size: bytes.byteLength }))
    .sort((a, b) => cmpLex(a.path, b.path));
  return {
    version: 2,
    bundle_sha256: bundleSha256,
    registry_sha256: sha256Bytes(registryBytes),
    contracts_sha256: sha256Bytes(contractsBytes),
    files: entries,
  };
}

export const bundleManifestJcsCore = (manifest: BundleManifestV2): string => canonicalizeJcs(manifest);

export function encodeBundleSigFileCore(sig: BundleSigFile): string {
  return canonicalizeJcs(sig);
}

const reqStr = (obj: JcsObject, key: string): string => {
  const v = obj[key];
  return typeof v === "string" && v.length > 0 ? v : sigContractFail(`missing ${key}`);
};

const parseManifestFile = (raw: JcsValue | undefined): BundleManifestFile => {
  if (!isPlainObject(raw)) return sigContractFail("manifest file entry must be object");
  assertClosedKeys(raw, ["path", "sha256", "size"], "bundle.sig.json manifest file entry");
  const path = reqStr(raw, "path");
  const sha256 = reqStr(raw, "sha256");
  const size = raw["size"];
  if (!SHA256_RE.test(sha256)) sigContractFail(`manifest file ${path} sha256 invalid`);
  if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) sigContractFail(`manifest file ${path} size invalid`);
  if (path.startsWith("/") || path.split("/").includes("..") || path.includes("\\") || path === BUNDLE_SIG_FILENAME) {
    sigContractFail(`manifest file path invalid: ${path}`);
  }
  return { path, sha256, size };
};

const parseManifest = (raw: JcsValue | undefined): BundleManifestV2 => {
  if (!isPlainObject(raw)) return sigContractFail("manifest must be object");
  assertClosedKeys(raw, ["version", "bundle_sha256", "registry_sha256", "contracts_sha256", "files"], "bundle.sig.json manifest");
  if (raw["version"] !== 2) sigContractFail("manifest version must be 2");
  const bundleSha = reqStr(raw, "bundle_sha256");
  const registrySha = reqStr(raw, "registry_sha256");
  const contractsSha = reqStr(raw, "contracts_sha256");
  for (const [label, sha] of [
    ["bundle_sha256", bundleSha],
    ["registry_sha256", registrySha],
    ["contracts_sha256", contractsSha],
  ] as const) {
    if (!SHA256_RE.test(sha)) sigContractFail(`manifest ${label} invalid`);
  }
  const rawFiles = raw["files"];
  if (!Array.isArray(rawFiles)) return sigContractFail("manifest files must be array");
  const files = rawFiles.map(parseManifestFile);
  const paths = files.map((f) => f.path);
  if (new Set(paths).size !== paths.length) sigContractFail("manifest files contain duplicate paths");
  const sorted = [...paths].sort(cmpLex);
  if (paths.some((path, i) => path !== sorted[i])) sigContractFail("manifest files must be sorted by path");
  return { version: 2, bundle_sha256: bundleSha, registry_sha256: registrySha, contracts_sha256: contractsSha, files };
};

export function parseBundleSigFileCore(text: string): BundleSigFile {
  let raw: JcsValue;
  try {
    raw = parseJcs(text);
  } catch {
    return sigContractFail("bundle.sig.json is not valid JSON");
  }
  if (!isPlainObject(raw)) return sigContractFail("bundle.sig.json must be object");
  assertClosedKeys(raw, ["version", "manifest", "signature", "public_key"], "bundle.sig.json");
  if (raw["version"] !== 2) sigContractFail("bundle.sig.json version must be 2; unsigned or v1 bundles are rejected");
  const signature = reqStr(raw, "signature");
  const publicKey = reqStr(raw, "public_key");
  if (!BASE64_RE.test(signature) || !BASE64_RE.test(publicKey)) sigContractFail("signature/public_key must be base64");
  return { version: 2, manifest: parseManifest(raw["manifest"]), signature, public_key: publicKey };
}

export function assertBundleManifestMatchesCore(expected: BundleManifestV2, actual: BundleManifestV2): void {
  if (bundleManifestJcsCore(expected) === bundleManifestJcsCore(actual)) return;
  if (expected.bundle_sha256 !== actual.bundle_sha256) sigFail("bundle_sha256 mismatch");
  if (expected.registry_sha256 !== actual.registry_sha256) sigFail("registry.json hash mismatch");
  if (expected.contracts_sha256 !== actual.contracts_sha256) sigFail("contracts.d.ts hash mismatch");
  const actualByPath = new Map(actual.files.map((f) => [f.path, f]));
  for (const file of expected.files) {
    const hit = actualByPath.get(file.path);
    if (hit === undefined) sigFail(`signed file missing from bundle: ${file.path}`);
    if (hit.sha256 !== file.sha256 || hit.size !== file.size) sigFail(`signed file content mismatch: ${file.path}`);
  }
  const expectedPaths = new Set(expected.files.map((f) => f.path));
  for (const file of actual.files) {
    if (!expectedPaths.has(file.path)) sigFail(`unsigned extra file in bundle: ${file.path}`);
  }
  sigFail("manifest mismatch");
}

const manifestFromFiles = (input: BundleFilesInput, deps: BundleTrustDeps): BundleManifestV2 => {
  const registry = input.files["registry.json"];
  const contracts = input.files["contracts.d.ts"];
  if (registry === undefined) sigContractFail("bundle missing registry.json");
  if (contracts === undefined) sigContractFail("bundle missing contracts.d.ts");
  return buildBundleManifestCore(input.bundleSha256, registry, contracts, input.files, deps.sha256Bytes);
};

const loadOrCreateSigningKey = (input: BundleFilesInput, deps: BundleTrustDeps): string => {
  const keyPath = deps.signingKeyPath ?? input.localKeyPath;
  if (keyPath === null) sigContractFail("no bundle signing key path configured");
  const existing = deps.readKey(keyPath);
  if (existing !== null) {
    deps.assertKeyMode(keyPath);
    return existing;
  }
  if (deps.signingKeyPath !== undefined) {
    sigContractFail(
      `bundle signing key not found at CAPCLI_BUNDLE_SIGNING_KEY path ${keyPath}; create it or unset CAPCLI_BUNDLE_SIGNING_KEY`,
    );
  }
  const pair = deps.generateKeyPair();
  deps.writeKey(keyPath, pair.privateKeyPem);
  deps.assertKeyMode(keyPath);
  return pair.privateKeyPem;
};

export function signBundleFilesCore(input: BundleFilesInput, deps: BundleTrustDeps): string {
  const manifest = manifestFromFiles(input, deps);
  const privateKeyPem = loadOrCreateSigningKey(input, deps);
  const publicKey = deps.derivePublicKey(privateKeyPem);
  if (deps.pinnedPublicKey !== undefined && deps.normalizePublicKey(deps.pinnedPublicKey) !== publicKey) {
    sigContractFail("local signing key does not match CAPCLI_BUNDLE_PUBKEY pin");
  }
  const sig: BundleSigFile = {
    version: 2,
    manifest,
    signature: deps.sign(privateKeyPem, bundleManifestJcsCore(manifest)),
    public_key: publicKey,
  };
  return encodeBundleSigFileCore(sig);
}

const trustAnchor = (input: BundleFilesInput, deps: BundleTrustDeps): string | null => {
  if (deps.pinnedPublicKey !== undefined) return deps.normalizePublicKey(deps.pinnedPublicKey);
  const keyPath = deps.signingKeyPath ?? input.localKeyPath;
  if (keyPath === null) return null;
  const privateKeyPem = deps.readKey(keyPath);
  if (privateKeyPem === null) {
    if (deps.signingKeyPath !== undefined) {
      sigContractFail(
        `bundle signing key not found at CAPCLI_BUNDLE_SIGNING_KEY path ${keyPath}; create it, unset CAPCLI_BUNDLE_SIGNING_KEY, or pin CAPCLI_BUNDLE_PUBKEY`,
      );
    }
    return null;
  }
  deps.assertKeyMode(keyPath);
  return deps.derivePublicKey(privateKeyPem);
};

export function verifyBundleFilesCore(
  input: BundleFilesInput & { readonly sigText: string | null },
  deps: BundleTrustDeps,
): { readonly unsigned: boolean } {
  if (input.sigText === null) {
    if (deps.runtimeEnv === "prod") {
      sigContractFail("unsigned bundle rejected in prod; CAPCLI_ALLOW_UNSIGNED_BUNDLE is not honored in prod");
    }
    if (!deps.allowUnsigned) {
      sigContractFail("unsigned bundle rejected; set CAPCLI_ALLOW_UNSIGNED_BUNDLE=1 to accept and re-sign on apply");
    }
    deps.audit("bundle_unsigned_accepted", input.bundleSha256);
    return { unsigned: true };
  }
  const sig = parseBundleSigFileCore(input.sigText);
  const anchor = trustAnchor(input, deps);
  if (anchor === null) {
    sigContractFail(
      "no pinned bundle public key (CAPCLI_BUNDLE_PUBKEY, CAPCLI_BUNDLE_SIGNING_KEY, or local private/keys/bundle-signing.key)",
    );
  }
  if (deps.normalizePublicKey(sig.public_key) !== anchor) sigContractFail("bundle signed by unpinned key");
  if (!deps.verify(anchor, bundleManifestJcsCore(sig.manifest), sig.signature)) sigContractFail("Ed25519 signature invalid");
  assertBundleManifestMatchesCore(sig.manifest, manifestFromFiles(input, deps));
  return { unsigned: false };
}
