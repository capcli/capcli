import { DiagCode, FROZEN_LIMITS, createCapcliError, decodeUtf8Lossy, isJcsObject, parseJcs, stripBearerPrefix } from "@capcli/protocol";
import {
  type OperatorHttpTls,
  type TimerHandle,
  afterMs,
  connectSocket,
  loadTlsMaterial,
  operatorHttpRequest,
  readEnvMap,
  readTlsEnvValues,
} from "@capcli/runtime";
import { type RpcInvokeOptions, mapRpcHttpError, resolveRpcTimeoutMs, upstreamRetryable } from "./rpc-error.core.js";

async function connectWithDeadline(endpoint: string, hostname: string, port: number): Promise<void> {
  const connect = connectSocket({ hostname, port, socket: { data: () => undefined, error: () => undefined } });
  let timer: TimerHandle | undefined;
  const deadline = new Promise<never>((_, rejectDeadline) => {
    timer = afterMs(FROZEN_LIMITS.RPC_CONNECT_TIMEOUT_MS, () => {
      void connect.then(
        (sock) => sock.terminate(),
        () => undefined,
      );
      rejectDeadline(
        upstreamRetryable(
          `rpc endpoint ${endpoint} connect timed out after ${FROZEN_LIMITS.RPC_CONNECT_TIMEOUT_MS}ms; request not sent; safe to retry`,
        ),
      );
    });
  });
  try {
    const socket = await Promise.race([connect, deadline]);
    socket.terminate();
  } finally {
    timer?.cancel();
  }
}

async function preflightTcpConnect(endpoint: string): Promise<void> {
  const url = new URL(endpoint);
  const hostname = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  try {
    await connectWithDeadline(endpoint, hostname, port);
  } catch (err) {
    if (err instanceof Error && err.name === "CapcliDomainError") throw err;
    throw upstreamRetryable(
      `rpc endpoint ${endpoint} unreachable; request not sent; safe to retry: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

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
  const ca = values.ca === undefined ? undefined : loadTlsMaterial(values.ca, { label: "CAPCLI_RPC_CA", errorDetail: true });
  const cert = values.cert === undefined ? undefined : loadTlsMaterial(values.cert, { label: "CAPCLI_RPC_CERT", errorDetail: true });
  const key = values.key === undefined ? undefined : loadTlsMaterial(values.key, { label: "CAPCLI_RPC_KEY", errorDetail: true });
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
    throw mapRpcHttpError(endpoint, err, opts, timeoutMs);
  }
  if (!ok && !isTypedErrorBody(body))
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: `rpc endpoint ${endpoint} returned HTTP ${status}` });
  return body;
}
