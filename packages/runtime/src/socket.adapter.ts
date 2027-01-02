import { type Stats, chmodSync, existsSync, lstatSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { type Server, type Socket, createConnection, createServer, isIP } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  DiagCode,
  FROZEN_LIMITS,
  SOCKET_PATH_MAX_BYTES,
  concatBytes,
  createCapcliError,
  enoentOrUndefinedCore,
  extractErrCode,
  ignoreEnoentCore,
  propertyValueCore,
  utf8Bytes,
} from "@capcli/protocol";
import { peerUidOf } from "./ffi.adapter.js";
import { applyOwnerOnlyPipeDacl, loadPipeSecurityLib } from "./pipe-security.adapter.js";
import { type TimerHandle, afterMs } from "./process.adapter.js";

const IS_WIN32 = process.platform === "win32";

export interface RuntimeSocket {
  readonly write: (bytes: Uint8Array) => number;
  readonly end: () => void;
  readonly terminate: () => void;
  readonly peerUid: () => number | null;
}

export interface SocketWriter {
  readonly write: (bytes: Uint8Array) => boolean;
  readonly flush: () => void;
  readonly markCloseAfterDrain: () => void;
  readonly pendingBytes: () => number;
}

interface SocketWriterOptions {
  readonly maxPendingBytes?: number | undefined;
  readonly onOverflow?: (() => void) | undefined;
  readonly onWriteError?: ((err: Error) => void) | undefined;
}

