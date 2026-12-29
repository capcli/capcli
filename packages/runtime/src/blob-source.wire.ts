import { DiagCode, FROZEN_LIMITS, assertSafeRelativePath, createCapcliError, decodeUtf8, relativePathEscapes } from "@capcli/protocol";
import { readConfinedBytes, resolveCanonicalPath, wrapFsErr } from "./fs.adapter.js";
import { join, relative, relativizeWorkspacePath } from "./path.adapter.js";

const wrapBlobRead = <T>(rawPath: string, fn: () => T): T => {
  try {
    return fn();
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, rawPath);
  }
};

export function readPayloadText(rawPath: string, worktreeDir: string): string {
  return wrapBlobRead(rawPath, () =>
    decodeUtf8(readConfinedBytes(worktreeDir, assertSafeRelativePath(rawPath), FROZEN_LIMITS.MAX_RPC_BYTES)),
  );
}

export function readWorktreeBlobBytes(rawPath: string, worktreeDir: string): Uint8Array {
  return wrapBlobRead(rawPath, () => {
    const clean = assertSafeRelativePath(rawPath);
    if (clean === ".capcli" || clean.startsWith(".capcli/"))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `blob source ${JSON.stringify(rawPath)} is under .capcli and is rejected`,
        culprit: "caller",
      });
    const realBase = resolveCanonicalPath(worktreeDir);
    const realTarget = resolveCanonicalPath(join(realBase, clean));
    if (relativePathEscapes(relative(realBase, realTarget), false))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `blob source ${JSON.stringify(rawPath)} escapes the workspace`,
        culprit: "caller",
      });
    return readConfinedBytes(worktreeDir, clean, FROZEN_LIMITS.MAX_RPC_BYTES);
  });
}

export function readWorkspaceBlobSource(workspaceDir: string, target: string): Uint8Array {
  const relPath = relativizeWorkspacePath(workspaceDir, target, { realpathBase: true });
  try {
    assertSafeRelativePath(relPath);
  } catch {
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `blob source ${JSON.stringify(target)} must be a regular file inside the workspace; absolute paths outside the workspace and ../ paths are rejected`,
      culprit: "caller",
    });
  }
  return readWorktreeBlobBytes(relPath, workspaceDir);
}
