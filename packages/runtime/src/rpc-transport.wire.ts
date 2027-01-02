import {
  DiagCode,
  type DiagnosticCode,
  FROZEN_LIMITS,
  type JcsObject,
  type JcsValue,
  assertClosedKeys,
  assertJcsObject,
  canonicalizeJcs,
  createCapcliError,
  decodeUtf8Lossy,
  errorOfRpcPayload,
  extractErrCode,
  ioAmbiguousError,
  isJcsObject,
  normalizeRpcAddrCore,
  parseJcs,
  socketEndpointPath,
  stripBearerPrefix,
  txnTimeoutError,
  utf8Bytes,
} from "@capcli/protocol";
import { operatorHttpRequest } from "./http-client.adapter.js";
import { UnixSocketRequestError, unixSocketRequest } from "./ipc-transport.wire.js";
import { readEnvMap } from "./process.adapter.js";
import { loadTlsEnv } from "./tls.wire.js";

export interface RpcTransportOptions {
  readonly timeout_ms?: number | undefined;
  readonly wait_deadline?: boolean | undefined;
  readonly auth_token?: string | undefined;
}

export interface RpcControlOptions extends RpcTransportOptions {
  readonly permit_token?: string | undefined;
}

export interface RpcControlResult {
  readonly state_modified: boolean;
  readonly data: JcsObject;
}

const rpcFail = (code: DiagnosticCode, remedy: string, retryable?: boolean) =>
  createCapcliError({ code, remedy, culprit: "engine", ...(retryable !== undefined ? { retryable } : {}) });
const CONNECT_CODES: readonly string[] = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"];
const resolveTimeoutMs = (opts: RpcTransportOptions | undefined): number => opts?.timeout_ms ?? FROZEN_LIMITS.RPC_TIMEOUT_MS;

function mapRpcHttpError(endpoint: string, err: unknown, opts: RpcTransportOptions | undefined, timeout_ms: number): Error {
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
  let parsed: JcsValue;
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

export async function invokeRpcHttp(endpoint: string, lineJson: string, opts?: RpcTransportOptions): Promise<string> {
  const timeoutMs = resolveTimeoutMs(opts);
  const permit_token = opts?.auth_token ?? framePermitToken(lineJson);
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
      headers: { "content-type": "application/json", ...(permit_token !== undefined ? { authorization: `Bearer ${permit_token}` } : {}) },
      body: lineJson,
      redirect: "error",
      timeout_ms: timeoutMs,
      max_bytes: FROZEN_LIMITS.MAX_RPC_BYTES,
      overflow_message: "rpc response exceeds 16MB",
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

export async function invokeRpcUnix(endpoint: string, lineJson: string, opts?: RpcTransportOptions): Promise<string> {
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

export async function invokeRpcLine(endpoint: string, lineJson: string, opts?: RpcTransportOptions): Promise<string> {
  const normalized = normalizeRpcAddrCore(endpoint, { allow_https: true });
  return normalized.startsWith("https://") || normalized.startsWith("http://")
    ? invokeRpcHttp(normalized, lineJson, opts)
    : invokeRpcUnix(normalized, lineJson, opts);
}

export async function invokeRpcControl(
  endpoint: string,
  verb: string,
  payload: JcsObject,
  opts?: RpcControlOptions,
): Promise<RpcControlResult> {
  const raw = await invokeRpcLine(
    endpoint,
    canonicalizeJcs({ kind: "control", verb, payload, permit_token: opts?.permit_token ?? null }),
    opts,
  );
  let record: JcsObject;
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
