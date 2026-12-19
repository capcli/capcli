import {
  constants,
  type Dirent,
  closeSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRegistryJson } from "@capcli/engine";
import {
  CapcliDomainError,
  FROZEN_LIMITS,
  type SourceArchiveEntry,
  type StagedBundleArtifact,
  assertSafeRelativePath,
  concatBytes,
  createCapcliError,
} from "@capcli/protocol";

const SKIP_DIRS = new Set([".capcli", ".git", "node_modules"]);
const BUNDLE_SHA_RE = /^[a-f0-9]{12,64}$/;
const BUNDLE_SHA64_RE = /^[a-f0-9]{64}$/;
const B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const PRIVATE_PATH_RE = /(?:^|\/)private(?:\/|$)|\.(?:key|db)$/;
const MAX_WORKTREE_FILES = 1_024;
const MAX_WORKTREE_BYTES = 8 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const enc = new TextEncoder();
const cmpLex = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const errCode = (err: unknown): string | undefined =>
  err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : undefined;
const isMissing = (err: unknown): boolean => {
  const c = errCode(err);
  return c === "ENOENT" || c === "ENOTDIR";
};
const isInside = (rootReal: string, target: string): boolean => {
  const rel = relative(rootReal, target);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};
const sortDirents = (items: readonly Dirent[]): readonly Dirent[] => [...items].sort((a, b) => cmpLex(a.name, b.name));
const modeFor = (filePath: string): number => (PRIVATE_PATH_RE.test(filePath) ? 0o600 : 0o644);
const dirModeFor = (filePath: string): number => (PRIVATE_PATH_RE.test(filePath) ? 0o700 : 0o755);

const wrapFsErr = (err: unknown, path: string): CapcliDomainError => {
  if (err instanceof CapcliDomainError) return err;
  const c = errCode(err);
  if (c === "ENOSPC") return createCapcliError("E_DISK_MARGIN", `no space: ${path}`, "engine");
  if (c === "ELOOP") return createCapcliError("E_CONTRACT_VIOLATION", `symlink forbidden: ${path}`, "caller");
  return createCapcliError("E_IO_UPSTREAM", `fs error on ${path}: ${err instanceof Error ? err.message : String(err)}`, "engine");
};

const readBoundedFd = (fd: number, maxBytes: number, label: string): Uint8Array => {
  const st = fstatSync(fd);
  if (!st.isFile()) throw createCapcliError("E_CONTRACT_VIOLATION", `expected regular file: ${label}`, "caller");
  if (st.size > maxBytes) throw createCapcliError("E_EGRESS_OVERFLOW", `${label} exceeds ${maxBytes} bytes`, "caller", st.size, maxBytes);
  const chunks: Uint8Array[] = [];
  const buf = new Uint8Array(Math.min(65_536, maxBytes + 1));
  for (let total = 0; ; ) {
    const n = readSync(fd, buf, 0, Math.min(buf.byteLength, maxBytes - total + 1), null);
    if (n === 0) return concatBytes(chunks);
    total += n;
    if (total > maxBytes) throw createCapcliError("E_EGRESS_OVERFLOW", `${label} exceeds ${maxBytes} bytes`, "caller", total, maxBytes);
    chunks.push(buf.slice(0, n));
  }
};

const readFdPath = (filePath: string, flags: number, maxBytes: number): Uint8Array => {
  const fd = openSync(filePath, flags);
  try {
    return readBoundedFd(fd, maxBytes, filePath);
  } finally {
    closeSync(fd);
  }
};

const assertNoSymlinkBelow = (rootReal: string, cleanRel: string, stopOnMissing: boolean): string => {
  let cur = rootReal;
  for (const seg of cleanRel.split("/")) {
    cur = join(cur, seg);
    try {
      if (lstatSync(cur).isSymbolicLink()) throw createCapcliError("E_CONTRACT_VIOLATION", `symlink forbidden: ${cleanRel}`, "caller");
    } catch (err) {
      if (stopOnMissing && isMissing(err)) return resolve(rootReal, cleanRel);
      throw wrapFsErr(err, cur);
    }
  }
  if (!isInside(rootReal, cur)) throw createCapcliError("E_CONTRACT_VIOLATION", `path escapes root: ${cleanRel}`, "caller");
  return cur;
};

