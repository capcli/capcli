import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeBase64Adapter,
  encodeBase64Adapter,
  fileExistsAdapter as engineFileExistsAdapter,
  readFileBytesAdapter as engineReadFileBytesAdapter,
  readConfinedBytesAdapter,
  readOptionalFileTextAdapter,
  walkSafeDirAdapter,
  writeFileAtomicAdapter,
  writeConfinedFileAdapter,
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
import { parseRegistryWireJsonCore } from "./registry-wire.core";

const utf8 = new TextDecoder("utf-8", { fatal: true });
const enc = new TextEncoder();
const PRIVATE_PATH_RE = /(?:^|\/)private(?:\/|$)|\.(?:key|db)$/;
const BUNDLE_ENTRY_RE = /^[A-Za-z0-9_-]+\.(?:js|sql)$/;

export { decodeBase64Adapter, encodeBase64Adapter };

/** Base64 of raw bytes (engine's encodeBase64Adapter only accepts text). */
export function encodeBase64BytesAdapter(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

/** Bytes from a base64 text payload (engine's decodeBase64Adapter returns raw bytes). */
export function decodeBase64TextAdapter(encoded: string): string {
  return Buffer.from(encoded, "base64").toString("utf8");
}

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
  return engineFileExistsAdapter(filePath);
}

export function readPayloadFileSafeAdapter(rawPath: string, worktreeDir: string): string {
  return utf8.decode(readConfinedBytesAdapter(worktreeDir, assertSafeRelativePath(rawPath), FROZEN_LIMITS.MAX_RPC_BYTES));
}

export function writeBundleFilesAdapter(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  try {
    const entries = Object.entries(bundleFiles).sort(([a], [b]) => cmpLex(a, b));
    for (const [key, bytes] of entries) {
      writeConfinedFileAdapter(outDir, key, bytes, { mode: modeFor(`${outDir}/${key}`) });
    }
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, outDir);
  }
}

export function writeBinaryFileAdapter(outPath: string, bytes: Uint8Array): void {
  writeFileAtomicAdapter(outPath, bytes, { mode: modeFor(outPath), dirMode: dirModeFor(outPath) });
}

export function readOptionalTextFileAdapter(filePath: string): string | null {
  return readOptionalFileTextAdapter(filePath);
}

export function writeTextFileAdapter(filePath: string, content: string): void {
  writeBinaryFileAdapter(filePath, enc.encode(content));
}

export function readFileBytesAdapter(filePath: string): Uint8Array {
  return engineReadFileBytesAdapter(filePath, FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES);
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
    writeFileAtomicAdapter(dst, engineReadFileBytesAdapter(src), { mode: 0o644 });
  }
};

const packageSrcDir = (pkgRoot: string, label: string): string => {
  const src = ["dist", "src"].map((sub) => join(pkgRoot, sub)).find((dir) => engineFileExistsAdapter(dir));
  if (src === undefined) throw createCapcliError("E_IO_UPSTREAM", `missing package contents for ${label}`, "engine");
  return src;
};

export function materializeEmbeddedSdkAdapter(worktreeDir: string): void {
  try {
    const sdkEntry = toFsPath(import.meta.resolve("@capcli/sdk"));
    const protocolEntry = toFsPath(import.meta.resolve("@capcli/protocol"));
    const contractsEntry = toFsPath(Bun.resolveSync("@capcli/contracts", pkgRootFromEntry(sdkEntry)));
    for (const [name, entry] of [
      ["sdk", sdkEntry],
      ["protocol", protocolEntry],
    ] as const) {
      const root = pkgRootFromEntry(entry);
      copyTreeSafe(packageSrcDir(root, `@capcli/${name}`), join(worktreeDir, name));
      const pkgJson = join(root, "package.json");
      if (engineFileExistsAdapter(pkgJson)) {
        writeFileAtomicAdapter(join(worktreeDir, name, "package.json"), engineReadFileBytesAdapter(pkgJson), { mode: 0o644 });
      }
    }
    const contractsRoot = pkgRootFromEntry(contractsEntry);
    const contractsIndex = join(packageSrcDir(contractsRoot, "@capcli/contracts"), "index.d.ts");
    writeFileAtomicAdapter(join(worktreeDir, "contracts.d.ts"), engineReadFileBytesAdapter(contractsIndex), { mode: 0o644 });
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, worktreeDir);
  }
}

