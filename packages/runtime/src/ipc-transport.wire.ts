import {
  DiagCode,
  type IpcFrameCodec,
  type JcsValue,
  type WireTransport,
  concatBytes,
  createCapcliError,
  utf8Bytes,
} from "@capcli/protocol";
import { timingSafeTokenEq } from "./crypto.adapter.js";
import { appendTextFile, ensureDir, readOptionalTextFile, unlinkFile, writeAtomicBytes } from "./fs.adapter.js";
import { parentDir } from "./path.adapter.js";
import { afterMs, sleepMs } from "./process.adapter.js";
import {
  type RuntimeSocket,
  type SocketWriter,
  awaitListenerReady,
  connectSocket,
  createSocketWriter,
  ensurePrivateSocketDir,
  listenSocket,
} from "./socket.adapter.js";

interface IpcSocketTransportOptions {
  readonly codec: IpcFrameCodec;
  readonly kernelSocketPath: string;
  readonly chanSocketPath?: string | undefined;
  readonly dataDir: string;
  readonly token?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

interface IpcServeHandle {
  readonly stop: () => Promise<void>;
}

type UnixSocketRequestPhase =
  | "connect_timeout"
  | "timeout"
  | "connect_error"
  | "socket_error"
  | "write_error"
  | "closed"
  | "overflow"
  | "decode_error";

export class UnixSocketRequestError extends Error {
  public override readonly name: string;
  public readonly phase: UnixSocketRequestPhase;
  public readonly opened: boolean;
  public override readonly cause: Error;

  public constructor(phase: UnixSocketRequestPhase, opened: boolean, cause: Error) {
    super(cause.message, { cause });
    this.name = "UnixSocketRequestError";
    this.phase = phase;
    this.opened = opened;
    this.cause = cause;
  }
}

interface UnixSocketRequestBase {
  readonly timeoutMs?: number | undefined;
  readonly connectTimeoutMs?: number | undefined;
  readonly maxBytes?: number | undefined;
}

type UnixSocketRequestOptions =
  | (UnixSocketRequestBase & { readonly framing: "line" })
  | (UnixSocketRequestBase & { readonly framing: "frame"; readonly codec: IpcFrameCodec });

export function unixSocketRequest(socketPath: string, payload: Uint8Array, opts: UnixSocketRequestOptions): Promise<Uint8Array> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  return new Promise<Uint8Array>((resolvePromise, rejectPromise) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let settled = false;
    let opened = false;
    let socket: RuntimeSocket | null = null;
    let writer: SocketWriter | undefined;
    const settleOnce = (complete: () => void): void => {
      if (settled) return;
      settled = true;
      timer.cancel();
      connectTimer?.cancel();
      complete();
    };
    const fail = (phase: UnixSocketRequestPhase, cause: Error): void =>
      settleOnce(() => rejectPromise(new UnixSocketRequestError(phase, opened, cause)));
    const succeed = (bytes: Uint8Array, sock: RuntimeSocket): void =>
      settleOnce(() => {
        resolvePromise(bytes);
        sock.end();
      });
    const timer = afterMs(timeoutMs, () => {
      fail("timeout", new Error(`request to ${socketPath} timed out after ${timeoutMs}ms`));
      socket?.terminate();
    });
    const connectTimer =
      opts.connectTimeoutMs === undefined
        ? undefined
        : afterMs(opts.connectTimeoutMs, () => {
            if (opened) return;
            fail("connect_timeout", new Error(`connect to ${socketPath} timed out after ${opts.connectTimeoutMs}ms`));
            socket?.terminate();
          });
    const send = (sock: RuntimeSocket): void => {
      if (writer !== undefined) return;
      opened = true;
      connectTimer?.cancel();
      writer = createSocketWriter(sock, {
        onWriteError: (err) => fail("write_error", err),
      });
      writer.write(payload);
    };
    const onData = (sock: RuntimeSocket, chunk: Uint8Array): void => {
      total += chunk.byteLength;
      if (opts.maxBytes !== undefined && total > opts.maxBytes) {
        fail("overflow", new Error(`response from ${socketPath} exceeded ${opts.maxBytes} bytes`));
        sock.terminate();
        return;
      }
      chunks.push(chunk);
      const all = concatBytes(chunks);
      if (opts.framing === "line") {
        const nl = all.indexOf(10);
        if (nl !== -1) succeed(all.subarray(0, nl), sock);
        return;
      }
      let decoded: { readonly values: readonly JcsValue[]; readonly rest: Uint8Array };
      try {
        decoded = opts.codec.decodeFrames(all);
      } catch (err) {
        fail("decode_error", err instanceof Error ? err : new Error(String(err)));
        sock.terminate();
        return;
      }
      if (decoded.values.length === 0) return;
      succeed(all.subarray(0, all.byteLength - decoded.rest.byteLength), sock);
    };
    const onConnected = (sock: RuntimeSocket): void => {
      socket = sock;
      if (settled) {
        sock.terminate();
        return;
      }
      send(sock);
    };
    void connectSocket({
      unix: socketPath,
      socket: {
        open: onConnected,
        data: onData,
        drain: () => writer?.flush(),
        error: (_sock, error) => fail(opened ? "socket_error" : "connect_error", error),
        close: (sock) => {
          if (opts.framing === "line") {
            const body = concatBytes(chunks);
            if (body.byteLength > 0) {
              succeed(body, sock);
              return;
            }
          }
          fail("closed", new Error(`peer at ${socketPath} closed without a response`));
        },
      },
    }).then(onConnected, (err: unknown) =>
      fail(opened ? "socket_error" : "connect_error", err instanceof Error ? err : new Error(String(err))),
    );
  });
}

