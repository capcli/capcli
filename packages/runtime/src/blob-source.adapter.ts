import { join, relative } from "node:path";
import { DiagCode, FROZEN_LIMITS, assertSafeRelativePath, createCapcliError, decodeUtf8, relativePathEscapes } from "@capcli/protocol";
import { readConfinedBytes, realpathSyncPath, wrapFsErr } from "./fs-safe.adapter.js";
import { relativizeWorkspacePath } from "./worktree.adapter.js";

export function readPayloadText(rawPath: string, worktreeDir: string): string {
  try {
    return decodeUtf8(readConfinedBytes(worktreeDir, assertSafeRelativePath(rawPath), FROZEN_LIMITS.MAX_RPC_BYTES));
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, rawPath);
  }
}

export function readWorktreeBlobBytes(rawPath: string, worktreeDir: string): Uint8Array {
  try {
    const clean = assertSafeRelativePath(rawPath);
    if (clean === ".capcli" || clean.startsWith(".capcli/"))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `blob source ${JSON.stringify(rawPath)} is under .capcli and is rejected`,
        culprit: "caller",
      });
    const realBase = realpathSyncPath(worktreeDir);
    const realTarget = realpathSyncPath(join(realBase, clean));
    if (relativePathEscapes(relative(realBase, realTarget), false))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `blob source ${JSON.stringify(rawPath)} escapes the workspace`,
        culprit: "caller",
      });
    return readConfinedBytes(worktreeDir, clean, FROZEN_LIMITS.MAX_RPC_BYTES);
  } catch (err) {
    throw wrapFsErr(err instanceof Error ? err : null, rawPath);
  }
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
