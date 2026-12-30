import { type SignedStagedBundle, loadStagedBundle, resolveBundleTrust, verifyBundleFiles } from "@capcli/governance";
import {
  DiagCode,
  type RuntimeEnv,
  assertBundleSha64,
  createCapcliError,
  decodeUtf8,
  guardCallCore,
  isEnoent,
  isJcsObject,
  objectEntries,
  parseJsonValue,
  reqStr,
} from "@capcli/protocol";
import {
  joinPath,
  lstat,
  readDirEntries,
  removeTree,
  resolvePath,
  walkWorktreeEntries,
  wrapFsErr,
  writeAtomicBytes,
} from "@capcli/runtime";

const readBundleCandidate = (bundlesDir: string, dirName: string): string | null => {
  let sha: string;
  try {
    sha = assertBundleSha64(dirName);
  } catch {
    return null;
  }
  const regPath = joinPath(bundlesDir, dirName, "registry.json");
  try {
    return lstat(regPath).isFile ? sha : null;
  } catch (err) {
    if (!isEnoent(err))
      throw wrapFsErr(err instanceof Error ? err : null, regPath, {
        missingCode: DiagCode.E_NEEDS_INPUT,
        missingMessage: `bundle file missing: ${regPath}`,
      });
    return null;
  }
};

export function readLatestBundleSha(bundlesDir: string): string | null {
  let items: ReturnType<typeof readDirEntries>;
  try {
    items = readDirEntries(bundlesDir);
  } catch (err) {
    if (isEnoent(err)) return null;
    throw wrapFsErr(err instanceof Error ? err : null, bundlesDir, {
      missingCode: DiagCode.E_NEEDS_INPUT,
      missingMessage: `bundle file missing: ${bundlesDir}`,
    });
  }
  const candidates: string[] = [];
  for (const entry of items) {
    if (!entry.isDirectory) continue;
    const hit = readBundleCandidate(bundlesDir, entry.name);
    if (hit !== null) candidates.push(hit);
  }
  return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

const EXPORTED_BUNDLE_ENTRIES: readonly string[] = Object.freeze([
  "registry.json",
  "contracts.d.ts",
  "bundle.sig.json",
  "vault_refs.json",
  "cells",
  "views",
]);

const TOP_LEVEL_BUNDLE_FILES: readonly string[] = Object.freeze(["registry.json", "contracts.d.ts", "bundle.sig.json", "vault_refs.json"]);

const isExportedBundleFilePath = (path: string, isValidEntry: (name: string) => boolean): boolean => {
  if (TOP_LEVEL_BUNDLE_FILES.includes(path)) return true;
  const slash = path.indexOf("/");
  if (slash < 0) return false;
  const dir = path.slice(0, slash);
  const name = path.slice(slash + 1);
  if (name.includes("/")) return false;
  if (dir === "cells") return name.endsWith(".js") && isValidEntry(name);
  if (dir === "views") return name.endsWith(".sql") && isValidEntry(name);
  return false;
};

interface ExportedBundleBytes {
  readonly rootReal: string;
  readonly files: Readonly<Record<string, Uint8Array>>;
}

const guardBundleDir = <T>(bundleDir: string, fn: () => T): T =>
  guardCallCore(fn, (err) =>
    wrapFsErr(err, bundleDir, { missingCode: DiagCode.E_NEEDS_INPUT, missingMessage: `bundle file missing: ${bundleDir}` }),
  );

export function readExportedBundleBytes(bundleDir: string, isValidEntry: (name: string) => boolean): ExportedBundleBytes {
  return guardBundleDir(bundleDir, () => {
    if (!lstat(bundleDir).isDirectory)
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `bundle dir invalid: ${bundleDir}`, culprit: "caller" });
    const rootReal = resolvePath(bundleDir);
    for (const entry of readDirEntries(rootReal)) {
      if (!EXPORTED_BUNDLE_ENTRIES.includes(entry.name)) {
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `unexpected bundle entry: ${entry.name}`,
          culprit: "caller",
        });
      }
    }
    const files: Record<string, Uint8Array> = {};
    for (const entry of walkWorktreeEntries(rootReal)) {
      if (!isExportedBundleFilePath(entry.path, isValidEntry)) {
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `disallowed bundle entry ${entry.path}`,
          culprit: "caller",
        });
      }
      files[entry.path] = entry.bytes;
    }
    return { rootReal, files };
  });
}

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
  return guardBundleDir(bundleDir, () => {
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
    const stagingBundlesDir = joinPath(opts.stateDir, "private", "export-staging");
    const stagingDir = joinPath(stagingBundlesDir, bundleSha);
    removeTree(stagingDir);
    for (const [path, bytes] of objectEntries(files)) {
      writeAtomicBytes(joinPath(stagingDir, path), bytes, { mode: 0o644, dirMode: 0o755 });
    }
    return loadStagedBundle(stagingBundlesDir, bundleSha, opts.runtimeEnv);
  });
}
