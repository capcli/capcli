import {
  type DiagnosticCode,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  TRANSPORT_HEADERS,
  canonicalizeJcs,
  createCapcliError,
  findDiagnosticCode,
  isJcsObject,
  parseJcs,
  parseRootConfigCore,
  stripBearerPrefix,
  stripUndefined,
} from "@capcli/protocol";
import {
  type RpcRemoteResult,
  TRANSPORT_CAPABILITIES,
  assertJcsObject,
  buildTransportCommands,
  buildWireTransportEnvelope,
  collectWorktreeArchive,
  decodeBase64Surface,
  decodeTransportResult,
  encodeBase64BytesSurface,
  encodeTransportArchive,
  hasRequestedOutFile,
  readEnvMap,
  readEnvVar,
  readFileBytesSurface,
  readOptionalTextFile,
  readWorktreeBlobSafe,
  resolveBlobRefsAsync,
  resolveClientPayloadInput,
  resolveSessionId,
} from "@capcli/surface";
import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { formatControlResultCore } from "./format.core";
import { invokeRpcSocketAdapter, relativizeWorkspacePathAdapter, writeConfinedClientFileAdapter } from "./rpc-client.adapter";
import { stringWidthAdapter, writeAtomicBytesAdapter } from "./stdio.adapter";

function readWorkspaceEndpoint(workspaceDir?: string, envName?: string): string | undefined {
  if (workspaceDir === undefined) return undefined;
  const cfg = parseRootConfigCore(readOptionalTextFile(`${workspaceDir}/.capcli-root`));
  if (cfg === null) return undefined;
  if (envName !== undefined && cfg.profiles?.[envName] !== undefined) return cfg.profiles[envName];
  return cfg.endpoint;
}

export function resolveRpcEndpoint(stateDir: string, explicitEndpoint?: string, workspaceDir?: string, envName?: string): string {
  const nonEmpty = (v: string | undefined): string | undefined => (v !== undefined && v.length > 0 ? v : undefined);
  return (
    nonEmpty(explicitEndpoint) ??
    nonEmpty(readEnvVar("CAPCLI_ENDPOINT")) ??
    readWorkspaceEndpoint(workspaceDir, envName) ??
    `${stateDir}/public/capcli.sock`
  );
}

export async function invokeRpcControlVerb(
  endpoint: string,
  verb: string,
  payload: JcsObject,
  permitToken?: string,
): Promise<RpcRemoteResult> {
  const encoded = canonicalizeJcs({ kind: "control", verb, payload, permit_token: permitToken ?? null });
  const record = assertJcsObject(parseJcs(await invokeRpcSocketAdapter(endpoint, encoded)));
  if (typeof record["outcome"] === "string" && record["outcome"] !== "OK") {
    const errObj = isJcsObject(record["error"]) ? record["error"] : {};
    const rawCode = typeof errObj["code"] === "string" ? errObj["code"] : "";
    const code: DiagnosticCode = findDiagnosticCode(rawCode) ?? "E_IO_UPSTREAM";
    const hint = typeof errObj["hint"] === "string" ? errObj["hint"] : "remote control error";
    throw createCapcliError(code, hint, "engine");
  }
  return { state_modified: record["state_modified"] === true, data: record["data"] ?? {} };
}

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

const mimeFromPath = (filePath: string): string | undefined => {
  const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
  return MIME_BY_EXT[ext];
};

async function uploadBlobB64(
  endpoint: string,
  token: string | undefined,
  scopeKey: string | undefined,
  bytes: Uint8Array,
  mime?: string,
): Promise<string> {
  const res = await invokeRpcControlVerb(
    endpoint,
    "blob_put",
    {
      ...(scopeKey !== undefined ? { scope_key: scopeKey } : {}),
      ...(mime !== undefined ? { mime } : {}),
      b64: encodeBase64BytesSurface(bytes),
    },
    token,
  );
  const sha = isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
  if (sha.length === 0) throw createCapcliError("E_IO_UPSTREAM", "daemon returned empty blob sha256", "engine");
  return sha;
}

