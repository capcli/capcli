import {
  CapcliDomainError,
  DiagCode,
  type DiagnosticCode,
  type JcsObject,
  type RpcRemoteResult,
  type TransportInvocationResult,
  classifyErrorInstance,
  createCapcliError,
  isJcsObject,
  mapTransportFailure,
  normalizeRpcAddrCore,
  parseJcs,
  parseRootConfig,
} from "@capcli/protocol";
import {
  encodeBase64,
  invokeRpcControl,
  invokeRpcHttp,
  invokeRpcLine,
  invokeRpcUnix,
  newTraceId,
  readEnvVar,
  readOptionalTextFile,
} from "@capcli/runtime";
import type { TransportInvocationInput } from "@dyffr/contracts";
import type { RpcInvokeOptions } from "./client.types.js";

export const RPC_WAIT_TIMEOUT_MS = 15_000;
const rpcFail = (code: DiagnosticCode, remedy: string, retryable?: boolean): CapcliDomainError =>
  createCapcliError({ code, remedy, culprit: "engine", ...(retryable !== undefined ? { retryable } : {}) });
export const READ_ONLY_COMMANDS: readonly string[] = ["status", "query", "inspect", "help"];

export function mapSurfaceFailure(error: Error | null, trace_id: string): TransportInvocationResult {
  if (error === null) return mapTransportFailure({ kind: "other", message: "unknown error" }, trace_id);
  return mapTransportFailure(classifyErrorInstance(error, error.message), trace_id);
}

export const isDryRunInput = (input: TransportInvocationInput): boolean =>
  input.args["dry_run"] === true || input.headers?.["x-capcli-dry_run"] === "1" || input.headers?.["x-capcli-dry_run"] === "true";

const corrOfInput = (input: TransportInvocationInput): string | undefined => {
  const fromArgs = input.args["corr"];
  if (typeof fromArgs === "string" && fromArgs.length > 0) return fromArgs;
  const fromHeader = input.headers?.["x-capcli-corr"];
  return typeof fromHeader === "string" && fromHeader.length > 0 ? fromHeader : undefined;
};

export function withClientCorrId(input: TransportInvocationInput): TransportInvocationInput {
  if (input.command !== "emit" || isDryRunInput(input) || corrOfInput(input) !== undefined || input.args["replay_dlq"] !== undefined)
    return input;
  return { ...input, args: { ...input.args, corr: `corr_${newTraceId().replaceAll("-", "")}` } };
}

export function reconcileTransportFailure(error: Error | null, input: TransportInvocationInput): Error | null {
  if (!(error instanceof CapcliDomainError) || error.diagnostic.code !== DiagCode.E_IO_AMBIGUOUS) return error;
  if (READ_ONLY_COMMANDS.includes(input.command))
    return rpcFail(DiagCode.E_IO_UPSTREAM, `rpc connection lost during read-only ${input.command}; safe to retry`, true);
  const corr = corrOfInput(input);
  const dedup = typeof input.args["dedup_key"] === "string" && input.args["dedup_key"].length > 0 ? input.args["dedup_key"] : undefined;
  const check =
    corr !== undefined
      ? `reconcile corr_id ${corr} with capcli inspect ${corr} before any retry${dedup !== undefined ? `; retry only with the same --dedup-key ${dedup}` : ""}`
      : "reconcile daemon state with capcli status and capcli inspect ambiguous before any retry";
  return createCapcliError({
    code: DiagCode.E_IO_AMBIGUOUS,
    remedy: `unknown outcome: ${input.command} may have committed before the daemon connection was lost; do not retry blindly; ${check}`,
    culprit: "engine",
    next_command: corr !== undefined ? `capcli inspect ${corr}` : "capcli inspect ambiguous",
  });
}

