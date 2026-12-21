import { type Dirent, lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeBase64,
  decodeBase64Text,
  encodeBase64,
  encodeBase64Bytes,
  fileExists,
  parseRegistryJson,
  readConfinedBytes,
  readFileBytes,
  readOptionalFileText,
  walkSafeDir,
  writeConfinedFile,
  writeFileAtomic,
} from "@capcli/engine";
import {
  ARCHIVE_LIMITS,
  FROZEN_LIMITS,
  type StagedBundleArtifact,
  assertBundleSha64,
  assertSafeRelativePath,
  cmpLex,
  createCapcliError,
  extractErrCode,
} from "@capcli/protocol";

const utf8 = new TextDecoder("utf-8", { fatal: true });
const enc = new TextEncoder();
const PRIVATE_PATH_RE = /(?:^|\/)private(?:\/|$)|\.(?:key|db)$/;

export { decodeBase64, decodeBase64Text, encodeBase64, encodeBase64Bytes };

const modeFor = (filePath: string): number => (PRIVATE_PATH_RE.test(filePath) ? 0o600 : 0o644);
const dirModeFor = (filePath: string): number => (PRIVATE_PATH_RE.test(filePath) ? 0o700 : 0o755);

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

export function fileExistsAdapter(filePath: string): boolean {
  return fileExists(filePath);
}

export function readPayloadFileSafeAdapter(rawPath: string, worktreeDir: string): string {
  return utf8.decode(readConfinedBytes(worktreeDir, assertSafeRelativePath(rawPath), FROZEN_LIMITS.MAX_RPC_BYTES));
}

export function writeBundleFilesAdapter(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  try {
    const entries = Object.entries(bundleFiles).sort(([a], [b]) => cmpLex(a, b));
    for (const [key, bytes] of entries) {
      writeConfinedFile(outDir, key, bytes, { mode: modeFor(`${outDir}/${key}`) });
    }
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, outDir);
  }
}

export function writeBinaryFileAdapter(outPath: string, bytes: Uint8Array): void {
  writeFileAtomic(outPath, bytes, { mode: modeFor(outPath), dirMode: dirModeFor(outPath) });
}

export function readOptionalTextFileAdapter(filePath: string): string | null {
  return readOptionalFileText(filePath);
}

export function writeTextFileAdapter(filePath: string, content: string): void {
  writeBinaryFileAdapter(filePath, enc.encode(content));
}

export function readFileBytesAdapter(filePath: string): Uint8Array {
  return readFileBytes(filePath, FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES);
}

const toFsPath = (raw: string): string => (raw.startsWith("file:") ? fileURLToPath(raw) : raw);
const pkgRootFromEntry = (entryPath: string): string => {
  const dir = dirname(entryPath);
  const b = basename(dir);
  return b === "src" || b === "dist" ? dirname(dir) : dir;
};

const copyTreeSafe = (srcDir: string, dstDir: string): void => {
  for (const d of readdirSync(srcDir, { withFileTypes: true })) {
    if (d.isSymbolicLink()) throw createCapcliError("E_CONTRACT_VIOLATION", `symlink in embedded sdk: ${d.name}`, "engine");
    const src = join(srcDir, d.name);
    const dst = join(dstDir, d.name);
    if (d.isDirectory()) {
      copyTreeSafe(src, dst);
      continue;
    }
    if (!d.isFile() || d.name === "contracts.d.ts") continue;
    writeFileAtomic(dst, readFileBytes(src), { mode: 0o644 });
  }
};

const packageSrcDir = (pkgRoot: string, label: string): string => {
  const src = ["dist", "src"].map((sub) => join(pkgRoot, sub)).find((dir) => fileExists(dir));
  if (src === undefined) throw createCapcliError("E_IO_UPSTREAM", `missing package contents for ${label}`, "engine");
  return src;
};

const resolveEntryPath = (pkgName: string): string | null => {
  try {
    return toFsPath(import.meta.resolve(pkgName));
  } catch {
    return null;
  }
};

