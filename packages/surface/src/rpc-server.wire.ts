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

export function createDaemonRpcLineHandler(
  onTransport?: (
    input: TransportInvocationInput,
    archive?: SourceArchive,
  ) => Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }>,
  onControl?: (verb: string, payload: JcsObject, permitToken: string | undefined) => Promise<RpcRemoteResult>,
): (line: string) => Promise<string> {
  return async (line) => {
    const raw = assertJcsObjectCore(parseJcs(line));
    if (raw["kind"] === "transport" && onTransport !== undefined) {
      const out = await onTransport(decodeTransportInputCore(raw["input"]), decodeTransportArchive(raw["archive"]));
      return canonicalizeJcs(encodeTransportResultCore(out.result, out.clientFiles));
    }
    if (raw["kind"] === "control" && onControl !== undefined) {
      const verb = typeof raw["verb"] === "string" ? raw["verb"] : "";
      const payload = assertJcsObjectCore(raw["payload"] ?? {});
      const permitToken = typeof raw["permit_token"] === "string" ? raw["permit_token"] : undefined;
      const result = await onControl(verb, payload, permitToken);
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
