import {
  CapcliDomainError,
  DiagCode,
  IPC_METHODS,
  type IpcFrameCodec,
  type IpcMethod,
  type IpcRequestFrame,
  type IpcRequestMap,
  type IpcResponseFrame,
  type IpcResponseMap,
  type JcsObject,
  type RpcErrorPayload,
  contractError,
  createCapcliError,
  decodeIpcFrame,
  decodeIpcFrames,
  decodeIpcRequest,
  decodeIpcRequestFrame,
  decodeIpcResponse,
  decodeIpcResponseFrame,
  encodeIpcFrame,
  errorMessageOfCore,
  findDiagnosticCode,
  ioUpstreamRetryableError,
  isArrayOf,
  isJcsObject,
  optField,
  stripUndefined,
  toErrorPayload,
  toJcsValue,
} from "@capcli/protocol";
import type {
  CallIpcPeerOptions,
  IpcCallContext,
  IpcHandlerTable,
  IpcPeerIdentity,
  IpcPeerTransport,
  IpcServerRouter,
  IpcServerRouterOptions,
} from "./wire.types.js";

export function createIpcFrameCodec(): IpcFrameCodec {
  return Object.freeze({ decodeFrames: decodeIpcFrames, encodeFrame: encodeIpcFrame });
}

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

const errorPayload = (err: unknown): RpcErrorPayload => {
  if (err instanceof WireRpcError && findDiagnosticCode(err.payload.code) !== undefined) return err.payload;
  if (err instanceof CapcliDomainError) return toErrorPayload(err, { retryable: err.diagnostic.retryable === true });
  return toErrorPayload(err, { message: "ipc handler failed", retryable: false });
};

const paramsOf = <M extends IpcMethod>(method: M, req: IpcRequestMap[M]): JcsObject => {
  const raw = toJcsValue(req);
  if (!isJcsObject(raw))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `ipc ${method} params must be an object`, culprit: "caller" });
  const params = toJcsValue(decodeIpcRequest(method, raw));
  if (!isJcsObject(params))
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: `ipc ${method} params must be an object`, culprit: "caller" });
  return params;
};

const decodeHandlerResult = <M extends IpcMethod>(method: M, result: IpcResponseMap[M]): IpcResponseMap[M] => {
  try {
    return decodeIpcResponse(method, toJcsValue(result));
  } catch (err) {
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `ipc ${method} handler returned a malformed result: ${errorMessageOfCore(err)}`,
      culprit: "engine",
      retryable: true,
    });
  }
};

const assertPeerIdentity = (peer: IpcPeerIdentity): IpcPeerIdentity => {
  const rawRights: unknown = peer.rights;
  const rights: readonly string[] = isArrayOf<unknown>(rawRights)
    ? rawRights.filter((right): right is string => typeof right === "string")
    : [];
  const serverId: unknown = peer.server_id;
  if (
    !isArrayOf<unknown>(rawRights) ||
    rights.length !== rawRights.length ||
    (serverId !== undefined && (typeof serverId !== "string" || serverId.length === 0))
  )
    throw createCapcliError({
      code: DiagCode.E_PERMISSION_DENIED,
      remedy: "ipc authenticate returned a malformed peer identity",
      culprit: "caller",
    });
  return Object.freeze({ ...(serverId !== undefined ? { server_id: serverId } : {}), rights: Object.freeze([...rights]) });
};

