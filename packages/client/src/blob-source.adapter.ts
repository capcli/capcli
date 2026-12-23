import { join, relative } from "node:path";
import { DiagCode, FROZEN_LIMITS, assertSafeRelativePath, createCapcliError, decodeUtf8 } from "@capcli/protocol";
import { relativePathEscapes } from "@capcli/protocol";
import { readConfinedBytes, realpathSyncPath, wrapFsErr } from "@capcli/runtime";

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
