import {
  DiagCode,
  type DiagnosticCode,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  type RpcRemoteResult,
  TRANSPORT_HEADERS,
  assertJcsObject,
  canonicalizeJcs,
  createCapcliError,
  encodeBase64Pure,
  findDiagnosticCode,
  isJcsObject,
  objectEntries,
  parseJcs,
  stripBearerPrefix,
  stripUndefined,
  utf8Bytes,
} from "@capcli/protocol";
import { decodeBase64, newTraceId, readEnvMap, relativizeWorkspacePath, writeAtomicBytes, writeConfinedClientFile } from "@capcli/runtime";
import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { normalizeRpcAddr } from "./addr.core.js";
import { collectWorktreeArchive, encodeTransportArchive, resolveBlobRefsAsync, resolveClientPayloadInput } from "./archive.wire.js";
import { readWorktreeBlobBytes } from "./blob-source.adapter.js";
import { deliverRemoteResult, isDryRunInput, writeRequestedOutFile } from "./output-delivery.wire.js";
import { handleRemoteBlobPut, mimeFromPath } from "./rpc-blob.wire.js";
import { RPC_WAIT_TIMEOUT_MS, invokeRpcUnixSocket } from "./rpc-client.adapter.js";
import { buildWireTransportEnvelope } from "./rpc-codec.core.js";
import { mapSurfaceFailure } from "./rpc-corr.wire.js";
import { READ_ONLY_COMMANDS, reconcileTransportFailure, withClientCorrId } from "./rpc-corr.wire.js";
import { invokeHttpRpc } from "./rpc-http-client.adapter.js";
import { resolveSessionId } from "./session-policy.core.js";
import { TRANSPORT_CAPABILITIES, buildTransportCommands } from "./transport-commands.core.js";

export async function invokeRpcSocket(
  endpoint: string,
  lineJson: string,
  opts?: { readonly timeoutMs?: number; readonly waitDeadline?: boolean },
): Promise<string> {
  const normalized = normalizeRpcAddr(endpoint, "init");
  return normalized.startsWith("https://") || normalized.startsWith("http://")
    ? invokeHttpRpc(normalized, lineJson, opts)
    : invokeRpcUnixSocket(normalized, lineJson, opts);
}

export async function invokeRpcControlVerb(
  endpoint: string,
  verb: string,
  payload: JcsObject,
  permitToken?: string,
): Promise<RpcRemoteResult> {
  const encoded = canonicalizeJcs({ kind: "control", verb, payload, permit_token: permitToken ?? null });
  const raw = await invokeRpcSocket(endpoint, encoded);
  let record: ReturnType<typeof assertJcsObject>;
  try {
    record = assertJcsObject(parseJcs(raw));
  } catch {
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: "invalid RPC control response: response is not a JSON object",
      culprit: "engine",
    });
  }
  if (record["outcome"] !== undefined) {
    if (record["outcome"] === "OK") {
      throw createCapcliError({
        code: DiagCode.E_IO_UPSTREAM,
        remedy: "invalid RPC control response: OK outcome without control payload",
        culprit: "engine",
      });
    }
    const errObj = isJcsObject(record["error"]) ? record["error"] : {};
    const rawCode = typeof errObj["code"] === "string" ? errObj["code"] : "";
    const code: DiagnosticCode = findDiagnosticCode(rawCode) ?? DiagCode.E_IO_UPSTREAM;
    const hint = typeof errObj["hint"] === "string" ? errObj["hint"] : "remote control error";
    throw createCapcliError({ code, remedy: hint, culprit: "engine" });
  }
  if (typeof record["state_modified"] !== "boolean" || !isJcsObject(record["data"])) {
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: "invalid RPC control response: missing state_modified/data",
      culprit: "engine",
    });
  }
  return { state_modified: record["state_modified"], data: record["data"] };
}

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
      b64: encodeBase64Pure(bytes),
    },
    token,
  );
  const sha = isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
  if (sha.length === 0)
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: "daemon returned empty blob sha256", culprit: "engine" });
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

  const dts = isJcsObject(synced.data) && typeof synced.data["contracts_dts"] === "string" ? synced.data["contracts_dts"] : "";
  if (dts.length > 0) writeAtomicBytes(`${workspaceDir}/.capcli/worktree/contracts.d.ts`, utf8Bytes(dts), { mode: 0o644, dirMode: 0o755 });
  const skillMd = refreshSkillMd && isJcsObject(synced.data) && typeof synced.data["skill_md"] === "string" ? synced.data["skill_md"] : "";
  if (skillMd.length > 0) writeAtomicBytes(`${workspaceDir}/SKILL.md`, utf8Bytes(skillMd), { mode: 0o644, dirMode: 0o755 });
}

