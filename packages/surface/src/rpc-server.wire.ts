import { decodeTransportArchive, encodeTransportResult, mapTransportFailure, toRpcErrorLine } from "@capcli/client";
import type { CaughtFailure } from "@capcli/client";
import { DiagCode } from "@capcli/protocol";
import {
  type JcsObject,
  type RpcRemoteResult,
  type SourceArchive,
  assertClosedKeys,
  canonicalizeJcs,
  createCapcliError,
  createDiagnostic,
  findDiagnosticCode,
  getDiagnosticExitCode,
  parseJcs,
} from "@capcli/protocol";
import { assertJcsObject } from "@capcli/protocol";
import { newTraceId } from "@capcli/runtime";
import type { TransportInvocationInput, TransportInvocationResult } from "@dyffr/contracts";
import { assertRpcBindPolicyAdapter, createRpcGate, drainActive, startRpcHttpServerAdapter } from "./rpc-http.adapter.js";
import { startRpcSocketServerAdapter } from "./rpc-socket.adapter.js";
import type { RpcHttpOptions } from "./surface.types.js";
import type { RpcServerHandle } from "./surface.types.js";
import { decodeTransportInput } from "./sync-options.core.js";

export type { RpcRemoteResult } from "@capcli/protocol";

const formatRpcLineError = (msg: string, code?: string): string => {
  const diagCode = code !== undefined ? findDiagnosticCode(code) : undefined;
  const failure: CaughtFailure =
    diagCode === undefined
      ? { kind: "other", message: msg }
      : {
          kind: "capcli",
          diagnostic: createDiagnostic({ code: diagCode, remedy: msg, culprit: "engine" }),
          exitCode: getDiagnosticExitCode(diagCode),
        };
  return canonicalizeJcs(toRpcErrorLine(mapTransportFailure(failure, newTraceId())));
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
  assertClosedKeys(raw, allowed, `RPC ${String(raw["kind"])} frame`, (msg) => {
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: msg, culprit: "caller" });
  });
}

async function handleTransportFrame(raw: JcsObject, onTransport: TransportHandler): Promise<string> {
  assertRpcFrameKeys(raw, ["kind", "input", "archive"]);
  if (raw["input"] === undefined || raw["input"] === null)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "transport input must be an object", culprit: "caller" });
  const out = await onTransport(decodeTransportInput(raw["input"]), decodeTransportArchive(raw["archive"]));
  return canonicalizeJcs(encodeTransportResult(out.result, out.clientFiles));
}

async function handleControlFrame(raw: JcsObject, onControl: ControlHandler): Promise<string> {
  assertRpcFrameKeys(raw, ["kind", "verb", "payload", "permit_token"]);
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
  const result = await onControl(verb, payload, typeof permitRaw === "string" ? permitRaw : undefined);
  return canonicalizeJcs({ state_modified: result.state_modified, data: result.data });
}

export function createDaemonRpcLineHandler(onTransport?: TransportHandler, onControl?: ControlHandler): (line: string) => Promise<string> {
  return async (line) => {
    const raw = assertJcsObject(parseJcs(line));
    if (raw["kind"] === "transport" && onTransport !== undefined) return handleTransportFrame(raw, onTransport);
    if (raw["kind"] === "control" && onControl !== undefined) return handleControlFrame(raw, onControl);
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unknown RPC frame kind ${JSON.stringify(raw["kind"])}; valid kinds: transport|control`,
      culprit: "caller",
    });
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
