import { invokeRpcControlVerb, invokeRpcSocket } from "@capcli/client";
import { DiagCode, buildWireEnvelopeCore, canonicalizeJcs, isJcsObject, parseJcs } from "@capcli/protocol";
import type { JcsObject, JcsValue } from "@capcli/protocol";
import { newTraceId, readEnvMap } from "@capcli/runtime";
import { FsTransportError, asTransportError } from "./transport.core.js";
import type { RpcInvoker, RpcVerb } from "./transport.types.js";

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

const stringField = (record: JcsObject, key: string): string | undefined => (typeof record[key] === "string" ? record[key] : undefined);

const numberField = (record: JcsObject, key: string): number | undefined => (typeof record[key] === "number" ? record[key] : undefined);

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
        traceId: newTraceId(),
        authHeader: token,
      },
    ),
  );
  const raw = await invokeRpcSocket(endpoint, line);
  const record = parseJcs(raw);
  if (!isJcsObject(record)) throw new FsTransportError(DiagCode.E_IO_UPSTREAM, `${command} response is not a JSON object`);
  const frame = isJcsObject(record["frame"]) ? record["frame"] : undefined;
  const frameJson = frame !== undefined && typeof frame["json"] === "string" ? parseJcs(frame["json"]) : undefined;
  if (record["outcome"] !== "OK") {
    const error = isJcsObject(record["error"]) ? record["error"] : {};
    const code = stringField(error, "code") ?? DiagCode.E_IO_UPSTREAM;
    const hint = stringField(error, "hint") ?? `${command} failed`;
    throw new FsTransportError(code, hint, hint, {
      exitCode: numberField(record, "exitCode"),
      expected: stringField(error, "expected"),
      actual: stringField(error, "actual"),
    });
  }
  return { record, frameJson };
}

function parseEmitFields(payload: JcsObject): EmitFields {
  const target = payload["target"];
  const emitPayload = payload["payload"];
  const expectedEpoch = payload["expected_epoch"];
  const dedupKey = payload["dedup_key"];
  const intent = payload["intent"];
  if (
    typeof target !== "string" ||
    target.length === 0 ||
    emitPayload === undefined ||
    typeof expectedEpoch !== "number" ||
    !Number.isInteger(expectedEpoch) ||
    expectedEpoch < 0 ||
    typeof dedupKey !== "string" ||
    dedupKey.length === 0 ||
    typeof intent !== "string" ||
    intent.length === 0
  )
    throw new FsTransportError(DiagCode.E_CONTRACT_VIOLATION, "emit payload must carry target, payload, expected_epoch, dedup_key, intent");
  return { target, payload: emitPayload, expectedEpoch, dedupKey, intent };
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
  if (!isJcsObject(frameJson)) throw new FsTransportError(DiagCode.E_IO_UPSTREAM, "emit response carries no data object");
  return frameJson;
}

async function invokeQuery(endpoint: string, token: string, payload: JcsObject): Promise<unknown> {
  const view = payload["view"];
  const params = payload["params"];
  if (typeof view !== "string" || view.length === 0 || !isJcsObject(params))
    throw new FsTransportError(DiagCode.E_CONTRACT_VIOLATION, "query payload must carry view and params");
  const { record, frameJson } = await transportCall(endpoint, token, "query", { view, params: canonicalizeJcs(params) }, {});
  if (isJcsObject(frameJson)) {
    if (Array.isArray(frameJson["items"])) return frameJson["items"];
    if (Array.isArray(frameJson["entities"])) return frameJson["entities"];
  }
  if (Array.isArray(record["renderEntities"])) return record["renderEntities"];
  throw new FsTransportError(DiagCode.E_IO_UPSTREAM, "query response carries no items array");
}

export function createRpcInvoker(config: RpcClientConfig): RpcInvoker {
  const permitEnv = config.permitEnv ?? "CAPCLI_FS_PERMIT";
  const env = config.env ?? readEnvMap();
  const token = config.permitToken ?? env[permitEnv];
  if (config.endpoint.length === 0) throw new FsTransportError(DiagCode.E_CONTRACT_VIOLATION, "rpc endpoint must be a non-empty address");
  if (token === undefined || token.length === 0)
    throw new FsTransportError(DiagCode.E_PERMIT_INVALID, `permit token missing: set ${permitEnv} or pass permitToken`);
  return {
    async invoke(verb: RpcVerb, payload: JcsObject): Promise<unknown> {
      try {
        if (verb === "emit") return await invokeEmit(config.endpoint, token, payload);
        if (verb === "query") return await invokeQuery(config.endpoint, token, payload);
        const result = await invokeRpcControlVerb(config.endpoint, verb, payload, token);
        return result.data;
      } catch (error) {
        throw asTransportError(error);
      }
    },
  };
}
