import { DIAGNOSTIC_CODES, type JcsObject, type JcsValue, type SourceArchive, createCapcliError, createDiagnostic, getDiagnosticExitCode } from "@capcli/protocol";
import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { decodeTransportArchive } from "./archive.wire";
import { decodeTransportInputCore } from "./sync-options.core";
import { assertJcsObjectCore } from "./sync-options.core";
import { mapTransportFailureCore, toRpcErrorLine } from "./error-map.core";
import type { CaughtFailure } from "./surface.types";
import {
  buildWireTransportEnvelopeCore,
  decodeTransportResultCore,
  encodeTransportResultCore,
  stripUndefinedArgsCore,
} from "./rpc-codec.core";
import { startRpcHttpServerAdapter, startRpcSocketServerAdapter } from "./rpc-server.adapter";
import { newTraceIdAdapter } from "./runtime.adapter";
import type { RpcServerHandle } from "./surface.types";

export interface RpcRemoteResult {
  readonly state_modified: boolean;
  readonly data: JcsValue;
}

const formatRpcLineError = (msg: string, code?: string): string => {
  const diagCode = code !== undefined ? DIAGNOSTIC_CODES.find((c) => c === code) : undefined;
  const failure: CaughtFailure =
    diagCode === undefined
      ? { kind: "other", message: msg }
      : { kind: "capcli", diagnostic: createDiagnostic(diagCode, msg, "engine"), exitCode: getDiagnosticExitCode(diagCode) };
  return canonicalizeJcs(toRpcErrorLine(mapTransportFailureCore(failure, newTraceIdAdapter())));
};

export function resolveDaemonBindSocket(stateDir: string, rpcAddr?: string): string {
  return rpcAddr ?? `${stateDir}/public/capcli.sock`;
}

export function stripUndefinedArgs(args: TransportInvocationInput["args"]): Record<string, JcsValue> {
  return stripUndefinedArgsCore(args);
}

export function buildWireTransportEnvelope(
  input: TransportInvocationInput,
  args: Record<string, JcsValue>,
  permitToken: string | undefined,
  sessionFromEnv: string | undefined,
  wireArchive: JcsObject,
): JcsObject {
  return buildWireTransportEnvelopeCore(input, args, permitToken, sessionFromEnv, wireArchive);
}

export function decodeTransportResult(raw: string): {
  readonly result: TransportInvocationResult;
  readonly clientFiles: Readonly<Record<string, string>>;
} {
  return decodeTransportResultCore(raw);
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
  return startRpcSocketServerAdapter(socketPath, createDaemonRpcLineHandler(onTransport, onControl), formatRpcLineError);
}

export function startDaemonRpcHttpListener(
  addr: string,
  onLine: (line: string) => Promise<string>,
): Promise<RpcServerHandle> {
  return startRpcHttpServerAdapter(addr, onLine, formatRpcLineError);
}
