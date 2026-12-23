import { join, resolve } from "node:path";
import { parseRegistryJson } from "@capcli/engine";
import { verifyStagedBundleSignature } from "@capcli/governance";
import {
  ARCHIVE_LIMITS,
  DiagCode,
  type StagedBundleArtifact,
  assertBundleSha64,
  cmpLex,
  createCapcliError,
  decodeUtf8,
  extractErrCode,
  objectValues,
} from "@capcli/protocol";
import { type Dirent, lstatSync, readDirEntriesSync, statSync } from "@capcli/runtime";
import { readConfinedBytes, wrapFsErr } from "@capcli/runtime";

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
    items = readDirEntriesSync(bundlesDir, { withFileTypes: true });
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

const collectSubdirBytes = (
  rootReal: string,
  sub: "cells" | "views",
  suffix: ".js" | ".sql",
  isValidEntry: (name: string) => boolean,
  out: Record<string, Uint8Array>,
): void => {
  const abs = join(rootReal, sub);
  let items: Dirent[];
  try {
    if (!lstatSync(abs).isDirectory())
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `bundle ${sub} not directory`, culprit: "caller" });
    items = readDirEntriesSync(abs, { withFileTypes: true });
  } catch (err) {
    if (isMissing(err instanceof Error ? err : null)) return;
    throw wrapBundleFsErr(err instanceof Error ? err : null, abs);
  }
  for (const d of items) {
    if (!d.isFile() || !isValidEntry(d.name) || !d.name.endsWith(suffix)) {
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `disallowed bundle entry ${sub}/${d.name}`,
        culprit: "caller",
      });
    }
    out[`${sub}/${d.name}`] = readConfinedBytes(rootReal, `${sub}/${d.name}`, ARCHIVE_LIMITS.MAX_BYTES);
  }
};

const EXPORTED_BUNDLE_ENTRIES: ReadonlySet<string> = new Set([
  "registry.json",
  "contracts.d.ts",
  "bundle.sig.json",
  "vault_refs.json",
  "cells",
  "views",
]);

const readOptionalBundleFile = (rootReal: string, name: string): Uint8Array | null => {
  try {
    return readConfinedBytes(rootReal, name, ARCHIVE_LIMITS.MAX_BYTES);
  } catch (err) {
    if (isMissing(err instanceof Error ? err : null)) return null;
    throw err;
  }
};

const readRequiredBundleFile = (rootReal: string, name: string): Uint8Array => {
  try {
    return readConfinedBytes(rootReal, name, ARCHIVE_LIMITS.MAX_BYTES);
  } catch (err) {
    if (isMissing(err instanceof Error ? err : null)) {
      throw createCapcliError({ code: DiagCode.E_NEEDS_INPUT, remedy: `bundle missing ${name} in ${rootReal}`, culprit: "caller" });
    }
    throw err;
  }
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
    for (const d of readDirEntriesSync(rootReal, { withFileTypes: true })) {
      if (!EXPORTED_BUNDLE_ENTRIES.has(d.name)) {
        throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `unexpected bundle entry: ${d.name}`, culprit: "caller" });
      }
    }
    const registryBytes = readRequiredBundleFile(rootReal, "registry.json");
    const registryText = decodeUtf8(registryBytes);
    const registry = parseRegistryJson(registryText);
    const bundleSha = assertBundleSha64(registry.bundle_sha256);
    const contractsBytes = readRequiredBundleFile(rootReal, "contracts.d.ts");
    const contractsDts = decodeUtf8(contractsBytes);
    const files: Record<string, Uint8Array> = {};
    collectSubdirBytes(rootReal, "cells", ".js", isValidEntry, files);
    collectSubdirBytes(rootReal, "views", ".sql", isValidEntry, files);
    const sigBytes = readOptionalBundleFile(rootReal, "bundle.sig.json");
    const vaultRefsBytes = readOptionalBundleFile(rootReal, "vault_refs.json");
    const artifact: StagedBundleArtifact = {
      bundle_sha256: bundleSha,
      bundle_dir: rootReal,
      registry,
      contracts_dts: contractsDts,
      cell_js_files: files,
      vault_refs: [...new Set(objectValues(registry.resources).flatMap((r) => r.vault_refs))],
    };
    Object.assign(artifact, {
      bundle_sig_json: sigBytes === null ? null : decodeUtf8(sigBytes),
      bundle_registry_text: registryText,
      bundle_dir_files: {
        "registry.json": registryBytes,
        "contracts.d.ts": contractsBytes,
        ...(vaultRefsBytes !== null ? { "vault_refs.json": vaultRefsBytes } : {}),
        ...files,
      },
    });
    verifyStagedBundleSignature(artifact, opts?.stateDir);
    return artifact;
  } catch (err) {
    throw wrapBundleFsErr(err instanceof Error ? err : null, bundleDir);
  }
}
