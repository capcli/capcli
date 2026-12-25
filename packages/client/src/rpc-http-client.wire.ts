import {
  DiagCode,
  FROZEN_LIMITS,
  createCapcliError,
  decodeUtf8Lossy,
  extractErrCode,
  isJcsObject,
  parseJcs,
  stripBearerPrefix,
} from "@capcli/protocol";
import {
  OperatorHttpError,
  type OperatorHttpTls,
  type TimerHandle,
  afterMs,
  connectSocket,
  loadTlsMaterial,
  operatorHttpRequest,
  readEnvMap,
  readTlsEnvValues,
} from "@capcli/runtime";
import { type RpcInvokeOptions, resolveRpcTimeoutMs, upstreamRetryable } from "./rpc-error.core.js";

async function preflightTcpConnect(endpoint: string): Promise<void> {
  const url = new URL(endpoint);
  const hostname = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  let timer: TimerHandle | undefined;
  try {
    const connect = connectSocket({ hostname, port, socket: { data: () => undefined, error: () => undefined } });
    const socket = await Promise.race([
      connect,
      new Promise<never>((_, rej) => {
        timer = afterMs(FROZEN_LIMITS.RPC_CONNECT_TIMEOUT_MS, () => {
          void connect.then(
            (sock) => sock.terminate(),
            () => undefined,
          );
          rej(
            upstreamRetryable(
              `rpc endpoint ${endpoint} connect timed out after ${FROZEN_LIMITS.RPC_CONNECT_TIMEOUT_MS}ms; request not sent; safe to retry`,
            ),
          );
        });
      }),
    ]);
    socket.terminate();
  } catch (err) {
    if (err instanceof Error && err.name === "CapcliDomainError") throw err;
    throw upstreamRetryable(
      `rpc endpoint ${endpoint} unreachable; request not sent; safe to retry: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    if (timer !== undefined) timer.cancel();
  }
}

const CONNECT_CODES: readonly string[] = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"];

const isTlsTransportError = (code: string | undefined, detail: string): boolean =>
  /cert|tls|ssl|self.signed|unable to verify|handshake/i.test(detail) || (code !== undefined && /CERT|TLS|SSL/.test(code));

const mapHttpTransportError = (endpoint: string, err: Error): Error => {
  const code = extractErrCode(err) ?? extractErrCode(err.cause);
  if (code !== undefined && CONNECT_CODES.includes(code))
    return upstreamRetryable(`rpc endpoint ${endpoint} unreachable; request not sent; safe to retry`);
  const detail = `${err.message} ${err.cause instanceof Error ? err.cause.message : ""}`;
  if (isTlsTransportError(code, detail)) {
    return createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `rpc TLS to ${endpoint} failed; request not sent; for a self-signed daemon certificate set CAPCLI_RPC_CA to the CA PEM file (CAPCLI_RPC_CERT/CAPCLI_RPC_KEY for mTLS client identity): ${detail.trim()}`,
      culprit: "engine",
      retryable: false,
    });
  }
  return createCapcliError({
    code: DiagCode.E_IO_AMBIGUOUS,
    remedy: `rpc connection to ${endpoint} lost after request was sent; outcome unknown: ${err.message}`,
    culprit: "engine",
  });
};

const framePermitToken = (lineJson: string): string | undefined => {
  let parsed: ReturnType<typeof parseJcs>;
  try {
    parsed = parseJcs(lineJson);
  } catch {
    return undefined;
  }
  if (!isJcsObject(parsed)) return undefined;
  if (typeof parsed["permit_token"] === "string" && parsed["permit_token"].length > 0) {
    return stripBearerPrefix(parsed["permit_token"]);
  }
  const input = parsed["input"];
  if (!isJcsObject(input)) return undefined;
  if (typeof input["authHeader"] === "string" && input["authHeader"].length > 0) return stripBearerPrefix(input["authHeader"]);
  const args = input["args"];
  if (isJcsObject(args) && typeof args["permit"] === "string" && args["permit"].length > 0) return args["permit"];
  return undefined;
};

const rpcClientTls = (endpoint: string): OperatorHttpTls | undefined => {
  if (!endpoint.startsWith("https://")) return undefined;
  const values = readTlsEnvValues(
    readEnvMap(),
    { cert: "CAPCLI_RPC_CERT", key: "CAPCLI_RPC_KEY", ca: "CAPCLI_RPC_CA" },
    { pairMessage: "CAPCLI_RPC_CERT and CAPCLI_RPC_KEY must be set together for mTLS", allowCaOnly: true },
  );
  if (values === undefined) return undefined;
  const material = (value: string | undefined, name: string): string | undefined =>
    value === undefined ? undefined : loadTlsMaterial(value, { label: name, errorDetail: true });
  const ca = material(values.ca, "CAPCLI_RPC_CA");
  const cert = material(values.cert, "CAPCLI_RPC_CERT");
  const key = material(values.key, "CAPCLI_RPC_KEY");
  return {
    ...(ca !== undefined ? { ca } : {}),
    ...(cert !== undefined ? { cert } : {}),
    ...(key !== undefined ? { key } : {}),
  };
};

const isTypedErrorBody = (body: string): boolean => {
  try {
    const parsed = parseJcs(body);
    return isJcsObject(parsed) && typeof parsed["outcome"] === "string" && parsed["outcome"] !== "OK";
  } catch {
    return false;
  }
};

const mapInvokeHttpError = (endpoint: string, err: Error | null, opts: RpcInvokeOptions | undefined, timeoutMs: number): Error => {
  const error = err ?? new Error("unknown rpc transport error");
  if (opts?.waitDeadline === true && (error.name === "TimeoutError" || error.name === "AbortError"))
    return createCapcliError({
      code: DiagCode.E_TXN_TIMEOUT,
      remedy: `emit --wait exceeded client deadline ${timeoutMs}ms; signal may still settle; inspect corr before retry`,
      culprit: "engine",
      retryable: true,
    });
  return mapHttpTransportError(endpoint, error);
};

const mapOperatorHttpError = (endpoint: string, err: unknown, opts: RpcInvokeOptions | undefined, timeoutMs: number): Error => {
  if (err instanceof Error && err.name === "CapcliDomainError") return err;
  if (err instanceof OperatorHttpError && err.phase === "body")
    return createCapcliError({
      code: DiagCode.E_IO_AMBIGUOUS,
      remedy: `rpc connection to ${endpoint} lost while reading response; outcome unknown`,
      culprit: "engine",
    });
  if (err instanceof OperatorHttpError) return mapInvokeHttpError(endpoint, err.cause, opts, timeoutMs);
  return mapInvokeHttpError(endpoint, err instanceof Error ? err : null, opts, timeoutMs);
};

export async function invokeHttpRpc(endpoint: string, lineJson: string, opts?: RpcInvokeOptions): Promise<string> {
  const timeoutMs = resolveRpcTimeoutMs(opts);
  const permitToken = framePermitToken(lineJson);
  const tls = rpcClientTls(endpoint);
  await preflightTcpConnect(endpoint);
  let status: number;
  let ok: boolean;
  let body: string;
  try {
    const res = await operatorHttpRequest({
      url: endpoint,
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(permitToken !== undefined ? { authorization: `Bearer ${permitToken}` } : {}),
      },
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
    throw mapOperatorHttpError(endpoint, err, opts, timeoutMs);
  }
  if (!ok && !isTypedErrorBody(body))
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `rpc endpoint ${endpoint} returned HTTP ${status}` });
  return body;
}
