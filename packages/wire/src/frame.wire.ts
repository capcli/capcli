import {
  CapcliDomainError,
  DiagCode,
  type IpcMethod,
  type IpcRequestFrame,
  type JcsObject,
  type JcsValue,
  type RpcErrorPayload,
  assertStrictJcs,
  createCapcliError,
  decodeIpcFrame,
  decodeIpcRequestFrame,
  decodeStruct,
  encodeIpcFrame,
  findDiagnosticCode,
  isJcsObject,
  queryRouteRequestOfParamsCore,
  stripUndefined,
  toErrorPayload,
} from "@capcli/protocol";
import type { WireHandler, WireServeRequest } from "./wire.types.js";

export class WireRpcError extends Error {
  public override readonly name: string;
  public readonly payload: RpcErrorPayload;
  public readonly code: string;

  public constructor(payload: RpcErrorPayload) {
    super(payload.message);
    this.name = "WireRpcError";
    this.payload = payload;
    this.code = payload.code;
  }
}

export interface WireFrameAuth {
  readonly token?: string | undefined;
  readonly compareToken?: ((expected: string, presented: string) => boolean) | undefined;
}

const SERVE_NORMALIZERS: Partial<Record<IpcMethod, (params: JcsObject) => WireServeRequest>> = {
  health: (params) => ({
    method: "health",
    ...decodeStruct(params, { server_id: { kind: "string", optional: true, non_empty: true } }, { label: "health params" }),
  }),
  repair: (params) => ({
    method: "repair",
    ...decodeStruct(
      params,
      {
        provider: { kind: "string" },
        drop_poison: { kind: "boolean", optional: true },
      },
      { label: "repair params" },
    ),
  }),
  "query.route": (params) => ({ method: "query", ...queryRouteRequestOfParamsCore(params) }),
};

const normalizeServeRequest = (frame: IpcRequestFrame): WireServeRequest => {
  const normalize = SERVE_NORMALIZERS[frame.method];
  if (normalize === undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `ipc method ${frame.method} is not served by a view peer`,
      culprit: "caller",
    });
  return normalize(frame.params);
};

const errorPayload = (err: unknown): RpcErrorPayload => {
  if (err instanceof WireRpcError && findDiagnosticCode(err.payload.code) !== undefined) return err.payload;
  if (err instanceof CapcliDomainError) return toErrorPayload(err, { retryable: err.diagnostic.retryable === true });
  return toErrorPayload(err, { message: "ipc handler failed", retryable: false });
};

export async function handleIpcFrame(
  frame: Uint8Array,
  dispatch: (request: IpcRequestFrame) => Promise<JcsValue>,
  auth: WireFrameAuth = {},
): Promise<Uint8Array> {
  let id = "unknown";
  try {
    const decoded = decodeIpcFrame(frame);
    if (decoded !== null && isJcsObject(decoded.value) && typeof decoded.value["id"] === "string" && decoded.value["id"].length > 0)
      id = decoded.value["id"];
    if (decoded === null || decoded.rest.byteLength > 0)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: "ipc transport must carry exactly one frame",
        culprit: "caller",
      });
    const request = decodeIpcRequestFrame(decoded.value);
    id = request.id;
    if (auth.token !== undefined) {
      const presented = request.token ?? "";
      const compare = auth.compareToken ?? ((expected: string, actual: string) => expected === actual);
      if (!compare(auth.token, presented))
        throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "ipc channel token mismatch", culprit: "caller" });
    }
    const result: JcsValue = assertStrictJcs(await dispatch(request));
    return encodeIpcFrame({ id, ok: true, result });
  } catch (err) {
    return encodeIpcFrame({ id, ok: false, error: stripUndefined({ ...errorPayload(err) }) });
  }
}

export function handleWireFrame(frame: Uint8Array, handler: WireHandler, auth: WireFrameAuth = {}): Promise<Uint8Array> {
  return handleIpcFrame(frame, async (request) => handler(normalizeServeRequest(request)), auth);
}