export async function ipcSocketRequest(
  socketPath: string,
  frame: Uint8Array,
  codec: IpcFrameCodec,
  timeoutMs = 10_000,
): Promise<Uint8Array> {
  try {
    return await unixSocketRequest(socketPath, frame, { framing: "frame", codec, timeoutMs });
  } catch (err) {
    if (!(err instanceof UnixSocketRequestError)) throw err;
    if (err.phase === "decode_error") throw err.cause;
    let remedy = `ipc connect to ${socketPath} failed: ${err.cause.message}`;
    if (err.phase === "timeout") remedy = `ipc request to ${socketPath} timed out after ${timeoutMs}ms`;
    if (err.phase === "closed") remedy = `ipc peer at ${socketPath} closed without a response`;
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy, culprit: "engine", retryable: true });
  }
}

export async function serveIpcSocket(
  socketPath: string,
  handler: (frame: Uint8Array) => Promise<Uint8Array>,
  codec: IpcFrameCodec,
): Promise<IpcServeHandle> {
  ensurePrivateSocketDir(parentDir(socketPath));
  try {
    unlinkFile(socketPath);
  } catch {
    void 0;
  }
  const partials = new Map<RuntimeSocket, Uint8Array>();
  const listener = listenSocket({
    unix: socketPath,
    socket: {
      data: (socket, chunk) => {
        void (async () => {
          const prior = partials.get(socket) ?? new Uint8Array(0);
          const decoded = codec.decodeFrames(concatBytes([prior, chunk]));
          if (decoded.rest.byteLength > 0) partials.set(socket, decoded.rest);
          else partials.delete(socket);
          for (const value of decoded.values) socket.write(await handler(codec.encodeFrame(value)));
        })().catch(() => {
          partials.delete(socket);
          socket.terminate();
        });
      },
      close: (socket) => {
        partials.delete(socket);
      },
      error: () => undefined,
    },
  });
  await awaitListenerReady(listener);
  return { stop: () => listener.stop(true) };
}

export function createIpcSocketTransport(options: IpcSocketTransportOptions): WireTransport {
  const cursorPath = `${options.dataDir}/cursor.json`;
  const quarantinePath = `${options.dataDir}/quarantine.ndjson`;
  return {
    ...(options.token !== undefined ? { token: options.token } : {}),
    compare_token: timingSafeTokenEq,
    request: (frame: Uint8Array) => ipcSocketRequest(options.kernelSocketPath, frame, options.codec, options.timeoutMs),
    serve: (handler: (frame: Uint8Array) => Promise<Uint8Array>): Promise<IpcServeHandle> => {
      if (options.chanSocketPath === undefined)
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: "chanSocketPath required to serve ipc frames",
          culprit: "caller",
        });
      ensureDir(options.dataDir, { mode: 0o700 });
      return serveIpcSocket(options.chanSocketPath, handler, options.codec);
    },
    load_cursor: async (): Promise<string | null> => readOptionalTextFile(cursorPath),
    save_cursor_atomic: async (text: string): Promise<void> => {
      writeAtomicBytes(cursorPath, utf8Bytes(text), { mode: 0o600, dirMode: 0o700 });
    },
    append_quarantine: async (line: string): Promise<void> => {
      ensureDir(options.dataDir, { mode: 0o700 });
      appendTextFile(quarantinePath, line.endsWith("\n") ? line : `${line}\n`);
    },
    count_quarantine: async (): Promise<number> => {
      const text = readOptionalTextFile(quarantinePath);
      if (text === null) return 0;
      return text.split("\n").filter((line) => line.trim().length > 0).length;
    },
    sleep: sleepMs,
  };
}