const resolvePkgRoot = (pkgName: string, resolvedEntry: string | null): string => {
  if (resolvedEntry !== null && !resolvedEntry.includes("$bunfs")) return pkgRootFromEntry(resolvedEntry);
  const short = pkgName.replace(/^@capcli\//, "");
  const candidates = [join(dirname(process.execPath), "..", "packages", short), join(process.cwd(), "packages", short)];
  return (
    candidates.find((p) => fileExists(join(p, "package.json"))) ??
    (resolvedEntry !== null ? pkgRootFromEntry(resolvedEntry) : join(dirname(process.execPath), "..", "packages", short))
  );
};

const resolveContractsRoot = (sdkEntry: string | null): string => {
  const direct = resolveEntryPath("@capcli/contracts");
  if (direct !== null && !direct.includes("$bunfs")) return pkgRootFromEntry(direct);
  if (sdkEntry !== null && !sdkEntry.includes("$bunfs")) {
    try {
      return pkgRootFromEntry(Bun.resolveSync("@capcli/contracts", pkgRootFromEntry(sdkEntry)));
    } catch {
      return resolvePkgRoot("@capcli/contracts", null);
    }
  }
  return resolvePkgRoot("@capcli/contracts", direct);
};

export function materializeEmbeddedSdkAdapter(worktreeDir: string): void {
  try {
    const sdkEntry = resolveEntryPath("@capcli/sdk");
    const protocolEntry = resolveEntryPath("@capcli/protocol");
    for (const [name, entry] of [
      ["sdk", sdkEntry],
      ["protocol", protocolEntry],
    ] as const) {
      const root = resolvePkgRoot(`@capcli/${name}`, entry);
      copyTreeSafe(packageSrcDir(root, `@capcli/${name}`), join(worktreeDir, name));
      const pkgJson = join(root, "package.json");
      if (fileExists(pkgJson)) {
        writeFileAtomic(join(worktreeDir, name, "package.json"), readFileBytes(pkgJson), { mode: 0o644 });
      }
    }
    const contractsRoot = resolveContractsRoot(sdkEntry);
    const contractsDir = packageSrcDir(contractsRoot, "@capcli/contracts");
    const contractsIndex = fileExists(join(contractsDir, "index.d.ts")) ? join(contractsDir, "index.d.ts") : join(contractsDir, "index.ts");
    writeFileAtomic(join(worktreeDir, "contracts.d.ts"), readFileBytes(contractsIndex), { mode: 0o644 });
    for (const sibling of ["contracts.types.d.ts", "contracts.types.ts"]) {
      const siblingPath = join(contractsDir, sibling);
      if (fileExists(siblingPath)) writeFileAtomic(join(worktreeDir, sibling), readFileBytes(siblingPath), { mode: 0o644 });
    }
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, worktreeDir);
  }
}

export function materializeWorktreeSdk(worktreeDir: string, contractsDts: string): void {
  materializeEmbeddedSdkAdapter(worktreeDir);
  if (contractsDts.length > 0) writeTextFileAdapter(join(worktreeDir, "contracts.d.ts"), contractsDts);
}

export function readWorktreeBlobSafeAdapter(rawPath: string, worktreeDir: string): Uint8Array {
  return readConfinedBytes(worktreeDir, assertSafeRelativePath(rawPath), FROZEN_LIMITS.MAX_RPC_BYTES);
}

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

export function resolveCanonicalPathAdapter(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch (err) {
    if (isMissing(err instanceof Error ? err : null)) return resolve(filePath);
    throw wrapFsErr(err instanceof Error ? err : null, filePath);
  }
}

export function walkWorktreeEntriesAdapter(worktreeDir: string): ReturnType<typeof walkSafeDir> {
  return walkSafeDir(worktreeDir, {
    skipDirs: ARCHIVE_LIMITS.SKIP_DIRS,
    maxFiles: ARCHIVE_LIMITS.MAX_FILES,
    maxBytes: ARCHIVE_LIMITS.MAX_BYTES,
  });
}