export function createSocketWriter(sock: Pick<RuntimeSocket, "write" | "end" | "terminate">, opts?: SocketWriterOptions): SocketWriter {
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

export const flushDrainedWriter = (state: { readonly writer: SocketWriter } | undefined): void => {
  if (state !== undefined) state.writer.flush();
};

interface RuntimeSocketHandlers {
  readonly open?: ((socket: RuntimeSocket) => void) | undefined;
  readonly data?: ((socket: RuntimeSocket, chunk: Uint8Array) => void) | undefined;
  readonly drain?: ((socket: RuntimeSocket) => void) | undefined;
  readonly error?: ((socket: RuntimeSocket, error: Error) => void) | undefined;
  readonly close?: ((socket: RuntimeSocket) => void) | undefined;
}

interface UnixSocketOptions {
  readonly unix: string;
  readonly socket: RuntimeSocketHandlers;
}

interface PipeSocketOptions {
  readonly pipe: string;
  readonly socket: RuntimeSocketHandlers;
}

interface TcpSocketOptions {
  readonly hostname: string;
  readonly port: number;
  readonly socket: RuntimeSocketHandlers;
}

type SocketEndpointOptions = UnixSocketOptions | PipeSocketOptions | TcpSocketOptions;

export interface RuntimeListener {
  readonly hostname?: string | undefined;
  readonly port?: number | undefined;
  readonly ready?: Promise<void> | undefined;
  readonly stop: (closeActiveConnections?: boolean) => Promise<void>;
}

export function ipVersion(address: string): number {
  return isIP(address);
}

export async function awaitListenerReady(listener: RuntimeListener): Promise<void> {
  try {
    await listener.ready;
  } catch (err) {
    await listener.stop(true).catch(() => undefined);
    throw err;
  }
}

const wrapped = new WeakMap<Bun.Socket<undefined>, RuntimeSocket>();

function wrapSocket(raw: Bun.Socket<undefined>, kind: "unix" | "tcp"): RuntimeSocket {
  const existing = wrapped.get(raw);
  if (existing !== undefined) return existing;
  const socket: RuntimeSocket = {
    write: (bytes) => raw.write(bytes),
    end: () => {
      raw.end();
    },
    terminate: () => {
      raw.terminate();
    },
    peerUid: () => peerUidOf(raw, kind),
  };
  wrapped.set(raw, socket);
  return socket;
}

function definedHandlers(handlers: RuntimeSocketHandlers, kind: "unix" | "tcp"): Bun.SocketHandler<undefined> {
  return {
    ...(handlers.open !== undefined ? { open: (sock: Bun.Socket<undefined>) => handlers.open?.(wrapSocket(sock, kind)) } : {}),
    data: (sock: Bun.Socket<undefined>, chunk: Uint8Array) => handlers.data?.(wrapSocket(sock, kind), chunk),
    ...(handlers.drain !== undefined ? { drain: (sock: Bun.Socket<undefined>) => handlers.drain?.(wrapSocket(sock, kind)) } : {}),
    ...(handlers.error !== undefined
      ? { error: (sock: Bun.Socket<undefined>, error: Error) => handlers.error?.(wrapSocket(sock, kind), error) }
      : {}),
    ...(handlers.close !== undefined ? { close: (sock: Bun.Socket<undefined>) => handlers.close?.(wrapSocket(sock, kind)) } : {}),
  };
}

function assertUnixPathFits(path: string): void {
  if (utf8Bytes(path).byteLength > SOCKET_PATH_MAX_BYTES)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unix socket path exceeds ${SOCKET_PATH_MAX_BYTES} bytes: ${path}; use a shorter socket path`,
      culprit: "caller",
    });
}

const pipeNameForUnixPath = (path: string): string =>
  `u-${new Bun.CryptoHasher("sha256").update(resolve(path).toLowerCase(), "utf8").digest("hex").slice(0, 48)}`;

export async function connectSocket(options: SocketEndpointOptions): Promise<RuntimeSocket> {
  if ("pipe" in options) return connectNamedPipe(options.pipe, options.socket);
  if ("unix" in options) {
    assertUnixPathFits(options.unix);
    if (IS_WIN32) return connectNamedPipe(pipeNameForUnixPath(options.unix), options.socket);
    return wrapSocket(await Bun.connect({ unix: options.unix, socket: definedHandlers(options.socket, "unix") }), "unix");
  }
  return wrapSocket(
    await Bun.connect({ hostname: options.hostname, port: options.port, socket: definedHandlers(options.socket, "tcp") }),
    "tcp",
  );
}

export function listenSocket(options: SocketEndpointOptions): RuntimeListener {
  if ("pipe" in options) return listenNamedPipe(options.pipe, options.socket);
  if ("hostname" in options) {
    const listener = Bun.listen({ hostname: options.hostname, port: options.port, socket: definedHandlers(options.socket, "tcp") });
    return {
      hostname: listener.hostname,
      port: listener.port,
      stop: async (closeActiveConnections?: boolean): Promise<void> => {
        await listener.stop(closeActiveConnections);
      },
    };
  }
  const path = options.unix;
  assertUnixPathFits(path);
  if (IS_WIN32) return listenNamedPipe(pipeNameForUnixPath(path), options.socket);
  const listener = Bun.listen({ unix: path, socket: definedHandlers(options.socket, "unix") });
  if (!IS_WIN32) ignoreEnoentCore(() => chmodSync(path, 0o600));
  let boundIno: number | undefined;
  let boundDev: number | undefined;
  try {
    const st = lstatSync(path);
    boundIno = st.ino;
    boundDev = st.dev;
  } catch {
    boundIno = undefined;
    boundDev = undefined;
  }
  return {
    stop: async (closeActiveConnections?: boolean): Promise<void> => {
      await listener.stop(closeActiveConnections);
      if (closeActiveConnections !== true || boundIno === undefined) return;
      ignoreEnoentCore(() => {
        const st = lstatSync(path);
        if (st.ino === boundIno && st.dev === boundDev && (st.isSocket() || IS_WIN32)) unlinkSync(path);
      });
    },
  };
}

const PROBE_TIMEOUT_MS = Math.min(FROZEN_LIMITS.RPC_TIMEOUT_MS, FROZEN_LIMITS.MIRROR_HEARTBEAT_MS);

const PROBE_NOT_LIVE_CODES: readonly string[] = ["ENOENT", "ENOTDIR", "ECONNREFUSED", "ENOTSOCK"];

const probeNotLive = (err: unknown): boolean => {
  const rawCode: unknown = err instanceof Error ? propertyValueCore(err, "code") : undefined;
  const code = typeof rawCode === "string" ? rawCode : extractErrCode(err instanceof Error ? err : undefined);
  if (code !== undefined) return PROBE_NOT_LIVE_CODES.includes(code);
  return err instanceof Error && err.message === "Failed to connect";
};

export async function probeUnixSocket(socketPath: string): Promise<boolean> {
  let timer: TimerHandle | undefined;
  try {
    const connect = connectSocket({ unix: socketPath, socket: { data: () => undefined, error: () => undefined } });
    const socket = await Promise.race([
      connect,
      new Promise<never>((_, rej) => {
        timer = afterMs(PROBE_TIMEOUT_MS, () => {
          void connect.then(
            (s) => s.terminate(),
            () => undefined,
          );
          rej(
            createCapcliError({
              code: DiagCode.E_IO_UPSTREAM,
              remedy: `rpc probe timed out: ${socketPath}; safe to retry`,
              culprit: "engine",
              retryable: true,
            }),
          );
        });
      }),
    ]);
    socket.end();
    return true;
  } catch (err) {
    if (probeNotLive(err)) return false;
    if (err instanceof Error && err.name === "CapcliDomainError") throw err;
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: err instanceof Error ? err.message : String(err) });
  } finally {
    timer?.cancel();
  }
}

const socketClaimError = (remedy: string): Error =>
  createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy, culprit: "engine", retryable: true });

const restoreClaimedSocket = (claimPath: string, socketPath: string): void => {
  if (!existsSync(socketPath)) renameSync(claimPath, socketPath);
};

const claimPathFor = (socketPath: string): string => {
  const dir = dirname(socketPath);
  const separatorBytes = dir.endsWith("/") || dir.endsWith("\\") ? 0 : 1;
  const dirBytes = utf8Bytes(dir).byteLength;
  const fitBudget = SOCKET_PATH_MAX_BYTES - dirBytes - separatorBytes;
  const marginBudget = SOCKET_PATH_MAX_BYTES - 3 - dirBytes - separatorBytes;
  const nameLength = fitBudget < 1 ? Math.max(1, utf8Bytes(basename(socketPath)).byteLength) : Math.min(11, Math.max(1, marginBudget));
  const prefix = nameLength >= 5 ? ".c-" : nameLength >= 3 ? ".c" : nameLength === 2 ? "." : "";
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const random = crypto.randomUUID().replaceAll("-", "");
    const candidate = join(dir, `${prefix}${random.slice(0, nameLength - prefix.length)}`);
    if (candidate !== socketPath && !existsSync(candidate)) return candidate;
  }
  throw socketClaimError(`cannot claim stale socket file ${socketPath}; stop the process holding it and retry`);
};

export async function claimStaleSocketPath(socketPath: string): Promise<void> {
  let st: Stats;
  try {
    st = lstatSync(socketPath);
  } catch (err) {
    const code = extractErrCode(err instanceof Error ? err : null);
    if (code === "ENOENT" || code === "ENOTDIR") return;
    if ((code === "EACCES" || code === "EPERM") && IS_WIN32 && /\.sock$/i.test(socketPath)) {
      if (await probeUnixSocket(socketPath)) throw socketClaimError(`socket already bound by live daemon: ${socketPath}`);
      ignoreEnoentCore(() => unlinkSync(socketPath));
      return;
    }
    throw socketClaimError(
      `cannot inspect socket file ${socketPath}${code !== undefined ? ` (${code})` : ""}; fix its permissions and retry`,
    );
  }
  const staleKind = st.isSocket() || (IS_WIN32 && st.isFile() && /\.sock$/i.test(socketPath));
  if (!staleKind) throw socketClaimError(`refusing non-socket path: ${socketPath}`);
  if (await probeUnixSocket(socketPath)) throw socketClaimError(`socket already bound by live daemon: ${socketPath}`);
  const claimPath = claimPathFor(socketPath);
  let renamed: true | undefined;
  try {
    renamed = ignoreEnoentCore(() => {
      renameSync(socketPath, claimPath);
      return true as const;
    });
  } catch {
    throw socketClaimError(`cannot claim stale socket file ${socketPath}; stop the process holding it and retry`);
  }
  if (renamed === undefined) return;
  const claimed = lstatSync(claimPath);
  if (claimed.ino !== st.ino || claimed.dev !== st.dev) {
    restoreClaimedSocket(claimPath, socketPath);
    throw socketClaimError(`socket file changed during stale claim: ${socketPath}; retry`);
  }
  if (!IS_WIN32 && claimed.isSocket() && (await probeUnixSocket(claimPath))) {
    restoreClaimedSocket(claimPath, socketPath);
    throw socketClaimError(`socket already bound by live daemon: ${socketPath}`);
  }
  unlinkSync(claimPath);
}

const PIPE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

interface NamedPipePathDeps {
  readonly platform?: string | undefined;
  readonly tmpDir?: string | undefined;
  readonly uid?: number | undefined;
}

export function namedPipePath(name: string, deps?: NamedPipePathDeps): string {
  if (!PIPE_NAME_RE.test(name) || name.includes(".."))
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `invalid pipe name ${JSON.stringify(name)}`,
      culprit: "caller",
    });
  if ((deps?.platform ?? process.platform) === "win32") return `\\\\.\\pipe\\capcli-${name}`;
  const uid = deps?.uid ?? (typeof process.getuid === "function" ? process.getuid() : 0);
  const bases = [deps?.tmpDir ?? tmpdir(), "/tmp"].filter((base, idx, all) => all.indexOf(base) === idx);
  const candidates = bases.map((base) => join(base, `capcli-pipes-${uid}`, `${name}.sock`));
  const fitting = candidates.find((candidate) => utf8Bytes(candidate).byteLength <= SOCKET_PATH_MAX_BYTES);
  if (fitting === undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `named pipe socket path exceeds ${SOCKET_PATH_MAX_BYTES} bytes for pipe ${name}; use a shorter pipe name or tmp dir`,
      culprit: "caller",
    });
  return fitting;
}

const ensureSocketDirMode = (dir: string, privateDir: boolean): void => {
  let st = enoentOrUndefinedCore(() => lstatSync(dir));
  if (st === undefined) {
    mkdirSync(dir, { recursive: true, mode: privateDir ? 0o700 : 0o755 });
    st = lstatSync(dir);
  }
  if (st.isSymbolicLink() || !st.isDirectory())
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `socket dir must be a real directory: ${dir}`,
      culprit: "engine",
    });
  if (privateDir && !IS_WIN32 && dir !== "." && dir !== "./") chmodSync(dir, 0o700);
};

export function ensurePrivateSocketDir(dir: string): void {
  ensureSocketDirMode(dir, true);
}

export function ensureSocketDir(dir: string): void {
  ensureSocketDirMode(dir, false);
}

const wrapNetSocket = (raw: Socket): RuntimeSocket => ({
  write: (bytes) => {
    raw.write(bytes);
    return bytes.byteLength;
  },
  end: () => {
    raw.end();
  },
  terminate: () => {
    raw.destroy();
  },
  peerUid: () => null,
});

const wireNetSocket = (raw: Socket, handlers: RuntimeSocketHandlers): RuntimeSocket => {
  const socket = wrapNetSocket(raw);
  raw.on("data", (chunk: Buffer) => handlers.data?.(socket, new Uint8Array(chunk)));
  raw.on("drain", () => handlers.drain?.(socket));
  raw.on("error", (err: Error) => handlers.error?.(socket, err));
  raw.on("close", () => handlers.close?.(socket));
  return socket;
};

function listenNamedPipe(name: string, handlers: RuntimeSocketHandlers): RuntimeListener {
  const pipePath = namedPipePath(name);
  if (!IS_WIN32) {
    ensurePrivateSocketDir(dirname(pipePath));
    return listenSocket({ unix: pipePath, socket: handlers });
  }
  const active = new Set<Socket>();
  let daclApplied = false;
  let stopped = false;
  const server: Server = createServer((raw) => {
    if (!daclApplied) {
      raw.destroy();
      return;
    }
    active.add(raw);
    raw.on("close", () => active.delete(raw));
    const socket = wireNetSocket(raw, handlers);
    handlers.open?.(socket);
  });
  const ready = new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false;
    const rejectReady = (err: Error): void => {
      if (settled) return;
      settled = true;
      rejectPromise(err);
    };
    server.on("error", (err: Error) => {
      for (const raw of active) raw.destroy();
      rejectReady(err);
    });
    server.listen(pipePath, () => {
      if (stopped) {
        server.close();
        rejectReady(
          createCapcliError({
            code: DiagCode.E_IO_UPSTREAM,
            remedy: `named pipe listener stopped before DACL was applied: ${pipePath}`,
            culprit: "engine",
          }),
        );
        return;
      }
      try {
        applyOwnerOnlyPipeDacl(loadPipeSecurityLib(), pipePath);
        daclApplied = true;
        settled = true;
        resolvePromise();
      } catch (err) {
        server.close();
        rejectReady(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
  return {
    ready,
    stop: async (closeActiveConnections?: boolean): Promise<void> => {
      stopped = true;
      if (closeActiveConnections === true) for (const raw of active) raw.destroy();
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    },
  };
}

async function connectNamedPipe(name: string, handlers: RuntimeSocketHandlers): Promise<RuntimeSocket> {
  const pipePath = namedPipePath(name);
  if (!IS_WIN32) return connectSocket({ unix: pipePath, socket: handlers });
  return new Promise<RuntimeSocket>((resolvePromise, rejectPromise) => {
    const raw = createConnection(pipePath);
    const socket = wireNetSocket(raw, handlers);
    raw.once("connect", () => {
      handlers.open?.(socket);
      resolvePromise(socket);
    });
    raw.once("error", rejectPromise);
  });
}
