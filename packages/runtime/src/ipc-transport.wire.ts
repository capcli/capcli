import { DiagCode, type WireTransport, concatBytes, createCapcliError, decodeIpcFrames, encodeIpcFrame, utf8Bytes } from "@capcli/protocol";
import { timingSafeTokenEq } from "./crypto.adapter.js";
import { appendTextFile, ensureDir, readOptionalTextFile, unlinkFile, writeAtomicBytes } from "./fs.adapter.js";
import { afterMs, sleepMs } from "./process.adapter.js";
import { type RuntimeSocket, connectSocket, ensurePrivateSocketDir, listenSocket } from "./socket.adapter.js";

/**
 * Single owner of framed-IPC socket transport: one connection per request,
 * chan-socket serving with per-socket partial-frame buffering, and the
 * cursor/quarantine files inside a server data dir. `@capcli/wire` stays
 * pure; every peer (kernel bus, io, sql-view, surface, external view)
 * composes this transport instead of re-implementing socket framing.
 */

export interface IpcSocketTransportOptions {
  readonly kernelSocketPath: string;
  readonly chanSocketPath?: string | undefined;
  readonly dataDir: string;
  readonly token?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface IpcServeHandle {
  readonly stop: () => Promise<void>;
}

const upstream = (remedy: string): Error => createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy, culprit: "engine", retryable: true });

const parentDirOf = (socketPath: string): string => {
  const slash = socketPath.lastIndexOf("/");
  return slash > 0 ? socketPath.slice(0, slash) : ".";
};

/** One framed request/response over a fresh unix-socket connection. */
export function ipcSocketRequest(socketPath: string, frame: Uint8Array, timeoutMs = 10_000): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolvePromise, rejectPromise) => {
    const chunks: Uint8Array[] = [];
    let settled = false;
    let socket: RuntimeSocket | null = null;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      timer.cancel();
      fn();
    };
    const timer = afterMs(timeoutMs, () =>
      finish(() => {
        socket?.terminate();
        rejectPromise(upstream(`ipc request to ${socketPath} timed out after ${timeoutMs}ms`));
      }),
    );
    const onData = (sock: RuntimeSocket, chunk: Uint8Array): void => {
      chunks.push(chunk);
      let decoded: ReturnType<typeof decodeIpcFrames>;
      try {
        decoded = decodeIpcFrames(concatBytes(chunks));
      } catch (err) {
        sock.terminate();
        finish(() => rejectPromise(err instanceof Error ? err : upstream(String(err))));
        return;
      }
      if (decoded.values.length === 0) return;
      const all = concatBytes(chunks);
      const raw = all.subarray(0, all.byteLength - decoded.rest.byteLength);
      finish(() => resolvePromise(raw));
      sock.end();
    };
    void connectSocket({
      unix: socketPath,
      socket: {
        data: onData,
        error: (_sock, error) => finish(() => rejectPromise(upstream(`ipc connect to ${socketPath} failed: ${error.message}`))),
        close: () => finish(() => rejectPromise(upstream(`ipc peer at ${socketPath} closed without a response`))),
      },
    }).then(
      (sock) => {
        socket = sock;
        if (settled) {
          sock.terminate();
          return;
        }
        sock.write(frame);
      },
      (err: unknown) =>
        finish(() => rejectPromise(upstream(`ipc connect to ${socketPath} failed: ${err instanceof Error ? err.message : String(err)}`))),
    );
  });
}

/** Serve framed requests on a unix socket until the returned handle stops. */
export function serveIpcSocket(socketPath: string, handler: (frame: Uint8Array) => Promise<Uint8Array>): Promise<IpcServeHandle> {
  ensurePrivateSocketDir(parentDirOf(socketPath));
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
          const decoded = decodeIpcFrames(concatBytes([prior, chunk]));
          if (decoded.rest.byteLength > 0) partials.set(socket, decoded.rest);
          else partials.delete(socket);
          for (const value of decoded.values) socket.write(await handler(encodeIpcFrame(value)));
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
  return Promise.resolve({ stop: () => listener.stop(true) });
}

/**
 * WireTransport-shaped composition for `@capcli/wire` clients/servers:
 * kernel-socket requests, chan-socket serving, cursor/quarantine files.
 */
export function createIpcSocketTransport(options: IpcSocketTransportOptions): WireTransport {
  const cursorPath = `${options.dataDir}/cursor.json`;
  const quarantinePath = `${options.dataDir}/quarantine.ndjson`;
  return {
    ...(options.token !== undefined ? { token: options.token } : {}),
    compareToken: timingSafeTokenEq,
    request: (frame: Uint8Array) => ipcSocketRequest(options.kernelSocketPath, frame, options.timeoutMs),
    serve: (handler: (frame: Uint8Array) => Promise<Uint8Array>): Promise<IpcServeHandle> => {
      if (options.chanSocketPath === undefined)
        throw createCapcliError({
          code: DiagCode.E_CONTRACT_VIOLATION,
          remedy: "chanSocketPath required to serve ipc frames",
          culprit: "caller",
        });
      ensureDir(options.dataDir, { mode: 0o700 });
      return serveIpcSocket(options.chanSocketPath, handler);
    },
    loadCursor: async (): Promise<string | null> => readOptionalTextFile(cursorPath),
    saveCursorAtomic: async (text: string): Promise<void> => {
      writeAtomicBytes(cursorPath, utf8Bytes(text), { mode: 0o600, dirMode: 0o700 });
    },
    appendQuarantine: async (line: string): Promise<void> => {
      ensureDir(options.dataDir, { mode: 0o700 });
      appendTextFile(quarantinePath, line.endsWith("\n") ? line : `${line}\n`);
    },
    countQuarantine: async (): Promise<number> => {
      const text = readOptionalTextFile(quarantinePath);
      if (text === null) return 0;
      return text.split("\n").filter((line) => line.trim().length > 0).length;
    },
    sleep: sleepMs,
  };
}

/** Kernel-bus client transport for an isolated peer (supervisor env contract). */
export function kernelSocketTransport(input: {
  readonly kernelSocketPath: string;
  readonly dataDir: string;
  readonly token?: string | undefined;
}): WireTransport {
  return createIpcSocketTransport({
    kernelSocketPath: input.kernelSocketPath,
    dataDir: input.dataDir,
    ...(input.token !== undefined ? { token: input.token } : {}),
  });
}