async function handleRemoteOkResult(args: {
  readonly endpoint: string;
  readonly reqToken: string | undefined;
  readonly workspaceDir: string;
  readonly input: TransportInvocationInput;
  readonly res: TransportInvocationResult;
  readonly clientFiles: Readonly<Record<string, string>>;
}): Promise<void> {
  const { endpoint, reqToken, workspaceDir, input, res, clientFiles } = args;
  if ((input.command === "verify" || input.command === "apply") && res.frame !== undefined) {
    const meta = parseJcs(res.frame.json);
    const bundleSha = isJcsObject(meta) && typeof meta["bundle_sha256"] === "string" ? meta["bundle_sha256"] : undefined;
    const keepSkillMd = input.args["contracts_only"] === true || input.args["no_surface"] === true;
    await syncRemoteWorktree(endpoint, reqToken, workspaceDir, bundleSha, !keepSkillMd);
  }
  for (const [path, b64] of objectEntries(clientFiles)) {
    writeConfinedClientFile(path, decodeBase64(b64), workspaceDir);
  }
  if (res.frame !== undefined) writeRequestedOutFile(input, res.frame.json, workspaceDir, clientFiles);
}

export function createRemoteTransportApp(endpoint: string, permitToken: string | undefined, workspaceDir: string): TransportApp {
  return {
    name: "capcli",
    version: FROZEN_LIMITS.PROTOCOL_VERSION,
    capabilities: TRANSPORT_CAPABILITIES,
    commands: buildTransportCommands(),
    invoke: async (rawInput: TransportInvocationInput): Promise<TransportInvocationResult> => {
      const input = withClientCorrId(rawInput);
      try {
        const reqToken = stripBearerPrefix(input.authHeader) ?? permitToken;
        if (input.command === "data" && input.args["sub"] === "blob-put" && typeof input.args["arg"] === "string") {
          return await handleRemoteBlobPut(
            (scopeKey, bytes, mime) => uploadBlobB64(endpoint, reqToken, scopeKey, bytes, mime),
            workspaceDir,
            input,
            input.args["arg"],
          );
        }
        const line = await buildTransportRpcLine(endpoint, reqToken, workspaceDir, input);
        const waitDeadline = input.args["wait"] === true;
        const raw = await invokeRpcSocket(
          endpoint,
          line,
          waitDeadline ? { timeoutMs: RPC_WAIT_TIMEOUT_MS, waitDeadline: true } : undefined,
        );
        return await deliverRemoteResult(input, raw, workspaceDir, READ_ONLY_COMMANDS.includes(input.command), (res, clientFiles) =>
          handleRemoteOkResult({ endpoint, reqToken, workspaceDir, input, res, clientFiles }),
        );
      } catch (error) {
        return mapSurfaceFailure(reconcileTransportFailure(error instanceof Error ? error : null, input), input.traceId || newTraceId());
      }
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
    uploadBlobB64(endpoint, permitToken, scopeKey, readWorktreeBlobBytes(blobPath, workspaceDir), mimeFromPath(blobPath)),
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
      next[key] = typeof next[key] === "string" ? relativizeWorkspacePath(workspaceDir, next[key], { realpathBase: true }) : next[key];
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
      ? {
          ...input,
          headers: { ...input.headers, [TRANSPORT_HEADERS.OUT]: relativizeWorkspacePath(workspaceDir, hdrOut, { realpathBase: true }) },
        }
      : input;
  return canonicalizeJcs(buildWireTransportEnvelope(effectiveInput, args, permitToken, session, wireArchive));
}
