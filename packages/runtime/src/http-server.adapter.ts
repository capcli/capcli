import {
  DiagCode,
  type RawHttpErrorFormatter,
  type RawHttpHandler,
  type RawHttpServerDeps,
  type RawHttpServerHandle,
  type RawHttpServerOptions,
  type WritableSocket,
  concatBytes,
  createCapcliError,
  utf8Bytes,
} from "@capcli/protocol";
import { type TimerHandle, afterMs } from "./runtime.adapter.js";

interface ConnState {
  buffer: Uint8Array;
  buffered: number;
  writer: SocketWriter;
  sentContinue: boolean;
  done: boolean;
  readingDone: boolean;
  timer: TimerHandle | undefined;
}

export interface SocketWriter {
  readonly write: (bytes: Uint8Array) => boolean;
  readonly flush: () => void;
  readonly markCloseAfterDrain: () => void;
  readonly pendingBytes: () => number;
}

export interface SocketWriterOptions {
  readonly maxPendingBytes?: number | undefined;
  readonly onOverflow?: (() => void) | undefined;
  readonly onWriteError?: ((err: Error) => void) | undefined;
}

export function createSocketWriter(sock: WritableSocket, opts?: SocketWriterOptions): SocketWriter {
  let pendingWrite: Uint8Array = new Uint8Array();
  let closeAfterDrain = false;
  const flush = (): void => {
    if (pendingWrite.byteLength === 0) return;
    try {
      const written = sock.write(pendingWrite);
      pendingWrite = written >= pendingWrite.byteLength ? new Uint8Array() : pendingWrite.subarray(written);
    } catch (err) {
      if (opts?.onWriteError === undefined) throw err;
      opts.onWriteError(err instanceof Error ? err : new Error(String(err)));
      return;
    }
    if (pendingWrite.byteLength === 0 && closeAfterDrain) sock.end();
  };
  return {
    write: (bytes) => {
      if (opts?.maxPendingBytes !== undefined && pendingWrite.byteLength + bytes.byteLength > opts.maxPendingBytes) {
        opts.onOverflow?.();
        return false;
      }
      pendingWrite = pendingWrite.byteLength === 0 ? bytes : concatBytes([pendingWrite, bytes]);
      flush();
      return true;
    },
    flush,
    markCloseAfterDrain: () => {
      closeAfterDrain = true;
    },
    pendingBytes: () => pendingWrite.byteLength,
  };
}

const HEADER_SLACK = 131_072;

const writeAndClose = (state: ConnState, bytes: Uint8Array): void => {
  if (state.done) return;
  state.done = true;
  if (state.timer !== undefined) state.timer.cancel();
  state.writer.markCloseAfterDrain();
  state.writer.write(bytes);
};

export function startRawHttpServer(
  options: RawHttpServerOptions,
  handler: RawHttpHandler,
  formatError: RawHttpErrorFormatter,
  deps: RawHttpServerDeps,
): RawHttpServerHandle {
  const states = new WeakMap<object, ConnState>();
  const active = new Set<Promise<void>>();
  let connections = 0;
  const maxConnections = options.maxConnections ?? 64;
  const idleTimeoutMs = options.idleTimeoutMs ?? 30_000;
  const respondError = (state: ConnState, status: number, message: string): void =>
    writeAndClose(state, deps.format(formatError(status, message), false));
  const listener = Bun.listen({
    hostname: options.hostname,
    port: options.port,
    ...(options.tls !== undefined
      ? {
          tls: {
            cert: options.tls.cert,
            key: options.tls.key,
            ...(options.tls.ca !== undefined
              ? { ca: options.tls.ca, requestCert: options.tls.requestCert === true, rejectUnauthorized: options.tls.requestCert === true }
              : {}),
          },
        }
      : {}),
    socket: {
      open(sock) {
        connections += 1;
        const state: ConnState = {
          buffer: new Uint8Array(16_384),
          buffered: 0,
          writer: createSocketWriter(sock),
          sentContinue: false,
          done: false,
          readingDone: false,
          timer: undefined,
        };
        states.set(sock, state);
        if (connections > maxConnections) {
          respondError(state, 503, "server saturated");
          return;
        }
        state.timer = afterMs(idleTimeoutMs, () => respondError(state, 408, "request timeout"));
      },
      data(sock, chunk) {
        const state = states.get(sock);
        if (state === undefined || state.done || state.readingDone) return;
        if (state.buffered + chunk.byteLength > options.maxBodyBytes + HEADER_SLACK) {
          respondError(state, 413, "request body too large");
          return;
        }
        if (state.buffered + chunk.byteLength > state.buffer.byteLength) {
          const grown = new Uint8Array(Math.max(state.buffer.byteLength * 2, state.buffered + chunk.byteLength));
          grown.set(state.buffer.subarray(0, state.buffered));
          state.buffer = grown;
        }
        state.buffer.set(chunk, state.buffered);
        state.buffered += chunk.byteLength;
        const parsed = deps.parse(state.buffer.subarray(0, state.buffered), options.maxBodyBytes);
        if (parsed.kind === "incomplete") {
          if (parsed.expectContinue && !state.sentContinue) {
            state.sentContinue = true;
            state.writer.write(utf8Bytes("HTTP/1.1 100 Continue\r\n\r\n"));
          }
          return;
        }
        if (parsed.kind === "error") {
          respondError(state, parsed.status, parsed.message);
          return;
        }
        state.readingDone = true;
        if (state.timer !== undefined) state.timer.cancel();
        state.timer = afterMs(120_000, () => respondError(state, 500, "internal server error"));
        const task = (async () => {
          try {
            const res = await handler(parsed.request, listener.port);
            writeAndClose(state, deps.format(res, parsed.request.method === "HEAD"));
          } catch {
            respondError(state, 500, "internal server error");
          }
        })();
        active.add(task);
        void task.finally(() => active.delete(task));
      },
      drain(sock) {
        const state = states.get(sock);
        if (state !== undefined) state.writer.flush();
      },
      error(sock) {
        const state = states.get(sock);
        if (state?.timer !== undefined) state.timer.cancel();
      },
      close(sock) {
        connections -= 1;
        const state = states.get(sock);
        if (state?.timer !== undefined) state.timer.cancel();
        states.delete(sock);
      },
    },
  });
  return {
    hostname: listener.hostname,
    port: listener.port,
    stop: async () => {
      await listener.stop(false);
      let timer: TimerHandle | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...active]),
          new Promise<void>((resolve) => {
            timer = afterMs(5_000, resolve);
          }),
        ]);
      } finally {
        if (timer !== undefined) timer.cancel();
      }
      await listener.stop(true);
    },
  };
}

export async function readCappedStream(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  label: string,
  onOverflow?: () => void,
  opts?: { readonly overflowMessage?: string | undefined },
): Promise<Uint8Array> {
  if (stream === null) return new Uint8Array();
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        onOverflow?.();
        throw createCapcliError({
          code: DiagCode.E_EGRESS_OVERFLOW,
          remedy: opts?.overflowMessage ?? `${label} exceeded ${maxBytes} bytes`,
          culprit: "engine",
          measured: total,
          ceiling: maxBytes,
        });
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return concatBytes(chunks);
}
