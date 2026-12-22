import { concatBytes } from "@capcli/protocol";
import type {
  RawHttpErrorFormatter,
  RawHttpHandler,
  RawHttpServerDeps,
  RawHttpServerHandle,
  RawHttpServerOptions,
} from "./http-server.types.js";

interface ConnState {
  buffer: Uint8Array;
  buffered: number;
  pendingWrite: Uint8Array;
  sentContinue: boolean;
  done: boolean;
  readingDone: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

type Sock = {
  readonly write: (data: Uint8Array) => number;
  readonly end: () => void;
  readonly terminate: () => void;
};

const EMPTY = new Uint8Array();
const HEADER_SLACK = 131_072;

const flushWrite = (sock: Sock, state: ConnState): void => {
  if (state.pendingWrite.byteLength === 0) return;
  const written = sock.write(state.pendingWrite);
  state.pendingWrite = written >= state.pendingWrite.byteLength ? EMPTY : state.pendingWrite.subarray(written);
  if (state.pendingWrite.byteLength === 0 && state.done) sock.end();
};

const writeAndClose = (sock: Sock, state: ConnState, bytes: Uint8Array): void => {
  if (state.done) return;
  state.done = true;
  if (state.timer !== undefined) clearTimeout(state.timer);
  state.pendingWrite = state.pendingWrite.byteLength === 0 ? bytes : concatBytes([state.pendingWrite, bytes]);
  flushWrite(sock, state);
};

export function startRawHttpServerAdapter(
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
  const respondError = (sock: Sock, state: ConnState, status: number, message: string): void =>
    writeAndClose(sock, state, deps.format(formatError(status, message), false));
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
          pendingWrite: EMPTY,
          sentContinue: false,
          done: false,
          readingDone: false,
          timer: undefined,
        };
        states.set(sock, state);
        if (connections > maxConnections) {
          respondError(sock, state, 503, "server saturated");
          return;
        }
        state.timer = setTimeout(() => respondError(sock, state, 408, "request timeout"), idleTimeoutMs);
      },
      data(sock, chunk) {
        const state = states.get(sock);
        if (state === undefined || state.done || state.readingDone) return;
        if (state.buffered + chunk.byteLength > options.maxBodyBytes + HEADER_SLACK) {
          respondError(sock, state, 413, "request body too large");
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
            state.pendingWrite = concatBytes([state.pendingWrite, new TextEncoder().encode("HTTP/1.1 100 Continue\r\n\r\n")]);
            flushWrite(sock, state);
          }
          return;
        }
        if (parsed.kind === "error") {
          respondError(sock, state, parsed.status, parsed.message);
          return;
        }
        state.readingDone = true;
        if (state.timer !== undefined) clearTimeout(state.timer);
        state.timer = setTimeout(() => respondError(sock, state, 500, "internal server error"), 120_000);
        const task = (async () => {
          try {
            const res = await handler(parsed.request, listener.port);
            writeAndClose(sock, state, deps.format(res, parsed.request.method === "HEAD"));
          } catch {
            respondError(sock, state, 500, "internal server error");
          }
        })();
        active.add(task);
        void task.finally(() => active.delete(task));
      },
      drain(sock) {
        const state = states.get(sock);
        if (state !== undefined) flushWrite(sock, state);
      },
      error(sock) {
        const state = states.get(sock);
        if (state?.timer !== undefined) clearTimeout(state.timer);
      },
      close(sock) {
        connections -= 1;
        const state = states.get(sock);
        if (state?.timer !== undefined) clearTimeout(state.timer);
        states.delete(sock);
      },
    },
  });
  return {
    hostname: listener.hostname,
    port: listener.port,
    stop: async () => {
      await listener.stop(false);
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled([...active]),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, 5_000);
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      await listener.stop(true);
    },
  };
}
