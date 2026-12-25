import { DiagCode, TRANSPORT_HEADERS, assertBlobMimeMatches, createCapcliError } from "@capcli/protocol";
import { readWorktreeBlobBytes, relativizeWorkspacePath, sha256Bytes } from "@capcli/runtime";
import { isDryRunInput } from "./output-delivery.wire.js";
import type { BlobPutResult, TransportInvocationInput } from "./transport.types.js";

/**
 * Blob-put wire: reads, hashes, uploads. Structured result only — no
 * rendering, no out-file writes (`output-delivery.wire.ts` owns those).
 */

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  pdf: "application/pdf",
  json: "application/json",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  txt: "text/plain",
  csv: "text/csv",
};

export const mimeFromPath = (filePath: string): string | undefined => {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  return MIME_BY_EXT[ext];
};

function readBlobSourceClientBytes(relPath: string, workspaceDir: string): Uint8Array {
  try {
    return readWorktreeBlobBytes(relPath, workspaceDir);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("relative path"))
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `blob source ${JSON.stringify(relPath)} must be a regular file inside the workspace; absolute paths outside the workspace and ../ paths are rejected`,
        culprit: "caller",
      });
    throw err;
  }
}

type BlobUploader = (scopeKey: string | undefined, bytes: Uint8Array, mime: string | undefined) => Promise<string>;

export async function handleRemoteBlobPut(
  upload: BlobUploader,
  workspaceDir: string,
  input: TransportInvocationInput,
  filePath: string,
): Promise<BlobPutResult> {
  const scopeKey =
    input.headers?.[TRANSPORT_HEADERS.SCOPE] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : undefined);
  const mime = typeof input.args["mime"] === "string" && input.args["mime"].length > 0 ? input.args["mime"] : mimeFromPath(filePath);
  const relPath = relativizeWorkspacePath(workspaceDir, filePath, { realpathBase: true });
  const bytes = readBlobSourceClientBytes(relPath, workspaceDir);
  assertBlobMimeMatches(bytes, mime ?? "application/octet-stream");
  const dryRun = isDryRunInput(input);
  const sha = dryRun ? sha256Bytes(bytes) : await upload(scopeKey, bytes, mime);
  return {
    data: dryRun ? { dry_run: true, sha256: sha, bytes: bytes.byteLength } : { sha256: sha },
    stateModified: !dryRun,
    nextCommand: dryRun ? "capcli data blob-put <file>" : "capcli status",
  };
}
