import { FROZEN_LIMITS, type JcsObject, type JcsValue, type SourceArchive, createCapcliError } from "@capcli/protocol";
import { assertStrictJcs, canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/sdk";
import type {
  ExitCode,
  FramePayload,
  JsonObject,
  TransportApp,
  TransportErrorPayload,
  TransportFrameKind,
  TransportInvocationInput,
  TransportInvocationResult,
  TransportOutcome,
} from "@dyffr/contracts";
import { decodeBase64Core, encodeBase64Core } from "./archive.core";
import { collectWorktreeArchive, resolveClientPayloadInput } from "./archive.wire";
import { TRANSPORT_CAPABILITIES, assertJcsObjectCore, decodeTransportInputCore } from "./dyffr.core";
import { buildTransportCommandsCore } from "./flags.core";
import { resolveSessionIdCore } from "./flags.core";
import {
  readFileBytesAdapter,
  readOptionalTextFileAdapter,
  readWorktreeBlobSafeAdapter,
  writeBinaryFileAdapter,
  writeTextFileAdapter,
} from "./fs.adapter";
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
  const encoded = canonicalizeJcs({ kind: "control", verb, payload, permit_token: permitToken ?? null });
  const record = assertJcsObjectCore(parseJcs(await sendRpcWireLine(endpoint, encoded)));
  return { state_modified: record["state_modified"] === true, data: record["data"] ?? {} };
}

function isTransportOutcome(value: JcsValue | undefined): value is TransportOutcome {
  return value === "OK" || value === "CONFLICT" || value === "GATE_TIMEOUT" || value === "AMBIGUOUS_COMMIT" || value === "ERROR";
}

function isTransportExitCode(value: JcsValue | undefined): value is ExitCode {
  return value === 0 || value === 1 || value === 4 || value === 5 || value === 6;
}

