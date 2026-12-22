import type { ApplyOptions, RuntimeEnv, StagedBundleArtifact } from "@capcli/protocol";
import { canonicalizeJcs, createCapcliError } from "@capcli/protocol";
import { readBundleSigTextAdapter, readBundleTrustEnvAdapter } from "./bundle-fs.adapter.js";
import { reproveBundleViewsCore } from "./bundle-seed.core.js";
import { signStagedBundle, verifyStagedBundleSignature } from "./bundle.wire.js";

export function verifyReproveAndSignBundle(bundle: StagedBundleArtifact, options: ApplyOptions, env: RuntimeEnv): void {
  const sigProp = Object.getOwnPropertyDescriptor(bundle, "bundle_sig_json")?.value;
  const signed = typeof sigProp === "string" || readBundleSigTextAdapter(bundle.bundle_dir) !== null;
  if (signed) verifyStagedBundleSignature(bundle, options.stateDir);
  if (reproveBundleViewsCore(bundle) && signed) {
    throw createCapcliError("E_SCHEMA_DRIFT", "signed bundle view SQL is not in canonical proven form", "engine");
  }
  if (!signed) {
    if (env === "prod") {
      throw createCapcliError(
        "E_CONTRACT_VIOLATION",
        "bundle signature: unsigned bundle rejected in prod; CAPCLI_ALLOW_UNSIGNED_BUNDLE is not honored in prod",
        "caller",
      );
    }
    if (!readBundleTrustEnvAdapter().allowUnsigned) {
      throw createCapcliError(
        "E_CONTRACT_VIOLATION",
        "bundle signature: unsigned bundle rejected; set CAPCLI_ALLOW_UNSIGNED_BUNDLE=1 to accept and re-sign on apply",
        "caller",
      );
    }
    signStagedBundle(options.stateDir, bundle);
  }
}
export const bundleArtifactsWithSig = (bundle: StagedBundleArtifact): Readonly<Record<string, Uint8Array>> => {
  const enc = new TextEncoder();
  const sigText = Object.getOwnPropertyDescriptor(bundle, "bundle_sig_json")?.value;
  const registryText = Object.getOwnPropertyDescriptor(bundle, "bundle_registry_text")?.value;
  const dirFiles = Object.getOwnPropertyDescriptor(bundle, "bundle_dir_files")?.value;
  const dirFile = (name: string): Uint8Array | undefined => {
    const value = typeof dirFiles === "object" && dirFiles !== null ? Object.getOwnPropertyDescriptor(dirFiles, name)?.value : undefined;
    return value instanceof Uint8Array ? value : undefined;
  };
  return {
    ...bundle.cell_js_files,
    "registry.json":
      dirFile("registry.json") ?? enc.encode(typeof registryText === "string" ? registryText : canonicalizeJcs(bundle.registry)),
    "contracts.d.ts": dirFile("contracts.dts") ?? enc.encode(bundle.contracts_dts),
    "vault_refs.json": dirFile("vault_refs.json") ?? enc.encode(canonicalizeJcs(bundle.vault_refs)),
    ...(typeof sigText === "string" ? { "bundle.sig.json": enc.encode(sigText) } : {}),
  };
};
