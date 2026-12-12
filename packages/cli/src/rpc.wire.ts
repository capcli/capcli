import type { EngineStoreHandle } from "@capcli/engine";
import type { JcsValue } from "@capcli/protocol";
import { canonicalizeJcs, parseJcs } from "@capcli/sdk";
import { narrowJcsRecordCore } from "./jcs-record.core";
import { invokeRpcSocketAdapter, startRpcSocketServerAdapter } from "./rpc.adapter";
import { readEnvVarAdapter } from "./stdio.adapter";
import type { CapcliVerb, RpcFrame, RpcServerHandle, VerbResult } from "./surface.types";

const RPC_VERBS: Readonly<Record<string, CapcliVerb>> = {
  init: "init",
  status: "status",
  inspect: "inspect",
  query: "query",
  emit: "emit",
  verify: "verify",
  apply: "apply",
  permit: "permit",
  data: "data",
  up: "up",
  down: "down",
  mcp: "mcp",
};

interface RpcRemoteResult {
  readonly state_modified: boolean;
  readonly data: JcsValue;
}

export function resolveRpcEndpoint(cliEnv?: string, envEndpoint?: string, rootEndpoint?: string): string {
  const fromEnv = cliEnv !== undefined ? readEnvVarAdapter(cliEnv) : undefined;
  return envEndpoint ?? fromEnv ?? rootEndpoint ?? ".capcli/public/capcli.sock";
}

function decodeRpcResult(raw: string): RpcRemoteResult {
  const record = narrowJcsRecordCore(parseJcs(raw));
  return { state_modified: record["state_modified"] === true, data: record["data"] ?? {} };
}

export async function invokeRpcVerb(endpoint: string, frame: RpcFrame, permitToken?: string): Promise<RpcRemoteResult> {
  const payload = canonicalizeJcs({
    verb: frame.verb,
    payload: frame.payload,
    scope_key: frame.scopeKey ?? null,
    intent: frame.intent ?? null,
    permit_token: permitToken ?? null,
  });
  return decodeRpcResult(await invokeRpcSocketAdapter(endpoint, payload));
}

export function startDaemonRpcListener(
  _store: EngineStoreHandle,
  socketPath: string,
  _httpsAddr?: string,
  onFrame?: (frame: RpcFrame) => Promise<VerbResult>,
): Promise<RpcServerHandle> {
  return startRpcSocketServerAdapter(socketPath, async (line) => {
    const raw = narrowJcsRecordCore(parseJcs(line));
    if (onFrame === undefined) {
      return canonicalizeJcs({ state_modified: false, data: {} });
    }
    const rawVerb = raw["verb"];
    const verb = RPC_VERBS[typeof rawVerb === "string" ? rawVerb : ""] ?? "status";
    const payload = narrowJcsRecordCore(raw["payload"] ?? {});
    const scopeKey = typeof raw["scope_key"] === "string" ? raw["scope_key"] : undefined;
    const intent = typeof raw["intent"] === "string" ? raw["intent"] : undefined;
    const result = await onFrame({ verb, payload, scopeKey, intent });
    return canonicalizeJcs({ state_modified: result.stateModified, data: result.data });
  });
}
