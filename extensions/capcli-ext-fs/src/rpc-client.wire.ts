import { invokeRpcControlVerb, invokeRpcSocket } from "@capcli/client";
import {
  DiagCode,
  buildWireEnvelopeCore,
  canonicalizeJcs,
  decodeRpcErrorPayload,
  isJcsObject,
  parseJcs,
  reqInt,
  reqNonEmptyStr,
  reqObj,
} from "@capcli/protocol";
import type { BundleSchema, JcsObject, JcsValue } from "@capcli/protocol";
import { newTraceId, readEnvMap } from "@capcli/runtime";
import { FsDiagError } from "./errno.core.js";
import { decodeBundleSchema } from "./schema.core.js";
import { asFsDiagError, decodeOpts } from "./transport.core.js";
import type { RpcInvoker, RpcVerb } from "./transport.core.js";

export interface RpcClientConfig {
  readonly endpoint: string;
  readonly permitEnv?: string | undefined;
  readonly permitToken?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

interface TransportReply {
  readonly record: JcsObject;
  readonly frameJson: unknown;
}

interface EmitFields {
  readonly target: string;
  readonly payload: JcsValue;
  readonly expectedEpoch: number;
  readonly dedupKey: string;
  readonly intent: string;
}

async function transportCall(
  endpoint: string,
  token: string,
  command: "query" | "emit",
  args: Record<string, string | number | boolean>,
  headers: Record<string, string>,
): Promise<TransportReply> {
  const line = canonicalizeJcs(
    buildWireEnvelopeCore(
      "transport",
      {},
      {
        command,
        args,
        headers,
        sync: {},
        trace_id: newTraceId(),
        auth_header: token,
      },
    ),
  );
  const raw = await invokeRpcSocket(endpoint, line);
  const record = parseJcs(raw);
  if (!isJcsObject(record)) throw new FsDiagError(DiagCode.E_IO_UPSTREAM, `${command} response is not a JSON object`);
  const frame = isJcsObject(record["frame"]) ? record["frame"] : undefined;
  const frameJson = frame !== undefined && typeof frame["json"] === "string" ? parseJcs(frame["json"]) : undefined;
  if (record["outcome"] !== "OK") {
    const error = decodeRpcErrorPayload(record["error"]);
    const message = error.message.length > 0 ? error.message : `${command} failed`;
    throw new FsDiagError(error.code, message, {
      remedy: message,
      exitCode: typeof record["exit_code"] === "number" ? record["exit_code"] : undefined,
      expected: error.expected,
      actual: error.actual,
    });
  }
  return { record, frameJson };
}

function parseEmitFields(payload: JcsObject): EmitFields {
  const emitPayload = payload["payload"];
  if (emitPayload === undefined)
    throw new FsDiagError(DiagCode.E_CONTRACT_VIOLATION, "emit payload must carry target, payload, expected_epoch, dedup_key, intent");
  return {
    target: reqNonEmptyStr(payload, "target", decodeOpts("emit target")),
    payload: emitPayload,
    expectedEpoch: reqInt(payload, "expected_epoch", { ...decodeOpts("emit expected_epoch"), min: 0 }),
    dedupKey: reqNonEmptyStr(payload, "dedup_key", decodeOpts("emit dedup_key")),
    intent: reqNonEmptyStr(payload, "intent", decodeOpts("emit intent")),
  };
}

async function invokeEmit(endpoint: string, token: string, payload: JcsObject): Promise<unknown> {
  const fields = parseEmitFields(payload);
  const { frameJson } = await transportCall(
    endpoint,
    token,
    "emit",
    {
      target: fields.target,
      payload: canonicalizeJcs(fields.payload),
      expected_epoch: fields.expectedEpoch,
      dedup_key: fields.dedupKey,
      wait: true,
    },
    { "x-capcli-intent": fields.intent },
  );
  if (!isJcsObject(frameJson)) throw new FsDiagError(DiagCode.E_IO_UPSTREAM, "emit response carries no data object");
  return frameJson;
}

async function invokeQuery(endpoint: string, token: string, payload: JcsObject): Promise<unknown> {
  const view = reqNonEmptyStr(payload, "view", decodeOpts("query view"));
  const params = reqObj(payload, "params", decodeOpts("query params"));
  const { record, frameJson } = await transportCall(endpoint, token, "query", { view, params: canonicalizeJcs(params) }, {});
  if (isJcsObject(frameJson) && Array.isArray(frameJson["items"])) return frameJson["items"];
  if (Array.isArray(record["render_entities"])) return record["render_entities"];
  throw new FsDiagError(DiagCode.E_IO_UPSTREAM, "query response carries no items array");
}

export function createRpcInvoker(config: RpcClientConfig): RpcInvoker {
  const permitEnv = config.permitEnv ?? "CAPCLI_FS_PERMIT";
  const env = config.env ?? readEnvMap();
  const token = config.permitToken ?? env[permitEnv];
  if (config.endpoint.length === 0) throw new FsDiagError(DiagCode.E_CONTRACT_VIOLATION, "rpc endpoint must be a non-empty address");
  if (token === undefined || token.length === 0)
    throw new FsDiagError(DiagCode.E_PERMIT_INVALID, `permit token missing: set ${permitEnv} or pass permitToken`);
  return {
    async invoke(verb: RpcVerb, payload: JcsObject): Promise<unknown> {
      try {
        if (verb === "emit") return await invokeEmit(config.endpoint, token, payload);
        if (verb === "query") return await invokeQuery(config.endpoint, token, payload);
        const result = await invokeRpcControlVerb(config.endpoint, verb, payload, token);
        return result.data;
      } catch (error) {
        throw asFsDiagError(error);
      }
    },
  };
}

export async function fetchBundleSchema(
  invoker: RpcInvoker,
  filters: { readonly cellTypes?: readonly string[]; readonly views?: readonly string[] } = {},
): Promise<BundleSchema> {
  const payload: JcsObject = {
    ...(filters.cellTypes !== undefined ? { cell_types: [...filters.cellTypes] } : {}),
    ...(filters.views !== undefined ? { views: [...filters.views] } : {}),
  };
  let raw: unknown;
  try {
    raw = await invoker.invoke("bundle.schema", payload);
  } catch (error) {
    throw asFsDiagError(error);
  }
  return decodeBundleSchema(raw);
}
