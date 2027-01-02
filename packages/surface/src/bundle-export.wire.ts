import { type SignedStagedBundle, loadStagedBundle, resolveBundleTrust, verifyBundleFiles } from "@capcli/engine";
import {
  BUNDLE_FILE_RE,
  DiagCode,
  type RuntimeEnv,
  assertSafeRelativePath,
  assertSha256Hex,
  cmpLex,
  contractFail,
  decodeUtf8,
  guardCallCore,
  isEnoent,
  isJcsObject,
  objectEntries,
  parseJsonValue,
} from "@capcli/protocol";
import { joinPath, lstat, readDirEntries, removeTree, resolvePath, walkArchiveEntries, wrapFsErr, writeAtomicBytes } from "@capcli/runtime";
import { writeBundleFiles } from "./assets.wire.js";
import { fail } from "./policy.core.js";

export function writeBundleExportFiles(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  validateBundleExportFilesCore(bundleFiles);
  writeBundleFiles(outDir, bundleFiles);
}

export const BUNDLE_ENTRY_RE: RegExp = /^[A-Za-z0-9_-]+\.(?:js|sql)$/;

export function validateBundleExportFilesCore(bundleFiles: Readonly<Record<string, Uint8Array>>): readonly string[] {
  const keys = Object.keys(bundleFiles).sort(cmpLex);
  for (const key of keys) {
    if (assertSafeRelativePath(key) !== key || !BUNDLE_FILE_RE.test(key)) contractFail(`disallowed bundle file ${key}`);
    const bytes = bundleFiles[key];
    if (!(bytes instanceof Uint8Array)) contractFail(`invalid bundle bytes for ${key}`);
  }
  if (!Object.hasOwn(bundleFiles, "registry.json") || !Object.hasOwn(bundleFiles, "contracts.d.ts")) {
    contractFail("bundle missing registry.json or contracts.d.ts");
  }
  return keys;
}

const readBundleCandidate = (bundlesDir: string, dirName: string): string | null => {
  let sha: string;
  try {
    sha = assertSha256Hex(dirName);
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
  let items: readonly { readonly name: string; readonly isDirectory: boolean }[];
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
  return guardBundleDir(bundleDir, () => readExportedBundleBytesInner(bundleDir, isValidEntry));
}

function readExportedBundleBytesInner(bundleDir: string, isValidEntry: (name: string) => boolean): ExportedBundleBytes {
  if (!lstat(bundleDir).isDirectory) fail(DiagCode.E_CONTRACT_VIOLATION, `bundle dir invalid: ${bundleDir}`, { culprit: "caller" });
  const rootReal = resolvePath(bundleDir);
  for (const entry of readDirEntries(rootReal)) {
    if (!EXPORTED_BUNDLE_ENTRIES.includes(entry.name)) {
      fail(DiagCode.E_CONTRACT_VIOLATION, `unexpected bundle entry: ${entry.name}`, { culprit: "caller" });
    }
  }
  const files: Record<string, Uint8Array> = {};
  for (const entry of walkArchiveEntries(rootReal)) {
    if (!isExportedBundleFilePath(entry.path, isValidEntry)) {
      fail(DiagCode.E_CONTRACT_VIOLATION, `disallowed bundle entry ${entry.path}`, { culprit: "caller" });
    }
    files[entry.path] = entry.bytes;
  }
  return { rootReal, files };
}

const readRequiredBundleFile = (files: Readonly<Record<string, Uint8Array>>, name: string, rootReal: string): Uint8Array => {
  const bytes = files[name];
  if (bytes !== undefined) return bytes;
  fail(DiagCode.E_NEEDS_INPUT, `bundle missing ${name} in ${rootReal}`, { culprit: "caller" });
};

export function readExportedBundleDir(
  bundleDir: string,
  isValidEntry: (name: string) => boolean,
  opts: { readonly state_dir: string; readonly runtimeEnv: RuntimeEnv },
): SignedStagedBundle {
  return guardBundleDir(bundleDir, () => {
    const { rootReal, files } = readExportedBundleBytesInner(bundleDir, isValidEntry);
    const registryBytes = readRequiredBundleFile(files, "registry.json", rootReal);
    readRequiredBundleFile(files, "contracts.d.ts", rootReal);
    const registryHead = parseJsonValue(decodeUtf8(registryBytes));
    if (!isJcsObject(registryHead)) fail(DiagCode.E_CONTRACT_VIOLATION, "registry.json must be an object", { culprit: "caller" });
    const bundleShaRaw = registryHead["bundle_sha256"];
    if (typeof bundleShaRaw !== "string")
      fail(DiagCode.E_CONTRACT_VIOLATION, "registry.json bundle_sha256 must be a string", { culprit: "caller" });
    const bundleSha = assertSha256Hex(bundleShaRaw);
    const sigBytes = files["bundle.sig.json"];
    verifyBundleFiles(
      { bundle_sha256: bundleSha, files, sig_text: sigBytes === undefined ? null : decodeUtf8(sigBytes) },
      resolveBundleTrust(opts.state_dir, "apply", opts.runtimeEnv),
    );
    const stagingBundlesDir = joinPath(opts.state_dir, "private", "export-staging");
    const stagingDir = joinPath(stagingBundlesDir, bundleSha);
    removeTree(stagingDir);
    for (const [path, bytes] of objectEntries(files)) {
      writeAtomicBytes(joinPath(stagingDir, path), bytes, { mode: 0o644, dirMode: 0o755 });
    }
    return loadStagedBundle(stagingBundlesDir, bundleSha, opts.runtimeEnv);
  });
}
