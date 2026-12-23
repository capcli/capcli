import { assertUnsignedBundleAllowedCore } from "@capcli/engine";
import type { ApplyOptions, RuntimeEnv, StagedBundleArtifact } from "@capcli/protocol";
import { DiagCode, canonicalizeJcs, createCapcliError, ownPropValue, utf8Bytes } from "@capcli/protocol";
import { readBundleSigTextAdapter, readBundleTrustEnvAdapter } from "./bundle-fs.adapter.js";
import { reproveBundleViewsCore } from "./bundle-views-reprove.core.js";
import { signStagedBundle, verifyStagedBundleSignature } from "./bundle.wire.js";

export function verifyReproveAndSignBundle(bundle: StagedBundleArtifact, options: ApplyOptions, env: RuntimeEnv): void {
  const sigProp = ownPropValue(bundle, "bundle_sig_json");
  const signed = typeof sigProp === "string" || readBundleSigTextAdapter(bundle.bundle_dir) !== null;
  if (signed) verifyStagedBundleSignature(bundle, options.stateDir);
  if (reproveBundleViewsCore(bundle) && signed) {
    throw createCapcliError({
      code: DiagCode.E_SCHEMA_DRIFT,
      remedy: "signed bundle view SQL is not in canonical proven form",
      culprit: "engine",
    });
  }
  if (!signed) {
    assertUnsignedBundleAllowedCore(env, env === "prod" ? false : readBundleTrustEnvAdapter().allowUnsigned, "apply");
    signStagedBundle(options.stateDir, bundle);
  }
}
export const bundleArtifactsWithSig = (bundle: StagedBundleArtifact): Readonly<Record<string, Uint8Array>> => {
  const sigText = ownPropValue(bundle, "bundle_sig_json");
  const registryText = ownPropValue(bundle, "bundle_registry_text");
  const dirFiles = ownPropValue(bundle, "bundle_dir_files");
  const dirFile = (name: string): Uint8Array | undefined => {
    const value = typeof dirFiles === "object" && dirFiles !== null ? ownPropValue(dirFiles, name) : undefined;
    return value instanceof Uint8Array ? value : undefined;
  };
  return {
    ...bundle.cell_js_files,
    "registry.json":
      dirFile("registry.json") ?? utf8Bytes(typeof registryText === "string" ? registryText : canonicalizeJcs(bundle.registry)),
    "contracts.d.ts": dirFile("contracts.dts") ?? utf8Bytes(bundle.contracts_dts),
    "vault_refs.json": dirFile("vault_refs.json") ?? utf8Bytes(canonicalizeJcs(bundle.vault_refs)),
    ...(typeof sigText === "string" ? { "bundle.sig.json": utf8Bytes(sigText) } : {}),
  };
};