const readConfinedBytes = (rootDir: string, rawPath: string, maxBytes: number): Uint8Array => {
  try {
    const rootReal = realpathSync(rootDir);
    const target = assertNoSymlinkBelow(rootReal, assertSafeRelativePath(rawPath), false);
    const bytes = readFdPath(target, constants.O_RDONLY | constants.O_NOFOLLOW, maxBytes);
    if (!isInside(rootReal, realpathSync(target)))
      throw createCapcliError("E_CONTRACT_VIOLATION", `path escapes root: ${rawPath}`, "caller");
    return bytes;
  } catch (err) {
    throw wrapFsErr(err, rawPath);
  }
};

const writeAll = (fd: number, bytes: Uint8Array): void => {
  for (let off = 0; off < bytes.byteLength; ) off += writeSync(fd, bytes, off, bytes.byteLength - off);
};

const fsyncDirBestEffort = (dir: string): void => {
  let dfd = -1;
  try {
    dfd = openSync(dir, constants.O_RDONLY);
    fsyncSync(dfd);
  } catch {
    /* fs may reject dir fsync */
  } finally {
    if (dfd !== -1) closeSync(dfd);
  }
};

const writeFileAtomic = (filePath: string, bytes: Uint8Array, mode = modeFor(filePath)): void => {
  const dir = dirname(filePath);
  try {
    try {
      if (!lstatSync(filePath).isFile())
        throw createCapcliError("E_CONTRACT_VIOLATION", `refusing non-regular overwrite: ${filePath}`, "caller");
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
    mkdirSync(dir, { recursive: true, mode: dirModeFor(filePath) });
    const tmp = join(dir, `.${basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`);
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
    try {
      writeAll(fd, bytes);
      fsyncSync(fd);
    } catch (err) {
      closeSync(fd);
      try {
        unlinkSync(tmp);
      } catch {
        /* best effort */
      }
      throw err;
    }
    closeSync(fd);
    try {
      renameSync(tmp, filePath);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        /* best effort */
      }
      throw err;
    }
    fsyncDirBestEffort(dir);
  } catch (err) {
    throw wrapFsErr(err, filePath);
  }
};

