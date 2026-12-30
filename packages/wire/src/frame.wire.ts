import {
  CapcliDomainError,
  DiagCode,
  type IpcMethod,
  type IpcRequestFrame,
  type JcsObject,
  type JcsValue,
  assertClosedKeys,
  assertStrictJcs,
  createCapcliError,
  decodeIpcFrame,
  decodeIpcRequestFrame,
  encodeIpcFrame,
  findDiagnosticCode,
  isJcsObject,
  optBool,
  optStr,
  queryRouteRequestOfParamsCore,
  reqStr,
} from "@capcli/protocol";
import type { WireHandler, WireServeRequest } from "./wire.types.js";

export class WireRpcError extends Error {
  public override readonly name: string;
  public readonly code: string;
  public readonly retryable: boolean;

  public constructor(code: string, message: string, retryable: boolean) {
    super(message);
    this.name = "WireRpcError";
    this.code = code;
    this.retryable = retryable;
  }
}

export interface WireFrameAuth {
  readonly token?: string | undefined;
  readonly compareToken?: ((expected: string, presented: string) => boolean) | undefined;
}

const normalizeQueryRequest = (params: JcsObject): WireServeRequest => ({
  method: "query",
  ...queryRouteRequestOfParamsCore(params),
});

const SERVE_NORMALIZERS: Partial<Record<IpcMethod, (params: JcsObject) => WireServeRequest>> = {
  health: (params) => {
    assertClosedKeys(params, ["server_id"], "health params");
    const serverId = optStr(params, "server_id", { label: "health server_id", nonEmpty: true });
    return { method: "health", ...(serverId !== undefined ? { server_id: serverId } : {}) };
  },
  repair: (params) => {
    assertClosedKeys(params, ["provider", "drop_poison"], "repair params");
    const dropPoison = optBool(params, "drop_poison", { label: "repair drop_poison" });
    return {
      method: "repair",
      provider: reqStr(params, "provider"),
      ...(dropPoison !== undefined ? { drop_poison: dropPoison } : {}),
    };
  },
  "query.route": normalizeQueryRequest,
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

const errorPayload = (err: unknown): { readonly code: string; readonly message: string; readonly retryable: boolean } => {
  if (err instanceof WireRpcError && findDiagnosticCode(err.code) !== undefined)
    return { code: err.code, message: err.message, retryable: err.retryable };
  if (err instanceof CapcliDomainError)
    return { code: err.diagnostic.code, message: err.diagnostic.remedy, retryable: err.diagnostic.retryable === true };
  return { code: DiagCode.E_IO_UPSTREAM, message: "ipc handler failed", retryable: false };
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
    return encodeIpcFrame({ id, ok: false, error: errorPayload(err) });
  }
}

export function handleWireFrame(frame: Uint8Array, handler: WireHandler, auth: WireFrameAuth = {}): Promise<Uint8Array> {
  return handleIpcFrame(frame, async (request) => handler(normalizeServeRequest(request)), auth);
}
