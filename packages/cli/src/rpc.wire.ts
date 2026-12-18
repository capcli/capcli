import { FROZEN_LIMITS, type JcsObject, type JcsValue, type SourceArchive, createCapcliError } from "@capcli/protocol";
import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { decodeBase64Core, encodeBase64Core } from "./archive.core";
import {
  collectWorktreeArchive,
  decodeTransportArchive,
  encodeTransportArchive,
  resolveBlobRefsAsync,
  resolveClientPayloadInput,
} from "./archive.wire";
import { TRANSPORT_CAPABILITIES, assertJcsObjectCore, decodeTransportInputCore } from "./dyffr.core";
import { buildTransportCommandsCore, resolveSessionIdCore } from "./flags.core";
import {
  readFileBytesAdapter,
  readOptionalTextFileAdapter,
  readWorktreeBlobSafeAdapter,
  writeBinaryFileAdapter,
  writeTextFileAdapter,
} from "./fs.adapter";
import {
  buildWireTransportEnvelopeCore,
  decodeTransportResultCore,
  encodeTransportResultCore,
  stripUndefinedArgsCore,
} from "./rpc-codec.core";
import { invokeRpcSocketAdapter, invokeSshRpcAdapter, startRpcSocketServerAdapter } from "./rpc.adapter";
import { readEnvMapAdapter, readEnvVarAdapter } from "./stdio.adapter";
import type { RpcServerHandle } from "./surface.types";

interface RpcRemoteResult {
  readonly state_modified: boolean;
  readonly data: JcsValue;
}

function readWorkspaceEndpoint(workspaceDir?: string, envName?: string): string | undefined {
  if (workspaceDir === undefined) return undefined;
  const rootRaw = readOptionalTextFileAdapter(`${workspaceDir}/.capcli-root`);
  const rootObj = rootRaw !== null ? parseJcs(rootRaw) : null;
  if (!isJcsObject(rootObj)) return undefined;
  const profiles = isJcsObject(rootObj["profiles"]) ? rootObj["profiles"] : null;
  if (envName !== undefined && profiles !== null && typeof profiles[envName] === "string") return profiles[envName];
  return typeof rootObj["endpoint"] === "string" ? rootObj["endpoint"] : undefined;
}

export function resolveRpcEndpoint(stateDir: string, explicitEndpoint?: string, workspaceDir?: string, envName?: string): string {
  const fromEnv = readEnvVarAdapter("CAPCLI_ENDPOINT");
  return explicitEndpoint ?? fromEnv ?? readWorkspaceEndpoint(workspaceDir, envName) ?? `${stateDir}/public/capcli.sock`;
}

export function resolveDaemonBindSocket(stateDir: string, rpcAddr?: string): string {
  return rpcAddr ?? `${stateDir}/public/capcli.sock`;
}

async function sendRpcWireLine(endpoint: string, line: string): Promise<string> {
  return endpoint.startsWith("ssh://") ? invokeSshRpcAdapter(endpoint, line) : invokeRpcSocketAdapter(endpoint, line);
}

export async function invokeRpcControlVerb(
  endpoint: string,
  verb: string,
  payload: JcsObject,
  permitToken?: string,
): Promise<RpcRemoteResult> {
  const encoded = canonicalizeJcs({ kind: "control", verb, payload, permit_token: permitToken ?? null });
  const record = assertJcsObjectCore(parseJcs(await sendRpcWireLine(endpoint, encoded)));
  return { state_modified: record["state_modified"] === true, data: record["data"] ?? {} };
}

async function syncRemoteWorktree(
  endpoint: string,
  permitToken: string | undefined,
  workspaceDir: string,
  bundleSha?: string,
): Promise<void> {
  const synced = await invokeRpcControlVerb(endpoint, "worktree_sync", bundleSha ? { bundle_sha: bundleSha } : {}, permitToken);
  const dts = isJcsObject(synced.data) && typeof synced.data["contracts_dts"] === "string" ? synced.data["contracts_dts"] : "";
  if (dts.length > 0) writeTextFileAdapter(`${workspaceDir}/.capcli/worktree/contracts.d.ts`, dts);
  const skillMd = isJcsObject(synced.data) && typeof synced.data["skill_md"] === "string" ? synced.data["skill_md"] : "";
  if (skillMd.length > 0) writeTextFileAdapter(`${workspaceDir}/SKILL.md`, skillMd);
}

function writeRequestedOutFile(input: TransportInvocationInput, jsonText: string): void {
  const outFile = input.headers?.["x-capcli-out"] ?? (typeof input.args["out"] === "string" ? input.args["out"] : undefined);
  if (outFile !== undefined && outFile.length > 0) writeTextFileAdapter(outFile, jsonText);
}