export function encodeBase64Adapter(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

export function decodeBase64Adapter(b64: string): Uint8Array {
  if (!B64_RE.test(b64)) throw createCapcliError("E_CONTRACT_VIOLATION", "invalid base64 payload", "caller");
  return new Uint8Array(Buffer.from(b64, "base64"));
}

export function fileExistsAdapter(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch (err) {
    if (isMissing(err)) return false;
    throw wrapFsErr(err, filePath);
  }
}

export function walkWorktreeSafeAdapter(worktreeDir: string, _sliceCell?: string): readonly SourceArchiveEntry[] {
  try {
    const rootReal = realpathSync(worktreeDir);
    const stack = [""];
    const entries: SourceArchiveEntry[] = [];
    let totalBytes = 0;
    while (stack.length > 0) {
      const relDir = stack.pop() ?? "";
      const absDir = relDir.length > 0 ? join(rootReal, relDir) : rootReal;
      for (const d of sortDirents(readdirSync(absDir, { withFileTypes: true }))) {
        if (SKIP_DIRS.has(d.name)) continue;
        const relPath = relDir.length > 0 ? `${relDir}/${d.name}` : d.name;
        if (d.isSymbolicLink()) throw createCapcliError("E_CONTRACT_VIOLATION", `symlink forbidden in worktree: ${relPath}`, "caller");
        if (d.isDirectory()) {
          stack.push(relPath);
          continue;
        }
        if (!d.isFile()) throw createCapcliError("E_CONTRACT_VIOLATION", `non-regular file in worktree: ${relPath}`, "caller");
        if (entries.length >= MAX_WORKTREE_FILES)
          throw createCapcliError(
            "E_EGRESS_OVERFLOW",
            `worktree exceeds ${MAX_WORKTREE_FILES} files`,
            "caller",
            entries.length + 1,
            MAX_WORKTREE_FILES,
          );
        const bytes = readConfinedBytes(rootReal, relPath, MAX_WORKTREE_BYTES - totalBytes);
        totalBytes += bytes.byteLength;
        entries.push({ path: relPath, bytes });
      }
    }
    return entries.sort((a, b) => cmpLex(a.path, b.path));
  } catch (err) {
    throw wrapFsErr(err, worktreeDir);
  }
}

export function readPayloadFileSafeAdapter(rawPath: string, worktreeDir: string): string {
  return utf8.decode(readConfinedBytes(worktreeDir, rawPath, FROZEN_LIMITS.MAX_RPC_BYTES));
}

export function writeBundleFilesAdapter(outDir: string, bundleFiles: Readonly<Record<string, Uint8Array>>): void {
  try {
    mkdirSync(outDir, { recursive: true, mode: 0o755 });
    if (!lstatSync(outDir).isDirectory())
      throw createCapcliError("E_CONTRACT_VIOLATION", `bundle outDir not directory: ${outDir}`, "caller");
    const rootReal = realpathSync(outDir);
    for (const key of Object.keys(bundleFiles).sort(cmpLex)) {
      const bytes = bundleFiles[key];
      if (!(bytes instanceof Uint8Array)) continue;
      const target = assertNoSymlinkBelow(rootReal, assertSafeRelativePath(key), true);
      mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
      const parentReal = realpathSync(dirname(target));
      if (parentReal !== rootReal && !isInside(rootReal, parentReal))
        throw createCapcliError("E_CONTRACT_VIOLATION", `bundle write escapes outDir: ${key}`, "caller");
      writeFileAtomic(target, bytes, modeFor(target));
    }
  } catch (err) {
    throw wrapFsErr(err, outDir);
  }
}

export function writeBinaryFileAdapter(outPath: string, bytes: Uint8Array): void {
  writeFileAtomic(outPath, bytes);
}

export function readOptionalTextFileAdapter(filePath: string): string | null {
  try {
    return utf8.decode(readFdPath(filePath, constants.O_RDONLY, FROZEN_LIMITS.MAX_RPC_BYTES));
  } catch (err) {
    if (isMissing(err)) return null;
    throw wrapFsErr(err, filePath);
  }
}

export function writeTextFileAdapter(filePath: string, content: string): void {
  writeFileAtomic(filePath, enc.encode(content));
}

export function readFileBytesAdapter(filePath: string): Uint8Array {
  try {
    return readFdPath(filePath, constants.O_RDONLY, FROZEN_LIMITS.WAL_CHECKPOINT_TARGET_BYTES);
  } catch (err) {
    throw wrapFsErr(err, filePath);
  }
}

const toFsPath = (raw: string): string => (raw.startsWith("file:") ? fileURLToPath(raw) : raw);
const pkgRootFromEntry = (entryPath: string): string => {
  const dir = dirname(entryPath);
  const b = basename(dir);
  return b === "src" || b === "dist" ? dirname(dir) : dir;
};
const copyTreeSafe = (srcDir: string, dstDir: string): void => {
  for (const d of sortDirents(readdirSync(srcDir, { withFileTypes: true }))) {
    if (d.isSymbolicLink()) throw createCapcliError("E_CONTRACT_VIOLATION", `symlink in embedded sdk: ${d.name}`, "engine");
    const src = join(srcDir, d.name);
    const dst = join(dstDir, d.name);
    if (d.isDirectory()) {
      copyTreeSafe(src, dst);
      continue;
    }
    if (!d.isFile() || d.name === "contracts.d.ts") continue;
    writeFileAtomic(dst, readFileBytesAdapter(src), 0o644);
  }
};

export function materializeEmbeddedSdkAdapter(publicDir: string): void {
  try {
    const sdkEntry = toFsPath(import.meta.resolve("@capcli/sdk"));
    const protocolEntry = toFsPath(import.meta.resolve("@capcli/protocol"));
    const sdkRoot = pkgRootFromEntry(sdkEntry);
    const contractsEntry = toFsPath(Bun.resolveSync("@capcli/contracts", sdkRoot));
    const dstBase = join(publicDir, "sdk");
    for (const [name, entry] of [
      ["sdk", sdkEntry],
      ["protocol", protocolEntry],
      ["contracts", contractsEntry],
    ] as const) {
      const root = pkgRootFromEntry(entry);
      const src = ["dist", "src"].map((sub) => join(root, sub)).find((dir) => fileExistsAdapter(dir));
      if (src === undefined) throw createCapcliError("E_IO_UPSTREAM", `missing package contents for @capcli/${name}`, "engine");
      copyTreeSafe(src, join(dstBase, name));
      const pkgJson = join(root, "package.json");
      if (fileExistsAdapter(pkgJson)) writeFileAtomic(join(dstBase, name, "package.json"), readFileBytesAdapter(pkgJson), 0o644);
    }
  } catch (err) {
    throw wrapFsErr(err, publicDir);
  }
}

export function readWorktreeBlobSafeAdapter(rawPath: string, worktreeDir: string): Uint8Array {
  return readConfinedBytes(worktreeDir, rawPath, FROZEN_LIMITS.MAX_RPC_BYTES);
}

export function readLatestBundleDirAdapter(bundlesDir: string): string | null {
  let items: readonly Dirent[];
  try {
    items = readdirSync(bundlesDir, { withFileTypes: true });
  } catch (err) {
    if (isMissing(err)) return null;
    throw wrapFsErr(err, bundlesDir);
  }
  const candidates: { readonly sha: string; readonly mtime: bigint }[] = [];
  for (const d of items) {
    if (!d.isDirectory() || !BUNDLE_SHA_RE.test(d.name)) continue;
    const regPath = join(bundlesDir, d.name, "registry.json");
    try {
      if (lstatSync(regPath).isFile()) candidates.push({ sha: d.name, mtime: statSync(regPath, { bigint: true }).mtimeNs });
    } catch (err) {
      if (!isMissing(err)) throw wrapFsErr(err, regPath);
    }
  }
  return candidates.sort((a, b) => (b.mtime !== a.mtime ? (b.mtime > a.mtime ? 1 : -1) : cmpLex(b.sha, a.sha)))[0]?.sha ?? null;
}

const collectSubdirBytes = (rootReal: string, sub: "cells" | "views", re: RegExp, out: Record<string, Uint8Array>): void => {
  const abs = join(rootReal, sub);
  let items: readonly Dirent[];
  try {
    if (!lstatSync(abs).isDirectory()) throw createCapcliError("E_CONTRACT_VIOLATION", `bundle ${sub} not directory`, "caller");
    items = sortDirents(readdirSync(abs, { withFileTypes: true }));
  } catch (err) {
    if (isMissing(err)) return;
    throw wrapFsErr(err, abs);
  }
  for (const d of items) {
    if (!d.isFile() || !re.test(d.name))
      throw createCapcliError("E_CONTRACT_VIOLATION", `disallowed bundle entry ${sub}/${d.name}`, "caller");
    out[`${sub}/${d.name}`] = readConfinedBytes(rootReal, `${sub}/${d.name}`, MAX_WORKTREE_BYTES);
  }
};

export function readExportedBundleDirAdapter(bundleDir: string): StagedBundleArtifact {
  try {
    if (!lstatSync(bundleDir).isDirectory()) throw createCapcliError("E_CONTRACT_VIOLATION", `bundle dir invalid: ${bundleDir}`, "caller");
    const rootReal = realpathSync(bundleDir);
    for (const d of readdirSync(rootReal, { withFileTypes: true })) {
      if (d.name !== "registry.json" && d.name !== "contracts.d.ts" && d.name !== "cells" && d.name !== "views") {
        throw createCapcliError("E_CONTRACT_VIOLATION", `unexpected bundle entry: ${d.name}`, "caller");
      }
    }
    const registry = parseRegistryJson(utf8.decode(readConfinedBytes(rootReal, "registry.json", MAX_WORKTREE_BYTES)));
    if (!BUNDLE_SHA64_RE.test(registry.bundle_sha256))
      throw createCapcliError("E_CONTRACT_VIOLATION", "invalid bundle_sha256 in registry.json", "caller");
    const contractsDts = utf8.decode(readConfinedBytes(rootReal, "contracts.d.ts", MAX_WORKTREE_BYTES));
    const files: Record<string, Uint8Array> = {};
    collectSubdirBytes(rootReal, "cells", /^[A-Za-z0-9_-]+\.js$/, files);
    collectSubdirBytes(rootReal, "views", /^[A-Za-z0-9_-]+\.sql$/, files);
    return {
      bundle_sha256: registry.bundle_sha256,
      bundle_dir: rootReal,
      registry,
      contracts_dts: contractsDts,
      cell_js_files: files,
      vault_refs: [...new Set(Object.values(registry.resources).flatMap((r) => r.vault_refs))],
    };
  } catch (err) {
    throw wrapFsErr(err, bundleDir);
  }
}

export function resolveCanonicalPathAdapter(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch (err) {
    if (isMissing(err)) return resolve(filePath);
    throw wrapFsErr(err, filePath);
  }
}
