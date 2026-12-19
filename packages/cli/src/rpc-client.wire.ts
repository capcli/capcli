import {
  DIAGNOSTIC_CODES,
  type DiagnosticCode,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  TRANSPORT_HEADERS,
  createCapcliError,
  stripBearerPrefix,
} from "@capcli/protocol";
import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
import {
  type RpcRemoteResult,
  TRANSPORT_CAPABILITIES,
  assertJcsObjectCore,
  buildTransportCommandsCore,
  buildWireTransportEnvelope,
  collectWorktreeArchive,
  decodeBase64,
  decodeTransportResult,
  encodeBase64,
  encodeTransportArchive,
  readEnvMapAdapter,
  readEnvVarAdapter,
  readFileBytesAdapter,
  readOptionalTextFileAdapter,
  readWorktreeBlobSafeAdapter,
  resolveBlobRefsAsync,
  resolveClientPayloadInput,
  resolveSessionIdCore,
  stripUndefinedArgs,
} from "@capcli/surface";
import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { formatControlResultCore } from "./format.core";
import { invokeRpcSocketAdapter, writeConfinedClientFileAdapter } from "./rpc-client.adapter";
import { stringWidthAdapter, writeAtomicBytesAdapter } from "./stdio.adapter";

function readWorkspaceEndpoint(workspaceDir?: string, envName?: string): string | undefined {
  if (workspaceDir === undefined) return undefined;
  const rootRaw = readOptionalTextFileAdapter(`${workspaceDir}/.capcli-root`);
  let rootObj: JcsValue | null = null;
  try {
    rootObj = rootRaw !== null ? parseJcs(rootRaw) : null;
  } catch {
    throw createCapcliError("E_CONTRACT_VIOLATION", `corrupt ${workspaceDir}/.capcli-root`, "caller");
  }
  if (!isJcsObject(rootObj)) return undefined;
  const profiles = isJcsObject(rootObj["profiles"]) ? rootObj["profiles"] : null;
  if (envName !== undefined && profiles !== null && typeof profiles[envName] === "string") return profiles[envName];
  return typeof rootObj["endpoint"] === "string" ? rootObj["endpoint"] : undefined;
}

export function resolveRpcEndpoint(stateDir: string, explicitEndpoint?: string, workspaceDir?: string, envName?: string): string {
  const nonEmpty = (v: string | undefined): string | undefined => (v !== undefined && v.length > 0 ? v : undefined);
  return (
    nonEmpty(explicitEndpoint) ??
    nonEmpty(readEnvVarAdapter("CAPCLI_ENDPOINT")) ??
    readWorkspaceEndpoint(workspaceDir, envName) ??
    `${stateDir}/public/capcli.sock`
  );
}

const findDiagnosticCode = (raw: string): DiagnosticCode | undefined => {
  for (const code of DIAGNOSTIC_CODES) if (code === raw) return code;
  return undefined;
};

export async function invokeRpcControlVerb(
  endpoint: string,
  verb: string,
  payload: JcsObject,
  permitToken?: string,
): Promise<RpcRemoteResult> {
  const encoded = canonicalizeJcs({ kind: "control", verb, payload, permit_token: permitToken ?? null });
  const record = assertJcsObjectCore(parseJcs(await invokeRpcSocketAdapter(endpoint, encoded)));
  if (typeof record["outcome"] === "string" && record["outcome"] !== "OK") {
    const errObj = isJcsObject(record["error"]) ? record["error"] : {};
    const rawCode = typeof errObj["code"] === "string" ? errObj["code"] : "";
    const code: DiagnosticCode = findDiagnosticCode(rawCode) ?? "E_IO_UPSTREAM";
    const hint = typeof errObj["hint"] === "string" ? errObj["hint"] : "remote control error";
    throw createCapcliError(code, hint, "engine");
  }
  return { state_modified: record["state_modified"] === true, data: record["data"] ?? {} };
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
    { ...(scopeKey !== undefined ? { scope_key: scopeKey } : {}), ...(mime !== undefined ? { mime } : {}), b64: encodeBase64(bytes) },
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
  // --contracts-only / --no-surface verify runs must not clobber a locally
  // maintained SKILL.md with the daemon-generated default.
  const skillMd = refreshSkillMd && isJcsObject(synced.data) && typeof synced.data["skill_md"] === "string" ? synced.data["skill_md"] : "";
  if (skillMd.length > 0) writeAtomicBytesAdapter(`${workspaceDir}/SKILL.md`, enc.encode(skillMd));
}