async function syncRemoteWorktree(
  endpoint: string,
  permitToken: string | undefined,
  workspaceDir: string,
  bundleSha?: string,
  refreshSkillMd = true,
): Promise<void> {
  const synced = await invokeRpcControlVerb(endpoint, "worktree_sync", bundleSha ? { bundle_sha: bundleSha } : {}, permitToken);
  const enc = new TextEncoder();
  const dts = isJcsObject(synced.data) && typeof synced.data["contracts_dts"] === "string" ? synced.data["contracts_dts"] : "";
  if (dts.length > 0) writeAtomicBytesAdapter(`${workspaceDir}/.capcli/worktree/contracts.d.ts`, enc.encode(dts));
  const skillMd = refreshSkillMd && isJcsObject(synced.data) && typeof synced.data["skill_md"] === "string" ? synced.data["skill_md"] : "";
  if (skillMd.length > 0) writeAtomicBytesAdapter(`${workspaceDir}/SKILL.md`, enc.encode(skillMd));
}

const isDryRunInput = (input: TransportInvocationInput): boolean =>
  input.args["dry_run"] === true || input.headers?.[TRANSPORT_HEADERS.DRY_RUN] === "1";

function writeRequestedOutFile(
  input: TransportInvocationInput,
  jsonText: string,
  workspaceDir: string,
  skipPaths?: Readonly<Record<string, string>>,
): void {
  if (!hasRequestedOutFile(input)) return;
  const rawOut =
    typeof input.args["out"] === "string" && input.args["out"].length > 0 ? input.args["out"] : input.headers?.[TRANSPORT_HEADERS.OUT];
  if (rawOut !== undefined && rawOut.length > 0) {
    const outFile = String(relativizeWorkspacePathAdapter(workspaceDir, rawOut));
    if (skipPaths !== undefined && Object.hasOwn(skipPaths, outFile)) return;
    writeConfinedClientFileAdapter(outFile, new TextEncoder().encode(jsonText), workspaceDir, writeAtomicBytesAdapter);
  }
}

async function handleRemoteBlobPut(
  endpoint: string,
  reqToken: string | undefined,
  workspaceDir: string,
  input: TransportInvocationInput,
  filePath: string,
): Promise<TransportInvocationResult> {
  const scopeKey =
    input.headers?.[TRANSPORT_HEADERS.SCOPE] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : undefined);
  const mime = typeof input.args["mime"] === "string" && input.args["mime"].length > 0 ? input.args["mime"] : mimeFromPath(filePath);
  const sha = await uploadBlobB64(endpoint, reqToken, scopeKey, readFileBytesSurface(filePath), mime);
  const json = JSON.stringify({ sha256: sha });
  writeRequestedOutFile(input, json, workspaceDir);
  const text = formatControlResultCore(
    { verb: "data", stateModified: true, data: { sha256: sha }, nextCommand: "capcli status" },
    false,
    stringWidthAdapter,
  );
  return { outcome: "OK", exitCode: 0, frame: { kind: "snapshot", token: null, text, json } };
}

async function handleRemoteOkResult(
  endpoint: string,
  reqToken: string | undefined,
  workspaceDir: string,
  input: TransportInvocationInput,
  res: TransportInvocationResult,
  clientFiles: Readonly<Record<string, string>>,
): Promise<void> {
  if ((input.command === "verify" || input.command === "apply") && res.frame !== undefined) {
    const meta = parseJcs(res.frame.json);
    const bundleSha = isJcsObject(meta) && typeof meta["bundle_sha256"] === "string" ? meta["bundle_sha256"] : undefined;
    const keepSkillMd = input.args["contracts_only"] === true || input.args["no_surface"] === true;
    await syncRemoteWorktree(endpoint, reqToken, workspaceDir, bundleSha, !keepSkillMd);
  }
  for (const [path, b64] of Object.entries(clientFiles)) {
    writeConfinedClientFileAdapter(path, decodeBase64Surface(b64), workspaceDir, writeAtomicBytesAdapter);
  }
  if (res.frame !== undefined) writeRequestedOutFile(input, res.frame.json, workspaceDir, clientFiles);
}

