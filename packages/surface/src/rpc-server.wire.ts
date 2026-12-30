import {
  type CaughtFailure,
  DiagCode,
  type JcsObject,
  type RpcErrorPayload,
  type RpcRemoteResult,
  type SourceArchive,
  type TransportInvocationResult,
  assertClosedKeys,
  assertJcsObject,
  canonicalizeJcs,
  createCapcliError,
  createDiagnostic,
  encodeTransportResult,
  findDiagnosticCode,
  getDiagnosticExitCode,
  mapTransportFailure,
  parseJcs,
  toRpcErrorLine,
} from "@capcli/protocol";
import { decodeTransportArchive, joinPath, newTraceId } from "@capcli/runtime";
import type { TransportInvocationInput } from "@dyffr/contracts";
import { startRpcHttpServer } from "./rpc-http.wire.js";
import { startRpcSocketServer } from "./rpc-socket.wire.js";
import type { RpcHttpOptions, RpcLineHandler, RpcServerHandle } from "./surface.types.js";
import { decodeTransportInput } from "./sync.core.js";

const formatRpcLineError = (error: RpcErrorPayload): string => {
  const diagCode = findDiagnosticCode(error.code);
  const failure: CaughtFailure =
    diagCode === undefined
      ? { kind: "other", message: error.message }
      : {
          kind: "capcli",
          diagnostic: createDiagnostic({ code: diagCode, remedy: error.message, culprit: "engine", retryable: error.retryable }),
          exitCode: getDiagnosticExitCode(diagCode),
        };
  return canonicalizeJcs(toRpcErrorLine(mapTransportFailure(failure, error.trace_id ?? newTraceId())));
};

export function resolveDaemonBindSocket(stateDir: string, rpcAddr?: string): string {
  return rpcAddr ?? joinPath(stateDir, "public", "capcli.sock");
}

export type RpcTransportHandler<Bound extends readonly unknown[] = readonly []> = (
  input: TransportInvocationInput,
  archive: SourceArchive | undefined,
  ...rest: [...Bound, peerUid: number | null]
) => Promise<{ readonly result: TransportInvocationResult; readonly clientFiles?: Readonly<Record<string, string>> | undefined }>;
export type RpcControlHandler<Bound extends readonly unknown[] = readonly [], Result = RpcRemoteResult> = (
  verb: string,
  payload: JcsObject,
  permitToken: string | undefined,
  ...rest: [...Bound, peerUid: number | null]
) => Promise<Result>;

export function trustedUidFromPeer(peerUid: number | null | undefined): number | undefined {
  return peerUid ?? undefined;
}

async function handleTransportFrame(raw: JcsObject, onTransport: RpcTransportHandler, peerUid: number | null): Promise<string> {
  assertClosedKeys(raw, ["kind", "input", "archive"], `RPC ${String(raw["kind"])} frame`, {
    code: DiagCode.E_CONTRACT_VIOLATION,
  });
  if (raw["input"] === undefined || raw["input"] === null)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "transport input must be an object", culprit: "caller" });
  const out = await onTransport(decodeTransportInput(raw["input"]), decodeTransportArchive(raw["archive"]), peerUid);
  return canonicalizeJcs(encodeTransportResult(out.result, out.clientFiles));
}

async function handleControlFrame(raw: JcsObject, onControl: RpcControlHandler, peerUid: number | null): Promise<string> {
  assertClosedKeys(raw, ["kind", "verb", "payload", "permit_token"], `RPC ${String(raw["kind"])} frame`, {
    code: DiagCode.E_CONTRACT_VIOLATION,
  });
  const verb = raw["verb"];
  if (typeof verb !== "string" || verb.length === 0)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "control verb must be a non-empty string", culprit: "caller" });
  if (raw["payload"] === null)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: "control payload must not be null; omit it instead",
      culprit: "caller",
    });
  const payload = assertJcsObject(raw["payload"] ?? {});
  const permitRaw = raw["permit_token"];
  if (permitRaw !== undefined && permitRaw !== null && typeof permitRaw !== "string")
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "permit_token must be a string or null", culprit: "caller" });
  const result = await onControl(verb, payload, typeof permitRaw === "string" ? permitRaw : undefined, peerUid);
  return canonicalizeJcs({ state_modified: result.state_modified, data: result.data });
}

export function createDaemonRpcLineHandler(onTransport?: RpcTransportHandler, onControl?: RpcControlHandler): RpcLineHandler {
  return async (line, peerUid) => {
    const raw = assertJcsObject(parseJcs(line));
    if (raw["kind"] === "transport" && onTransport !== undefined) return handleTransportFrame(raw, onTransport, peerUid);
    if (raw["kind"] === "control" && onControl !== undefined) return handleControlFrame(raw, onControl, peerUid);
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unknown RPC frame kind ${JSON.stringify(raw["kind"])}; valid kinds: transport|control`,
      culprit: "caller",
    });
  };
}

export function startDaemonRpcListener(
  socketPath: string,
  onTransport?: RpcTransportHandler,
  onControl?: RpcControlHandler,
): Promise<RpcServerHandle> {
  return startRpcSocketServer(socketPath, createDaemonRpcLineHandler(onTransport, onControl), formatRpcLineError);
}

export function startDaemonRpcHttpListener(addr: string, onLine: RpcLineHandler, opts?: RpcHttpOptions): Promise<RpcServerHandle> {
  return startRpcHttpServer(addr, onLine, formatRpcLineError, opts);
}
