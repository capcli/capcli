import {
  CapcliDomainError,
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
  stripBearerPrefix,
  stripUndefined,
} from "@capcli/protocol";
import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { normalizeRpcAddr } from "./addr.core.js";
import { collectWorktreeArchive, encodeTransportArchive, resolveBlobRefsAsync, resolveClientPayloadInput } from "./archive.wire.js";
import { decodeBase64Value, encodeBase64BytesValue } from "./crypto.adapter.js";
import { mapSurfaceFailure } from "./failure.wire.js";
import { readWorktreeBlobSafeValue, writeAtomicBytes } from "./fs.adapter.js";
import { TRANSPORT_CAPABILITIES_CORE, assertJcsObject, buildTransportCommands, resolveSessionId } from "./policy.core.js";
import type { RpcRemoteResult } from "./presentation.types.js";
import { deliverRemoteResult, handleRemoteBlobPut, isDryRunInput, mimeFromPath, writeRequestedOutFile } from "./rpc-blob.wire.js";
import { invokeRpcUnixSocket, relativizeWorkspacePath, writeConfinedClientFile } from "./rpc-client.adapter.js";
import { buildWireTransportEnvelope } from "./rpc-codec.core.js";
import { invokeHttpRpc } from "./rpc-http-client.adapter.js";
import { createTraceId, readEnvMapValue } from "./runtime.adapter.js";

export async function invokeRpcSocket(endpoint: string, lineJson: string): Promise<string> {
  const normalized = normalizeRpcAddr(endpoint, "init");
  return normalized.startsWith("https://") || normalized.startsWith("http://")
    ? invokeHttpRpc(normalized, lineJson)
    : invokeRpcUnixSocket(normalized, lineJson);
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
    throw createCapcliError("E_IO_UPSTREAM", "invalid RPC control response: response is not a JSON object", "engine");
  }
  if (record["outcome"] !== undefined) {
    if (record["outcome"] === "OK") {
      throw createCapcliError("E_IO_UPSTREAM", "invalid RPC control response: OK outcome without control payload", "engine");
    }
    const errObj = isJcsObject(record["error"]) ? record["error"] : {};
    const rawCode = typeof errObj["code"] === "string" ? errObj["code"] : "";
    const code: DiagnosticCode = findDiagnosticCode(rawCode) ?? "E_IO_UPSTREAM";
    const hint = typeof errObj["hint"] === "string" ? errObj["hint"] : "remote control error";
    throw createCapcliError(code, hint, "engine");
  }
  if (typeof record["state_modified"] !== "boolean" || !isJcsObject(record["data"])) {
    throw createCapcliError("E_IO_UPSTREAM", "invalid RPC control response: missing state_modified/data", "engine");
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
      b64: encodeBase64BytesValue(bytes),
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
  if (dts.length > 0) writeAtomicBytes(`${workspaceDir}/.capcli/worktree/contracts.d.ts`, enc.encode(dts));
  const skillMd = refreshSkillMd && isJcsObject(synced.data) && typeof synced.data["skill_md"] === "string" ? synced.data["skill_md"] : "";
  if (skillMd.length > 0) writeAtomicBytes(`${workspaceDir}/SKILL.md`, enc.encode(skillMd));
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
    writeConfinedClientFile(path, decodeBase64Value(b64), workspaceDir, writeAtomicBytes);
  }
  if (res.frame !== undefined) writeRequestedOutFile(input, res.frame.json, workspaceDir, clientFiles);
}

const READ_ONLY_COMMANDS: readonly string[] = ["status", "query", "inspect", "help"];

const corrOfInput = (input: TransportInvocationInput): string | undefined => {
  const fromArgs = input.args["corr"];
  if (typeof fromArgs === "string" && fromArgs.length > 0) return fromArgs;
  const fromHeader = input.headers?.["x-capcli-corr"];
  return typeof fromHeader === "string" && fromHeader.length > 0 ? fromHeader : undefined;
};

function withClientCorrId(input: TransportInvocationInput): TransportInvocationInput {
  if (input.command !== "emit" || isDryRunInput(input)) return input;
  if (corrOfInput(input) !== undefined) return input;
  if (input.args["replay_dlq"] !== undefined) return input;
  const corr = `corr_${createTraceId().replaceAll("-", "")}`;
  return { ...input, args: { ...input.args, corr } };
}

function reconcileTransportFailure(error: Error | null, input: TransportInvocationInput): Error | null {
  if (!(error instanceof CapcliDomainError) || error.diagnostic.code !== "E_IO_AMBIGUOUS") return error;
  if (READ_ONLY_COMMANDS.includes(input.command)) {
    const retryable = [undefined, undefined, undefined, undefined, undefined, true] as const;
    return createCapcliError(
      "E_IO_UPSTREAM",
      `rpc connection lost during read-only ${input.command}; safe to retry`,
      "engine",
      ...retryable,
    );
  }
  const corr = corrOfInput(input);
  const dedup = typeof input.args["dedup_key"] === "string" && input.args["dedup_key"].length > 0 ? input.args["dedup_key"] : undefined;
  const check =
    corr !== undefined
      ? `reconcile corr_id ${corr} with capcli inspect ${corr} before any retry${dedup !== undefined ? `; retry only with the same --dedup-key ${dedup}` : ""}`
      : "reconcile daemon state with capcli status and capcli inspect ambiguous before any retry";
  const next = corr !== undefined ? `capcli inspect ${corr}` : "capcli inspect ambiguous";
  const remedy = `unknown outcome: ${input.command} may have committed before the daemon connection was lost; do not retry blindly; ${check}`;
  return createCapcliError("E_IO_AMBIGUOUS", remedy, "engine", undefined, undefined, next);
}

export function createRemoteTransportApp(endpoint: string, permitToken: string | undefined, workspaceDir: string): TransportApp {
  return {
    name: "capcli",
    version: FROZEN_LIMITS.PROTOCOL_VERSION,
    capabilities: TRANSPORT_CAPABILITIES_CORE,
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
        const raw = await invokeRpcSocket(endpoint, line);
        return await deliverRemoteResult(input, raw, workspaceDir, READ_ONLY_COMMANDS.includes(input.command), (res, clientFiles) =>
          handleRemoteOkResult(endpoint, reqToken, workspaceDir, input, res, clientFiles),
        );
      } catch (error) {
        return mapSurfaceFailure(reconcileTransportFailure(error instanceof Error ? error : null, input), input.traceId || createTraceId());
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
    uploadBlobB64(endpoint, permitToken, scopeKey, readWorktreeBlobSafeValue(blobPath, workspaceDir), mimeFromPath(blobPath)),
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
    if (next[key] !== undefined) next[key] = typeof next[key] === "string" ? relativizeWorkspacePath(workspaceDir, next[key]) : next[key];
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
  const session = hdrSession !== undefined ? hdrSession : resolveSessionId(undefined, readEnvMapValue());
  const hdrOut = input.headers?.[TRANSPORT_HEADERS.OUT];
  const effectiveInput: TransportInvocationInput =
    hdrOut !== undefined
      ? { ...input, headers: { ...input.headers, [TRANSPORT_HEADERS.OUT]: relativizeWorkspacePath(workspaceDir, hdrOut) } }
      : input;
  return canonicalizeJcs(buildWireTransportEnvelope(effectiveInput, args, permitToken, session, wireArchive));
}
