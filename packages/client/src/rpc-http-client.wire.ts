import { DiagCode, FROZEN_LIMITS, createCapcliError, decodeUtf8Lossy, isJcsObject, parseJcs, stripBearerPrefix } from "@capcli/protocol";
import { loadTlsEnv, operatorHttpRequest, readEnvMap } from "@capcli/runtime";
import { type RpcInvokeOptions, mapRpcHttpError, resolveRpcTimeoutMs } from "./rpc-error.core.js";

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
  if (typeof input["authHeader"] === "string" && input["authHeader"].length > 0) return stripBearerPrefix(input["authHeader"]);
  const args = input["args"];
  if (isJcsObject(args) && typeof args["permit"] === "string" && args["permit"].length > 0) return args["permit"];
  return undefined;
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
