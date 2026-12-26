import { FFIType, dlopen, ptr } from "bun:ffi";
import { lstatSync, unlinkSync } from "node:fs";
import { isIP } from "node:net";
import { DiagCode, FROZEN_LIMITS, createCapcliError, extractErrCode, utf8Bytes } from "@capcli/protocol";

const IS_WIN32 = process.platform === "win32";

export interface RuntimeSocket {
  readonly write: (bytes: Uint8Array) => number;
  readonly end: () => void;
  readonly terminate: () => void;
  /**
   * Kernel-reported peer uid for Unix sockets (SO_PEERCRED on Linux,
   * getpeereid on macOS). Always null on Windows, which has no peer-uid
   * credential for AF_UNIX sockets. Returns null when the platform/FFI
   * path is unavailable or the socket is not a Unix socket — never a
   * spoofed or client-supplied value. Callers MUST NOT fall back to
   * trusting a client-supplied hostUid when this returns null on unix://.
   */
  readonly peerUid: () => number | null;
}

export interface RuntimeSocketHandlers {
  readonly open?: ((socket: RuntimeSocket) => void) | undefined;
  readonly data?: ((socket: RuntimeSocket, chunk: Uint8Array) => void) | undefined;
  readonly drain?: ((socket: RuntimeSocket) => void) | undefined;
  readonly error?: ((socket: RuntimeSocket, error: Error) => void) | undefined;
  readonly close?: ((socket: RuntimeSocket) => void) | undefined;
}

export type RuntimeConnectOptions =
  | { readonly unix: string; readonly socket: RuntimeSocketHandlers }
  | { readonly hostname: string; readonly port: number; readonly socket: RuntimeSocketHandlers };

export interface RuntimeListener {
  readonly stop: (closeActiveConnections?: boolean) => Promise<void>;
}

export { isIP };

/** Typed boundary over Reflect.get, whose lib signature returns `any`. */
const reflectGet: <T extends Exclude<WeakKey, symbol>>(target: T, key: string) => unknown = Reflect.get;

type PeerUidFn = (fd: number) => number | null;

let peerUidFn: PeerUidFn | null | undefined;

function loadPeerUidFn(): PeerUidFn | null {
  if (peerUidFn !== undefined) return peerUidFn;
  try {
    if (process.platform === "linux") {
      const libc = dlopen("libc.so.6", {
        getsockopt: { args: [FFIType.i32, FFIType.i32, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      });
      const SOL_SOCKET = 1;
      const SO_PEERCRED = 17;
      peerUidFn = (fd) => {
        // struct ucred { pid_t pid; uid_t uid; gid_t gid; }
        const cred = new Int32Array(3);
        const len = new Uint32Array([cred.byteLength]);
        const rc = libc.symbols.getsockopt(fd, SOL_SOCKET, SO_PEERCRED, ptr(cred), ptr(len));
        if (rc !== 0 || len[0] !== cred.byteLength) return null;
        const uid = cred[1];
        return uid === undefined || uid < 0 ? null : uid;
      };
    } else if (process.platform === "darwin") {
      const libSystem = dlopen("libSystem.B.dylib", {
        getpeereid: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      });
      peerUidFn = (fd) => {
        const uid = new Uint32Array(1);
        const gid = new Uint32Array(1);
        const rc = libSystem.symbols.getpeereid(fd, ptr(uid), ptr(gid));
        if (rc !== 0) return null;
        const value = uid[0];
        return value === undefined ? null : value;
      };
    } else {
      peerUidFn = null;
    }
  } catch {
    peerUidFn = null;
  }
  return peerUidFn;
}

function peerUidOf(raw: Bun.Socket<undefined>): number | null {
  try {
    const fd: unknown = reflectGet(raw, "fd");
    if (typeof fd !== "number" || !Number.isInteger(fd) || fd < 0) return null;
    const fn = loadPeerUidFn();
    if (fn === null) return null;
    return fn(fd);
  } catch {
    return null;
  }
}

const wrapped = new WeakMap<Bun.Socket<undefined>, RuntimeSocket>();

function wrapSocket(raw: Bun.Socket<undefined>): RuntimeSocket {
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
    peerUid: () => peerUidOf(raw),
  };
  wrapped.set(raw, socket);
  return socket;
}

function definedHandlers(handlers: RuntimeSocketHandlers): Bun.SocketHandler<undefined> {
  return {
    ...(handlers.open !== undefined ? { open: (sock: Bun.Socket<undefined>) => handlers.open?.(wrapSocket(sock)) } : {}),
    data: (sock: Bun.Socket<undefined>, chunk: Uint8Array) => handlers.data?.(wrapSocket(sock), chunk),
    ...(handlers.drain !== undefined ? { drain: (sock: Bun.Socket<undefined>) => handlers.drain?.(wrapSocket(sock)) } : {}),
    ...(handlers.error !== undefined
      ? { error: (sock: Bun.Socket<undefined>, error: Error) => handlers.error?.(wrapSocket(sock), error) }
      : {}),
    ...(handlers.close !== undefined ? { close: (sock: Bun.Socket<undefined>) => handlers.close?.(wrapSocket(sock)) } : {}),
  };
}

/**
 * Normalize a Unix-socket path for the platform: strip a `unix://` prefix,
 * and on Windows accept native paths (`C:\dir\daemon.sock`, with or
 * without a leading slash before the drive letter) by converting to
 * backslash separators, which is what Bun's AF_UNIX support binds.
 */
function normalizeUnixPath(socketPath: string): string {
  const raw = socketPath.startsWith("unix://") ? socketPath.slice(7) : socketPath;
  if (!IS_WIN32) return raw;
  return raw.replace(/^\/([a-zA-Z]:)/, "$1").replace(/\//g, "\\");
}

/** sockaddr_un sun_path capacity: 108 bytes on Linux/Windows, 104 on macOS. */
function assertUnixPathFits(path: string): void {
  const limit = process.platform === "darwin" ? 103 : 107;
  if (utf8Bytes(path).byteLength > limit)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `unix socket path exceeds ${limit} bytes: ${path}; use a shorter socket path`,
      culprit: "caller",
    });
}

