import {
  type BundleFilesInput,
  type BundleSigFile,
  assertBundleManifestMatchesCore,
  buildBundleManifestFromFilesCore,
  parseBundleSigFileCore,
} from "@capcli/engine";
import { DiagCode, type RuntimeEnv, canonicalizeJcs, createCapcliError, failCore } from "@capcli/protocol";
import {
  assertPrivateKeyFileMode,
  deriveEd25519PublicKeySync,
  joinPath,
  normalizeEd25519PublicKeySync,
  readEnvVarStrict,
  readOptionalTextFile,
  sha256Bytes,
  signEd25519Sync,
  verifyEd25519Sync,
  writeStderrJsonLog,
} from "@capcli/runtime";

interface BundleTrustEnv {
  readonly pinnedPublicKey: string | undefined;
  readonly signingKeyPath: string | undefined;
  readonly allowUnsigned: boolean;
}

export function readBundleTrustEnv(): BundleTrustEnv {
  const pinned = readEnvVarStrict("CAPCLI_BUNDLE_PUBKEY", "set it to the pinned Ed25519 public key (base64 SPKI DER or PEM) or unset it");
  const signingKeyPath = readEnvVarStrict(
    "CAPCLI_BUNDLE_SIGNING_KEY",
    "set it to the bundle signing key path or unset it to use <state>/private/keys/bundle-signing.key",
  );
  const allowUnsignedRaw = readEnvVarStrict(
    "CAPCLI_ALLOW_UNSIGNED_BUNDLE",
    "set it to 1 to accept unsigned bundles outside prod, 0 to reject them, or unset it",
  );
  if (allowUnsignedRaw !== undefined && allowUnsignedRaw !== "0" && allowUnsignedRaw !== "1") {
    failCore(
      DiagCode.E_CONTRACT_VIOLATION,
      `CAPCLI_ALLOW_UNSIGNED_BUNDLE must be 0 or 1 (found ${JSON.stringify(allowUnsignedRaw)})`,
      "caller",
    );
  }
  return {
    pinnedPublicKey: pinned,
    signingKeyPath,
    allowUnsigned: allowUnsignedRaw === "1",
  };
}

export const localBundleSigningKeyPath = (stateDir: string): string => joinPath(stateDir, "private", "keys", "bundle-signing.key");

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
  if (rejection.length > 0) failCore(DiagCode.E_CONTRACT_VIOLATION, `bundle signature: ${rejection}`, "caller");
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
  if (trust.signKey === null) failCore(DiagCode.E_CONTRACT_VIOLATION, "bundle signature: no bundle signing key path configured", "caller");
  const privateKeyPem = loadSigningKey(trust.signKey);
  const publicKey = deriveEd25519PublicKeySync(privateKeyPem).publicKeyBase64;
  if (trust.pinnedPublicKey !== undefined && normalizeEd25519PublicKeySync(trust.pinnedPublicKey) !== publicKey) {
    failCore(DiagCode.E_CONTRACT_VIOLATION, "bundle signature: local signing key does not match CAPCLI_BUNDLE_PUBKEY pin", "caller");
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
      failCore(
        DiagCode.E_CONTRACT_VIOLATION,
        `bundle signature: bundle signing key not found at CAPCLI_BUNDLE_SIGNING_KEY path ${anchor.keyPath}; create it, unset CAPCLI_BUNDLE_SIGNING_KEY, or pin CAPCLI_BUNDLE_PUBKEY`,
        "caller",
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
    if (trust.unsigned === null) failCore(DiagCode.E_CONTRACT_VIOLATION, `bundle signature: ${trust.unsignedRejection}`, "caller");
    writeStderrJsonLog("bundle_unsigned_accepted", { bundle_sha256: input.bundle_sha256 });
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
    failCore(DiagCode.E_CONTRACT_VIOLATION, "bundle signature: bundle signed by unpinned key", "caller");
  if (!verifyEd25519Sync(anchor, canonicalizeJcs(sig.manifest), sig.signature))
    failCore(DiagCode.E_CONTRACT_VIOLATION, "bundle signature: Ed25519 signature invalid", "caller");
  if (input.expectedRegistrySha256 !== undefined && sig.manifest.registry_sha256 !== input.expectedRegistrySha256)
    failCore(DiagCode.E_SCHEMA_DRIFT, "bundle signature: registry_sha256 mismatch", "engine");
  if (input.expectedContractsSha256 !== undefined && sig.manifest.contracts_sha256 !== input.expectedContractsSha256)
    failCore(DiagCode.E_SCHEMA_DRIFT, "bundle signature: contracts_sha256 mismatch", "engine");
  assertBundleManifestMatchesCore(sig.manifest, buildBundleManifestFromFilesCore(input, sha256Bytes));
  return { unsigned: false };
}
