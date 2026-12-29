import {
  type BundleFilesInput,
  type BundleSigFile,
  assertBundleManifestMatchesCore,
  buildBundleManifestFromFilesCore,
  parseBundleSigFileCore,
  sigContractFailCore,
  sigFailCore,
} from "@capcli/engine";
import { type RuntimeEnv, canonicalizeJcs } from "@capcli/protocol";
import {
  assertPrivateKeyFileMode,
  deriveEd25519PublicKeySync,
  generateEd25519KeyPairSync,
  normalizeEd25519PublicKeySync,
  readOptionalTextFile,
  sha256Bytes,
  signEd25519Sync,
  stderrLog,
  verifyEd25519Sync,
  writePrivateKeyFileAtomic,
} from "@capcli/runtime";
import { localBundleSigningKeyPath, readBundleTrustEnv } from "./bundle-env.wire.js";

export type BundleTrustPolicy =
  | { readonly mode: "pinned"; readonly publicKey: string }
  | { readonly mode: "local_key"; readonly keyPath: string; readonly custody: "explicit" | "default" }
  | { readonly mode: "allow_unsigned"; readonly env: "dev" | "sim"; readonly context: "apply" | "hydrate" };

export type BundleAnchorPolicy = Extract<BundleTrustPolicy, { readonly mode: "pinned" | "local_key" }>;
export type LocalKeyPolicy = Extract<BundleTrustPolicy, { readonly mode: "local_key" }>;
export type UnsignedBundlePolicy = Extract<BundleTrustPolicy, { readonly mode: "allow_unsigned" }>;
export type UnsignedBundleContext = UnsignedBundlePolicy["context"];

export interface BundleTrustResolution {
  readonly anchor: BundleAnchorPolicy | null;
  readonly signKey: LocalKeyPolicy | null;
  readonly pinnedPublicKey: string | undefined;
  readonly unsigned: UnsignedBundlePolicy | null;
  readonly unsignedRejection: string;
  readonly context: UnsignedBundleContext;
}

export interface TrustBundleFilesInput extends BundleFilesInput {
  readonly expectedRegistrySha256?: string | undefined;
  readonly expectedContractsSha256?: string | undefined;
}

function unsignedBundleRejection(runtimeEnv: RuntimeEnv, allowUnsigned: boolean, context: UnsignedBundleContext): string {
  if (runtimeEnv === "prod") {
    return context === "hydrate"
      ? "unsigned bundle rejected on hydrate in prod; CAPCLI_ALLOW_UNSIGNED_BUNDLE is not honored in prod"
      : "unsigned bundle rejected in prod; CAPCLI_ALLOW_UNSIGNED_BUNDLE is not honored in prod";
  }
  if (!allowUnsigned) {
    return context === "hydrate"
      ? "unsigned bundle rejected on hydrate; set CAPCLI_ALLOW_UNSIGNED_BUNDLE=1 to accept unsigned artifacts outside prod"
      : "unsigned bundle rejected; set CAPCLI_ALLOW_UNSIGNED_BUNDLE=1 to accept and re-sign on apply";
  }
  return "";
}

export function assertUnsignedBundleAllowed(
  runtimeEnv: RuntimeEnv,
  allowUnsigned: boolean,
  context: UnsignedBundleContext,
): UnsignedBundlePolicy {
  const rejection = unsignedBundleRejection(runtimeEnv, allowUnsigned, context);
  if (rejection.length > 0) sigContractFailCore(rejection);
  return { mode: "allow_unsigned", env: runtimeEnv === "sim" ? "sim" : "dev", context };
}

export function assertUnsignedBundleAllowedFromEnv(runtimeEnv: RuntimeEnv, context: UnsignedBundleContext): UnsignedBundlePolicy {
  return assertUnsignedBundleAllowed(runtimeEnv, readBundleTrustEnv().allowUnsigned, context);
}

export function resolveBundleTrust(stateDir: string | null, context: UnsignedBundleContext, runtimeEnv: RuntimeEnv): BundleTrustResolution {
  const env = readBundleTrustEnv();
  let localKey: LocalKeyPolicy | null = null;
  if (env.signingKeyPath !== undefined) {
    localKey = { mode: "local_key", keyPath: env.signingKeyPath, custody: "explicit" };
  } else if (stateDir !== null) {
    localKey = { mode: "local_key", keyPath: localBundleSigningKeyPath(stateDir), custody: "default" };
  }
  const anchor: BundleAnchorPolicy | null =
    env.pinnedPublicKey !== undefined ? { mode: "pinned", publicKey: env.pinnedPublicKey } : localKey;
  const rejection = unsignedBundleRejection(runtimeEnv, env.allowUnsigned, context);
  return {
    anchor,
    signKey: localKey,
    pinnedPublicKey: env.pinnedPublicKey,
    unsigned: rejection.length === 0 ? { mode: "allow_unsigned", env: runtimeEnv === "sim" ? "sim" : "dev", context } : null,
    unsignedRejection: rejection,
    context,
  };
}

