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
import { appendTextFile, ensureDir, readOptionalTextFile, writeAtomicBytes } from "./fs.adapter.js";
import { parentDir } from "./path.adapter.js";
import { type TimerHandle, afterMs, nowMs, sleepMs } from "./process.adapter.js";
import { createSemaphore } from "./semaphore.wire.js";
import {
  type RuntimeSocket,
  type SocketWriter,
  awaitListenerReady,
  claimStaleSocketPath,
  connectSocket,
  createSocketWriter,
  ensurePrivateSocketDir,
  ensureSocketDir,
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

export interface IpcServeHandle {
  readonly endpoint: string;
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

export interface IpcServeOptions {
  readonly framing?: "frame" | "line" | undefined;
  readonly private_socket_dir?: boolean | undefined;
  readonly max_frame_bytes?: number | undefined;
  readonly max_in_flight_per_connection?: number | undefined;
  readonly max_concurrent?: number | undefined;
  readonly idle_timeout_ms?: number | undefined;
  readonly partial_timeout_ms?: number | undefined;
  readonly stop_drain_ms?: number | undefined;
  readonly format_error?: ((input: { readonly error: unknown; readonly fatal: boolean }) => Uint8Array | undefined) | undefined;
}

export type IpcServeHandler = (frame: Uint8Array, peerUid: number | null) => Promise<Uint8Array>;

interface IpcServeConnState {
  readonly writer: SocketWriter;
  readonly peerUid: number | null;
  chain: Promise<void>;
  inFlight: number;
  buffered: Uint8Array;
  closed: boolean;
  partialSinceMs: number;
  lastActivityMs: number;
  deadlineTimer: TimerHandle | undefined;
}

const assertIpcServeOption = (name: string, value: number | undefined): void => {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 1))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `ipc serve ${name} must be a positive integer, got ${value}`,
      culprit: "caller",
    });
};

