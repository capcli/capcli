import {
  DiagCode,
  type JcsValue,
  TRANSPORT_HEADERS,
  type TransportInvocationResult,
  createCapcliError,
  decodeTransportResult,
  receiptOutFrame,
  utf8Bytes,
} from "@capcli/protocol";
import { relativizeWorkspacePath, stringWidth, writeConfinedClientFile } from "@capcli/runtime";
import { formatControlResult } from "./format.core.js";
import type { BlobPutResult, TransportInvocationInput } from "./transport.types.js";

/**
 * Output delivery: out-file request detection, receipt frames, remote
 * result decoding/delivery, and blob-put rendering. Rendering and file
 * writes live here, never in the blob wire.
 */

export interface OutFileRequestShape {
  readonly args: Readonly<Record<string, JcsValue>>;
  readonly headers?: Readonly<Record<string, string>> | undefined;
}

export function hasRequestedOutFile<T extends OutFileRequestShape>(input: T): boolean {
  const outArg = input.args["out"];
  const headerOut = input.headers?.[TRANSPORT_HEADERS.OUT];
  return (typeof outArg === "string" && outArg.length > 0) || (headerOut?.length ?? 0) > 0;
}

export const isDryRunInput = (input: TransportInvocationInput): boolean =>
  input.args["dry_run"] === true ||
  input.headers?.[TRANSPORT_HEADERS.DRY_RUN] === "1" ||
  input.headers?.[TRANSPORT_HEADERS.DRY_RUN] === "true";

export function requestedOutFile(input: TransportInvocationInput, workspaceDir: string): string | undefined {
  if (!hasRequestedOutFile(input)) return undefined;
  const rawOut =
    typeof input.args["out"] === "string" && input.args["out"].length > 0 ? input.args["out"] : input.headers?.[TRANSPORT_HEADERS.OUT];
  return rawOut !== undefined && rawOut.length > 0 ? relativizeWorkspacePath(workspaceDir, rawOut, { realpathBase: true }) : undefined;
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
  writeConfinedClientFile(outFile, utf8Bytes(jsonText), workspaceDir);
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
    throw createCapcliError({
      code: DiagCode.E_IO_AMBIGUOUS,
      remedy: "rpc response was unreadable after request was sent; outcome unknown",
      culprit: "engine",
    });
  }
  const { result: res, clientFiles } = decoded;
  if (res.outcome === "OK") await onOk(res, clientFiles);
  const outFile = res.outcome === "OK" ? requestedOutFile(input, workspaceDir) : undefined;
  return outFile === undefined ? res : { ...res, frame: receiptOutFrame(outFile, res.frame?.token ?? null), renderEntities: undefined };
}

/** Render + deliver a structured blob-put result (out-file, receipt frame). */
export function deliverBlobPutResult(
  input: TransportInvocationInput,
  blob: BlobPutResult,
  workspaceDir: string,
): TransportInvocationResult {
  const json = JSON.stringify(blob.data);
  writeRequestedOutFile(input, json, workspaceDir);
  const text = formatControlResult(
    { ok: true, verb: "data", stateModified: blob.stateModified, data: blob.data, nextCommand: blob.nextCommand },
    false,
    stringWidth,
  );
  const result: TransportInvocationResult = {
    outcome: "OK",
    exitCode: 0,
    frame: { kind: "snapshot", token: null, text, json },
  };
  const outFile = requestedOutFile(input, workspaceDir);
  return outFile === undefined
    ? result
    : { ...result, frame: receiptOutFrame(outFile, result.frame?.token ?? null), renderEntities: undefined };
}
