import { DiagCode, TRANSPORT_HEADERS, type TransportInvocationResult, createCapcliError } from "@capcli/protocol";
import { receiptOutFrame, utf8Bytes } from "@capcli/protocol";
import { hasRequestedOutFile } from "@capcli/protocol";
import { relativizeWorkspacePath, writeConfinedClientFile } from "@capcli/runtime";
import type { FramePayload, TransportInvocationInput } from "@dyffr/contracts";
import { decodeTransportResult } from "./transport-codec.core.js";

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
  onOk: (res: TransportInvocationResult<FramePayload>, clientFiles: Readonly<Record<string, string>>) => Promise<void>,
): Promise<TransportInvocationResult<FramePayload>> {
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