function readWorkspaceEndpoint(workspace_dir?: string, env_name?: string): string | undefined {
  if (workspace_dir === undefined) return undefined;
  const cfg = parseRootConfig(readOptionalTextFile(`${workspace_dir}/.capcli-root`));
  if (cfg === null) return undefined;
  if (env_name !== undefined && cfg.profiles?.[env_name] !== undefined) return cfg.profiles[env_name];
  return cfg.endpoint;
}

const validatedEndpoint = (raw: string, source: string): string => {
  try {
    return normalizeRpcAddrCore(raw, { allow_https: true });
  } catch (err) {
    if (raw.startsWith("ssh://")) throw err;
    const detail = err instanceof CapcliDomainError ? err.diagnostic.remedy : String(err);
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `invalid ${source}: ${detail}`, culprit: "caller" });
  }
};

export function resolveRemoteEndpoint(
  explicit_endpoint?: string,
  workspace_dir?: string,
  env_name?: string,
  env?: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (explicit_endpoint !== undefined && explicit_endpoint.length > 0) return validatedEndpoint(explicit_endpoint, "--rpc-addr");
  const fromEnv = env !== undefined ? env["CAPCLI_ENDPOINT"] : readEnvVar("CAPCLI_ENDPOINT");
  if (fromEnv !== undefined) {
    if (fromEnv.length === 0)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: "CAPCLI_ENDPOINT is empty; set a valid endpoint or unset it",
        culprit: "caller",
      });
    return validatedEndpoint(fromEnv, "CAPCLI_ENDPOINT");
  }
  const fromRoot = readWorkspaceEndpoint(workspace_dir, env_name);
  return fromRoot === undefined ? undefined : validatedEndpoint(fromRoot, ".capcli-root endpoint");
}

export function resolveRpcEndpoint(state_dir: string, explicit_endpoint?: string, workspace_dir?: string, env_name?: string): string {
  const remote = resolveRemoteEndpoint(explicit_endpoint, workspace_dir, env_name);
  if (remote !== undefined) return remote;
  const discovery = readOptionalTextFile(`${state_dir}/public/daemon.json`);
  if (discovery !== null) {
    try {
      const parsed = parseJcs(discovery);
      if (isJcsObject(parsed) && typeof parsed["endpoint"] === "string" && parsed["endpoint"].length > 0)
        return validatedEndpoint(parsed["endpoint"], "daemon discovery endpoint");
    } catch {
      void 0;
    }
  }
  return `${state_dir}/public/capcli.sock`;
}

const transportOpts = (opts: RpcInvokeOptions | undefined) => ({ timeout_ms: opts?.timeout_ms, wait_deadline: opts?.wait_deadline });

export async function invokeHttpRpc(endpoint: string, lineJson: string, opts?: RpcInvokeOptions): Promise<string> {
  return invokeRpcHttp(endpoint, lineJson, transportOpts(opts));
}

export async function invokeRpcUnixSocket(endpoint: string, lineJson: string, opts?: RpcInvokeOptions): Promise<string> {
  return invokeRpcUnix(endpoint, lineJson, transportOpts(opts));
}

export async function invokeRpcSocket(endpoint: string, lineJson: string, opts?: RpcInvokeOptions): Promise<string> {
  return invokeRpcLine(endpoint, lineJson, transportOpts(opts));
}

export async function invokeRpcControlVerb(
  endpoint: string,
  verb: string,
  payload: JcsObject,
  permit_token?: string,
): Promise<RpcRemoteResult> {
  return invokeRpcControl(endpoint, verb, payload, { permit_token });
}

export async function uploadBlob(
  endpoint: string,
  token: string | undefined,
  scope_key: string | undefined,
  bytes: Uint8Array,
  mime?: string,
): Promise<string> {
  const res = await invokeRpcControlVerb(
    endpoint,
    "blob_put",
    { ...(scope_key !== undefined ? { scope_key } : {}), ...(mime !== undefined ? { mime } : {}), b64: encodeBase64(bytes) },
    token,
  );
  const sha = isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
  if (sha.length === 0)
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: "daemon returned empty blob sha256", culprit: "engine" });
  return sha;
}
