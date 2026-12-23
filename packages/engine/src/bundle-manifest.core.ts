import { canonicalizeJcs, cmpLex, objectEntries } from "@capcli/protocol";
import { parseBundleSigFileCore, sigContractFailCore, sigFailCore } from "./bundle-manifest-parse.core.js";
import type { BundleFilesInput, BundleManifestFile, BundleManifestV2, BundleSigFile, BundleTrustDeps } from "./bundle-manifest.types.js";

const BUNDLE_SIG_FILENAME = "bundle.sig.json";
const REQUIRED_SIGNED_FILES: readonly string[] = ["registry.json", "contracts.d.ts", "vault_refs.json"];

export function buildBundleManifestCore(
  bundleSha256: string,
  registryBytes: Uint8Array,
  contractsBytes: Uint8Array,
  files: Readonly<Record<string, Uint8Array>>,
  sha256Bytes: (bytes: Uint8Array) => string,
): BundleManifestV2 {
  const entries = objectEntries(files)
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

export const bundleManifestJcsCore: typeof canonicalizeJcs = canonicalizeJcs;

export const encodeBundleSigFileCore: typeof canonicalizeJcs = canonicalizeJcs;

const assertRequiredSignedFiles = (expected: BundleManifestV2): void => {
  for (const required of REQUIRED_SIGNED_FILES) {
    if (!expected.files.some((f) => f.path === required)) sigFailCore(`signed file missing from manifest: ${required}`);
  }
};

export function assertBundleManifestMatchesCore(expected: BundleManifestV2, actual: BundleManifestV2): void {
  assertRequiredSignedFiles(expected);
  if (bundleManifestJcsCore(expected) === bundleManifestJcsCore(actual)) return;
  if (expected.bundle_sha256 !== actual.bundle_sha256) sigFailCore("bundle_sha256 mismatch");
  if (expected.registry_sha256 !== actual.registry_sha256) sigFailCore("registry.json hash mismatch");
  if (expected.contracts_sha256 !== actual.contracts_sha256) sigFailCore("contracts.d.ts hash mismatch");
  const actualByPath = new Map(actual.files.map((f) => [f.path, f]));
  for (const file of expected.files) {
    const hit = actualByPath.get(file.path);
    if (hit === undefined) sigFailCore(`signed file missing from bundle: ${file.path}`);
    if (hit.sha256 !== file.sha256 || hit.size !== file.size) sigFailCore(`signed file content mismatch: ${file.path}`);
  }
  const expectedPaths = new Set(expected.files.map((f) => f.path));
  for (const file of actual.files) {
    if (!expectedPaths.has(file.path)) sigFailCore(`unsigned extra file in bundle: ${file.path}`);
  }
  sigFailCore("manifest mismatch");
}

const manifestFromFiles = (input: BundleFilesInput, deps: BundleTrustDeps): BundleManifestV2 => {
  const registry = input.files["registry.json"];
  const contracts = input.files["contracts.d.ts"];
  if (registry === undefined) sigContractFailCore("bundle missing registry.json");
  if (contracts === undefined) sigContractFailCore("bundle missing contracts.d.ts");
  if (input.files["vault_refs.json"] === undefined) sigContractFailCore("bundle missing vault_refs.json");
  return buildBundleManifestCore(input.bundleSha256, registry, contracts, input.files, deps.sha256Bytes);
};

const loadOrCreateSigningKey = (input: BundleFilesInput, deps: BundleTrustDeps): string => {
  const keyPath = deps.signingKeyPath ?? input.localKeyPath;
  if (keyPath === null) sigContractFailCore("no bundle signing key path configured");
  const existing = deps.readKey(keyPath);
  if (existing !== null) {
    deps.assertKeyMode(keyPath);
    return existing;
  }
  if (deps.signingKeyPath !== undefined) {
    sigContractFailCore(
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
    sigContractFailCore("local signing key does not match CAPCLI_BUNDLE_PUBKEY pin");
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
      sigContractFailCore(
        `bundle signing key not found at CAPCLI_BUNDLE_SIGNING_KEY path ${keyPath}; create it, unset CAPCLI_BUNDLE_SIGNING_KEY, or pin CAPCLI_BUNDLE_PUBKEY`,
      );
    }
    return null;
  }
  deps.assertKeyMode(keyPath);
  return deps.derivePublicKey(privateKeyPem);
};

export function assertUnsignedBundleAllowedCore(
  runtimeEnv: string | undefined,
  allowUnsigned: boolean,
  context: "apply" | "hydrate",
): void {
  if (runtimeEnv === "prod") {
    sigContractFailCore(
      context === "hydrate"
        ? "unsigned bundle rejected on hydrate in prod; CAPCLI_ALLOW_UNSIGNED_BUNDLE is not honored in prod"
        : "unsigned bundle rejected in prod; CAPCLI_ALLOW_UNSIGNED_BUNDLE is not honored in prod",
    );
  }
  if (!allowUnsigned) {
    sigContractFailCore(
      context === "hydrate"
        ? "unsigned bundle rejected on hydrate; set CAPCLI_ALLOW_UNSIGNED_BUNDLE=1 to accept legacy unsigned artifacts"
        : "unsigned bundle rejected; set CAPCLI_ALLOW_UNSIGNED_BUNDLE=1 to accept and re-sign on apply",
    );
  }
}

export function verifyBundleFilesCore(
  input: BundleFilesInput & { readonly sigText: string | null },
  deps: BundleTrustDeps,
): { readonly unsigned: boolean } {
  if (input.sigText === null) {
    assertUnsignedBundleAllowedCore(deps.runtimeEnv, deps.allowUnsigned, deps.unsignedContext ?? "apply");
    deps.audit("bundle_unsigned_accepted", input.bundleSha256);
    return { unsigned: true };
  }
  const sig = parseBundleSigFileCore(input.sigText);
  const anchor = trustAnchor(input, deps);
  if (anchor === null) {
    sigContractFailCore(
      deps.unsignedContext === "hydrate"
        ? "no pinned bundle public key for hydrate verification (CAPCLI_BUNDLE_PUBKEY, CAPCLI_BUNDLE_SIGNING_KEY, or local private/keys/bundle-signing.key)"
        : "no pinned bundle public key (CAPCLI_BUNDLE_PUBKEY, CAPCLI_BUNDLE_SIGNING_KEY, or local private/keys/bundle-signing.key)",
    );
  }
  if (deps.normalizePublicKey(sig.public_key) !== anchor) sigContractFailCore("bundle signed by unpinned key");
  if (!deps.verify(anchor, bundleManifestJcsCore(sig.manifest), sig.signature)) sigContractFailCore("Ed25519 signature invalid");
  if (input.expectedRegistrySha256 !== undefined && sig.manifest.registry_sha256 !== input.expectedRegistrySha256)
    sigFailCore("registry_sha256 mismatch");
  if (input.expectedContractsSha256 !== undefined && sig.manifest.contracts_sha256 !== input.expectedContractsSha256)
    sigFailCore("contracts_sha256 mismatch");
  assertBundleManifestMatchesCore(sig.manifest, manifestFromFiles(input, deps));
  return { unsigned: false };
}