export function resolveBundlePublicKeyPin(stateDir: string): string | undefined {
  const env = readBundleTrustEnv();
  if (env.pinnedPublicKey !== undefined) return normalizeEd25519PublicKeySync(env.pinnedPublicKey);
  const keyPath = env.signingKeyPath ?? localBundleSigningKeyPath(stateDir);
  const privateKeyPem = readOptionalTextFile(keyPath);
  if (privateKeyPem === null) return undefined;
  assertPrivateKeyFileMode(keyPath, "bundle signing key");
  return deriveEd25519PublicKeySync(privateKeyPem).publicKeyBase64;
}

const loadOrCreateSigningKey = (policy: LocalKeyPolicy): string => {
  const existing = readOptionalTextFile(policy.keyPath);
  if (existing !== null) {
    assertPrivateKeyFileMode(policy.keyPath, "bundle signing key");
    return existing;
  }
  if (policy.custody === "explicit") {
    sigContractFailCore(
      `bundle signing key not found at CAPCLI_BUNDLE_SIGNING_KEY path ${policy.keyPath}; create it or unset CAPCLI_BUNDLE_SIGNING_KEY`,
    );
  }
  const pair = generateEd25519KeyPairSync();
  writePrivateKeyFileAtomic(policy.keyPath, pair.privateKeyPem);
  return readOptionalTextFile(policy.keyPath) ?? pair.privateKeyPem;
};

export function signBundleFiles(input: TrustBundleFilesInput, trust: BundleTrustResolution): string {
  const manifest = buildBundleManifestFromFilesCore(input, sha256Bytes);
  if (trust.signKey === null) sigContractFailCore("no bundle signing key path configured");
  const privateKeyPem = loadOrCreateSigningKey(trust.signKey);
  const publicKey = deriveEd25519PublicKeySync(privateKeyPem).publicKeyBase64;
  if (trust.pinnedPublicKey !== undefined && normalizeEd25519PublicKeySync(trust.pinnedPublicKey) !== publicKey) {
    sigContractFailCore("local signing key does not match CAPCLI_BUNDLE_PUBKEY pin");
  }
  const sig: BundleSigFile = {
    version: 2,
    manifest,
    signature: signEd25519Sync(privateKeyPem, canonicalizeJcs(manifest)),
    public_key: publicKey,
  };
  return canonicalizeJcs(sig);
}

const trustAnchor = (trust: BundleTrustResolution): string | null => {
  const anchor = trust.anchor;
  if (anchor === null) return null;
  if (anchor.mode === "pinned") return normalizeEd25519PublicKeySync(anchor.publicKey);
  const privateKeyPem = readOptionalTextFile(anchor.keyPath);
  if (privateKeyPem === null) {
    if (anchor.custody === "explicit") {
      sigContractFailCore(
        `bundle signing key not found at CAPCLI_BUNDLE_SIGNING_KEY path ${anchor.keyPath}; create it, unset CAPCLI_BUNDLE_SIGNING_KEY, or pin CAPCLI_BUNDLE_PUBKEY`,
      );
    }
    return null;
  }
  assertPrivateKeyFileMode(anchor.keyPath, "bundle signing key");
  return deriveEd25519PublicKeySync(privateKeyPem).publicKeyBase64;
};

export function verifyBundleFiles(
  input: TrustBundleFilesInput & { readonly sigText: string | null },
  trust: BundleTrustResolution,
): { readonly unsigned: boolean } {
  if (input.sigText === null) {
    if (trust.unsigned === null) sigContractFailCore(trust.unsignedRejection);
    stderrLog("bundle_unsigned_accepted", { bundle_sha256: input.bundleSha256 });
    return { unsigned: true };
  }
  const sig = parseBundleSigFileCore(input.sigText);
  const anchor = trustAnchor(trust);
  if (anchor === null) {
    sigContractFailCore(
      trust.context === "hydrate"
        ? "no pinned bundle public key for hydrate verification (CAPCLI_BUNDLE_PUBKEY, CAPCLI_BUNDLE_SIGNING_KEY, or local private/keys/bundle-signing.key)"
        : "no pinned bundle public key (CAPCLI_BUNDLE_PUBKEY, CAPCLI_BUNDLE_SIGNING_KEY, or local private/keys/bundle-signing.key)",
    );
  }
  if (normalizeEd25519PublicKeySync(sig.public_key) !== anchor) sigContractFailCore("bundle signed by unpinned key");
  if (!verifyEd25519Sync(anchor, canonicalizeJcs(sig.manifest), sig.signature)) sigContractFailCore("Ed25519 signature invalid");
  if (input.expectedRegistrySha256 !== undefined && sig.manifest.registry_sha256 !== input.expectedRegistrySha256)
    sigFailCore("registry_sha256 mismatch");
  if (input.expectedContractsSha256 !== undefined && sig.manifest.contracts_sha256 !== input.expectedContractsSha256)
    sigFailCore("contracts_sha256 mismatch");
  assertBundleManifestMatchesCore(sig.manifest, buildBundleManifestFromFilesCore(input, sha256Bytes));
  return { unsigned: false };
}
