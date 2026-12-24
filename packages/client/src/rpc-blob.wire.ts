import { DiagCode, type JcsObject, TRANSPORT_HEADERS, type TransportInvocationResult } from "@capcli/protocol";
import { assertBlobMimeMatches } from "@capcli/protocol";
import { receiptOutFrame } from "@capcli/protocol";
import { createCapcliError } from "@capcli/protocol";
import { readWorktreeBlobBytes, sha256Bytes } from "@capcli/runtime";
import { relativizeWorkspacePath } from "@capcli/runtime";
import { stringWidth } from "@capcli/runtime";
import type { FramePayload, TransportInvocationInput } from "@dyffr/contracts";
import { formatControlResult } from "./format.core.js";
import { isDryRunInput, requestedOutFile, writeRequestedOutFile } from "./output-delivery.wire.js";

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
): Promise<TransportInvocationResult<FramePayload>> {
  const scopeKey =
    input.headers?.[TRANSPORT_HEADERS.SCOPE] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : undefined);
  const mime = typeof input.args["mime"] === "string" && input.args["mime"].length > 0 ? input.args["mime"] : mimeFromPath(filePath);
  const relPath = relativizeWorkspacePath(workspaceDir, filePath, { realpathBase: true });
  const bytes = readBlobSourceClientBytes(relPath, workspaceDir);
  assertBlobMimeMatches(bytes, mime ?? "application/octet-stream");
  const dryRun = isDryRunInput(input);
  const sha = dryRun ? sha256Bytes(bytes) : await upload(scopeKey, bytes, mime);
  const data: JcsObject = dryRun ? { dry_run: true, sha256: sha, bytes: bytes.byteLength } : { sha256: sha };
  const json = JSON.stringify(data);
  writeRequestedOutFile(input, json, workspaceDir);
  const text = formatControlResult(
    { verb: "data", stateModified: !dryRun, data, nextCommand: dryRun ? "capcli data blob-put <file>" : "capcli status" },
    false,
    stringWidth,
  );
  const result: TransportInvocationResult<FramePayload> = {
    outcome: "OK",
    exitCode: 0,
    frame: { kind: "snapshot", token: null, text, json },
  };
  const outFile = requestedOutFile(input, workspaceDir);
  return outFile === undefined
    ? result
    : { ...result, frame: receiptOutFrame(outFile, result.frame?.token ?? null), renderEntities: undefined };
}
