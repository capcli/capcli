import { DiagCode, createCapcliError } from "@capcli/protocol";
import { joinPath, readEnvVarStrict } from "@capcli/runtime";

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
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `CAPCLI_ALLOW_UNSIGNED_BUNDLE must be 0 or 1 (found ${JSON.stringify(allowUnsignedRaw)})`,
      culprit: "caller",
    });
  }
  return {
    pinnedPublicKey: pinned,
    signingKeyPath,
    allowUnsigned: allowUnsignedRaw === "1",
  };
}

export const localBundleSigningKeyPath = (stateDir: string): string => joinPath(stateDir, "private", "keys", "bundle-signing.key");
