import { type JcsObject, TRANSPORT_HEADERS, createCapcliError } from "@capcli/protocol";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { assertBlobMimeMatches } from "./blob-mime.core.js";
import { sha256BytesValue } from "./crypto.adapter.js";
import { formatControlResult } from "./format.core.js";
import { readWorktreeBlobSafeValue, writeAtomicBytes } from "./fs.adapter.js";
import { hasRequestedOutFile } from "./policy.core.js";
import { relativizeWorkspacePath, writeConfinedClientFile } from "./rpc-client.adapter.js";
import { decodeTransportResult } from "./rpc-codec.core.js";
import { stringWidth } from "./stdio.adapter.js";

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

export const isDryRunInput = (input: TransportInvocationInput): boolean =>
  input.args["dry_run"] === true ||
  input.headers?.[TRANSPORT_HEADERS.DRY_RUN] === "1" ||
  input.headers?.[TRANSPORT_HEADERS.DRY_RUN] === "true";

export function requestedOutFile(input: TransportInvocationInput, workspaceDir: string): string | undefined {
  if (!hasRequestedOutFile(input)) return undefined;
  const rawOut =
    typeof input.args["out"] === "string" && input.args["out"].length > 0 ? input.args["out"] : input.headers?.[TRANSPORT_HEADERS.OUT];
  return rawOut !== undefined && rawOut.length > 0 ? String(relativizeWorkspacePath(workspaceDir, rawOut)) : undefined;
}

export function writeRequestedOutFile(
  input: TransportInvocationInput,
  jsonText: string,
  workspaceDir: string,
  skipPaths?: Readonly<Record<string, string>>,
): void {
  const outFile = requestedOutFile(input, workspaceDir);
  if (outFile === undefined) return;
  if (skipPaths !== undefined && Object.hasOwn(skipPaths, outFile)) return;
  writeConfinedClientFile(outFile, new TextEncoder().encode(jsonText), workspaceDir, writeAtomicBytes);
}

export function receiptOutFrame(res: TransportInvocationResult, outFile: string): TransportInvocationResult {
  const token = res.frame?.token ?? null;
  return {
    ...res,
    frame: {
      kind: "snapshot",
      token,
      text: `out=${JSON.stringify(outFile)}`,
      json: JSON.stringify(token === null ? { out: outFile } : { out: outFile, token }),
    },
    renderEntities: undefined,
  };
}

function readBlobSourceClientBytes(relPath: string, workspaceDir: string): Uint8Array {
  try {
    return readWorktreeBlobSafeValue(relPath, workspaceDir);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message.includes("relative path"))
      throw createCapcliError(
        "E_CONTRACT_VIOLATION",
        `blob source ${JSON.stringify(relPath)} must be a regular file inside the workspace; absolute paths outside the workspace and ../ paths are rejected`,
        "caller",
      );
    throw err;
  }
}

export type BlobUploader = (scopeKey: string | undefined, bytes: Uint8Array, mime: string | undefined) => Promise<string>;

export async function handleRemoteBlobPut(
  upload: BlobUploader,
  workspaceDir: string,
  input: TransportInvocationInput,
  filePath: string,
): Promise<TransportInvocationResult> {
  const scopeKey =
    input.headers?.[TRANSPORT_HEADERS.SCOPE] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : undefined);
  const mime = typeof input.args["mime"] === "string" && input.args["mime"].length > 0 ? input.args["mime"] : mimeFromPath(filePath);
  const relPath = String(relativizeWorkspacePath(workspaceDir, filePath));
  const bytes = readBlobSourceClientBytes(relPath, workspaceDir);
  assertBlobMimeMatches(bytes, mime ?? "application/octet-stream");
  const dryRun = isDryRunInput(input);
  const sha = dryRun ? sha256BytesValue(bytes) : await upload(scopeKey, bytes, mime);
  const data: JcsObject = dryRun ? { dry_run: true, sha256: sha, bytes: bytes.byteLength } : { sha256: sha };
  const json = JSON.stringify(data);
  writeRequestedOutFile(input, json, workspaceDir);
  const text = formatControlResult(
    { verb: "data", stateModified: !dryRun, data, nextCommand: dryRun ? "capcli data blob-put <file>" : "capcli status" },
    false,
    stringWidth,
  );
  const result: TransportInvocationResult = { outcome: "OK", exitCode: 0, frame: { kind: "snapshot", token: null, text, json } };
  const outFile = requestedOutFile(input, workspaceDir);
  return outFile === undefined ? result : receiptOutFrame(result, outFile);
}

export async function deliverRemoteResult(
  input: TransportInvocationInput,
  raw: string,
  workspaceDir: string,
  readOnly: boolean,
  onOk: (res: TransportInvocationResult, clientFiles: Readonly<Record<string, string>>) => Promise<void>,
): Promise<TransportInvocationResult> {
  let decoded: ReturnType<typeof decodeTransportResult>;
  try {
    decoded = decodeTransportResult(raw);
  } catch (decodeErr) {
    if (readOnly) throw decodeErr;
    throw createCapcliError("E_IO_AMBIGUOUS", "rpc response was unreadable after request was sent; outcome unknown", "engine");
  }
  const { result: res, clientFiles } = decoded;
  if (res.outcome === "OK") await onOk(res, clientFiles);
  const outFile = res.outcome === "OK" ? requestedOutFile(input, workspaceDir) : undefined;
  return outFile === undefined ? res : receiptOutFrame(res, outFile);
}
