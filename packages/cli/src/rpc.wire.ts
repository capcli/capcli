import { type JcsObject, type JcsValue, createCapcliError } from "@capcli/protocol";
import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
import { isJcsObject } from "@capcli/sdk";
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
import { assertJcsObjectCore, decodeTransportInputCore } from "./dyffr.core";
import { invokeRpcSocketAdapter, startRpcSocketServerAdapter } from "./rpc.adapter";
import { readEnvVarAdapter } from "./stdio.adapter";
import type { RpcServerHandle } from "./surface.types";
import { buildTransportCommandsCore } from "./transport-commands.core";
import { rejectUnimplementedCore } from "./unimplemented.core";

interface RpcRemoteResult {
  readonly state_modified: boolean;
  readonly data: JcsValue;
}

export function resolveRpcEndpoint(stateDir: string, envEndpoint?: string, rootEndpoint?: string): string {
  const fromEnv = readEnvVarAdapter("CAPCLI_ENDPOINT");
  return envEndpoint ?? fromEnv ?? rootEndpoint ?? `${stateDir}/public/capcli.sock`;
}

export async function invokeRpcControlVerb(
  endpoint: string,
  verb: string,
  payload: JcsObject,
  permitToken?: string,
): Promise<RpcRemoteResult> {
  if (endpoint.startsWith("ssh://")) rejectUnimplementedCore("rpc.sshTransport");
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

function isRenderEntity(value: JcsValue): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
  const renderEntities: readonly JsonObject[] | undefined = Array.isArray(entitiesRaw) ? entitiesRaw.filter(isRenderEntity) : undefined;
  return {
    outcome: obj["outcome"],
    exitCode: isTransportExitCode(obj["exitCode"]) ? obj["exitCode"] : 1,
    error: toTransportError(obj["error"] ?? null),
    renderEntities,
    frame: toTransportFrame(obj["frame"] ?? null),
  };
}

export function createRemoteTransportApp(endpoint: string, permitToken: string | undefined): TransportApp {
  return {
    name: "capcli",
    version: 1,
    capabilities: { baseline: true, merkle: true, wal: false, gate: false },
    commands: buildTransportCommandsCore(),
    invoke: async (input: TransportInvocationInput): Promise<TransportInvocationResult> => {
      if (endpoint.startsWith("ssh://")) rejectUnimplementedCore("rpc.sshTransport");
      const line = JSON.stringify({
        kind: "transport",
        input: {
          command: input.command,
          args: input.args,
          headers: input.headers ?? {},
          sync: input.sync,
          traceId: input.traceId,
          authHeader: input.authHeader ?? permitToken ?? null,
        },
      });
      return toTransportResult(await invokeRpcSocketAdapter(endpoint, line));
    },
  };
}

export function startDaemonRpcListener(
  socketPath: string,
  onTransport?: (input: TransportInvocationInput) => Promise<TransportInvocationResult>,
  onControl?: (verb: string, payload: JcsObject, permitToken: string | undefined) => Promise<RpcRemoteResult>,
): Promise<RpcServerHandle> {
  return startRpcSocketServerAdapter(socketPath, async (line) => {
    const raw = assertJcsObjectCore(parseJcs(line));
    if (raw["kind"] === "transport" && onTransport !== undefined) {
      return JSON.stringify(await onTransport(decodeTransportInputCore(raw["input"])));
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
