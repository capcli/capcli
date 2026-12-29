import { FFIType, dlopen, ptr } from "bun:ffi";
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { type Server, type Socket, createConnection, createServer, isIP } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DiagCode,
  FROZEN_LIMITS,
  SOCKET_PATH_MAX_BYTES,
  createCapcliError,
  extractErrCode,
  ignoreEnoentCore,
  propertyValueCore,
  utf8Bytes,
} from "@capcli/protocol";
import type { AfterMsFn, TimerHandle } from "./runtime.types.js";

const IS_WIN32 = process.platform === "win32";

export interface RuntimeSocket {
  readonly write: (bytes: Uint8Array) => number;
  readonly end: () => void;
  readonly terminate: () => void;
  readonly peerUid: () => number | null;
}

export interface RuntimeSocketHandlers {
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

export type RuntimeConnectOptions = UnixSocketOptions | PipeSocketOptions | TcpSocketOptions;

export type RuntimeListenOptions = UnixSocketOptions | PipeSocketOptions | TcpSocketOptions;

export interface RuntimeListener {
  readonly hostname?: string | undefined;
  readonly port?: number | undefined;
  readonly ready?: Promise<void> | undefined;
  readonly stop: (closeActiveConnections?: boolean) => Promise<void>;
}

export { SOCKET_PATH_MAX_BYTES };

export { isIP };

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

function peerUidOf(raw: Bun.Socket<undefined>, kind: "unix" | "tcp"): number | null {
  if (kind !== "unix") return null;
  try {
    const fd: unknown = propertyValueCore(raw, "fd");
    if (typeof fd !== "number" || !Number.isInteger(fd) || fd < 0) return null;
    const fn = loadPeerUidFn();
    if (fn === null) return null;
    return fn(fd);
  } catch {
    return null;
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

export async function connectSocket(options: RuntimeConnectOptions): Promise<RuntimeSocket> {
  if ("pipe" in options) return connectNamedPipe(options.pipe, options.socket);
  if ("unix" in options) {
    assertUnixPathFits(options.unix);
    return wrapSocket(await Bun.connect({ unix: options.unix, socket: definedHandlers(options.socket, "unix") }), "unix");
  }
  return wrapSocket(
    await Bun.connect({ hostname: options.hostname, port: options.port, socket: definedHandlers(options.socket, "tcp") }),
    "tcp",
  );
}

export function listenSocket(options: RuntimeListenOptions): RuntimeListener {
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

const PROBE_NOT_LIVE_CODES: readonly string[] = ["ENOENT", "ENOTDIR", "ECONNREFUSED", "ENOTSOCK", "EINVAL", "ECONNRESET", "EPIPE"];

const probeNotLiveCore = (err: unknown): boolean => {
  const rawCode: unknown = err instanceof Error ? propertyValueCore(err, "code") : undefined;
  const code = typeof rawCode === "string" ? rawCode : extractErrCode(err instanceof Error ? err : undefined);
  if (code !== undefined) return PROBE_NOT_LIVE_CODES.includes(code);
  return err instanceof Error && err.message === "Failed to connect";
};

export async function probeUnixSocketWithDeps(afterMs: AfterMsFn, socketPath: string): Promise<boolean> {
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
    if (probeNotLiveCore(err)) return false;
    if (err instanceof Error && err.name === "CapcliDomainError") throw err;
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: err instanceof Error ? err.message : String(err) });
  } finally {
    if (timer !== undefined) timer.cancel();
  }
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
  return (
    candidates.find((candidate) => utf8Bytes(candidate).byteLength <= SOCKET_PATH_MAX_BYTES) ?? candidates[candidates.length - 1] ?? ""
  );
}

export function ensurePrivateSocketDir(dir: string): void {
  let st: ReturnType<typeof lstatSync> | undefined;
  try {
    st = lstatSync(dir);
  } catch (err) {
    if (extractErrCode(err instanceof Error ? err : null) !== "ENOENT") throw err;
  }
  if (st === undefined) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    st = lstatSync(dir);
  }
  if (st.isSymbolicLink() || !st.isDirectory())
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `socket dir must be a real directory: ${dir}`,
      culprit: "engine",
    });
  if (!IS_WIN32 && dir !== "." && dir !== "./") chmodSync(dir, 0o700);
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