export async function connectSocket(options: RuntimeConnectOptions): Promise<RuntimeSocket> {
  const socket = definedHandlers(options.socket);
  if ("unix" in options) {
    const path = normalizeUnixPath(options.unix);
    assertUnixPathFits(path);
    return wrapSocket(await Bun.connect({ unix: path, socket }));
  }
  return wrapSocket(await Bun.connect({ hostname: options.hostname, port: options.port, socket }));
}

export function listenSocket(options: { readonly unix: string; readonly socket: RuntimeSocketHandlers }): RuntimeListener {
  const path = normalizeUnixPath(options.unix);
  assertUnixPathFits(path);
  const listener = Bun.listen({ unix: path, socket: definedHandlers(options.socket) });
  // Identity of the socket file we bound, so stop() unlinks only our own
  // stale file (Windows and POSIX both leave it behind) and never a
  // successor's or an unrelated file.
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
      try {
        const st = lstatSync(path);
        if (st.ino === boundIno && st.dev === boundDev && (st.isSocket() || IS_WIN32)) unlinkSync(path);
      } catch (err) {
        // Already gone is the goal state; any other cleanup failure surfaces.
        if (extractErrCode(err) !== "ENOENT") throw err;
      }
    },
  };
}

const PROBE_TIMEOUT_MS = Math.min(FROZEN_LIMITS.RPC_TIMEOUT_MS, FROZEN_LIMITS.MIRROR_HEARTBEAT_MS);

export async function probeUnixSocket(socketPath: string): Promise<boolean> {
  const rawPath = normalizeUnixPath(socketPath);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const connect = connectSocket({ unix: rawPath, socket: { data: () => undefined, error: () => undefined } });
    const socket = await Promise.race([
      connect,
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => {
          void connect.then(
            (s) => s.terminate(),
            () => undefined,
          );
          rej(
            createCapcliError({
              code: DiagCode.E_IO_UPSTREAM,
              remedy: `rpc probe timed out: ${rawPath}; safe to retry`,
              culprit: "engine",
              retryable: true,
            }),
          );
        }, PROBE_TIMEOUT_MS);
      }),
    ]);
    socket.end();
    return true;
  } catch (err) {
    const code = extractErrCode(err instanceof Error ? err : undefined);
    if (code === "ENOENT" || code === "ECONNREFUSED") return false;
    if (err instanceof Error && err.name === "CapcliDomainError") throw err;
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: err instanceof Error ? err.message : String(err) });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
