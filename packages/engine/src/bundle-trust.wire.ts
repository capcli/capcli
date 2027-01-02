import { DiagCode, type RuntimeEnv, canonicalizeJcs, createCapcliError, failCore } from "@capcli/protocol";
import {
  assertPrivateKeyFileMode,
  deriveEd25519PublicKeySync,
  fileExists,
  generateEd25519KeyPairSync,
  joinPath,
  normalizeEd25519PublicKeySync,
  readEnvVarStrict,
  readOptionalTextFile,
  sha256Bytes,
  signEd25519Sync,
  verifyEd25519Sync,
  writePrivateKeyFileAtomic,
  writeStderrJsonLog,
} from "@capcli/runtime";
import {
  type BundleFilesInput,
  type BundleSigFile,
  assertBundleManifestMatchesCore,
  buildBundleManifestFromFilesCore,
  parseBundleSigFileCore,
} from "./bundle.wire.js";

interface BundleTrustEnv {
  readonly pinned_public_key: string | undefined;
  readonly signing_key_path: string | undefined;
  readonly allow_unsigned: boolean;
}

export function readBundleTrustEnv(): BundleTrustEnv {
  const pinned = readEnvVarStrict("CAPCLI_BUNDLE_PUBKEY", "set it to the pinned Ed25519 public key (base64 SPKI DER or PEM) or unset it");
  const signing_key_path = readEnvVarStrict(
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
    pinned_public_key: pinned,
    signing_key_path,
    allow_unsigned: allowUnsignedRaw === "1",
  };
}

export const localBundleSigningKeyPath = (stateDir: string): string => joinPath(stateDir, "private", "keys", "bundle-signing.key");

export function ensureBundleSigningKey(stateDir: string): string {
  const keyPath = localBundleSigningKeyPath(stateDir);
  if (!fileExists(keyPath)) writePrivateKeyFileAtomic(keyPath, generateEd25519KeyPairSync().privateKeyPem);
  return keyPath;
}

type BundleTrustPolicy =
  | { readonly mode: "pinned"; readonly public_key: string }
  | { readonly mode: "local_key"; readonly key_path: string; readonly custody: "explicit" | "default" }
  | { readonly mode: "allow_unsigned"; readonly env: "dev" | "sim"; readonly context: "apply" | "hydrate" };

type BundleAnchorPolicy = Extract<BundleTrustPolicy, { readonly mode: "pinned" | "local_key" }>;
type LocalKeyPolicy = Extract<BundleTrustPolicy, { readonly mode: "local_key" }>;
type UnsignedBundlePolicy = Extract<BundleTrustPolicy, { readonly mode: "allow_unsigned" }>;
type UnsignedBundleContext = UnsignedBundlePolicy["context"];

interface BundleTrustResolution {
  readonly anchor: BundleAnchorPolicy | null;
  readonly sign_key: LocalKeyPolicy | null;
  readonly pinned_public_key: string | undefined;
  readonly unsigned: UnsignedBundlePolicy | null;
  readonly unsigned_rejection: string;
  readonly context: UnsignedBundleContext;
}

export interface TrustBundleFilesInput extends BundleFilesInput {
  readonly expected_registry_sha256?: string | undefined;
  readonly expected_contracts_sha256?: string | undefined;
}

function unsignedBundleRejection(runtimeEnv: RuntimeEnv, allow_unsigned: boolean, context: UnsignedBundleContext): string {
  if (runtimeEnv === "prod") {
    return context === "hydrate"
      ? "unsigned bundle rejected on hydrate in prod; CAPCLI_ALLOW_UNSIGNED_BUNDLE is not honored in prod"
      : "unsigned bundle rejected in prod; CAPCLI_ALLOW_UNSIGNED_BUNDLE is not honored in prod";
  }
  if (!allow_unsigned) {
    return context === "hydrate"
      ? "unsigned bundle rejected on hydrate; set CAPCLI_ALLOW_UNSIGNED_BUNDLE=1 to accept unsigned artifacts outside prod"
      : "unsigned bundle rejected; set CAPCLI_ALLOW_UNSIGNED_BUNDLE=1 to accept and re-sign on apply";
  }
  return "";
}

export function assertUnsignedBundleAllowed(
  runtimeEnv: RuntimeEnv,
  allow_unsigned: boolean,
  context: UnsignedBundleContext,
): UnsignedBundlePolicy {
  const rejection = unsignedBundleRejection(runtimeEnv, allow_unsigned, context);
  if (rejection.length > 0) failCore(DiagCode.E_CONTRACT_VIOLATION, `bundle signature: ${rejection}`, "caller");
  return { mode: "allow_unsigned", env: runtimeEnv === "sim" ? "sim" : "dev", context };
}

export function assertUnsignedBundleAllowedFromEnv(runtimeEnv: RuntimeEnv, context: UnsignedBundleContext): UnsignedBundlePolicy {
  return assertUnsignedBundleAllowed(runtimeEnv, readBundleTrustEnv().allow_unsigned, context);
}