export function materializeWorktreeSdk(worktreeDir: string, contractsDts: string): void {
  materializeEmbeddedSdkAdapter(worktreeDir);
  if (contractsDts.length > 0) writeTextFileAdapter(join(worktreeDir, "contracts.d.ts"), contractsDts);
}

export function readWorktreeBlobSafeAdapter(rawPath: string, worktreeDir: string): Uint8Array {
  return readConfinedBytesAdapter(worktreeDir, assertSafeRelativePath(rawPath), FROZEN_LIMITS.MAX_RPC_BYTES);
}

export function readLatestBundleDirAdapter(bundlesDir: string): string | null {
  let items;
  try {
    items = readdirSync(bundlesDir, { withFileTypes: true });
  } catch (err) {
    if (isMissing(err instanceof Error ? err : null)) return null;
    throw wrapFsErr(err instanceof Error ? err : null, bundlesDir);
  }
  const candidates: { readonly sha: string; readonly mtime: bigint }[] = [];
  for (const d of items) {
    if (!d.isDirectory()) continue;
    let sha: string;
    try {
      sha = assertBundleSha64(d.name);
    } catch {
      continue;
    }
    const regPath = join(bundlesDir, d.name, "registry.json");
    try {
      if (lstatSync(regPath).isFile()) candidates.push({ sha, mtime: statSync(regPath, { bigint: true }).mtimeNs });
    } catch (err) {
      if (!isMissing(err instanceof Error ? err : null)) throw wrapFsErr(err instanceof Error ? err : null, regPath);
    }
  }
  return candidates.sort((a, b) => (b.mtime !== a.mtime ? (b.mtime > a.mtime ? 1 : -1) : cmpLex(b.sha, a.sha)))[0]?.sha ?? null;
}

const collectSubdirBytes = (rootReal: string, sub: "cells" | "views", suffix: ".js" | ".sql", out: Record<string, Uint8Array>): void => {
  const abs = join(rootReal, sub);
  let items;
  try {
    if (!lstatSync(abs).isDirectory()) throw createCapcliError("E_CONTRACT_VIOLATION", `bundle ${sub} not directory`, "caller");
    items = readdirSync(abs, { withFileTypes: true });
  } catch (err) {
    if (isMissing(err instanceof Error ? err : null)) return;
    throw wrapFsErr(err instanceof Error ? err : null, abs);
  }
  for (const d of items) {
    if (!d.isFile() || !BUNDLE_ENTRY_RE.test(d.name) || !d.name.endsWith(suffix)) {
      throw createCapcliError("E_CONTRACT_VIOLATION", `disallowed bundle entry ${sub}/${d.name}`, "caller");
    }
    out[`${sub}/${d.name}`] = readConfinedBytesAdapter(rootReal, `${sub}/${d.name}`, ARCHIVE_LIMITS.MAX_BYTES);
  }
};

export function readExportedBundleDirAdapter(bundleDir: string): StagedBundleArtifact {
  try {
    if (!lstatSync(bundleDir).isDirectory()) throw createCapcliError("E_CONTRACT_VIOLATION", `bundle dir invalid: ${bundleDir}`, "caller");
    const rootReal = resolve(bundleDir);
    for (const d of readdirSync(rootReal, { withFileTypes: true })) {
      if (d.name !== "registry.json" && d.name !== "contracts.d.ts" && d.name !== "cells" && d.name !== "views") {
        throw createCapcliError("E_CONTRACT_VIOLATION", `unexpected bundle entry: ${d.name}`, "caller");
      }
    }
    const registry = parseRegistryWireJsonCore(utf8.decode(readConfinedBytesAdapter(rootReal, "registry.json", ARCHIVE_LIMITS.MAX_BYTES)));
    const bundleSha = assertBundleSha64(registry.bundle_sha256);
    const contractsDts = utf8.decode(readConfinedBytesAdapter(rootReal, "contracts.d.ts", ARCHIVE_LIMITS.MAX_BYTES));
    const files: Record<string, Uint8Array> = {};
    collectSubdirBytes(rootReal, "cells", ".js", files);
    collectSubdirBytes(rootReal, "views", ".sql", files);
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

export function walkWorktreeEntriesAdapter(worktreeDir: string): ReturnType<typeof walkSafeDirAdapter> {
  return walkSafeDirAdapter(worktreeDir, {
    skipDirs: ARCHIVE_LIMITS.SKIP_DIRS,
    maxFiles: ARCHIVE_LIMITS.MAX_FILES,
    maxBytes: ARCHIVE_LIMITS.MAX_BYTES,
  });
}
