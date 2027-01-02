import {
  CapcliDomainError,
  DiagCode,
  type DiagnosticCode,
  FROZEN_LIMITS,
  type JcsObject,
  type RpcRemoteResult,
  type TransportInvocationResult,
  assertClosedKeys,
  assertJcsObject,
  canonicalizeJcs,
  classifyErrorInstance,
  createCapcliError,
  decodeUtf8Lossy,
  errorOfRpcPayload,
  extractErrCode,
  ioAmbiguousError,
  isJcsObject,
  mapTransportFailure,
  normalizeRpcAddrCore,
  parseJcs,
  parseRootConfig,
  socketEndpointPath,
  stripBearerPrefix,
  txnTimeoutError,
  utf8Bytes,
} from "@capcli/protocol";
import {
  UnixSocketRequestError,
  encodeBase64,
  loadTlsEnv,
  newTraceId,
  operatorHttpRequest,
  readEnvMap,
  readEnvVar,
  readOptionalTextFile,
  unixSocketRequest,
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

const resolveTimeoutMs = (opts: RpcInvokeOptions | undefined): number => opts?.timeout_ms ?? FROZEN_LIMITS.RPC_TIMEOUT_MS;
const CONNECT_CODES: readonly string[] = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"];

function mapRpcHttpError(endpoint: string, err: unknown, opts: RpcInvokeOptions | undefined, timeout_ms: number): Error {
  if (err instanceof Error && err.name === "CapcliDomainError") return err;
  const phase = err instanceof Error && "phase" in err ? err.phase : undefined;
  const cause = err instanceof Error && "cause" in err && err.cause instanceof Error ? err.cause : undefined;
  if (phase === "body") return ioAmbiguousError(`rpc connection to ${endpoint} lost while reading response; outcome unknown`);
  const error = cause ?? (err instanceof Error ? err : new Error("unknown rpc transport error"));
  if (opts?.wait_deadline === true && (error.name === "TimeoutError" || error.name === "AbortError"))
    return txnTimeoutError(`emit --wait exceeded client deadline ${timeout_ms}ms; signal may still settle; inspect corr before retry`);
  const code = extractErrCode(error) ?? extractErrCode(error.cause);
  if (code !== undefined && CONNECT_CODES.includes(code))
    return rpcFail(DiagCode.E_IO_UPSTREAM, `rpc endpoint ${endpoint} unreachable; request not sent; safe to retry`, true);
  const detail = `${error.message} ${error.cause instanceof Error ? error.cause.message : ""}`;
  if (/cert|tls|ssl|self.signed|unable to verify|handshake/i.test(detail) || (code !== undefined && /CERT|TLS|SSL/.test(code)))
    return rpcFail(
      DiagCode.E_IO_UPSTREAM,
      `rpc TLS to ${endpoint} failed; request not sent; for a self-signed daemon certificate set CAPCLI_RPC_CA to the CA PEM file (CAPCLI_RPC_CERT/CAPCLI_RPC_KEY for mTLS client identity): ${detail.trim()}`,
      false,
    );
  return ioAmbiguousError(`rpc connection to ${endpoint} lost after request was sent; outcome unknown: ${error.message}`);
}

const framePermitToken = (lineJson: string): string | undefined => {
  let parsed: ReturnType<typeof parseJcs>;
  try {
    parsed = parseJcs(lineJson);
  } catch {
    return undefined;
  }
  if (!isJcsObject(parsed)) return undefined;
  if (typeof parsed["permit_token"] === "string" && parsed["permit_token"].length > 0) return stripBearerPrefix(parsed["permit_token"]);
  const input = parsed["input"];
  if (!isJcsObject(input)) return undefined;
  if (typeof input["auth_header"] === "string" && input["auth_header"].length > 0) return stripBearerPrefix(input["auth_header"]);
  const args = input["args"];
  if (isJcsObject(args) && typeof args["permit"] === "string" && args["permit"].length > 0) return args["permit"];
  return undefined;
};

export async function invokeHttpRpc(endpoint: string, lineJson: string, opts?: RpcInvokeOptions): Promise<string> {
  const timeoutMs = resolveTimeoutMs(opts);
  const permitToken = framePermitToken(lineJson);
  const tls = endpoint.startsWith("https://")
    ? loadTlsEnv(
        readEnvMap(),
        { cert: "CAPCLI_RPC_CERT", key: "CAPCLI_RPC_KEY", ca: "CAPCLI_RPC_CA" },
        {
          pairMessage: "CAPCLI_RPC_CERT and CAPCLI_RPC_KEY must be set together for mTLS",
          allowCaOnly: true,
          materialize: true,
          errorDetail: true,
        },
      )
    : undefined;
  let status: number;
  let ok: boolean;
  let body: string;
  try {
    const res = await operatorHttpRequest({
      url: endpoint,
      method: "POST",
      headers: { "content-type": "application/json", ...(permitToken !== undefined ? { authorization: `Bearer ${permitToken}` } : {}) },
      body: lineJson,
      redirect: "error",
      timeoutMs,
      maxBytes: FROZEN_LIMITS.MAX_RPC_BYTES,
      overflowMessage: "rpc response exceeds 16MB",
      ...(tls !== undefined ? { tls } : {}),
    });
    status = res.status;
    ok = res.ok;
    body = decodeUtf8Lossy(res.body).trim();
  } catch (err) {
    throw mapRpcHttpError(endpoint, err, opts, timeoutMs);
  }
  let typedError = false;
  try {
    const parsed = parseJcs(body);
    typedError = isJcsObject(parsed) && typeof parsed["outcome"] === "string" && parsed["outcome"] !== "OK";
  } catch {
    typedError = false;
  }
  if (!ok && !typedError)
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `rpc endpoint ${endpoint} returned HTTP ${status}` });
  return body;
}

