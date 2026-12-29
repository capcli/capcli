import type { SignedStagedBundle } from "@capcli/governance";
import { loadStagedBundle, resolveBundleTrust, verifyBundleFiles } from "@capcli/governance";
import type { RuntimeEnv } from "@capcli/protocol";
import {
  DiagCode,
  assertBundleSha64,
  createCapcliError,
  decodeUtf8,
  isJcsObject,
  objectEntries,
  parseJsonValue,
  reqStr,
} from "@capcli/protocol";
import { join, removeTree, writeAtomicBytes } from "@capcli/runtime";
import { readExportedBundleBytes, wrapBundleFsErr } from "./bundle-dir.wire.js";

export { readLatestBundleSha } from "./bundle-dir.wire.js";

const readRequiredBundleFile = (files: Readonly<Record<string, Uint8Array>>, name: string, rootReal: string): Uint8Array => {
  const bytes = files[name];
  if (bytes !== undefined) return bytes;
  throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `bundle missing ${name} in ${rootReal}`, culprit: "caller" });
};

export function readExportedBundleDir(
  bundleDir: string,
  isValidEntry: (name: string) => boolean,
  opts: { readonly stateDir: string; readonly runtimeEnv: RuntimeEnv },
): SignedStagedBundle {
  try {
    const { rootReal, files } = readExportedBundleBytes(bundleDir, isValidEntry);
    const registryBytes = readRequiredBundleFile(files, "registry.json", rootReal);
    readRequiredBundleFile(files, "contracts.d.ts", rootReal);
    const registryHead = parseJsonValue(decodeUtf8(registryBytes));
    if (!isJcsObject(registryHead))
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "registry.json must be an object", culprit: "caller" });
    const bundleSha = assertBundleSha64(reqStr(registryHead, "bundle_sha256"));
    const sigBytes = files["bundle.sig.json"];
    verifyBundleFiles(
      { bundleSha256: bundleSha, files, sigText: sigBytes === undefined ? null : decodeUtf8(sigBytes) },
      resolveBundleTrust(opts.stateDir, "apply", opts.runtimeEnv),
    );
    const stagingBundlesDir = join(opts.stateDir, "private", "export-staging");
    const stagingDir = join(stagingBundlesDir, bundleSha);
    removeTree(stagingDir);
    for (const [path, bytes] of objectEntries(files)) {
      writeAtomicBytes(join(stagingDir, path), bytes, { mode: 0o644, dirMode: 0o755 });
    }
    return loadStagedBundle(stagingBundlesDir, bundleSha, opts.runtimeEnv);
  } catch (err) {
    throw wrapBundleFsErr(err instanceof Error ? err : null, bundleDir);
  }
}
