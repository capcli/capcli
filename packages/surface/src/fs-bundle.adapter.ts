import { type Dirent, lstatSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseRegistryJson, readConfinedBytes } from "@capcli/engine";
import { ARCHIVE_LIMITS, type StagedBundleArtifact, assertBundleSha64, cmpLex, createCapcliError, extractErrCode } from "@capcli/protocol";

const utf8 = new TextDecoder("utf-8", { fatal: true });

const errMessage = (err: Error | null, path: string): string => err?.message ?? `fs error on ${path}`;

const wrapFsErr = (err: Error | null, path: string): Error => {
  if (err !== null && err.name === "CapcliDomainError") return err;
  const c = err !== null ? extractErrCode(err) : undefined;
  if (c === "ENOSPC") return createCapcliError("E_DISK_MARGIN", `no space: ${path}`, "engine");
  if (c === "ELOOP") return createCapcliError("E_CONTRACT_VIOLATION", `symlink forbidden: ${path}`, "caller");
  return createCapcliError("E_IO_UPSTREAM", `fs error on ${path}: ${errMessage(err, path)}`, "engine");
};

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
    if (!isMissing(err instanceof Error ? err : null)) throw wrapFsErr(err instanceof Error ? err : null, regPath);
    return null;
  }
};

export function readLatestBundleDirAdapter(bundlesDir: string): string | null {
  let items: Dirent[];
  try {
    items = readdirSync(bundlesDir, { withFileTypes: true });
  } catch (err) {
    if (isMissing(err instanceof Error ? err : null)) return null;
    throw wrapFsErr(err instanceof Error ? err : null, bundlesDir);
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
    if (!lstatSync(abs).isDirectory()) throw createCapcliError("E_CONTRACT_VIOLATION", `bundle ${sub} not directory`, "caller");
    items = readdirSync(abs, { withFileTypes: true });
  } catch (err) {
    if (isMissing(err instanceof Error ? err : null)) return;
    throw wrapFsErr(err instanceof Error ? err : null, abs);
  }
  for (const d of items) {
    if (!d.isFile() || !isValidEntry(d.name) || !d.name.endsWith(suffix)) {
      throw createCapcliError("E_CONTRACT_VIOLATION", `disallowed bundle entry ${sub}/${d.name}`, "caller");
    }
    out[`${sub}/${d.name}`] = readConfinedBytes(rootReal, `${sub}/${d.name}`, ARCHIVE_LIMITS.MAX_BYTES);
  }
};

export function readExportedBundleDirAdapter(bundleDir: string, isValidEntry: (name: string) => boolean): StagedBundleArtifact {
  try {
    if (!lstatSync(bundleDir).isDirectory()) throw createCapcliError("E_CONTRACT_VIOLATION", `bundle dir invalid: ${bundleDir}`, "caller");
    const rootReal = resolve(bundleDir);
    for (const d of readdirSync(rootReal, { withFileTypes: true })) {
      if (d.name !== "registry.json" && d.name !== "contracts.d.ts" && d.name !== "cells" && d.name !== "views") {
        throw createCapcliError("E_CONTRACT_VIOLATION", `unexpected bundle entry: ${d.name}`, "caller");
      }
    }
    const registry = parseRegistryJson(utf8.decode(readConfinedBytes(rootReal, "registry.json", ARCHIVE_LIMITS.MAX_BYTES)));
    const bundleSha = assertBundleSha64(registry.bundle_sha256);
    const contractsDts = utf8.decode(readConfinedBytes(rootReal, "contracts.d.ts", ARCHIVE_LIMITS.MAX_BYTES));
    const files: Record<string, Uint8Array> = {};
    collectSubdirBytes(rootReal, "cells", ".js", isValidEntry, files);
    collectSubdirBytes(rootReal, "views", ".sql", isValidEntry, files);
    return {
      bundle_sha256: bundleSha,
      bundle_dir: rootReal,
      registry,
      contracts_dts: contractsDts,
      cell_js_files: files,
      vault_refs: [...new Set(Object.values(registry.resources).flatMap((r) => r.vault_refs))],
    };
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, bundleDir);
  }
}
