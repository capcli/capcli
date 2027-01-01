import { FFIType, dlopen, ptr, read } from "bun:ffi";
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { type Server, type Socket, createConnection, createServer, isIP } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  CapcliDomainError,
  DiagCode,
  FROZEN_LIMITS,
  SOCKET_PATH_MAX_BYTES,
  concatBytes,
  createCapcliError,
  decodeFail,
  extractErrCode,
  ignoreEnoentCore,
  propertyValueCore,
  utf8Bytes,
} from "@capcli/protocol";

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

const probeNotLiveCore = (err: unknown): boolean => {
  const rawCode: unknown = err instanceof Error ? propertyValueCore(err, "code") : undefined;
  const code = typeof rawCode === "string" ? rawCode : extractErrCode(err instanceof Error ? err : undefined);
  if (code !== undefined) return PROBE_NOT_LIVE_CODES.includes(code);
  return err instanceof Error && err.message === "Failed to connect";
};

export async function probeUnixSocket(socketPath: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const connect = connectSocket({ unix: socketPath, socket: { data: () => undefined, error: () => undefined } });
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
              remedy: `rpc probe timed out: ${socketPath}; safe to retry`,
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
    if (probeNotLiveCore(err)) return false;
    if (err instanceof Error && err.name === "CapcliDomainError") throw err;
    throw createCapcliError({ code: DiagCode.E_IO_UPSTREAM, remedy: err instanceof Error ? err.message : String(err) });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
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
  const fitting = candidates.find((candidate) => utf8Bytes(candidate).byteLength <= SOCKET_PATH_MAX_BYTES);
  if (fitting === undefined)
    throw createCapcliError({
      code: DiagCode.E_CONTRACT_VIOLATION,
      remedy: `named pipe socket path exceeds ${SOCKET_PATH_MAX_BYTES} bytes for pipe ${name}; use a shorter pipe name or tmp dir`,
      culprit: "caller",
    });
  return fitting;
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

export interface PipeSecurityLib {
  readonly convertStringSecurityDescriptor: (sddl: Buffer, revision: number, sdOut: BigUint64Array, sizeOut: Uint32Array) => number;
  readonly getSecurityDescriptorDacl: (sd: bigint, present: Int32Array, daclOut: BigUint64Array, defaulted: Int32Array) => number;
  readonly setSecurityInfo: (
    handle: bigint,
    objectType: number,
    securityInfo: number,
    owner: null,
    group: null,
    dacl: bigint,
    sacl: null,
  ) => number;
  readonly getSecurityInfo: (handle: bigint, objectType: number, securityInfo: number, sdOut: BigUint64Array) => number;
  readonly convertSecurityDescriptorToString: (sd: bigint, revision: number, securityInfo: number) => string | null;
  readonly createFile: (name: Buffer, access: number, shareMode: number, disposition: number, flags: number) => bigint;
  readonly waitNamedPipe: (name: Buffer, timeoutMs: number) => number;
  readonly closeHandle: (handle: bigint) => number;
  readonly getLastError: () => number;
  readonly localFree: (value: bigint) => bigint;
}

const PIPE_OWNER_ONLY_SDDL = "D:P(A;;GA;;;OW)(A;;GA;;;SY)";
const SDDL_REVISION_1 = 1;
const SE_KERNEL_OBJECT = 6;
const DACL_SECURITY_INFORMATION = 0x00000004;
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000;
const READ_CONTROL = 0x00020000;
const WRITE_DAC = 0x00040000;
const SYNCHRONIZE = 0x00100000;
const OPEN_EXISTING = 3;
const ERROR_PIPE_BUSY = 231;
const INVALID_HANDLE_VALUE = 0xffffffffffffffffn;

const PIPE_FFI_SUPPORTED_ARCHES: ReadonlySet<string> = new Set(["x64", "arm64"]);

export function assertPipeFfiAbiSupported(arch: string): void {
  if (PIPE_FFI_SUPPORTED_ARCHES.has(arch)) return;
  throw createCapcliError({
    code: DiagCode.E_SANDBOX_UNAVAILABLE,
    remedy: `named pipe DACL FFI unavailable on ${arch} (unsupported pointer-width ABI; requires a 64-bit x64/arm64 process); refusing to serve under the default DACL`,
    culprit: "engine",
  });
}

const releaseQuietly = (release: () => void): void => {
  try {
    release();
  } catch {
    return;
  }
};

let pipeSecurityLib: PipeSecurityLib | undefined;

const loadPipeSecurityLib = (): PipeSecurityLib => {
  if (pipeSecurityLib !== undefined) return pipeSecurityLib;
  assertPipeFfiAbiSupported(process.arch);
  const advapi = dlopen("advapi32.dll", {
    ConvertStringSecurityDescriptorToSecurityDescriptorW: {
      args: [FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    ConvertSecurityDescriptorToStringSecurityDescriptorW: {
      args: [FFIType.u64, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.ptr],
      returns: FFIType.i32,
    },
    GetSecurityDescriptorDacl: { args: [FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    GetSecurityInfo: {
      args: [FFIType.u64, FFIType.i32, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr],
      returns: FFIType.u32,
    },
    SetSecurityInfo: {
      args: [FFIType.u64, FFIType.i32, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr],
      returns: FFIType.u32,
    },
  });
  const kernel = dlopen("kernel32.dll", {
    CreateFileW: {
      args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr],
      returns: FFIType.u64,
    },
    WaitNamedPipeW: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
    CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
    GetLastError: { args: [], returns: FFIType.u32 },
    LocalFree: { args: [FFIType.u64], returns: FFIType.u64 },
  });
  pipeSecurityLib = {
    convertStringSecurityDescriptor: (sddl, revision, sdOut, sizeOut) =>
      advapi.symbols.ConvertStringSecurityDescriptorToSecurityDescriptorW(ptr(sddl), revision, ptr(sdOut), ptr(sizeOut)),
    getSecurityDescriptorDacl: (sd, present, daclOut, defaulted) =>
      advapi.symbols.GetSecurityDescriptorDacl(sd, ptr(present), ptr(daclOut), ptr(defaulted)),
    setSecurityInfo: (handle, objectType, securityInfo, owner, group, dacl, sacl) =>
      advapi.symbols.SetSecurityInfo(handle, objectType, securityInfo, owner, group, dacl, sacl),
    getSecurityInfo: (handle, objectType, securityInfo, sdOut) =>
      advapi.symbols.GetSecurityInfo(handle, objectType, securityInfo, null, null, null, null, ptr(sdOut)),
    convertSecurityDescriptorToString: (sd, revision, securityInfo) => {
      const stringOut = new BigUint64Array(1);
      const lengthOut = new Uint32Array(1);
      const ok = advapi.symbols.ConvertSecurityDescriptorToStringSecurityDescriptorW(
        sd,
        revision,
        securityInfo,
        ptr(stringOut),
        ptr(lengthOut),
      );
      const textPtr = stringOut[0];
      if (ok === 0 || textPtr === undefined || textPtr === 0n) {
        if (textPtr !== undefined && textPtr !== 0n) releaseQuietly(() => kernel.symbols.LocalFree(textPtr));
        return null;
      }
      try {
        const units: number[] = [];
        for (let offset = 0; offset < 16_384; offset += 2) {
          const unit = read.u16(Number(textPtr), offset);
          if (unit === 0) break;
          units.push(unit);
        }
        return String.fromCharCode(...units);
      } finally {
        releaseQuietly(() => kernel.symbols.LocalFree(textPtr));
      }
    },
    createFile: (name, access, shareMode, disposition, flags) =>
      kernel.symbols.CreateFileW(ptr(name), access, shareMode, null, disposition, flags, null),
    waitNamedPipe: (name, timeoutMs) => kernel.symbols.WaitNamedPipeW(ptr(name), timeoutMs),
    closeHandle: (handle) => kernel.symbols.CloseHandle(handle),
    getLastError: () => kernel.symbols.GetLastError(),
    localFree: (value) => kernel.symbols.LocalFree(value),
  };
  return pipeSecurityLib;
};

type PipeDaclFail = (reason: string) => never;

const utf16z = (text: string): Buffer => Buffer.from(`${text}\0`, "utf16le");

const convertOwnerOnlySddl = (lib: PipeSecurityLib, fail: PipeDaclFail): bigint => {
  const sdOut = new BigUint64Array(1);
  const sizeOut = new Uint32Array(1);
  let converted: number;
  try {
    converted = lib.convertStringSecurityDescriptor(utf16z(PIPE_OWNER_ONLY_SDDL), SDDL_REVISION_1, sdOut, sizeOut);
  } catch (err) {
    const allocated = sdOut[0];
    if (allocated !== undefined && allocated !== 0n) releaseQuietly(() => lib.localFree(allocated));
    throw err;
  }
  const sd = sdOut[0];
  if (converted === 0 || sd === undefined || sd === 0n) {
    if (sd !== undefined && sd !== 0n) releaseQuietly(() => lib.localFree(sd));
    fail(`SDDL conversion failed error=${lib.getLastError()}`);
  }
  return sd ?? 0n;
};

const extractPipeDacl = (lib: PipeSecurityLib, securityDescriptor: bigint, fail: PipeDaclFail): bigint => {
  const present = new Int32Array(1);
  const daclOut = new BigUint64Array(1);
  const defaulted = new Int32Array(1);
  const got = lib.getSecurityDescriptorDacl(securityDescriptor, present, daclOut, defaulted);
  const dacl = daclOut[0];
  if (got === 0 || present[0] === 0 || dacl === undefined || dacl === 0n) fail(`DACL extraction failed error=${lib.getLastError()}`);
  return dacl ?? 0n;
};

const openPipeHandle = (lib: PipeSecurityLib, pipePath: string, fail: PipeDaclFail): bigint => {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const handle = lib.createFile(utf16z(pipePath), READ_CONTROL | WRITE_DAC | SYNCHRONIZE, 0, OPEN_EXISTING, 0);
    if (handle !== 0n && handle !== INVALID_HANDLE_VALUE) return handle;
    const error = lib.getLastError();
    if (error !== ERROR_PIPE_BUSY) fail(`CreateFileW failed error=${error}`);
    if (lib.waitNamedPipe(utf16z(pipePath), 1000) === 0) fail(`WaitNamedPipeW failed error=${lib.getLastError()}`);
  }
  return fail("pipe stayed busy while applying DACL");
};

const assertOwnerOnlyReadback = (lib: PipeSecurityLib, handle: bigint, fail: PipeDaclFail): void => {
  const sdOut = new BigUint64Array(1);
  try {
    const rc = lib.getSecurityInfo(handle, SE_KERNEL_OBJECT, DACL_SECURITY_INFORMATION, sdOut);
    const sd = sdOut[0];
    if (rc !== 0 || sd === undefined || sd === 0n) fail(`GetSecurityInfo rc=${rc}`);
    const sddl = lib.convertSecurityDescriptorToString(sd ?? 0n, SDDL_REVISION_1, DACL_SECURITY_INFORMATION);
    if (sddl === null) fail(`SDDL readback conversion failed error=${lib.getLastError()}`);
    const text = sddl ?? "";
    if (!text.startsWith("D:P") || /;;;(WD|AU|AN|BU|IU|NU)\)/.test(text)) fail(`DACL readback is not owner-only: ${text}`);
  } finally {
    const sd = sdOut[0];
    if (sd !== undefined && sd !== 0n) releaseQuietly(() => lib.localFree(sd));
  }
};

export function applyOwnerOnlyPipeDacl(lib: PipeSecurityLib, pipePath: string): void {
  const fail: PipeDaclFail = decodeFail(DiagCode.E_SANDBOX_UNAVAILABLE, "engine");
  let securityDescriptor = 0n;
  let handle = 0n;
  try {
    securityDescriptor = convertOwnerOnlySddl(lib, fail);
    const dacl = extractPipeDacl(lib, securityDescriptor, fail);
    handle = openPipeHandle(lib, pipePath, fail);
    const rc = lib.setSecurityInfo(
      handle,
      SE_KERNEL_OBJECT,
      (DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION) >>> 0,
      null,
      null,
      dacl,
      null,
    );
    if (rc !== 0) fail(`SetSecurityInfo rc=${rc}`);
    assertOwnerOnlyReadback(lib, handle, fail);
  } catch (err) {
    let reason = String(err);
    if (err instanceof CapcliDomainError) reason = err.diagnostic.remedy;
    else if (err instanceof Error) reason = err.message;
    throw createCapcliError({
      code: DiagCode.E_SANDBOX_UNAVAILABLE,
      remedy: `named pipe owner-only DACL unavailable (${reason}); refusing to serve ${pipePath} under the default DACL`,
      culprit: "engine",
    });
  } finally {
    if (handle !== 0n && handle !== INVALID_HANDLE_VALUE) releaseQuietly(() => lib.closeHandle(handle));
    if (securityDescriptor !== 0n) releaseQuietly(() => lib.localFree(securityDescriptor));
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