const isDryRunInput = (input: TransportInvocationInput): boolean =>
  input.args["dry_run"] === true || input.headers?.[TRANSPORT_HEADERS.DRY_RUN] === "1";

function writeRequestedOutFile(input: TransportInvocationInput, jsonText: string): void {
  const outFile = input.headers?.[TRANSPORT_HEADERS.OUT] ?? (typeof input.args["out"] === "string" ? input.args["out"] : undefined);
  if (outFile !== undefined && outFile.length > 0) writeConfinedClientFileAdapter(outFile, new TextEncoder().encode(jsonText));
}

export function createRemoteTransportApp(endpoint: string, permitToken: string | undefined, workspaceDir: string): TransportApp {
  return {
    name: "capcli",
    version: FROZEN_LIMITS.PROTOCOL_VERSION,
    capabilities: TRANSPORT_CAPABILITIES,
    commands: buildTransportCommandsCore(),
    invoke: async (input: TransportInvocationInput): Promise<TransportInvocationResult> => {
      const reqToken = stripBearerPrefix(input.authHeader) ?? permitToken;
      // Remote blob-put legitimately travels over the control channel (see
      // permit-data.wire "remote blob-put must use control endpoint"); it still
      // reuses the shared scope/session resolution below, never a private path.
      if (input.command === "data" && input.args["sub"] === "blob-put" && typeof input.args["arg"] === "string") {
        const scopeKey =
          input.headers?.[TRANSPORT_HEADERS.SCOPE] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : undefined);
        const mime = typeof input.args["mime"] === "string" && input.args["mime"].length > 0 ? input.args["mime"] : undefined;
        const sha = await uploadBlobB64(endpoint, reqToken, scopeKey, readFileBytesAdapter(input.args["arg"]), mime);
        const json = JSON.stringify({ sha256: sha });
        writeRequestedOutFile(input, json);
        const text = formatControlResultCore(
          { verb: "data", stateModified: true, data: { sha256: sha }, nextCommand: "capcli status" },
          false,
          stringWidthAdapter,
        );
        return { outcome: "OK", exitCode: 0, frame: { kind: "snapshot", token: null, text, json } };
      }
      const line = await buildTransportRpcLine(endpoint, reqToken, workspaceDir, input);
      const { result: res, clientFiles } = decodeTransportResult(await invokeRpcSocketAdapter(endpoint, line));
      if (res.outcome === "OK") {
        if ((input.command === "verify" || input.command === "apply") && res.frame !== undefined) {
          const meta = parseJcs(res.frame.json);
          const bundleSha = isJcsObject(meta) && typeof meta["bundle_sha256"] === "string" ? meta["bundle_sha256"] : undefined;
          const keepSkillMd = input.args["contracts_only"] === true || input.args["no_surface"] === true;
          await syncRemoteWorktree(endpoint, reqToken, workspaceDir, bundleSha, !keepSkillMd);
        }
        for (const [path, b64] of Object.entries(clientFiles)) writeConfinedClientFileAdapter(path, decodeBase64(b64));
        if (res.frame !== undefined) writeRequestedOutFile(input, res.frame.json);
      }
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
    uploadBlobB64(endpoint, permitToken, scopeKey, readWorktreeBlobSafeAdapter(blobPath, workspaceDir)),
  );
  return canonicalizeJcs(resolved);
}

async function resolveTransportArgs(
  endpoint: string,
  permitToken: string | undefined,
  workspaceDir: string,
  input: TransportInvocationInput,
): Promise<Record<string, JcsValue>> {
  const next = stripUndefinedArgs(input.args);
  if (input.command !== "emit") return next;
  // A --dry-run emit must not upload @blob: payloads: nothing persists, so the
  // bytes would be written to the blob store and immediately orphaned.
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
  const session = hdrSession !== undefined ? hdrSession : resolveSessionIdCore(undefined, readEnvMapAdapter());
  return canonicalizeJcs(buildWireTransportEnvelope(input, args, permitToken, session, wireArchive));
}