export async function invokeRpcUnixSocket(endpoint: string, lineJson: string, opts?: RpcInvokeOptions): Promise<string> {
  const timeoutMs = resolveTimeoutMs(opts);
  let raw: Uint8Array;
  try {
    raw = await unixSocketRequest(socketEndpointPath(endpoint) ?? endpoint, utf8Bytes(`${lineJson}\n`), {
      framing: "line",
      timeoutMs,
      connectTimeoutMs: FROZEN_LIMITS.RPC_CONNECT_TIMEOUT_MS,
      maxBytes: FROZEN_LIMITS.MAX_RPC_BYTES,
    });
  } catch (err) {
    if (!(err instanceof UnixSocketRequestError)) throw err;
    const detail = err.cause.message;
    switch (err.phase) {
      case "connect_timeout":
        throw rpcFail(
          DiagCode.E_IO_UPSTREAM,
          `rpc endpoint ${endpoint} connect timed out after ${FROZEN_LIMITS.RPC_CONNECT_TIMEOUT_MS}ms; request not sent; safe to retry`,
          true,
        );
      case "timeout":
        if (!err.opened)
          throw rpcFail(DiagCode.E_IO_UPSTREAM, `rpc endpoint ${endpoint} timed out before connect; request not sent; safe to retry`, true);
        if (opts?.wait_deadline === true)
          throw txnTimeoutError(`emit --wait exceeded client deadline ${timeoutMs}ms; signal may still settle; inspect corr before retry`);
        throw ioAmbiguousError(`rpc connection to ${endpoint} timed out after request was sent; outcome unknown`);
      case "connect_error":
        throw rpcFail(DiagCode.E_IO_UPSTREAM, `rpc endpoint ${endpoint} unreachable; request not sent; safe to retry: ${detail}`, true);
      case "write_error":
        throw ioAmbiguousError(`rpc connection to ${endpoint} failed during write: ${detail} after request was sent; outcome unknown`);
      case "closed":
        throw ioAmbiguousError(`rpc connection to ${endpoint} closed with empty response after request was sent; outcome unknown`);
      case "overflow":
        throw createCapcliError({ code: DiagCode.E_EGRESS_OVERFLOW, remedy: "rpc response exceeds 16MB" });
      default:
        throw ioAmbiguousError(`rpc connection to ${endpoint} errored: ${detail} after request was sent; outcome unknown`);
    }
  }
  const body = decodeUtf8Lossy(raw).trim();
  if (body.length === 0)
    throw ioAmbiguousError(`rpc connection to ${endpoint} closed with empty response after request was sent; outcome unknown`);
  return body;
}

export async function invokeRpcSocket(endpoint: string, lineJson: string, opts?: RpcInvokeOptions): Promise<string> {
  const normalized = normalizeRpcAddrCore(endpoint, { allow_https: true });
  return normalized.startsWith("https://") || normalized.startsWith("http://")
    ? invokeHttpRpc(normalized, lineJson, opts)
    : invokeRpcUnixSocket(normalized, lineJson, opts);
}

export async function invokeRpcControlVerb(
  endpoint: string,
  verb: string,
  payload: JcsObject,
  permit_token?: string,
): Promise<RpcRemoteResult> {
  const raw = await invokeRpcSocket(endpoint, canonicalizeJcs({ kind: "control", verb, payload, permit_token: permit_token ?? null }));
  let record: ReturnType<typeof assertJcsObject>;
  try {
    record = assertJcsObject(parseJcs(raw));
  } catch {
    throw rpcFail(DiagCode.E_IO_UPSTREAM, "invalid RPC control response: response is not a JSON object");
  }
  try {
    assertClosedKeys(
      record,
      ["outcome", "exit_code", "error", "frame", "render_entities", "client_files", "state_modified", "data"],
      "rpc control response",
      {
        code: DiagCode.E_IO_UPSTREAM,
      },
    );
  } catch (err) {
    throw rpcFail(DiagCode.E_IO_UPSTREAM, `invalid RPC control response: ${err instanceof Error ? err.message : "unknown keys"}`);
  }
  if (record["outcome"] !== undefined) {
    if (record["outcome"] === "OK")
      throw rpcFail(DiagCode.E_IO_UPSTREAM, "invalid RPC control response: OK outcome without control payload");
    throw errorOfRpcPayload(record["error"]);
  }
  if (record["error"] !== undefined || typeof record["state_modified"] !== "boolean" || !isJcsObject(record["data"]))
    throw rpcFail(DiagCode.E_IO_UPSTREAM, "invalid RPC control response: missing state_modified/data");
  return { state_modified: record["state_modified"], data: record["data"] };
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
