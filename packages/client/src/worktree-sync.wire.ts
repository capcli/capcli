import {
  type JcsObject,
  type RpcRemoteResult,
  SKILL_MD_FILE,
  type TransportInvocationResult,
  isJcsObject,
  objectEntries,
  parseJcs,
  utf8Bytes,
} from "@capcli/protocol";
import { decodeBase64, writeAtomicBytes, writeConfinedClientFile } from "@capcli/runtime";
import type { FramePayload, TransportInvocationInput } from "@dyffr/contracts";
import { writeRequestedOutFile } from "./output-delivery.wire.js";

type InvokeControlVerb = (endpoint: string, verb: string, payload: JcsObject, permitToken?: string) => Promise<RpcRemoteResult>;

async function syncRemoteWorktree(
  invokeControlVerb: InvokeControlVerb,
  endpoint: string,
  permitToken: string | undefined,
  workspaceDir: string,
  bundleSha?: string,
): Promise<Readonly<Record<string, string>>> {
  const synced = await invokeControlVerb(endpoint, "worktree_sync", bundleSha ? { bundle_sha: bundleSha } : {}, permitToken);
  if (!isJcsObject(synced.data)) return {};

  const dts = typeof synced.data["contracts_dts"] === "string" ? synced.data["contracts_dts"] : "";
  if (dts.length > 0) writeAtomicBytes(`${workspaceDir}/.capcli/worktree/contracts.d.ts`, utf8Bytes(dts), { mode: 0o644, dirMode: 0o755 });
  const files: Record<string, string> = {};
  if (isJcsObject(synced.data["client_files"])) {
    for (const [path, b64] of objectEntries(synced.data["client_files"])) {
      if (typeof b64 === "string") files[path] = b64;
    }
  }
  return files;
}

export async function handleRemoteOkResult(args: {
  readonly invokeControlVerb: InvokeControlVerb;
  readonly endpoint: string;
  readonly reqToken: string | undefined;
  readonly workspaceDir: string;
  readonly input: TransportInvocationInput;
  readonly res: TransportInvocationResult<FramePayload>;
  readonly clientFiles: Readonly<Record<string, string>>;
}): Promise<void> {
  const { invokeControlVerb, endpoint, reqToken, workspaceDir, input, res, clientFiles } = args;
  if ((input.command === "verify" || input.command === "apply") && res.frame !== undefined) {
    const meta = parseJcs(res.frame.json);
    const bundleSha = isJcsObject(meta) && typeof meta["bundle_sha256"] === "string" ? meta["bundle_sha256"] : undefined;
    const keepSkillMd = input.args["contracts_only"] === true || input.args["no_surface"] === true;
    const syncedFiles = await syncRemoteWorktree(invokeControlVerb, endpoint, reqToken, workspaceDir, bundleSha);
    for (const [path, b64] of objectEntries(syncedFiles)) {
      if (!keepSkillMd || path !== SKILL_MD_FILE) writeConfinedClientFile(path, decodeBase64(b64), workspaceDir);
    }
  }
  for (const [path, b64] of objectEntries(clientFiles)) {
    writeConfinedClientFile(path, decodeBase64(b64), workspaceDir);
  }
  if (res.frame !== undefined) writeRequestedOutFile(input, res.frame.json, workspaceDir, clientFiles);
}