export function createRemoteTransportApp(endpoint: string, permitToken: string | undefined, workspaceDir: string): TransportApp {
  return {
    name: "capcli",
    version: FROZEN_LIMITS.PROTOCOL_VERSION,
    capabilities: TRANSPORT_CAPABILITIES,
    commands: buildTransportCommands(),
    invoke: async (input: TransportInvocationInput): Promise<TransportInvocationResult> => {
      const reqToken = stripBearerPrefix(input.authHeader) ?? permitToken;
      if (input.command === "data" && input.args["sub"] === "blob-put" && typeof input.args["arg"] === "string") {
        return handleRemoteBlobPut(endpoint, reqToken, workspaceDir, input, input.args["arg"]);
      }
      const line = await buildTransportRpcLine(endpoint, reqToken, workspaceDir, input);
      const { result: res, clientFiles } = decodeTransportResult(await invokeRpcSocketAdapter(endpoint, line));
      if (res.outcome === "OK") await handleRemoteOkResult(endpoint, reqToken, workspaceDir, input, res, clientFiles);
      return res;
    },
  };
}

async function resolveClientJsonArg(
  rawArg: string,
  endpoint: string,
  permitToken: string | undefined,
  workspaceDir: string,
  scopeKey: string | undefined,
): Promise<string> {
  const parsed = resolveClientPayloadInput(rawArg, workspaceDir);
  const resolved = await resolveBlobRefsAsync(parsed, (blobPath) =>
    uploadBlobB64(endpoint, permitToken, scopeKey, readWorktreeBlobSafe(blobPath, workspaceDir), mimeFromPath(blobPath)),
  );
  return canonicalizeJcs(resolved);
}

async function resolveTransportArgs(
  endpoint: string,
  permitToken: string | undefined,
  workspaceDir: string,
  input: TransportInvocationInput,
): Promise<Record<string, JcsValue>> {
  const next: Record<string, JcsValue> = { ...stripUndefined(input.args) };
  for (const key of ["bundle_out", "out", "arg"]) {
    if (next[key] !== undefined)
      next[key] = typeof next[key] === "string" ? relativizeWorkspacePathAdapter(workspaceDir, next[key]) : next[key];
  }
  if (input.command !== "emit") return next;
  if (isDryRunInput(input)) return next;
  const scopeKey =
    input.headers?.[TRANSPORT_HEADERS.SCOPE] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : undefined);
  if (typeof next["payload"] === "string")
    next["payload"] = await resolveClientJsonArg(next["payload"], endpoint, permitToken, workspaceDir, scopeKey);
  if (typeof next["state"] === "string")
    next["state"] = await resolveClientJsonArg(next["state"], endpoint, permitToken, workspaceDir, scopeKey);
  return next;
}

async function buildTransportRpcLine(
  endpoint: string,
  permitToken: string | undefined,
  workspaceDir: string,
  input: TransportInvocationInput,
): Promise<string> {
  const sliceVal = typeof input.args["slice"] === "string" ? input.args["slice"] : undefined;
  const archive = input.command === "verify" ? collectWorktreeArchive(workspaceDir, sliceVal) : undefined;
  const wireArchive = archive !== undefined ? { archive: encodeTransportArchive(archive) } : {};
  const args = await resolveTransportArgs(endpoint, permitToken, workspaceDir, input);
  const hdrSession = input.headers?.[TRANSPORT_HEADERS.SESSION];
  const session = hdrSession !== undefined ? hdrSession : resolveSessionId(undefined, readEnvMap());
  const hdrOut = input.headers?.[TRANSPORT_HEADERS.OUT];
  const effectiveInput: TransportInvocationInput =
    hdrOut !== undefined
      ? { ...input, headers: { ...input.headers, [TRANSPORT_HEADERS.OUT]: relativizeWorkspacePathAdapter(workspaceDir, hdrOut) } }
      : input;
  return canonicalizeJcs(buildWireTransportEnvelope(effectiveInput, args, permitToken, session, wireArchive));
}