const requireFfiPointer = (ok: number, value: bigint | undefined, fail: () => never): bigint => {
  if (ok === 0 || value === undefined || value === 0n) fail();
  return value ?? 0n;
};

function applyOwnerOnlyPipeDacl(pipePath: string): void {
  const failDacl = (reason: string): never => {
    throw createCapcliError({
      code: DiagCode.E_SANDBOX_UNAVAILABLE,
      remedy: `named pipe owner-only DACL unavailable (${reason}); refusing to serve ${pipePath} under the default DACL`,
      culprit: "engine",
    });
  };
  try {
    const advapi = dlopen("advapi32.dll", {
      ConvertStringSecurityDescriptorToSecurityDescriptorW: {
        args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
        returns: FFIType.i32,
      },
      GetSecurityDescriptorDacl: { args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      SetNamedSecurityInfoW: {
        args: [FFIType.ptr, FFIType.i32, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
        returns: FFIType.u32,
      },
    });
    const kernel = dlopen("kernel32.dll", { LocalFree: { args: [FFIType.ptr], returns: FFIType.ptr } });
    const utf16 = (text: string): Buffer => Buffer.from(`${text}\0`, "utf16le");
    const sdOut = new BigUint64Array(1);
    const sizeOut = new Uint32Array(1);
    const converted = advapi.symbols.ConvertStringSecurityDescriptorToSecurityDescriptorW(
      ptr(utf16("D:P(A;;GA;;;OW)(A;;GA;;;SY)")),
      1,
      ptr(sdOut),
      ptr(sizeOut),
    );
    const sd = requireFfiPointer(converted, sdOut[0], () => failDacl("SDDL conversion failed"));
    try {
      const present = new Int32Array(1);
      const daclOut = new BigUint64Array(1);
      const defaulted = new Int32Array(1);
      const got = advapi.symbols.GetSecurityDescriptorDacl(sd, ptr(present), ptr(daclOut), ptr(defaulted));
      const dacl = requireFfiPointer(got === 0 || present[0] === 0 ? 0 : 1, daclOut[0], () => failDacl("DACL extraction failed"));
      const SE_KERNEL_OBJECT = 6;
      const DACL_SECURITY_INFORMATION = 0x00000004;
      const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000;
      const rc = advapi.symbols.SetNamedSecurityInfoW(
        ptr(utf16(pipePath)),
        SE_KERNEL_OBJECT,
        DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
        null,
        null,
        dacl,
        null,
      );
      if (rc !== 0) failDacl(`SetNamedSecurityInfoW rc=${rc}`);
    } finally {
      kernel.symbols.LocalFree(sd);
    }
  } catch (err) {
    if (err instanceof Error && err.name === "CapcliDomainError") throw err;
    failDacl(err instanceof Error ? err.message : String(err));
  }
}

function listenNamedPipe(name: string, handlers: RuntimeSocketHandlers): RuntimeListener {
  const pipePath = namedPipePath(name);
  if (!IS_WIN32) {
    ensurePrivateSocketDir(dirname(pipePath));
    return listenSocket({ unix: pipePath, socket: handlers });
  }
  const active = new Set<Socket>();
  let daclApplied = false;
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
    server.once("error", (err: Error) => rejectPromise(err));
    server.listen(pipePath, () => {
      try {
        applyOwnerOnlyPipeDacl(pipePath);
        daclApplied = true;
        resolvePromise();
      } catch (err) {
        server.close();
        rejectPromise(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
  return {
    ready,
    stop: async (closeActiveConnections?: boolean): Promise<void> => {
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
