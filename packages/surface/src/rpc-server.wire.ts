import {
  type JcsObject,
  type JcsValue,
  type SourceArchive,
  canonicalizeJcs,
  createCapcliError,
  createDiagnostic,
  findDiagnosticCode,
  getDiagnosticExitCode,
  parseJcs,
} from "@capcli/protocol";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { decodeTransportArchive } from "./archive.wire.js";
import { mapTransportFailureCore, toRpcErrorLine } from "./error-map.core.js";
import { encodeTransportResultCore } from "./rpc-codec.core.js";
import {
  assertRpcBindPolicyAdapter,
  createRpcGate,
  drainActive,
  rpcBindIsLoopbackAdapter,
  startRpcHttpServerAdapter,
} from "./rpc-http.adapter.js";
import { startRpcSocketServerAdapter } from "./rpc-socket.adapter.js";
import { newTraceIdAdapter } from "./runtime.adapter.js";
import type { CaughtFailure, RpcHttpOptions } from "./surface.types.js";
import type { RpcServerHandle } from "./surface.types.js";
import { decodeTransportInputCore } from "./sync-options.core.js";
import { assertJcsObjectCore } from "./sync-options.core.js";

export interface RpcRemoteResult {
  readonly state_modified: boolean;
  readonly data: JcsValue;
}

const formatRpcLineError = (msg: string, code?: string): string => {
  const diagCode = code !== undefined ? findDiagnosticCode(code) : undefined;
  const failure: CaughtFailure =
    diagCode === undefined
      ? { kind: "other", message: msg }
      : { kind: "capcli", diagnostic: createDiagnostic(diagCode, msg, "engine"), exitCode: getDiagnosticExitCode(diagCode) };
  return canonicalizeJcs(toRpcErrorLine(mapTransportFailureCore(failure, newTraceIdAdapter())));
};

export function resolveDaemonBindSocket(stateDir: string, rpcAddr?: string): string {
  return rpcAddr ?? `${stateDir}/public/capcli.sock`;
}

type TransportHandler = (
  input: TransportInvocationInput,
  archive?: SourceArchive,
) => Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }>;
type ControlHandler = (verb: string, payload: JcsObject, permitToken: string | undefined) => Promise<RpcRemoteResult>;

function assertRpcFrameKeys(raw: JcsObject, allowed: readonly string[]): void {
  for (const key of Object.keys(raw))
    if (!allowed.includes(key))
      throw createCapcliError("E_CONTRACT_VIOLATION", `unknown RPC ${String(raw["kind"])} frame key ${JSON.stringify(key)}`, "caller");
}

async function handleTransportFrame(raw: JcsObject, onTransport: TransportHandler): Promise<string> {
  assertRpcFrameKeys(raw, ["kind", "input", "archive"]);
  if (raw["input"] === undefined || raw["input"] === null)
    throw createCapcliError("E_CONTRACT_VIOLATION", "transport input must be an object", "caller");
  const out = await onTransport(decodeTransportInputCore(raw["input"]), decodeTransportArchive(raw["archive"]));
  return canonicalizeJcs(encodeTransportResultCore(out.result, out.clientFiles));
}

async function handleControlFrame(raw: JcsObject, onControl: ControlHandler): Promise<string> {
  assertRpcFrameKeys(raw, ["kind", "verb", "payload", "permit_token"]);
  const verb = raw["verb"];
  if (typeof verb !== "string" || verb.length === 0)
    throw createCapcliError("E_CONTRACT_VIOLATION", "control verb must be a non-empty string", "caller");
  if (raw["payload"] === null)
    throw createCapcliError("E_CONTRACT_VIOLATION", "control payload must not be null; omit it instead", "caller");
  const payload = assertJcsObjectCore(raw["payload"] ?? {});
  const permitRaw = raw["permit_token"];
  if (permitRaw !== undefined && permitRaw !== null && typeof permitRaw !== "string")
    throw createCapcliError("E_CONTRACT_VIOLATION", "permit_token must be a string or null", "caller");
  const result = await onControl(verb, payload, typeof permitRaw === "string" ? permitRaw : undefined);
  return canonicalizeJcs({ state_modified: result.state_modified, data: result.data });
}

export function createDaemonRpcLineHandler(onTransport?: TransportHandler, onControl?: ControlHandler): (line: string) => Promise<string> {
  return async (line) => {
    const raw = assertJcsObjectCore(parseJcs(line));
    if (raw["kind"] === "transport" && onTransport !== undefined) return handleTransportFrame(raw, onTransport);
    if (raw["kind"] === "control" && onControl !== undefined) return handleControlFrame(raw, onControl);
    throw createCapcliError(
      "E_CONTRACT_VIOLATION",
      `unknown RPC frame kind ${JSON.stringify(raw["kind"])}; valid kinds: transport|control`,
      "caller",
    );
  };
}

export function startDaemonRpcListener(
  socketPath: string,
  onTransport?: (
    input: TransportInvocationInput,
    archive?: SourceArchive,
  ) => Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }>,
  onControl?: (verb: string, payload: JcsObject, permitToken: string | undefined) => Promise<RpcRemoteResult>,
): Promise<RpcServerHandle> {
  return startRpcSocketServerAdapter(socketPath, createDaemonRpcLineHandler(onTransport, onControl), formatRpcLineError, {
    createGate: createRpcGate,
    drainActive,
  });
}

export function startDaemonRpcHttpListener(
  addr: string,
  onLine: (line: string) => Promise<string>,
  opts?: RpcHttpOptions,
): Promise<RpcServerHandle> {
  return startRpcHttpServerAdapter(addr, onLine, formatRpcLineError, opts);
}

export function assertDaemonHttpBindPolicy(addr: string, opts?: RpcHttpOptions): void {
  assertRpcBindPolicyAdapter(addr, opts);
}

export function daemonBindHostnameIsLoopback(hostname: string): boolean {
  return rpcBindIsLoopbackAdapter(hostname);
}
