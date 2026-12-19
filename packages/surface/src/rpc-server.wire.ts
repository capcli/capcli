import { type JcsObject, type JcsValue, type SourceArchive, createCapcliError } from "@capcli/protocol";
import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { decodeTransportArchive } from "./archive.wire";
import { assertJcsObjectCore, decodeTransportInputCore } from "./dyffr.core";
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

const formatRpcLineError = (msg: string, code = "E_CONTRACT_VIOLATION", retryable = false): string =>
  canonicalizeJcs({
    outcome: "ERROR",
    exitCode: 1,
    error: { code, retryable, trace_id: newTraceIdAdapter(), hint: msg },
  });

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
  return startRpcSocketServerAdapter(socketPath, createDaemonRpcLineHandler(onTransport, onControl), formatRpcLineError);
}

export function startDaemonRpcHttpListener(
  addr: string,
  onLine: (line: string, peerUid?: number) => Promise<string>,
): Promise<RpcServerHandle> {
  return startRpcHttpServerAdapter(addr, onLine, formatRpcLineError);
}
