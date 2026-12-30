import {
  DiagCode,
  type JcsObject,
  type RpcRemoteResult,
  assertClosedKeys,
  assertJcsObject,
  canonicalizeJcs,
  createCapcliError,
  isJcsObject,
  parseJcs,
  rpcErrorOfTransportPayloadCore,
} from "@capcli/protocol";
import { encodeBase64 } from "@capcli/runtime";
import { normalizeRpcAddr } from "./addr.core.js";
import type { RpcInvokeOptions } from "./rpc-error.core.js";
import { invokeHttpRpc } from "./rpc-http-client.wire.js";
import { invokeRpcUnixSocket } from "./rpc-socket-client.wire.js";

export async function invokeRpcSocket(endpoint: string, lineJson: string, opts?: RpcInvokeOptions): Promise<string> {
  const normalized = normalizeRpcAddr(endpoint, "init");
  return normalized.startsWith("https://") || normalized.startsWith("http://")
    ? invokeHttpRpc(normalized, lineJson, opts)
    : invokeRpcUnixSocket(normalized, lineJson, opts);
}

export async function invokeRpcControlVerb(
  endpoint: string,
  verb: string,
  payload: JcsObject,
  permitToken?: string,
): Promise<RpcRemoteResult> {
  const encoded = canonicalizeJcs({ kind: "control", verb, payload, permit_token: permitToken ?? null });
  const raw = await invokeRpcSocket(endpoint, encoded);
  let record: ReturnType<typeof assertJcsObject>;
  try {
    record = assertJcsObject(parseJcs(raw));
  } catch {
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: "invalid RPC control response: response is not a JSON object",
      culprit: "engine",
    });
  }
  try {
    assertClosedKeys(
      record,
      ["outcome", "exitCode", "error", "frame", "renderEntities", "clientFiles", "state_modified", "data"],
      "rpc control response",
      {
        code: DiagCode.E_IO_UPSTREAM,
      },
    );
  } catch (err) {
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `invalid RPC control response: ${err instanceof Error ? err.message : "unknown keys"}`,
      culprit: "engine",
    });
  }
  if (record["outcome"] !== undefined) {
    if (record["outcome"] === "OK") {
      throw createCapcliError({
        code: DiagCode.E_IO_UPSTREAM,
        remedy: "invalid RPC control response: OK outcome without control payload",
        culprit: "engine",
      });
    }
    throw rpcErrorOfTransportPayloadCore(record["error"]);
  }
  if (record["error"] !== undefined || typeof record["state_modified"] !== "boolean" || !isJcsObject(record["data"])) {
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: "invalid RPC control response: missing state_modified/data",
      culprit: "engine",
    });
  }
  return { state_modified: record["state_modified"], data: record["data"] };
}

export async function uploadBlob(
  endpoint: string,
  token: string | undefined,
  scopeKey: string | undefined,
  bytes: Uint8Array,
  mime?: string,
): Promise<string> {
  const res = await invokeRpcControlVerb(
    endpoint,
    "blob_put",
    {
      ...(scopeKey !== undefined ? { scope_key: scopeKey } : {}),
      ...(mime !== undefined ? { mime } : {}),
      b64: encodeBase64(bytes),
    },
    token,
  );
  const sha = isJcsObject(res.data) && typeof res.data["sha256"] === "string" ? res.data["sha256"] : "";
  if (sha.length === 0)
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: "daemon returned empty blob sha256", culprit: "engine" });
  return sha;
}