export function resolveBundleTrust(stateDir: string | null, context: UnsignedBundleContext, runtimeEnv: RuntimeEnv): BundleTrustResolution {
  const env = readBundleTrustEnv();
  let localKey: LocalKeyPolicy | null = null;
  if (env.signing_key_path !== undefined) {
    localKey = { mode: "local_key", key_path: env.signing_key_path, custody: "explicit" };
  } else if (stateDir !== null) {
    localKey = { mode: "local_key", key_path: localBundleSigningKeyPath(stateDir), custody: "default" };
  }
  const anchor: BundleAnchorPolicy | null =
    env.pinned_public_key !== undefined ? { mode: "pinned", public_key: env.pinned_public_key } : localKey;
  const rejection = unsignedBundleRejection(runtimeEnv, env.allow_unsigned, context);
  return {
    anchor,
    sign_key: localKey,
    pinned_public_key: env.pinned_public_key,
    unsigned: rejection.length === 0 ? { mode: "allow_unsigned", env: runtimeEnv === "sim" ? "sim" : "dev", context } : null,
    unsigned_rejection: rejection,
    context,
  };
}

export function resolveBundlePublicKeyPin(stateDir: string): string | undefined {
  const env = readBundleTrustEnv();
  if (env.pinned_public_key !== undefined) return normalizeEd25519PublicKeySync(env.pinned_public_key);
  const key_path = env.signing_key_path ?? localBundleSigningKeyPath(stateDir);
  const privateKeyPem = readOptionalTextFile(key_path);
  if (privateKeyPem === null) return undefined;
  assertPrivateKeyFileMode(key_path, "bundle signing key");
  return deriveEd25519PublicKeySync(privateKeyPem).publicKeyBase64;
}

const loadSigningKey = (policy: LocalKeyPolicy): string => {
  const existing = readOptionalTextFile(policy.key_path);
  if (existing !== null) {
    assertPrivateKeyFileMode(policy.key_path, "bundle signing key");
    return existing;
  }
  throw createCapcliError({
    code: DiagCode.E_CONTRACT_VIOLATION,
    remedy:
      policy.custody === "explicit"
        ? `bundle signature: bundle signing key not found at CAPCLI_BUNDLE_SIGNING_KEY path ${policy.key_path}; create it or unset CAPCLI_BUNDLE_SIGNING_KEY`
        : `bundle signature: bundle signing key not found at ${policy.key_path}; signing never mints a trust anchor, run capcli init to create the key`,
    culprit: "caller",
  });
};

export function signBundleFiles(input: TrustBundleFilesInput, trust: BundleTrustResolution): string {
  const manifest = buildBundleManifestFromFilesCore(input, sha256Bytes);
  if (trust.sign_key === null) failCore(DiagCode.E_CONTRACT_VIOLATION, "bundle signature: no bundle signing key path configured", "caller");
  const privateKeyPem = loadSigningKey(trust.sign_key);
  const public_key = deriveEd25519PublicKeySync(privateKeyPem).publicKeyBase64;
  if (trust.pinned_public_key !== undefined && normalizeEd25519PublicKeySync(trust.pinned_public_key) !== public_key) {
    failCore(DiagCode.E_CONTRACT_VIOLATION, "bundle signature: local signing key does not match CAPCLI_BUNDLE_PUBKEY pin", "caller");
  }
  const sig: BundleSigFile = {
    version: 2,
    manifest,
    signature: signEd25519Sync(privateKeyPem, canonicalizeJcs(manifest)),
    public_key: public_key,
  };
  return canonicalizeJcs(sig);
}

const trustAnchor = (trust: BundleTrustResolution): string | null => {
  const anchor = trust.anchor;
  if (anchor === null) return null;
  if (anchor.mode === "pinned") return normalizeEd25519PublicKeySync(anchor.public_key);
  const privateKeyPem = readOptionalTextFile(anchor.key_path);
  if (privateKeyPem === null) {
    if (anchor.custody === "explicit") {
      failCore(
        DiagCode.E_CONTRACT_VIOLATION,
        `bundle signature: bundle signing key not found at CAPCLI_BUNDLE_SIGNING_KEY path ${anchor.key_path}; create it, unset CAPCLI_BUNDLE_SIGNING_KEY, or pin CAPCLI_BUNDLE_PUBKEY`,
        "caller",
      );
    }
    return null;
  }
  assertPrivateKeyFileMode(anchor.key_path, "bundle signing key");
  return deriveEd25519PublicKeySync(privateKeyPem).publicKeyBase64;
};

export function verifyBundleFiles(
  input: TrustBundleFilesInput & { readonly sig_text: string | null },
  trust: BundleTrustResolution,
): { readonly unsigned: boolean } {
  if (input.sig_text === null) {
    if (trust.unsigned === null) failCore(DiagCode.E_CONTRACT_VIOLATION, `bundle signature: ${trust.unsigned_rejection}`, "caller");
    writeStderrJsonLog("bundle_unsigned_accepted", { bundle_sha256: input.bundle_sha256 });
    return { unsigned: true };
  }
  const sig = parseBundleSigFileCore(input.sig_text);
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
  if (input.expected_registry_sha256 !== undefined && sig.manifest.registry_sha256 !== input.expected_registry_sha256)
    failCore(DiagCode.E_SCHEMA_DRIFT, "bundle signature: registry_sha256 mismatch", "engine");
  if (input.expected_contracts_sha256 !== undefined && sig.manifest.contracts_sha256 !== input.expected_contracts_sha256)
    failCore(DiagCode.E_SCHEMA_DRIFT, "bundle signature: contracts_sha256 mismatch", "engine");
  assertBundleManifestMatchesCore(sig.manifest, buildBundleManifestFromFilesCore(input, sha256Bytes));
  return { unsigned: false };
}