export function createRemoteTransportApp(endpoint: string, permitToken: string | undefined, workspaceDir: string): TransportApp {
  return {
    name: "capcli",
    version: FROZEN_LIMITS.PROTOCOL_VERSION,
    capabilities: TRANSPORT_CAPABILITIES,
    commands: buildTransportCommandsCore(),
    invoke: async (input: TransportInvocationInput): Promise<TransportInvocationResult> => {
      if (input.command === "data" && input.args["sub"] === "blob-put" && typeof input.args["arg"] === "string") {
        const scopeKey = input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : "*");
        const token = input.authHeader?.replace(/^Bearer\s+/, "") ?? permitToken;
        const res = await invokeRpcControlVerb(
          endpoint,
          "blob_put",
          { scope_key: scopeKey, b64: encodeBase64Core(readFileBytesAdapter(input.args["arg"])) },
          token,
        );
        const sha = isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
        const json = JSON.stringify({ sha256: sha });
        writeRequestedOutFile(input, json);
        return {
          outcome: "OK",
          exitCode: 0,
          frame: { kind: "snapshot", token: null, text: `sha256=${JSON.stringify(sha)}\n> next: capcli status`, json },
        };
      }
      const line = await buildTransportRpcLine(endpoint, permitToken, workspaceDir, input);
      const { result: res, clientFiles } = decodeTransportResultCore(await sendRpcWireLine(endpoint, line));
      if (res.outcome === "OK") {
        for (const [path, b64] of Object.entries(clientFiles)) writeBinaryFileAdapter(path, decodeBase64Core(b64));
        if (res.frame !== undefined) writeRequestedOutFile(input, res.frame.json);
        if ((input.command === "verify" || input.command === "apply") && res.frame !== undefined) {
          const meta = parseJcs(res.frame.json);
          const bundleSha = isJcsObject(meta) && typeof meta["bundle_sha256"] === "string" ? meta["bundle_sha256"] : undefined;
          await syncRemoteWorktree(endpoint, permitToken, workspaceDir, bundleSha);
        }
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
  scopeKey: string,
): Promise<string> {
  const parsed = resolveClientPayloadInput(rawArg, workspaceDir);
  const resolved = await resolveBlobRefsAsync(parsed, async (blobPath) => {
    const bytes = readWorktreeBlobSafeAdapter(blobPath, workspaceDir);
    const res = await invokeRpcControlVerb(endpoint, "blob_put", { scope_key: scopeKey, b64: encodeBase64Core(bytes) }, permitToken);
    return isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
  });
  return canonicalizeJcs(resolved);
}

async function resolveTransportArgs(
  endpoint: string,
  permitToken: string | undefined,
  workspaceDir: string,
  input: TransportInvocationInput,
): Promise<Record<string, JcsValue>> {
  if (input.command !== "emit") return stripUndefinedArgsCore(input.args);
  const scopeKey = input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : "*");
  const next = stripUndefinedArgsCore(input.args);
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
  const session = resolveSessionIdCore(input.headers?.["x-capcli-session"], readEnvMapAdapter());
  return canonicalizeJcs(buildWireTransportEnvelopeCore(input, args, permitToken, session, wireArchive));
}

export function createDaemonRpcLineHandler(
  onTransport?: (
    input: TransportInvocationInput,
    archive?: SourceArchive,
    peerUid?: number,
  ) => Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }>,
  onControl?: (verb: string, payload: JcsObject, permitToken: string | undefined, peerUid?: number) => Promise<RpcRemoteResult>,
): (line: string, peerUid?: number) => Promise<string> {
  return async (line, peerUid) => {
    const raw = assertJcsObjectCore(parseJcs(line));
    if (raw["kind"] === "transport" && onTransport !== undefined) {
      const out = await onTransport(decodeTransportInputCore(raw["input"]), decodeTransportArchive(raw["archive"]), peerUid);
      return canonicalizeJcs(encodeTransportResultCore(out.result, out.clientFiles));
    }
    if (raw["kind"] === "control" && onControl !== undefined) {
      const verb = typeof raw["verb"] === "string" ? raw["verb"] : "";
      const payload = assertJcsObjectCore(raw["payload"] ?? {});
      const permitToken = typeof raw["permit_token"] === "string" ? raw["permit_token"] : undefined;
      const result = await onControl(verb, payload, permitToken, peerUid);
      return canonicalizeJcs({ state_modified: result.state_modified, data: result.data });
    }
    throw createCapcliError("E_CONTRACT_VIOLATION", "unknown RPC frame kind");
  };
}

export function startDaemonRpcListener(
  socketPath: string,
  onTransport?: (
    input: TransportInvocationInput,
    archive?: SourceArchive,
    peerUid?: number,
  ) => Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }>,
  onControl?: (verb: string, payload: JcsObject, permitToken: string | undefined, peerUid?: number) => Promise<RpcRemoteResult>,
): Promise<RpcServerHandle> {
  return startRpcSocketServerAdapter(socketPath, createDaemonRpcLineHandler(onTransport, onControl), (msg) =>
    canonicalizeJcs({
      outcome: "ERROR",
      exitCode: 1,
      error: { code: "E_CONTRACT_VIOLATION", retryable: false, trace_id: "", hint: msg },
    }),
  );
}
