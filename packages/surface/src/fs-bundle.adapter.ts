import { join, resolve } from "node:path";
import { parseRegistryJson } from "@capcli/engine";
import { verifyStagedBundleSignature } from "@capcli/governance";
import {
  DiagCode,
  type StagedBundleArtifact,
  assertBundleSha64,
  cmpLex,
  createCapcliError,
  decodeUtf8,
  extractErrCode,
  objectEntries,
  objectValues,
} from "@capcli/protocol";
import { type Dirent, lstatSync, readDirEntriesSync, statSync, walkWorktreeEntries, wrapFsErr } from "@capcli/runtime";

const wrapBundleFsErr = (err: Error | null, path: string): Error =>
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
    return lstatSync(regPath).isFile() ? { sha, mtime: statSync(regPath, { bigint: true }).mtimeNs } : null;
  } catch (err) {
    if (!isMissing(err instanceof Error ? err : null)) throw wrapBundleFsErr(err instanceof Error ? err : null, regPath);
    return null;
  }
};

export function readLatestBundleDirAdapter(bundlesDir: string): string | null {
  let items: Dirent[];
  try {
    items = readDirEntriesSync(bundlesDir);
  } catch (err) {
    if (isMissing(err instanceof Error ? err : null)) return null;
    throw wrapBundleFsErr(err instanceof Error ? err : null, bundlesDir);
  }
  const candidates: { readonly sha: string; readonly mtime: bigint }[] = [];
  for (const d of items) {
    if (!d.isDirectory()) continue;
    const hit = readBundleMtime(bundlesDir, d.name);
    if (hit !== null) candidates.push(hit);
  }
  return candidates.sort((a, b) => (b.mtime !== a.mtime ? (b.mtime > a.mtime ? 1 : -1) : cmpLex(b.sha, a.sha)))[0]?.sha ?? null;
}

const EXPORTED_BUNDLE_ENTRIES: ReadonlySet<string> = new Set([
  "registry.json",
  "contracts.d.ts",
  "bundle.sig.json",
  "vault_refs.json",
  "cells",
  "views",
]);

const TOP_LEVEL_BUNDLE_FILES: ReadonlySet<string> = new Set(["registry.json", "contracts.d.ts", "bundle.sig.json", "vault_refs.json"]);

const isExportedBundleFilePath = (path: string, isValidEntry: (name: string) => boolean): boolean => {
  if (TOP_LEVEL_BUNDLE_FILES.has(path)) return true;
  const slash = path.indexOf("/");
  if (slash < 0) return false;
  const dir = path.slice(0, slash);
  const name = path.slice(slash + 1);
  if (name.includes("/")) return false;
  if (dir === "cells") return name.endsWith(".js") && isValidEntry(name);
  if (dir === "views") return name.endsWith(".sql") && isValidEntry(name);
  return false;
};

const collectExportedBundleFiles = (rootReal: string, isValidEntry: (name: string) => boolean): Record<string, Uint8Array> => {
  const allFiles: Record<string, Uint8Array> = {};
  for (const entry of walkWorktreeEntries(rootReal)) {
    if (!isExportedBundleFilePath(entry.path, isValidEntry)) {
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `disallowed bundle entry ${entry.path}`,
        culprit: "caller",
      });
    }
    allFiles[entry.path] = entry.bytes;
  }
  return allFiles;
};

const readRequiredBundleFile = (files: Readonly<Record<string, Uint8Array>>, name: string, rootReal: string): Uint8Array => {
  const bytes = files[name];
  if (bytes !== undefined) return bytes;
  throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `bundle missing ${name} in ${rootReal}`, culprit: "caller" });
};

const readOptionalBundleFile = (files: Readonly<Record<string, Uint8Array>>, name: string): string | null => {
  const bytes = files[name];
  return bytes === undefined ? null : decodeUtf8(bytes);
};

const optionalVaultRefsEntry = (files: Readonly<Record<string, Uint8Array>>): Record<string, Uint8Array> => {
  const bytes = files["vault_refs.json"];
  return bytes === undefined ? {} : { "vault_refs.json": bytes };
};

export function readExportedBundleDirAdapter(
  bundleDir: string,
  isValidEntry: (name: string) => boolean,
  opts?: { readonly stateDir?: string | undefined },
): StagedBundleArtifact {
  try {
    if (!lstatSync(bundleDir).isDirectory())
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `bundle dir invalid: ${bundleDir}`, culprit: "caller" });
    const rootReal = resolve(bundleDir);
    for (const d of readDirEntriesSync(rootReal)) {
      if (!EXPORTED_BUNDLE_ENTRIES.has(d.name)) {
        throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unexpected bundle entry: ${d.name}`, culprit: "caller" });
      }
    }
    const allFiles = collectExportedBundleFiles(rootReal, isValidEntry);
    const registryBytes = readRequiredBundleFile(allFiles, "registry.json", rootReal);
    const contractsBytes = readRequiredBundleFile(allFiles, "contracts.d.ts", rootReal);
    const registryText = decodeUtf8(registryBytes);
    const registry = parseRegistryJson(registryText);
    const bundleSha = assertBundleSha64(registry.bundle_sha256);
    const cellFiles: Record<string, Uint8Array> = {};
    for (const [p, bytes] of objectEntries(allFiles)) {
      if (p.startsWith("cells/") || p.startsWith("views/")) cellFiles[p] = bytes;
    }
    const artifact: StagedBundleArtifact = {
      bundle_sha256: bundleSha,
      bundle_dir: rootReal,
      registry,
      contracts_dts: decodeUtf8(contractsBytes),
      cell_js_files: cellFiles,
      vault_refs: [...new Set(objectValues(registry.resources).flatMap((r) => r.vault_refs))],
    };
    Object.assign(artifact, {
      bundle_sig_json: readOptionalBundleFile(allFiles, "bundle.sig.json"),
      bundle_registry_text: registryText,
      bundle_dir_files: {
        "registry.json": registryBytes,
        "contracts.d.ts": contractsBytes,
        ...optionalVaultRefsEntry(allFiles),
        ...cellFiles,
      },
    });
    verifyStagedBundleSignature(artifact, opts?.stateDir);
    return artifact;
  } catch (err) {
    throw wrapBundleFsErr(err instanceof Error ? err : null, bundleDir);
  }
}
