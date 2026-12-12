import { type JcsObject, type JcsValue, UnimplementedError, createCapcliError } from "@capcli/protocol";
import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
import type {
  FrameKind,
  JsonObject,
  TransportApp,
  TransportErrorPayload,
  TransportExitCode,
  TransportInvocationInput,
  TransportInvocationOutcome,
  TransportInvocationResult,
} from "@dyffr/contracts";
import { assertJcsObjectCore, buildTransportCommandsCore, decodeTransportInputCore } from "./dyffr.core";
import { invokeRpcSocketAdapter, startRpcSocketServerAdapter } from "./rpc.adapter";
import { readEnvVarAdapter } from "./stdio.adapter";
import type { RpcServerHandle } from "./surface.types";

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
  if (endpoint.startsWith("ssh://")) throw new UnimplementedError("rpc.sshTransport");
  const encoded = canonicalizeJcs({ kind: "control", verb, payload, permit_token: permitToken ?? null });
  const record = assertJcsObjectCore(parseJcs(await invokeRpcSocketAdapter(endpoint, encoded)));
  return { state_modified: record["state_modified"] === true, data: record["data"] ?? {} };
}

function toTransportError(val: JcsValue | undefined): TransportErrorPayload | undefined {
  if (typeof val !== "object" || val === null || Array.isArray(val)) return undefined;
  const rec = val as JcsObject;
  return {
    code: typeof rec["code"] === "string" ? rec["code"] : "E_IO_UPSTREAM",
    retryable: rec["retryable"] === true,
    trace_id: typeof rec["trace_id"] === "string" ? rec["trace_id"] : "",
    hint: typeof rec["hint"] === "string" ? rec["hint"] : "",
  };
}

function toTransportResult(raw: string): TransportInvocationResult {
  const obj = assertJcsObjectCore(parseJcs(raw));
  if (
    obj["outcome"] !== "OK" &&
    obj["outcome"] !== "CONFLICT" &&
    obj["outcome"] !== "GATE_TIMEOUT" &&
    obj["outcome"] !== "AMBIGUOUS_COMMIT" &&
    obj["outcome"] !== "ERROR"
  ) {
    throw createCapcliError("E_IO_UPSTREAM", "invalid RPC transport response");
  }
  const entitiesRaw = obj["renderEntities"];
  const renderEntities: readonly JsonObject[] | undefined = Array.isArray(entitiesRaw)
    ? (entitiesRaw as readonly JcsValue[]).filter((e): e is JsonObject => typeof e === "object" && e !== null && !Array.isArray(e))
    : undefined;
  const codeRaw = obj["exitCode"];
  const exitCode = codeRaw === 4 || codeRaw === 5 || codeRaw === 6 || codeRaw === 0 ? (codeRaw as TransportExitCode) : 1;
  const frameRaw = obj["frame"];
  const frameRec = typeof frameRaw === "object" && frameRaw !== null && !Array.isArray(frameRaw) ? (frameRaw as JcsObject) : undefined;
  return {
    outcome: obj["outcome"] as TransportInvocationOutcome,
    exitCode,
    error: toTransportError(obj["error"]),
    renderEntities,
    frame:
      frameRec === undefined
        ? undefined
        : {
            kind: frameRec["kind"] === "unchanged" || frameRec["kind"] === "delta" ? (frameRec["kind"] as FrameKind) : "snapshot",
            token: typeof frameRec["token"] === "string" ? frameRec["token"] : null,
            text: typeof frameRec["text"] === "string" ? frameRec["text"] : "",
            json: typeof frameRec["json"] === "string" ? frameRec["json"] : "{}",
          },
  };
}

export function createRemoteTransportApp(endpoint: string, permitToken: string | undefined): TransportApp {
  return {
    name: "capcli",
    version: 1,
    capabilities: { baseline: true, merkle: true, wal: false, gate: false },
    commands: buildTransportCommandsCore(),
    invoke: async (input: TransportInvocationInput): Promise<TransportInvocationResult> => {
      if (endpoint.startsWith("ssh://")) throw new UnimplementedError("rpc.sshTransport");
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
