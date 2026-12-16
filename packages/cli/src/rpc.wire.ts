import { FROZEN_LIMITS, type JcsObject, type JcsValue, type SourceArchive, UnimplementedError, createCapcliError } from "@capcli/protocol";
import { canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
import type {
  FrameKind,
  JsonObject,
  TransportApp,
  TransportErrorPayload,
  TransportExitCode,
  TransportFramePayload,
  TransportInvocationInput,
  TransportInvocationOutcome,
  TransportInvocationResult,
} from "@dyffr/contracts";
import { decodeBase64Core, encodeBase64Core } from "./archive.core";
import { collectWorktreeArchive, resolveClientPayloadInput } from "./archive.wire";
import { TRANSPORT_CAPABILITIES, assertJcsObjectCore, decodeTransportInputCore } from "./dyffr.core";
import { buildTransportCommandsCore } from "./flags.core";
import { readOptionalTextFileAdapter, readWorktreeBlobSafeAdapter, writeTextFileAdapter } from "./fs.adapter";
import { invokeRpcSocketAdapter, startRpcSocketServerAdapter } from "./rpc.adapter";
import { readEnvVarAdapter } from "./stdio.adapter";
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

function decodeArchiveWire(rawArchive: JcsValue | undefined): SourceArchive | undefined {
  if (!isJcsObject(rawArchive) || !Array.isArray(rawArchive["entries"])) return undefined;
  const entries = rawArchive["entries"]
    .filter((e): e is JcsObject => isJcsObject(e) && typeof e["path"] === "string" && typeof e["b64"] === "string")
    .map((e) => ({ path: String(e["path"]), bytes: decodeBase64Core(String(e["b64"])) }));
  return { entries, sliceCell: typeof rawArchive["sliceCell"] === "string" ? rawArchive["sliceCell"] : undefined };
}

export async function invokeRpcControlVerb(
  endpoint: string,
  verb: string,
  payload: JcsObject,
  permitToken?: string,
): Promise<RpcRemoteResult> {
  if (endpoint.startsWith("ssh://")) throw new UnimplementedError("rpc.sshTransport");
  const encoded = canonicalizeJcs({ kind: "control", verb, payload, permit_token: permitToken ?? null });
  const record = assertJcsObjectCore(parseJcs(await invokeRpcSocketAdapter(endpoint, encoded)));
  return { state_modified: record["state_modified"] === true, data: record["data"] ?? {} };
}

function isTransportOutcome(value: JcsValue | undefined): value is TransportInvocationOutcome {
  return (
    value === "OK" ||
    value === "CONFLICT" ||
    value === "GATE_TIMEOUT" ||
    value === "AMBIGUOUS_COMMIT" ||
    value === "NEEDS_INPUT" ||
    value === "ERROR"
  );
}

function isTransportExitCode(value: JcsValue | undefined): value is TransportExitCode {
  return value === 0 || value === 1 || value === 4 || value === 5 || value === 6;
}

function isFrameKind(value: JcsValue | undefined): value is FrameKind {
  return value === "plan" || value === "unchanged" || value === "delta" || value === "snapshot";
}

function toTransportError(val: JcsValue | null): TransportErrorPayload | undefined {
  if (!isJcsObject(val)) return undefined;
  return {
    code: typeof val["code"] === "string" ? val["code"] : "E_IO_UPSTREAM",
    retryable: val["retryable"] === true,
    trace_id: typeof val["trace_id"] === "string" ? val["trace_id"] : "",
    hint: typeof val["hint"] === "string" ? val["hint"] : "",
  };
}

function toTransportFrame(frameRaw: JcsValue | null): TransportFramePayload | undefined {
  if (!isJcsObject(frameRaw)) return undefined;
  return {
    kind: isFrameKind(frameRaw["kind"]) ? frameRaw["kind"] : "snapshot",
    token: typeof frameRaw["token"] === "string" ? frameRaw["token"] : null,
    text: typeof frameRaw["text"] === "string" ? frameRaw["text"] : "",
    json: typeof frameRaw["json"] === "string" ? frameRaw["json"] : "{}",
  };
}

function toTransportResult(raw: string): TransportInvocationResult {
  const obj = assertJcsObjectCore(parseJcs(raw));
  if (!isTransportOutcome(obj["outcome"])) throw createCapcliError("E_IO_UPSTREAM", "invalid RPC transport response");
  const entitiesRaw = obj["renderEntities"];
  const renderEntities: readonly JsonObject[] | undefined = Array.isArray(entitiesRaw) ? entitiesRaw.filter(isJcsObject) : undefined;
  return {
    outcome: obj["outcome"],
    exitCode: isTransportExitCode(obj["exitCode"]) ? obj["exitCode"] : 1,
    error: toTransportError(obj["error"] ?? null),
    renderEntities,
    frame: toTransportFrame(obj["frame"] ?? null),
  };
}

export function createRemoteTransportApp(endpoint: string, permitToken: string | undefined, workspaceDir: string): TransportApp {
  return {
    name: "capcli",
    version: FROZEN_LIMITS.PROTOCOL_VERSION,
    capabilities: TRANSPORT_CAPABILITIES,
    commands: buildTransportCommandsCore(),
    invoke: async (input: TransportInvocationInput): Promise<TransportInvocationResult> => {
      const line = await buildTransportRpcLine(endpoint, permitToken, workspaceDir, input);
      const res = toTransportResult(await invokeRpcSocketAdapter(endpoint, line));
      if (input.command === "verify" && res.outcome === "OK" && res.frame !== undefined) {
        const meta = parseJcs(res.frame.json);
        const bundleSha = isJcsObject(meta) && typeof meta["bundle_sha256"] === "string" ? meta["bundle_sha256"] : undefined;
        if (bundleSha !== undefined && bundleSha.length > 0) {
          const synced = await invokeRpcControlVerb(endpoint, "worktree_sync", { bundle_sha: bundleSha }, permitToken);
          const dts = isJcsObject(synced.data) && typeof synced.data["contracts_dts"] === "string" ? synced.data["contracts_dts"] : "";
          if (dts.length > 0) writeTextFileAdapter(`${workspaceDir}/.capcli/worktree/contracts.d.ts`, dts);
        }
      }
      return res;
    },
  };
}

function encodeTransportArchive(archive: SourceArchive): JcsObject {
  return {
    sliceCell: archive.sliceCell ?? null,
    entries: archive.entries.map((e) => ({ path: e.path, b64: encodeBase64Core(e.bytes) })),
  };
}

async function resolveClientBlobsValue(
  value: JcsValue,
  endpoint: string,
  permitToken: string | undefined,
  workspaceDir: string,
  scopeKey: string,
): Promise<JcsValue> {
  if (typeof value === "string" && value.startsWith("@blob:")) {
    const bytes = readWorktreeBlobSafeAdapter(value.slice(6), workspaceDir);
    const res = await invokeRpcControlVerb(endpoint, "blob_put", { scope_key: scopeKey, b64: encodeBase64Core(bytes) }, permitToken);
    const sha = isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
    return `blob://${sha}`;
  }
  if (Array.isArray(value)) return Promise.all(value.map((v) => resolveClientBlobsValue(v, endpoint, permitToken, workspaceDir, scopeKey)));
  if (isJcsObject(value)) {
    const entries = await Promise.all(
      Object.entries(value).map(
        async ([k, v]) => [k, await resolveClientBlobsValue(v, endpoint, permitToken, workspaceDir, scopeKey)] as const,
      ),
    );
    return Object.fromEntries(entries);
  }
  return value;
}

function stripUndefinedArgs(args: TransportInvocationInput["args"]): Record<string, JcsValue> {
  const out: Record<string, JcsValue> = {};
  for (const [key, value] of Object.entries(args)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

async function resolveTransportArgs(
  endpoint: string,
  permitToken: string | undefined,
  workspaceDir: string,
  input: TransportInvocationInput,
): Promise<Record<string, JcsValue>> {
  if (input.command !== "emit" || typeof input.args["payload"] !== "string") return stripUndefinedArgs(input.args);
  const parsed = resolveClientPayloadInput(input.args["payload"], workspaceDir);
  const scopeKey = input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : "*");
  const blobbed = await resolveClientBlobsValue(parsed, endpoint, permitToken, workspaceDir, scopeKey);
  return { ...stripUndefinedArgs(input.args), payload: canonicalizeJcs(blobbed) };
}

async function buildTransportRpcLine(
  endpoint: string,
  permitToken: string | undefined,
  workspaceDir: string,
  input: TransportInvocationInput,
): Promise<string> {
  if (endpoint.startsWith("ssh://")) throw new UnimplementedError("rpc.sshTransport");
  const sliceVal = typeof input.args["slice"] === "string" ? input.args["slice"] : undefined;
  const archive = input.command === "verify" ? collectWorktreeArchive(workspaceDir, sliceVal) : undefined;
  const wireArchive = archive !== undefined ? { archive: encodeTransportArchive(archive) } : {};
  const args = await resolveTransportArgs(endpoint, permitToken, workspaceDir, input);
  const wireLine = JSON.parse(
    JSON.stringify({
      kind: "transport",
      ...wireArchive,
      input: {
        command: input.command,
        args,
        headers: { ...(input.headers ?? {}) },
        sync: { ...input.sync },
        traceId: input.traceId ?? "",
        authHeader: input.authHeader ?? permitToken ?? null,
      },
    }),
  );
  return canonicalizeJcs(assertJcsObjectCore(wireLine));
}

export function startDaemonRpcListener(
  socketPath: string,
  onTransport?: (input: TransportInvocationInput, archive?: SourceArchive) => Promise<TransportInvocationResult>,
  onControl?: (verb: string, payload: JcsObject, permitToken: string | undefined) => Promise<RpcRemoteResult>,
): Promise<RpcServerHandle> {
  return startRpcSocketServerAdapter(socketPath, async (line) => {
    const raw = assertJcsObjectCore(parseJcs(line));
    if (raw["kind"] === "transport" && onTransport !== undefined) {
      return canonicalizeJcs(
        assertJcsObjectCore(
          parseJcs(JSON.stringify(await onTransport(decodeTransportInputCore(raw["input"]), decodeArchiveWire(raw["archive"])))),
        ),
      );
    }
    if (raw["kind"] === "control" && onControl !== undefined) {
      const verb = typeof raw["verb"] === "string" ? raw["verb"] : "";
      const payload = assertJcsObjectCore(raw["payload"] ?? {});
      const permitToken = typeof raw["permit_token"] === "string" ? raw["permit_token"] : undefined;
      const result = await onControl(verb, payload, permitToken);
      return canonicalizeJcs({ state_modified: result.state_modified, data: result.data });
    }
    throw createCapcliError("E_CONTRACT_VIOLATION", "unknown RPC frame kind");
  });
}
