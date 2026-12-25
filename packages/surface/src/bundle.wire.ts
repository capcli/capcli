import {} from "@capcli/engine";
import { type SignedStagedBundle, parseRegistryJsonCore, verifyStagedBundleSignature } from "@capcli/governance";
import { DiagCode, assertBundleSha64, createCapcliError, decodeUtf8, objectEntries, objectValues } from "@capcli/protocol";
import { readExportedBundleBytes, wrapBundleFsErr } from "./bundle-dir.wire.js";

export { readLatestBundleSha } from "./bundle-dir.wire.js";

const readRequiredBundleFile = (files: Readonly<Record<string, Uint8Array>>, name: string, rootReal: string): Uint8Array => {
  const bytes = files[name];
  if (bytes !== undefined) return bytes;
  throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `bundle missing ${name} in ${rootReal}`, culprit: "caller" });
};

/** Assemble a signed staged bundle from exported bytes; verifies signature. */
export function readExportedBundleDir(
  bundleDir: string,
  isValidEntry: (name: string) => boolean,
  opts?: { readonly stateDir?: string | undefined },
): SignedStagedBundle {
  try {
    const { rootReal, files } = readExportedBundleBytes(bundleDir, isValidEntry);
    const registryBytes = readRequiredBundleFile(files, "registry.json", rootReal);
    const contractsBytes = readRequiredBundleFile(files, "contracts.d.ts", rootReal);
    const registryText = decodeUtf8(registryBytes);
    const registry = parseRegistryJsonCore(registryText);
    const bundleSha = assertBundleSha64(registry.bundle_sha256);
    const cellFiles: Record<string, Uint8Array> = {};
    for (const [path, bytes] of objectEntries(files)) {
      if (path.startsWith("cells/") || path.startsWith("views/")) cellFiles[path] = bytes;
    }
    const sigBytes = files["bundle.sig.json"];
    const vaultBytes = files["vault_refs.json"];
    const artifact: SignedStagedBundle = {
      bundle_sha256: bundleSha,
      bundle_dir: rootReal,
      registry,
      contracts_dts: decodeUtf8(contractsBytes),
      cell_js_files: cellFiles,
      vault_refs: [...new Set(objectValues(registry.resources).flatMap((r) => r.vault_refs))],
      bundle_sig_json: sigBytes === undefined ? null : decodeUtf8(sigBytes),
      bundle_registry_text: registryText,
      bundle_dir_files: {
        "registry.json": registryBytes,
        "contracts.d.ts": contractsBytes,
        ...(vaultBytes === undefined ? {} : { "vault_refs.json": vaultBytes }),
        ...cellFiles,
      },
    };
    verifyStagedBundleSignature(artifact, opts?.stateDir);
    return artifact;
  } catch (err) {
    throw wrapBundleFsErr(err instanceof Error ? err : null, bundleDir);
  }
}
