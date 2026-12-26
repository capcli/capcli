import { DiagCode, assertBundleSha64, cmpLex, createCapcliError, extractErrCode } from "@capcli/protocol";
import { join, lstat, readDirEntries, resolve, stat, walkWorktreeEntries, wrapFsErr } from "@capcli/runtime";

/**
 * Bytes-only bundle directory reader: no registry parsing, no signature
 * verification, no engine/governance imports. Assembly lives in bundle.wire.
 */
export const wrapBundleFsErr = (err: Error | null, path: string): Error =>
  wrapFsErr(err, path, { missingCode: DiagCode.E_NEEDS_INPUT, missingMessage: `bundle file missing: ${path}` });

const isMissing = (err: Error | null): boolean => {
  const c = err !== null ? extractErrCode(err) : undefined;
  return c === "ENOENT" || c === "ENOTDIR";
};

const readBundleMtime = (bundlesDir: string, dirName: string): { readonly sha: string; readonly mtime: bigint } | null => {
  let sha: string;
  try {
    sha = assertBundleSha64(dirName);
  } catch {
    return null;
  }
  const regPath = join(bundlesDir, dirName, "registry.json");
  try {
    return lstat(regPath).isFile ? { sha, mtime: stat(regPath).mtimeNs } : null;
  } catch (err) {
    if (!isMissing(err instanceof Error ? err : null)) throw wrapBundleFsErr(err instanceof Error ? err : null, regPath);
    return null;
  }
};

export function readLatestBundleSha(bundlesDir: string): string | null {
  let items: ReturnType<typeof readDirEntries>;
  try {
    items = readDirEntries(bundlesDir);
  } catch (err) {
    if (isMissing(err instanceof Error ? err : null)) return null;
    throw wrapBundleFsErr(err instanceof Error ? err : null, bundlesDir);
  }
  const candidates: { readonly sha: string; readonly mtime: bigint }[] = [];
  for (const entry of items) {
    if (!entry.isDirectory) continue;
    const hit = readBundleMtime(bundlesDir, entry.name);
    if (hit !== null) candidates.push(hit);
  }
  return candidates.sort((a, b) => (b.mtime !== a.mtime ? (b.mtime > a.mtime ? 1 : -1) : cmpLex(b.sha, a.sha)))[0]?.sha ?? null;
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

// Bundle entry paths are POSIX relative paths on every platform
// (walkWorktreeEntries + assertSafeRelativePath reject backslashes).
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

export function readExportedBundleBytes(bundleDir: string, isValidEntry: (name: string) => boolean): ExportedBundleBytes {
  try {
    if (!lstat(bundleDir).isDirectory)
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `bundle dir invalid: ${bundleDir}`, culprit: "caller" });
    const rootReal = resolve(bundleDir);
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
  } catch (err) {
    throw wrapBundleFsErr(err instanceof Error ? err : null, bundleDir);
  }
}