export async function serveIpcSocket(
  socketPath: string,
  handler: IpcServeHandler,
  codec: IpcFrameCodec,
  options?: IpcServeOptions & { readonly framing?: "frame" | undefined },
): Promise<IpcServeHandle>;
export async function serveIpcSocket(
  socketPath: string,
  handler: IpcServeHandler,
  codec: null,
  options: IpcServeOptions & { readonly framing: "line" },
): Promise<IpcServeHandle>;
export async function serveIpcSocket(
  socketPath: string,
  handler: IpcServeHandler,
  codec: IpcFrameCodec | null,
  options: IpcServeOptions = {},
): Promise<IpcServeHandle> {
  const framing = options.framing ?? "frame";
  if (framing === "frame" && codec === null)
    throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "ipc frame serving requires a codec", culprit: "caller" });
  assertIpcServeOption("max_frame_bytes", options.max_frame_bytes);
  assertIpcServeOption("max_in_flight_per_connection", options.max_in_flight_per_connection);
  assertIpcServeOption("idle_timeout_ms", options.idle_timeout_ms);
  assertIpcServeOption("partial_timeout_ms", options.partial_timeout_ms);
  assertIpcServeOption("stop_drain_ms", options.stop_drain_ms);
  const gate = options.max_concurrent === undefined ? null : createSemaphore(options.max_concurrent);
  if (options.private_socket_dir === true) ensurePrivateSocketDir(parentDir(socketPath));
  else ensureSocketDir(parentDir(socketPath));
  await claimStaleSocketPath(socketPath);
  const states = new Map<RuntimeSocket, IpcServeConnState>();
  const active = new Set<Promise<void>>();

  const formatErrorReply = (error: unknown, fatal: boolean): Uint8Array | undefined => {
    try {
      return options.format_error?.({ error, fatal });
    } catch {
      return undefined;
    }
  };

  const writeReply = (socket: RuntimeSocket, state: IpcServeConnState, reply: Uint8Array): void => {
    const bytes = framing === "line" ? concatBytes([reply, utf8Bytes("\n")]) : reply;
    if (!state.writer.write(bytes)) {
      state.closed = true;
      socket.terminate();
    }
  };

  const failConnection = (socket: RuntimeSocket, state: IpcServeConnState, error: unknown): void => {
    if (state.closed) return;
    state.closed = true;
    state.deadlineTimer?.cancel();
    const reply = formatErrorReply(error, true);
    if (reply === undefined) {
      socket.terminate();
      return;
    }
    state.writer.markCloseAfterDrain();
    writeReply(socket, state, reply);
  };

  const armDeadlineTimer = (socket: RuntimeSocket, state: IpcServeConnState): void => {
    if (options.idle_timeout_ms === undefined && options.partial_timeout_ms === undefined) return;
    state.deadlineTimer = afterMs(250, () => {
      if (state.closed) return;
      const now = nowMs();
      if (
        options.partial_timeout_ms !== undefined &&
        state.buffered.byteLength > 0 &&
        state.partialSinceMs > 0 &&
        now - state.partialSinceMs >= options.partial_timeout_ms
      ) {
        failConnection(
          socket,
          state,
          createCapcliError({
            code: DiagCode.E_CONTRACT_VIOLATION,
            remedy:
              framing === "line"
                ? `ipc frame incomplete: no newline within ${options.partial_timeout_ms}ms`
                : `ipc frame incomplete within ${options.partial_timeout_ms}ms`,
            culprit: "caller",
          }),
        );
        return;
      }
      if (
        options.idle_timeout_ms !== undefined &&
        state.buffered.byteLength === 0 &&
        state.inFlight === 0 &&
        now - state.lastActivityMs >= options.idle_timeout_ms
      ) {
        failConnection(
          socket,
          state,
          createCapcliError({
            code: DiagCode.E_TXN_TIMEOUT,
            remedy: `ipc connection idle for ${options.idle_timeout_ms}ms`,
            culprit: "caller",
            retryable: true,
          }),
        );
        return;
      }
      armDeadlineTimer(socket, state);
    });
  };

  const stateOf = (socket: RuntimeSocket): IpcServeConnState => {
    const existing = states.get(socket);
    if (existing !== undefined) return existing;
    const state: IpcServeConnState = {
      writer: createSocketWriter(socket, {
        ...(options.max_frame_bytes !== undefined ? { maxPendingBytes: options.max_frame_bytes } : {}),
        onWriteError: () => {
          state.closed = true;
          socket.terminate();
        },
      }),
      peerUid: socket.peerUid(),
      chain: Promise.resolve(),
      inFlight: 0,
      buffered: new Uint8Array(0),
      closed: false,
      partialSinceMs: 0,
      lastActivityMs: nowMs(),
      deadlineTimer: undefined,
    };
    states.set(socket, state);
    armDeadlineTimer(socket, state);
    return state;
  };

  const enqueueFrames = (socket: RuntimeSocket, state: IpcServeConnState, frames: readonly Uint8Array[]): void => {
    for (const frame of frames) {
      state.inFlight += 1;
      const next = state.chain.then(async () => {
        let reply: Uint8Array | undefined;
        const release = gate === null ? null : gate.tryAcquire();
        if (gate !== null && release === null) {
          reply = formatErrorReply(
            createCapcliError({
              code: DiagCode.E_IO_RATE_LIMIT,
              remedy: "ipc server saturated",
              culprit: "engine",
              retryable: true,
            }),
            false,
          );
          if (reply === undefined) {
            state.closed = true;
            socket.terminate();
          }
        } else {
          try {
            reply = await handler(frame, state.peerUid);
          } catch (err) {
            reply = formatErrorReply(err, false);
            if (reply === undefined) {
              state.closed = true;
              socket.terminate();
            }
          } finally {
            release?.();
          }
        }
        state.inFlight -= 1;
        if (!state.closed && reply !== undefined) writeReply(socket, state, reply);
      });
      [state.chain] = [
        next.then(
          () => undefined,
          () => undefined,
        ),
      ];
      active.add(next);
      const forget = (): void => {
        active.delete(next);
      };
      void next.then(forget, forget);
    }
  };

  const extractFrames = (state: IpcServeConnState, chunk: Uint8Array): readonly Uint8Array[] => {
    const maxFrameBytes = options.max_frame_bytes;
    const overflow = (): Error =>
      createCapcliError({
        code: DiagCode.E_EGRESS_OVERFLOW,
        remedy: `ipc frame exceeds ${maxFrameBytes} bytes`,
        culprit: "caller",
        ...(maxFrameBytes !== undefined ? { ceiling: maxFrameBytes } : {}),
      });
    if (framing === "line") {
      const frames: Uint8Array[] = [];
      let rest = chunk;
      for (;;) {
        const nl = rest.indexOf(10);
        if (nl === -1) {
          if (maxFrameBytes !== undefined && state.buffered.byteLength + rest.byteLength > maxFrameBytes) throw overflow();
          state.buffered = concatBytes([state.buffered, rest.slice()]);
          return frames;
        }
        const segment = rest.subarray(0, nl);
        if (maxFrameBytes !== undefined && state.buffered.byteLength + segment.byteLength > maxFrameBytes) throw overflow();
        frames.push(concatBytes([state.buffered, segment]));
        state.buffered = new Uint8Array(0);
        rest = rest.subarray(nl + 1);
      }
    }
    if (codec === null)
      throw createCapcliError({ code: DiagCode.E_CONTRACT_VIOLATION, remedy: "ipc frame serving requires a codec", culprit: "caller" });
    const decoded = codec.decodeFrames(concatBytes([state.buffered, chunk]));
    state.buffered = decoded.rest.slice();
    if (maxFrameBytes !== undefined && state.buffered.byteLength > maxFrameBytes) throw overflow();
    const frames = decoded.values.map((value) => codec.encodeFrame(value));
    if (maxFrameBytes !== undefined && frames.some((frame) => frame.byteLength > maxFrameBytes)) throw overflow();
    return frames;
  };

  const markConnClosed = (socket: RuntimeSocket): void => {
    const state = states.get(socket);
    if (state !== undefined) {
      state.closed = true;
      state.deadlineTimer?.cancel();
    }
  };

  const listener = listenSocket({
    unix: socketPath,
    socket: {
      open: (socket) => {
        stateOf(socket);
      },
      data: (socket, chunk) => {
        const state = stateOf(socket);
        if (state.closed) return;
        let frames: readonly Uint8Array[];
        try {
          frames = extractFrames(state, new Uint8Array(chunk));
          if (options.max_in_flight_per_connection !== undefined && state.inFlight + frames.length > options.max_in_flight_per_connection)
            throw createCapcliError({
              code: DiagCode.E_IO_RATE_LIMIT,
              remedy: "ipc pipelining limit exceeded",
              culprit: "caller",
              retryable: true,
            });
        } catch (err) {
          failConnection(socket, state, err);
          return;
        }
        state.lastActivityMs = nowMs();
        if (state.buffered.byteLength === 0) state.partialSinceMs = 0;
        else if (state.partialSinceMs === 0 || frames.length > 0) state.partialSinceMs = state.lastActivityMs;
        enqueueFrames(socket, state, frames);
      },
      drain: (socket) => {
        states.get(socket)?.writer.flush();
      },
      error: (socket) => {
        markConnClosed(socket);
      },
      close: (socket) => {
        markConnClosed(socket);
        states.delete(socket);
      },
    },
  });
  await awaitListenerReady(listener);
  return {
    endpoint: socketPath,
    stop: async () => {
      await listener.stop(false);
      if (options.stop_drain_ms !== undefined && active.size > 0) {
        let timer: TimerHandle | undefined;
        const timeout = new Promise<void>((resolveTimeout) => {
          timer = afterMs(options.stop_drain_ms ?? 0, resolveTimeout);
        });
        try {
          await Promise.race([Promise.allSettled([...active]), timeout]);
        } finally {
          timer?.cancel();
        }
      }
      await listener.stop(true);
    },
  };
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
      return serveIpcSocket(options.chanSocketPath, handler, options.codec, { private_socket_dir: true });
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
