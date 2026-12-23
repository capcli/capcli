import { dirname, isAbsolute, relative, resolve } from "node:path";
import { DiagCode, assertSafeRelativePath, confinedTarget, createCapcliError, extractErrCode, relativePathEscapes } from "@capcli/protocol";
import {
  type AtomicWriteOptions,
  type Stats,
  fsExists,
  lstatPathSync,
  readDirNamesSync,
  realpathSyncPath,
  removeTreeSync,
  renamePathSync,
  writeAtomicBytes,
} from "./fs-safe.adapter.js";

export function writeConfinedFile(rootDir: string, rawRelPath: string, bytes: Uint8Array, opts?: AtomicWriteOptions): void {
  writeAtomicBytes(confinedTarget(resolve(rootDir), rawRelPath), bytes, { mode: opts?.mode ?? 0o600, dirMode: opts?.dirMode ?? 0o700 });
}

function assertNoSymlinkEscape(target: string, realBase: string, rawPath: string): void {
  for (let probe = target; ; ) {
    try {
      if (relativePathEscapes(relative(realBase, realpathSyncPath(probe)), true))
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `client output path escapes workspace via symlink: ${rawPath}`,
          culprit: "caller",
        });
      break;
    } catch (err) {
      if (extractErrCode(err instanceof Error ? err : undefined) !== "ENOENT") throw err;
      try {
        lstatPathSync(probe);
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: `dangling symlink at output path: ${rawPath}`,
          culprit: "caller",
        });
      } catch (linkErr) {
        if (extractErrCode(linkErr instanceof Error ? linkErr : undefined) !== "ENOENT") throw linkErr;
      }
      const parent = dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
}

export function writeConfinedClientFile(rawPath: string, bytes: Uint8Array, baseDir: string, opts?: AtomicWriteOptions): void {
  const clean = assertSafeRelativePath(rawPath);
  const realBase = realpathSyncPath(baseDir);
  const target = resolve(realBase, clean);
  if (relativePathEscapes(relative(realBase, target), false))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `client output path escapes workspace: ${rawPath}`,
      culprit: "caller",
    });
  assertNoSymlinkEscape(target, realBase, rawPath);
  writeAtomicBytes(target, bytes, { mode: opts?.mode ?? 0o644, dirMode: opts?.dirMode ?? 0o755 });
}

export function renameFile(fromPath: string, toPath: string): void {
  renamePathSync(fromPath, toPath);
}

export const relativePath: typeof relative = relative;
export const removePath = (targetPath: string): void => removeTreeSync(targetPath, { recursive: true, force: true });
export function resolveWorkspaceDir(startDir: string = process.cwd()): string {
  const base = resolve(startDir);
  for (let cur = base; ; ) {
    if (fsExists(resolve(cur, ".capcli-root"))) return cur;
    const parent = dirname(cur);
    if (parent === cur) return base;
    cur = parent;
  }
}
export const resolvePath = (base: string, raw: string): string => (isAbsolute(raw) ? raw : resolve(base, raw));
export const listDir = (path: string): readonly string[] => (fsExists(path) ? readDirNamesSync(path) : []);

export function assertPrivateKeyFileMode(keyPath: string, label: string): void {
  let stat: Stats;
  try {
    stat = lstatPathSync(keyPath);
  } catch {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `${label} not found: ${keyPath}`, culprit: "caller" });
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : stat.uid;
  const mode = stat.mode & 0o777;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.uid !== uid) {
    throw createCapcliError({
      code: DiagCode.E_PERMISSION_DENIED,
      remedy: `${label} must be a regular file owned by the current user: ${keyPath}`,
      culprit: "caller",
    });
  }
  if ((mode & 0o077) !== 0) {
    throw createCapcliError({
      code: DiagCode.E_PERMISSION_DENIED,
      remedy: `${label} ${keyPath} must be mode 0600 or stricter (found 0${mode.toString(8)}); run: chmod 600 ${keyPath}`,
      culprit: "caller",
    });
  }
}
