import {
  type BundleFilesInput,
  type BundleSigFile,
  assertBundleManifestMatchesCore,
  buildBundleManifestFromFilesCore,
  parseBundleSigFileCore,
} from "@capcli/engine";
import { DiagCode, type RuntimeEnv, canonicalizeJcs, createCapcliError } from "@capcli/protocol";
import {
  assertPrivateKeyFileMode,
  deriveEd25519PublicKeySync,
  normalizeEd25519PublicKeySync,
  readOptionalTextFile,
  sha256Bytes,
  signEd25519Sync,
  verifyEd25519Sync,
  writeStderrJsonLog,
} from "@capcli/runtime";
import { localBundleSigningKeyPath, readBundleTrustEnv } from "./bundle-env.wire.js";

type BundleTrustPolicy =
  | { readonly mode: "pinned"; readonly publicKey: string }
  | { readonly mode: "local_key"; readonly keyPath: string; readonly custody: "explicit" | "default" }
  | { readonly mode: "allow_unsigned"; readonly env: "dev" | "sim"; readonly context: "apply" | "hydrate" };

type BundleAnchorPolicy = Extract<BundleTrustPolicy, { readonly mode: "pinned" | "local_key" }>;
type LocalKeyPolicy = Extract<BundleTrustPolicy, { readonly mode: "local_key" }>;
type UnsignedBundlePolicy = Extract<BundleTrustPolicy, { readonly mode: "allow_unsigned" }>;
type UnsignedBundleContext = UnsignedBundlePolicy["context"];

interface BundleTrustResolution {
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
  if (rejection.length > 0)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `bundle signature: ${rejection}`, culprit: "caller" });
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

const loadSigningKey = (policy: LocalKeyPolicy): string => {
  const existing = readOptionalTextFile(policy.keyPath);
  if (existing !== null) {
    assertPrivateKeyFileMode(policy.keyPath, "bundle signing key");
    return existing;
  }
  throw createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy:
      policy.custody === "explicit"
        ? `bundle signature: bundle signing key not found at CAPCLI_BUNDLE_SIGNING_KEY path ${policy.keyPath}; create it or unset CAPCLI_BUNDLE_SIGNING_KEY`
        : `bundle signature: bundle signing key not found at ${policy.keyPath}; signing never mints a trust anchor, run capcli init to create the key`,
    culprit: "caller",
  });
};

export function signBundleFiles(input: TrustBundleFilesInput, trust: BundleTrustResolution): string {
  const manifest = buildBundleManifestFromFilesCore(input, sha256Bytes);
  if (trust.signKey === null)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "bundle signature: no bundle signing key path configured",
      culprit: "caller",
    });
  const privateKeyPem = loadSigningKey(trust.signKey);
  const publicKey = deriveEd25519PublicKeySync(privateKeyPem).publicKeyBase64;
  if (trust.pinnedPublicKey !== undefined && normalizeEd25519PublicKeySync(trust.pinnedPublicKey) !== publicKey) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "bundle signature: local signing key does not match CAPCLI_BUNDLE_PUBKEY pin",
      culprit: "caller",
    });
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
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `bundle signature: bundle signing key not found at CAPCLI_BUNDLE_SIGNING_KEY path ${anchor.keyPath}; create it, unset CAPCLI_BUNDLE_SIGNING_KEY, or pin CAPCLI_BUNDLE_PUBKEY`,
        culprit: "caller",
      });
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
    if (trust.unsigned === null)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `bundle signature: ${trust.unsignedRejection}`,
        culprit: "caller",
      });
    writeStderrJsonLog("bundle_unsigned_accepted", { bundle_sha256: input.bundleSha256 });
    return { unsigned: true };
  }
  const sig = parseBundleSigFileCore(input.sigText);
  const anchor = trustAnchor(trust);
  if (anchor === null) {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy:
        trust.context === "hydrate"
          ? "bundle signature: no pinned bundle public key for hydrate verification (CAPCLI_BUNDLE_PUBKEY, CAPCLI_BUNDLE_SIGNING_KEY, or local private/keys/bundle-signing.key)"
          : "bundle signature: no pinned bundle public key (CAPCLI_BUNDLE_PUBKEY, CAPCLI_BUNDLE_SIGNING_KEY, or local private/keys/bundle-signing.key)",
      culprit: "caller",
    });
  }
  if (normalizeEd25519PublicKeySync(sig.public_key) !== anchor)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "bundle signature: bundle signed by unpinned key",
      culprit: "caller",
    });
  if (!verifyEd25519Sync(anchor, canonicalizeJcs(sig.manifest), sig.signature))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "bundle signature: Ed25519 signature invalid",
      culprit: "caller",
    });
  if (input.expectedRegistrySha256 !== undefined && sig.manifest.registry_sha256 !== input.expectedRegistrySha256)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "bundle signature: registry_sha256 mismatch", culprit: "engine" });
  if (input.expectedContractsSha256 !== undefined && sig.manifest.contracts_sha256 !== input.expectedContractsSha256)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: "bundle signature: contracts_sha256 mismatch", culprit: "engine" });
  assertBundleManifestMatchesCore(sig.manifest, buildBundleManifestFromFilesCore(input, sha256Bytes));
  return { unsigned: false };
}