export function createIpcServerRouter<TMethods extends IpcMethod>(
  handlers: IpcHandlerTable<TMethods>,
  options: IpcServerRouterOptions = {},
): IpcServerRouter<TMethods> {
  if (options.authenticate !== undefined && (options.token !== undefined || options.compare_token !== undefined))
    throw contractError("ipc router authenticate and token/compare_token are mutually exclusive");
  for (const key of Object.keys(handlers)) {
    if (!IPC_METHODS.some((method) => method === key))
      throw contractError(`ipc router handler ${JSON.stringify(key)} is not an ipc method`);
    const handler: unknown = Reflect.get(handlers, key);
    if (typeof handler !== "function") throw contractError(`ipc router handler ${key} must be a function`);
  }
  const methods: readonly TMethods[] = Object.freeze(IPC_METHODS.filter((method): method is TMethods => Object.hasOwn(handlers, method)));
  const label = options.server_label ?? "ipc server";

  const dispatch = async <M extends TMethods>(
    method: M,
    req: IpcRequestMap[M],
    ctx: IpcCallContext,
    params: JcsObject,
  ): Promise<IpcResponseMap[M]> => {
    if (options.authorize !== undefined) await options.authorize(ctx, params);
    return decodeHandlerResult(method, await handlers[method](req, ctx));
  };

  const servedMethod = (method: IpcMethod): TMethods => {
    const served = methods.find((candidate) => candidate === method);
    if (served === undefined)
      throw createCapcliError({
        code: DiagCode.E_CONTRACT_VIOLATION,
        remedy: `${label} does not serve ${method}`,
        culprit: "caller",
      });
    return served;
  };

  const authenticate = async (request: IpcRequestFrame): Promise<IpcPeerIdentity> => {
    if (options.authenticate !== undefined) return assertPeerIdentity(await options.authenticate(request));
    if (options.token !== undefined) {
      const compare = options.compare_token ?? ((expected: string, presented: string) => expected === presented);
      if (!compare(options.token, request.token ?? ""))
        throw createCapcliError({ code: DiagCode.E_PERMISSION_DENIED, remedy: "ipc channel token mismatch", culprit: "caller" });
    }
    return Object.freeze({ rights: Object.freeze([]) });
  };

  const handle_frame = async (frame: Uint8Array): Promise<Uint8Array> => {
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
      const peer = await authenticate(request);
      const method = servedMethod(request.method);
      const ctx: IpcCallContext = Object.freeze({ method, request_id: id, peer });
      const result = await dispatch(method, decodeIpcRequest(method, request.params), ctx, request.params);
      return encodeIpcFrame({ id, ok: true, result: toJcsValue(result) });
    } catch (err) {
      return encodeIpcFrame({ id, ok: false, error: stripUndefined({ ...errorPayload(err) }) });
    }
  };

  const localCtx = (method: TMethods, peer?: IpcPeerIdentity): IpcCallContext =>
    Object.freeze({
      method,
      request_id: "local",
      peer: peer === undefined ? Object.freeze({ rights: Object.freeze([]) }) : assertPeerIdentity(peer),
    });

  const call = async <M extends TMethods>(method: M, req: IpcRequestMap[M], peer?: IpcPeerIdentity): Promise<IpcResponseMap[M]> =>
    dispatch(method, req, localCtx(method, peer), paramsOf(method, req));

  const handle = async <M extends TMethods>(method: M, params: JcsObject, peer?: IpcPeerIdentity): Promise<IpcResponseMap[M]> => {
    const ctx = localCtx(method, peer);
    if (options.authorize !== undefined) await options.authorize(ctx, params);
    const req = decodeIpcRequest(method, params);
    return decodeHandlerResult(method, await handlers[method](req, ctx));
  };

  return Object.freeze({ methods, handle_frame, handle, call });
}

export interface IpcExchangeOptions {
  readonly id: string | (() => string);
  readonly token?: string | undefined;
  readonly label: string;
  readonly retryable: boolean;
}

export async function requestIpcFrame<M extends IpcMethod>(
  request: (frame: Uint8Array) => Promise<Uint8Array>,
  method: M,
  req: IpcRequestMap[M],
  options: IpcExchangeOptions,
): Promise<IpcResponseFrame> {
  const params = paramsOf(method, req);
  const id = typeof options.id === "function" ? options.id() : options.id;
  if (id.length === 0) throw contractError("ipc request id must be non-empty");
  const frame = encodeIpcFrame({
    id,
    method,
    ...(options.token !== undefined ? { token: options.token } : {}),
    params,
  });
  const raw = await request(frame);
  let response: IpcResponseFrame;
  try {
    const decoded = decodeIpcFrame(raw);
    if (decoded === null || decoded.rest.byteLength > 0)
      throw createCapcliError({
        code: DiagCode.E_IO_UPSTREAM,
        remedy: `${options.label} returned a partial or multi-frame response`,
        culprit: "engine",
        retryable: options.retryable,
      });
    response = decodeIpcResponseFrame(decoded.value);
  } catch (err) {
    if (err instanceof CapcliDomainError && err.diagnostic.code === DiagCode.E_IO_UPSTREAM) throw err;
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `${options.label} returned a malformed frame: ${errorMessageOfCore(err)}`,
      culprit: "engine",
      retryable: options.retryable,
    });
  }
  if (response.id !== id)
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `${options.label} response id ${response.id} does not match request id ${id}`,
      culprit: "engine",
      retryable: options.retryable,
    });
  return response;
}

const peerError = (payload: RpcErrorPayload): CapcliDomainError => {
  const code = findDiagnosticCode(payload.code);
  if (code === undefined)
    return createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `${payload.code}: ${payload.message}`,
      culprit: "engine",
      retryable: payload.retryable,
    });
  return createCapcliError({
    code,
    remedy: payload.message,
    culprit: "engine",
    retryable: payload.retryable,
    ...optField("trace_id", payload.trace_id),
    ...optField("retry_after_ms", payload.retry_after_ms),
    ...optField("expected", payload.expected),
    ...optField("actual", payload.actual),
    ...optField("op_id", payload.op_id),
  });
};

export async function callIpcPeer<M extends IpcMethod>(
  transport: IpcPeerTransport,
  method: M,
  req: IpcRequestMap[M],
  options: CallIpcPeerOptions = {},
): Promise<IpcResponseMap[M]> {
  const label = options.label ?? "ipc peer";
  let response: IpcResponseFrame;
  try {
    response = await requestIpcFrame(transport.request, method, req, {
      id: options.id ?? "1",
      token: options.token ?? transport.token,
      label,
      retryable: true,
    });
  } catch (err) {
    if (err instanceof CapcliDomainError) throw err;
    throw ioUpstreamRetryableError(`${label} unreachable: ${errorMessageOfCore(err)}`);
  }
  if (!response.ok) throw peerError(response.error);
  try {
    return decodeIpcResponse(method, response.result);
  } catch (err) {
    throw ioUpstreamRetryableError(`${label} ${method} returned a malformed result: ${errorMessageOfCore(err)}`);
  }
}
