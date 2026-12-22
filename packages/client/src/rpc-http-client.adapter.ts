import { readFileSync } from "node:fs";
import {
  FROZEN_LIMITS,
  concatBytes,
  createCapcliError,
  extractErrCode,
  isPlainObject,
  parseJcs,
  stripBearerPrefix,
} from "@capcli/protocol";

const causeErrCode = (err: Error): string | undefined => {
  const direct = extractErrCode(err);
  if (direct !== undefined) return direct;
  return err.cause instanceof Error ? extractErrCode(err.cause) : undefined;
};

const upstreamRetryable = (message: string): Error =>
  createCapcliError("E_IO_UPSTREAM", message, "engine", undefined, undefined, undefined, undefined, undefined, true);

async function preflightTcpConnect(endpoint: string): Promise<void> {
  const url = new URL(endpoint);
  const hostname = url.hostname.startsWith("[") ? url.hostname.slice(1, -1) : url.hostname;
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const connect = Bun.connect({ hostname, port, socket: { data: () => undefined, error: () => undefined } });
    const socket = await Promise.race([
      connect,
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => {
          void connect.then(
            (sock) => sock.terminate(),
            () => undefined,
          );
          rej(
            upstreamRetryable(
              `rpc endpoint ${endpoint} connect timed out after ${FROZEN_LIMITS.RPC_CONNECT_TIMEOUT_MS}ms; request not sent; safe to retry`,
            ),
          );
        }, FROZEN_LIMITS.RPC_CONNECT_TIMEOUT_MS);
      }),
    ]);
    socket.terminate();
  } catch (err) {
    if (err instanceof Error && err.name === "CapcliDomainError") throw err;
    throw upstreamRetryable(
      `rpc endpoint ${endpoint} unreachable; request not sent; safe to retry: ${err instanceof Error ? err.message : String(err)}`,
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const CONNECT_CODES: readonly string[] = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH"];

const isTlsFetchError = (code: string | undefined, detail: string): boolean =>
  /cert|tls|ssl|self.signed|unable to verify|handshake/i.test(detail) || (code !== undefined && /CERT|TLS|SSL/.test(code));

const mapHttpFetchError = (endpoint: string, err: Error): Error => {
  const code = causeErrCode(err);
  if (code !== undefined && CONNECT_CODES.includes(code))
    return upstreamRetryable(`rpc endpoint ${endpoint} unreachable; request not sent; safe to retry`);
  const detail = `${err.message} ${err.cause instanceof Error ? err.cause.message : ""}`;
  if (isTlsFetchError(code, detail)) {
    return createCapcliError(
      "E_IO_UPSTREAM",
      `rpc TLS to ${endpoint} failed; request not sent; for a self-signed daemon certificate set CAPCLI_RPC_CA to the CA PEM file (CAPCLI_RPC_CERT/CAPCLI_RPC_KEY for mTLS client identity): ${detail.trim()}`,
      "engine",
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      false,
    );
  }
  return createCapcliError(
    "E_IO_AMBIGUOUS",
    `rpc connection to ${endpoint} lost after request was sent; outcome unknown: ${err.message}`,
    "engine",
  );
};

async function readHttpRpcBody(res: Response): Promise<string> {
  const declaredLen = Number(res.headers.get("content-length"));
  if (Number.isFinite(declaredLen) && declaredLen > FROZEN_LIMITS.MAX_RPC_BYTES) {
    throw createCapcliError("E_EGRESS_OVERFLOW", "rpc response exceeds 16MB");
  }
  if (res.body === null) return (await res.text()).trim();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > FROZEN_LIMITS.MAX_RPC_BYTES) throw createCapcliError("E_EGRESS_OVERFLOW", "rpc response exceeds 16MB");
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return new TextDecoder().decode(concatBytes(chunks)).trim();
}

const framePermitToken = (lineJson: string): string | undefined => {
  let parsed: ReturnType<typeof parseJcs>;
  try {
    parsed = parseJcs(lineJson);
  } catch {
    return undefined;
  }
  if (!isPlainObject(parsed)) return undefined;
  if (typeof parsed["permit_token"] === "string" && parsed["permit_token"].length > 0) {
    return stripBearerPrefix(parsed["permit_token"]);
  }
  const input = parsed["input"];
  if (!isPlainObject(input)) return undefined;
  if (typeof input["authHeader"] === "string" && input["authHeader"].length > 0) return stripBearerPrefix(input["authHeader"]);
  const args = input["args"];
  if (isPlainObject(args) && typeof args["permit"] === "string" && args["permit"].length > 0) return args["permit"];
  return undefined;
};

const tlsMaterialEnv = (name: string): string | undefined => {
  const raw = process.env[name];
  if (raw === undefined || raw.length === 0) return undefined;
  if (raw.includes("-----BEGIN")) return raw;
  try {
    return readFileSync(raw, "utf8");
  } catch (err) {
    throw createCapcliError(
      "E_NEEDS_INPUT",
      `${name} file ${raw} is unreadable: ${err instanceof Error ? err.message : String(err)}`,
      "caller",
    );
  }
};

const rpcClientTls = (endpoint: string): { readonly ca?: string; readonly cert?: string; readonly key?: string } | undefined => {
  if (!endpoint.startsWith("https://")) return undefined;
  const ca = tlsMaterialEnv("CAPCLI_RPC_CA");
  const cert = tlsMaterialEnv("CAPCLI_RPC_CERT");
  const key = tlsMaterialEnv("CAPCLI_RPC_KEY");
  if ((cert === undefined) !== (key === undefined)) {
    throw createCapcliError("E_NEEDS_INPUT", "CAPCLI_RPC_CERT and CAPCLI_RPC_KEY must be set together for mTLS", "caller");
  }
  if (ca === undefined && cert === undefined) return undefined;
  return {
    ...(ca !== undefined ? { ca } : {}),
    ...(cert !== undefined ? { cert } : {}),
    ...(key !== undefined ? { key } : {}),
  };
};

const isTypedErrorBody = (body: string): boolean => {
  try {
    const parsed = parseJcs(body);
    return isPlainObject(parsed) && typeof parsed["outcome"] === "string" && parsed["outcome"] !== "OK";
  } catch {
    return false;
  }
};

export async function invokeHttpRpc(endpoint: string, lineJson: string): Promise<string> {
  const permitToken = framePermitToken(lineJson);
  const tls = rpcClientTls(endpoint);
  await preflightTcpConnect(endpoint);
  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(permitToken !== undefined ? { authorization: `Bearer ${permitToken}` } : {}),
      },
      body: lineJson,
      redirect: "error",
      signal: AbortSignal.timeout(FROZEN_LIMITS.RPC_TIMEOUT_MS),
      ...(tls !== undefined ? { tls } : {}),
    });
  } catch (err) {
    throw mapHttpFetchError(endpoint, err instanceof Error ? err : new Error(String(err)));
  }
  let body: string;
  try {
    body = await readHttpRpcBody(res);
  } catch (err) {
    if (err instanceof Error && err.name === "CapcliDomainError") throw err;
    throw createCapcliError("E_IO_AMBIGUOUS", `rpc connection to ${endpoint} lost while reading response; outcome unknown`, "engine");
  }
  if (!res.ok && !isTypedErrorBody(body)) throw createCapcliError("E_IO_UPSTREAM", `rpc endpoint ${endpoint} returned HTTP ${res.status}`);
  return body;
}
