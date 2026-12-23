import type { BundleRow, EngineStoreHandle } from "@capcli/protocol";
import { DiagCode, createCapcliError, decodeUtf8, fromEntries, utf8Bytes } from "@capcli/protocol";
import {
  assertPrivateKeyFileMode,
  readEnvVarStrict,
  readOptionalTextFile,
  sha256Bytes,
  stderrLog,
  writeAtomicBytes,
} from "@capcli/runtime";
import {
  deriveEd25519PublicKeySync,
  generateEd25519KeyPairSync,
  normalizeEd25519PublicKeySync,
  signEd25519Sync,
  verifyEd25519Sync,
} from "@capcli/runtime";
import { unpackBundleZstAdapter } from "./bundle-archive.adapter.js";
import { verifyBundleFilesCore } from "./bundle-manifest.core.js";
import type { BundleTrustDeps } from "./bundle-manifest.types.js";
import { readInstanceConfig, readInstanceFileConfig } from "./instance-sync.wire.js";
import { readAppliedBundle } from "./sqlite-runtime-meta.wire.js";
import { deriveStateDirFromDbPathCore } from "./store-policy.core.js";

const hydrateDeps = (runtimeEnv: string | undefined, allowUnsigned: boolean, readTrustEnv: boolean): BundleTrustDeps => ({
  sha256Bytes,
  sign: signEd25519Sync,
  verify: verifyEd25519Sync,
  derivePublicKey: (pem) => deriveEd25519PublicKeySync(pem).publicKeyBase64,
  normalizePublicKey: normalizeEd25519PublicKeySync,
  generateKeyPair: generateEd25519KeyPairSync,
  readKey: readOptionalTextFile,
  writeKey: () => {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "bundle signing key creation is not available on hydrate",
      culprit: "caller",
    });
  },
  assertKeyMode: (keyPath) => assertPrivateKeyFileMode(keyPath, "bundle signing key"),
  audit: (event, bundleSha256) => stderrLog(event, { bundle_sha256: bundleSha256 }),
  pinnedPublicKey: readTrustEnv
    ? readEnvVarStrict("CAPCLI_BUNDLE_PUBKEY", "set it to the pinned Ed25519 public key (base64 SPKI DER or PEM) or unset it")
    : undefined,
  signingKeyPath: readTrustEnv
    ? readEnvVarStrict(
        "CAPCLI_BUNDLE_SIGNING_KEY",
        "set it to the bundle signing key path or unset it to use <state>/private/keys/bundle-signing.key",
      )
    : undefined,
  allowUnsigned,
  runtimeEnv,
  unsignedContext: "hydrate",
});

const readAllowUnsigned = (): boolean => {
  const allowRaw = readEnvVarStrict(
    "CAPCLI_ALLOW_UNSIGNED_BUNDLE",
    "set it to 1 to accept unsigned bundles outside prod, 0 to reject them, or unset it",
  );
  if (allowRaw !== undefined && allowRaw !== "0" && allowRaw !== "1") {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `bundle signature: CAPCLI_ALLOW_UNSIGNED_BUNDLE must be 0 or 1 (found ${JSON.stringify(allowRaw)})`,
      culprit: "caller",
    });
  }
  return allowRaw === "1";
};

function verifyHydratedBundleArtifacts(
  store: EngineStoreHandle,
  bundle: BundleRow,
  files: ReadonlyMap<string, Uint8Array>,
  storedEnv: string | undefined,
  fileEnv: string | undefined,
): void {
  const sigBytes = files.get("bundle.sig.json");
  const runtimeEnv = storedEnv === "prod" || fileEnv === "prod" ? "prod" : (storedEnv ?? fileEnv);
  const localKeyPath = `${deriveStateDirFromDbPathCore(store.dbPath)}/private/keys/bundle-signing.key`;

  const input = {
    bundleSha256: bundle.bundle_sha256,
    files: fromEntries(files),
    localKeyPath,
    expectedRegistrySha256: sha256Bytes(utf8Bytes(bundle.registry_json)),
    expectedContractsSha256: sha256Bytes(utf8Bytes(bundle.contracts_dts)),
  };
  if (sigBytes === undefined) {
    const allowUnsigned = runtimeEnv === "prod" ? false : readAllowUnsigned();
    verifyBundleFilesCore({ ...input, sigText: null }, hydrateDeps(runtimeEnv, allowUnsigned, false));
    return;
  }
  let sigText: string;
  try {
    sigText = decodeUtf8(sigBytes);
  } catch {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "bundle signature: bundle.sig.json is not valid JSON",
      culprit: "caller",
    });
  }
  verifyBundleFilesCore({ ...input, sigText }, hydrateDeps(runtimeEnv, false, true));
}
export function hydrateBundleArtifacts(store: EngineStoreHandle, bundleSha: string, destDir: string): string {
  const bundle = readAppliedBundle(store, bundleSha);
  if (bundle === null)
    throw createCapcliError({ code: DiagCode.E_SCHEMA_DRIFT, remedy: `bundle ${bundleSha} not found in capcli.db`, culprit: "engine" });
  const unpacked = unpackBundleZstAdapter(bundle.artifacts_zst, destDir);
  let storedEnv: string | undefined;
  try {
    storedEnv = readInstanceConfig(store).env;
  } catch {
    storedEnv = undefined;
  }
  const fileEnv = readInstanceFileConfig(deriveStateDirFromDbPathCore(store.dbPath))?.env;
  verifyHydratedBundleArtifacts(
    store,
    bundle,
    new Map(unpacked.files.map((f) => [f.filePath.slice(unpacked.root.length + 1), f.bytes])),
    storedEnv,
    fileEnv,
  );
  for (const file of unpacked.files) writeAtomicBytes(file.filePath, file.bytes, { mode: 0o600 });
  return unpacked.root;
}
