import { FROZEN_LIMITS, type JcsObject, type JcsValue, stripBearerPrefix } from "@capcli/protocol";
import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
import {
  assertJcsObject,
  buildTransportCommands,
  buildWireTransportEnvelope,
  collectWorktreeArchive,
  decodeBase64,
  decodeTransportResult,
  encodeBase64,
  encodeTransportArchive,
  readEnvMap,
  readEnvVar,
  readFileBytes,
  readOptionalTextFile,
  readWorktreeBlobSafe,
  resolveBlobRefsAsync,
  resolveClientPayloadInput,
  resolveSessionId,
  stripUndefinedArgs,
  writeTextFile,
} from "@capcli/surface";
import type { TransportApp, TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { formatControlResultCore } from "./format.core";
import { invokeRpcSocketAdapter, invokeSshRpcAdapter, writeConfinedClientFileAdapter } from "./rpc-client.adapter";
import { stringWidthAdapter } from "./stdio.adapter";

interface RpcRemoteResult {
  readonly state_modified: boolean;
  readonly data: JcsValue;
}

function readWorkspaceEndpoint(workspaceDir?: string, envName?: string): string | undefined {
  if (workspaceDir === undefined) return undefined;
  const rootRaw = readOptionalTextFile(`${workspaceDir}/.capcli-root`);
  const rootObj = rootRaw !== null ? parseJcs(rootRaw) : null;
  if (!isJcsObject(rootObj)) return undefined;
  const profiles = isJcsObject(rootObj["profiles"]) ? rootObj["profiles"] : null;
  if (envName !== undefined && profiles !== null && typeof profiles[envName] === "string") return profiles[envName];
  return typeof rootObj["endpoint"] === "string" ? rootObj["endpoint"] : undefined;
}

export function resolveRpcEndpoint(stateDir: string, explicitEndpoint?: string, workspaceDir?: string, envName?: string): string {
  const fromEnv = readEnvVar("CAPCLI_ENDPOINT");
  return explicitEndpoint ?? fromEnv ?? readWorkspaceEndpoint(workspaceDir, envName) ?? `${stateDir}/public/capcli.sock`;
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
  const record = assertJcsObject(parseJcs(await sendRpcWireLine(endpoint, encoded)));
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
  if (dts.length > 0) writeTextFile(`${workspaceDir}/.capcli/worktree/contracts.d.ts`, dts);
  const skillMd = isJcsObject(synced.data) && typeof synced.data["skill_md"] === "string" ? synced.data["skill_md"] : "";
  if (skillMd.length > 0) writeTextFile(`${workspaceDir}/SKILL.md`, skillMd);
}

function writeRequestedOutFile(input: TransportInvocationInput, jsonText: string): void {
  const outFile = input.headers?.["x-capcli-out"] ?? (typeof input.args["out"] === "string" ? input.args["out"] : undefined);
  if (outFile !== undefined && outFile.length > 0) writeConfinedClientFileAdapter(outFile, new TextEncoder().encode(jsonText));
}

export function createRemoteTransportApp(endpoint: string, permitToken: string | undefined, workspaceDir: string): TransportApp {
  return {
    name: "capcli",
    version: FROZEN_LIMITS.PROTOCOL_VERSION,
    capabilities: { baseline: true, merkle: true, wal: false, gate: false },
    commands: buildTransportCommands(),
    invoke: async (input: TransportInvocationInput): Promise<TransportInvocationResult> => {
      if (input.command === "data" && input.args["sub"] === "blob-put" && typeof input.args["arg"] === "string") {
        const scopeKey =
          input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : undefined);
        const token = stripBearerPrefix(input.authHeader) ?? permitToken;
        const mime = typeof input.args["mime"] === "string" && input.args["mime"].length > 0 ? input.args["mime"] : undefined;
        const res = await invokeRpcControlVerb(
          endpoint,
          "blob_put",
          {
            ...(scopeKey !== undefined ? { scope_key: scopeKey } : {}),
            ...(mime !== undefined ? { mime } : {}),
            b64: encodeBase64(readFileBytes(input.args["arg"])),
          },
          token,
        );
        const sha = isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
        const json = JSON.stringify({ sha256: sha });
        writeRequestedOutFile(input, json);
        const text = formatControlResultCore(
          { verb: "data", stateModified: true, data: { sha256: sha }, nextCommand: "capcli status" },
          false,
          stringWidthAdapter,
        );
        return { outcome: "OK", exitCode: 0, frame: { kind: "snapshot", token: null, text, json } };
      }
      const line = await buildTransportRpcLine(endpoint, permitToken, workspaceDir, input);
      const { result: res, clientFiles } = decodeTransportResult(await sendRpcWireLine(endpoint, line));
      if (res.outcome === "OK") {
        for (const [path, b64] of Object.entries(clientFiles)) writeConfinedClientFileAdapter(path, decodeBase64(b64));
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
  scopeKey: string | undefined,
): Promise<string> {
  const parsed = resolveClientPayloadInput(rawArg, workspaceDir);
  const resolved = await resolveBlobRefsAsync(parsed, async (blobPath) => {
    const bytes = readWorktreeBlobSafe(blobPath, workspaceDir);
    const res = await invokeRpcControlVerb(
      endpoint,
      "blob_put",
      { ...(scopeKey !== undefined ? { scope_key: scopeKey } : {}), b64: encodeBase64(bytes) },
      permitToken,
    );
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
  if (input.command !== "emit") return stripUndefinedArgs(input.args);
  const scopeKey = input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : undefined);
  const next = stripUndefinedArgs(input.args);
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
  const hdrSession = input.headers?.["x-capcli-session"];
  const session = hdrSession !== undefined ? hdrSession : resolveSessionId(undefined, readEnvMap());
  return canonicalizeJcs(buildWireTransportEnvelope(input, args, permitToken, session, wireArchive));
}