function isFrameKind(value: JcsValue | undefined): value is TransportFrameKind {
  return value === "plan" || value === "unchanged" || value === "delta" || value === "snapshot" || value === "ambiguous";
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

function toTransportFrame(frameRaw: JcsValue | null): FramePayload | undefined {
  if (!isJcsObject(frameRaw)) return undefined;
  return {
    kind: isFrameKind(frameRaw["kind"]) ? frameRaw["kind"] : "snapshot",
    token: typeof frameRaw["token"] === "string" ? frameRaw["token"] : null,
    text: typeof frameRaw["text"] === "string" ? frameRaw["text"] : "",
    json: typeof frameRaw["json"] === "string" ? frameRaw["json"] : "{}",
  };
}

function toTransportResult(raw: string): {
  readonly result: TransportInvocationResult;
  readonly clientFiles: Readonly<Record<string, string>>;
} {
  const obj = assertJcsObjectCore(parseJcs(raw));
  if (!isTransportOutcome(obj["outcome"])) throw createCapcliError("E_IO_UPSTREAM", "invalid RPC transport response");
  const entitiesRaw = obj["renderEntities"];
  const renderEntities: readonly JsonObject[] | undefined = Array.isArray(entitiesRaw) ? entitiesRaw.filter(isJcsObject) : undefined;
  const filesRaw = isJcsObject(obj["clientFiles"]) ? obj["clientFiles"] : {};
  const clientFiles: Record<string, string> = {};
  for (const [k, v] of Object.entries(filesRaw)) {
    if (typeof v === "string") clientFiles[k] = v;
  }
  return {
    result: {
      outcome: obj["outcome"],
      exitCode: isTransportExitCode(obj["exitCode"]) ? obj["exitCode"] : 1,
      error: toTransportError(obj["error"] ?? null),
      renderEntities,
      frame: toTransportFrame(obj["frame"] ?? null),
    },
    clientFiles,
  };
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

export function createRemoteTransportApp(endpoint: string, permitToken: string | undefined, workspaceDir: string): TransportApp {
  return {
    name: "capcli",
    version: FROZEN_LIMITS.PROTOCOL_VERSION,
    capabilities: TRANSPORT_CAPABILITIES,
    commands: buildTransportCommandsCore(),
    invoke: async (input: TransportInvocationInput): Promise<TransportInvocationResult> => {
      if (input.command === "data" && input.args["sub"] === "blob-put" && typeof input.args["arg"] === "string") {
        const scopeKey = input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : "*");
        const res = await invokeRpcControlVerb(
          endpoint,
          "blob_put",
          { scope_key: scopeKey, b64: encodeBase64Core(readFileBytesAdapter(input.args["arg"])) },
          permitToken,
        );
        const sha = isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
        return {
          outcome: "OK",
          exitCode: 0,
          frame: {
            kind: "snapshot",
            token: null,
            text: `sha256=${JSON.stringify(sha)}\n> next: capcli status`,
            json: JSON.stringify({ sha256: sha }),
          },
        };
      }
      const line = await buildTransportRpcLine(endpoint, permitToken, workspaceDir, input);
      const { result: res, clientFiles } = toTransportResult(await sendRpcWireLine(endpoint, line));
      if (res.outcome === "OK") {
        for (const [path, b64] of Object.entries(clientFiles)) writeBinaryFileAdapter(path, decodeBase64Core(b64));
        const outFile = input.headers?.["x-capcli-out"] ?? (typeof input.args["out"] === "string" ? input.args["out"] : undefined);
        if (outFile !== undefined && outFile.length > 0 && res.frame !== undefined) writeTextFileAdapter(outFile, res.frame.json);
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

async function resolveClientJsonArg(
  rawArg: string,
  endpoint: string,
  permitToken: string | undefined,
  workspaceDir: string,
  scopeKey: string,
): Promise<string> {
  const parsed = resolveClientPayloadInput(rawArg, workspaceDir);
  return canonicalizeJcs(await resolveClientBlobsValue(parsed, endpoint, permitToken, workspaceDir, scopeKey));
}

async function resolveTransportArgs(
  endpoint: string,
  permitToken: string | undefined,
  workspaceDir: string,
  input: TransportInvocationInput,
): Promise<Record<string, JcsValue>> {
  if (input.command !== "emit") return stripUndefinedArgs(input.args);
  const scopeKey = input.headers?.["x-capcli-scope"] ?? (typeof input.args["scope_key"] === "string" ? input.args["scope_key"] : "*");
  const next = stripUndefinedArgs(input.args);
  if (typeof next["payload"] === "string") next["payload"] = await resolveClientJsonArg(next["payload"], endpoint, permitToken, workspaceDir, scopeKey);
  if (typeof next["state"] === "string") next["state"] = await resolveClientJsonArg(next["state"], endpoint, permitToken, workspaceDir, scopeKey);
  return next;
}

function buildWireTransportEnvelope(
  input: TransportInvocationInput,
  args: Record<string, JcsValue>,
  permitToken: string | undefined,
  wireArchive: JcsObject,
): JcsObject {
  const headers: Record<string, JcsValue> = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) headers[k] = v;
  const rawSession: JcsValue | undefined = headers["x-capcli-session"];
  const envSession = resolveSessionIdCore(typeof rawSession === "string" ? rawSession : undefined, readEnvMapAdapter());
  if (envSession !== undefined && headers["x-capcli-session"] === undefined) headers["x-capcli-session"] = envSession;
  const sync: Record<string, JcsValue> = {};
  if (input.sync.format !== undefined) sync["format"] = input.sync.format;
  if (input.sync.fields !== undefined) sync["fields"] = [...input.sync.fields];
  if (input.sync.since !== undefined) sync["since"] = input.sync.since;
  if (input.sync.have !== undefined) sync["have"] = input.sync.have;
  if (input.sync.repair !== undefined) sync["repair"] = input.sync.repair;
  if (input.sync.budget !== undefined) sync["budget"] = input.sync.budget;
  if (input.sync.after !== undefined) sync["after"] = input.sync.after;
  if (input.sync.ifState !== undefined) sync["ifState"] = input.sync.ifState;
  return {
    kind: "transport",
    ...wireArchive,
    input: { command: input.command, args, headers, sync, traceId: input.traceId, authHeader: input.authHeader ?? permitToken ?? null },
  };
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
  return canonicalizeJcs(buildWireTransportEnvelope(input, args, permitToken, wireArchive));
}

function encodeTransportResult(res: TransportInvocationResult): JcsObject {
  const out: Record<string, JcsValue> = { outcome: res.outcome, exitCode: res.exitCode };
  if (res.error !== undefined) out["error"] = assertStrictJcs({ ...res.error });
  if (res.renderEntities !== undefined) out["renderEntities"] = [...res.renderEntities];
  if (res.frame !== undefined) out["frame"] = { ...res.frame };
  return out;
}

export function startDaemonRpcListener(
  socketPath: string,
  onTransport?: (input: TransportInvocationInput, archive?: SourceArchive, peerUid?: number) => Promise<TransportInvocationResult>,
  onControl?: (verb: string, payload: JcsObject, permitToken: string | undefined) => Promise<RpcRemoteResult>,
): Promise<RpcServerHandle> {
  return startRpcSocketServerAdapter(
    socketPath,
    async (line, peerUid) => {
      const raw = assertJcsObjectCore(parseJcs(line));
      if (raw["kind"] === "transport" && onTransport !== undefined) {
        return canonicalizeJcs(
          encodeTransportResult(await onTransport(decodeTransportInputCore(raw["input"]), decodeArchiveWire(raw["archive"]), peerUid)),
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
    },
    (msg) =>
      canonicalizeJcs({
        outcome: "ERROR",
        exitCode: 1,
        error: { code: "E_CONTRACT_VIOLATION", retryable: false, trace_id: "", hint: msg },
      }),
  );
}
