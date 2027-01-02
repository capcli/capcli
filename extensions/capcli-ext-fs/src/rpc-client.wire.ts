import {
  DiagCode,
  buildWireEnvelopeCore,
  canonicalizeJcs,
  decodeRpcErrorPayload,
  decodeStruct,
  isJcsObject,
  parseJcs,
} from "@capcli/protocol";
import type { BundleSchema, JcsObject } from "@capcli/protocol";
import { invokeRpcControl, invokeRpcLine, newTraceId, readEnvMap } from "@capcli/runtime";
import { FsDiagError, fsDiagCodeOf } from "./errno.core.js";
import { decodeBundleSchemaFs } from "./schema.core.js";
import { asFsDiagError, failDiag } from "./transport.core.js";
import type { RpcInvoker, RpcVerb } from "./transport.core.js";

const upstream = (message: string): FsDiagError => new FsDiagError(DiagCode.E_IO_UPSTREAM, message);

export interface RpcClientConfig {
  readonly endpoint: string;
  readonly permit_env?: string | undefined;
  readonly permit_token?: string | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

interface TransportReply {
  readonly record: JcsObject;
  readonly frame_json: unknown;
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
  const raw = await invokeRpcLine(endpoint, line, { auth_token: token });
  const record = parseJcs(raw);
  if (!isJcsObject(record)) throw new FsDiagError(DiagCode.E_IO_UPSTREAM, `${command} response is not a JSON object`);
  const frame = isJcsObject(record["frame"]) ? record["frame"] : undefined;
  const frame_json = frame !== undefined && typeof frame["json"] === "string" ? parseJcs(frame["json"]) : undefined;
  if (record["outcome"] !== "OK") {
    const error = decodeRpcErrorPayload(record["error"]);
    const message = error.message.length > 0 ? error.message : `${command} failed`;
    const code = fsDiagCodeOf(error.code);
    if (code === undefined) throw upstream(`${command} error code ${error.code} is not a diagnostic code: ${message}`);
    throw new FsDiagError(code, message, {
      remedy: message,
      exit_code: typeof record["exit_code"] === "number" ? record["exit_code"] : undefined,
      expected: error.expected,
      actual: error.actual,
    });
  }
  return { record, frame_json };
}

function parseEmitFields(payload: JcsObject) {
  if (payload["payload"] === undefined)
    throw new FsDiagError(DiagCode.E_CONTRACT_VIOLATION, "emit payload must carry target, payload, expected_epoch, dedup_key, intent");
  return decodeStruct(
    payload,
    {
      target: { kind: "string", non_empty: true, label: "emit target" },
      payload: { kind: "jcs" },
      expected_epoch: { kind: "int", min: 0, label: "emit expected_epoch" },
      dedup_key: { kind: "string", non_empty: true, label: "emit dedup_key" },
      intent: { kind: "string", non_empty: true, label: "emit intent" },
      wait: { kind: "boolean", optional: true, label: "emit wait" },
    },
    { label: "emit payload", fail: failDiag },
  );
}

async function invokeEmit(endpoint: string, token: string, payload: JcsObject): Promise<unknown> {
  const fields = parseEmitFields(payload);
  const { frame_json } = await transportCall(
    endpoint,
    token,
    "emit",
    {
      target: fields.target,
      payload: canonicalizeJcs(fields.payload),
      expected_epoch: fields.expected_epoch,
      dedup_key: fields.dedup_key,
      wait: true,
    },
    { "x-capcli-intent": fields.intent },
  );
  if (!isJcsObject(frame_json)) throw new FsDiagError(DiagCode.E_IO_UPSTREAM, "emit response carries no data object");
  return frame_json;
}

async function invokeQuery(endpoint: string, token: string, payload: JcsObject): Promise<unknown> {
  const { view, params } = decodeStruct(
    payload,
    {
      view: { kind: "string", non_empty: true, label: "query view" },
      params: { kind: "object", label: "query params" },
    },
    { label: "query payload", fail: failDiag },
  );
  const { record, frame_json } = await transportCall(endpoint, token, "query", { view, params: canonicalizeJcs(params) }, {});
  if (isJcsObject(frame_json) && Array.isArray(frame_json["items"])) return frame_json["items"];
  if (Array.isArray(record["render_entities"])) return record["render_entities"];
  throw new FsDiagError(DiagCode.E_IO_UPSTREAM, "query response carries no items array");
}

export function createRpcInvoker(config: RpcClientConfig): RpcInvoker {
  const permitEnv = config.permit_env ?? "CAPCLI_FS_PERMIT";
  const env = config.env ?? readEnvMap();
  const token = config.permit_token ?? env[permitEnv];
  if (config.endpoint.length === 0) throw new FsDiagError(DiagCode.E_CONTRACT_VIOLATION, "rpc endpoint must be a non-empty address");
  if (token === undefined || token.length === 0)
    throw new FsDiagError(DiagCode.E_PERMIT_INVALID, `permit token missing: set ${permitEnv} or pass permit_token`);
  return {
    async invoke(verb: RpcVerb, payload: JcsObject): Promise<unknown> {
      try {
        if (verb === "emit") return await invokeEmit(config.endpoint, token, payload);
        if (verb === "query") return await invokeQuery(config.endpoint, token, payload);
        return (await invokeRpcControl(config.endpoint, verb, payload, { permit_token: token, auth_token: token })).data;
      } catch (error) {
        throw asFsDiagError(error);
      }
    },
  };
}

export async function fetchBundleSchema(
  invoker: RpcInvoker,
  filters: { readonly cell_types?: readonly string[]; readonly views?: readonly string[] } = {},
): Promise<BundleSchema> {
  const payload: JcsObject = {
    ...(filters.cell_types !== undefined ? { cell_types: [...filters.cell_types] } : {}),
    ...(filters.views !== undefined ? { views: [...filters.views] } : {}),
  };
  let raw: unknown;
  try {
    raw = await invoker.invoke("bundle.schema", payload);
  } catch (error) {
    throw asFsDiagError(error);
  }
  return decodeBundleSchemaFs(raw);
}
