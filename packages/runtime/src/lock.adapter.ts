import { FFIType, dlopen, ptr, read } from "bun:ffi";
import { constants, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DiagCode, createCapcliError, ioUpstreamError, propertyValueCore } from "@capcli/protocol";

export interface FileLockHandle {
  readonly release: () => void;
}

export interface ExclusiveFileLockOptions {
  readonly platform?: string | undefined;
}

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

const heldError = (lockPath: string): Error =>
  createCapcliError({
    code: DiagCode.E_TXN_TIMEOUT,
    remedy: `exclusive lock ${lockPath} is already held by another capcli process; stop that process before retrying`,
    culprit: "caller",
  });

const unavailableError = (lockPath: string, platform: string, reason: string): Error =>
  createCapcliError({
    code: DiagCode.E_SANDBOX_UNAVAILABLE,
    remedy: `exclusive file lock unavailable on ${platform} (${reason}); refusing to run unlocked against ${lockPath}`,
    culprit: "engine",
  });

function ensureLockDir(lockPath: string): void {
  const dir = dirname(lockPath);
  if (dir === "." || dir.length === 0) return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw ioUpstreamError(`cannot create lock directory ${dir}`, err);
  }
}

interface PosixLockLib {
  readonly flock: (fd: number, operation: number) => number;
  readonly errno: () => number;
  readonly wouldBlock: number;
}

let posixLockLib: { readonly platform: string; readonly lib: PosixLockLib } | undefined;

const cachePosixLockLib = (
  platform: string,
  flock: (fd: number, operation: number) => number,
  errnoLocation: () => unknown,
  wouldBlock: number,
): void => {
  posixLockLib = {
    platform,
    lib: {
      flock,
      errno: () => {
        const location = errnoLocation();
        return typeof location === "number" || typeof location === "bigint" ? read.i32(location) : -1;
      },
      wouldBlock,
    },
  };
};

const POSIX_LOCK_SPECS: Readonly<Record<string, { readonly lib: string; readonly errnoSymbol: string; readonly wouldBlock: number }>> = {
  linux: { lib: "libc.so.6", errnoSymbol: "__errno_location", wouldBlock: 11 },
  darwin: { lib: "libSystem.B.dylib", errnoSymbol: "__error", wouldBlock: 35 },
};

function loadPosixLockLib(lockPath: string, platform: string): PosixLockLib {
  if (posixLockLib !== undefined && posixLockLib.platform === platform) return posixLockLib.lib;
  try {
    const spec = POSIX_LOCK_SPECS[platform] ?? POSIX_LOCK_SPECS["darwin"];
    if (spec === undefined) throw unavailableError(lockPath, platform, `unsupported platform ${platform}`);
    const lib = dlopen(spec.lib, {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      [spec.errnoSymbol]: { args: [], returns: FFIType.ptr },
    });
    const errnoValue = propertyValueCore(lib.symbols, spec.errnoSymbol);
    const isErrnoFn = (value: unknown): value is () => unknown => typeof value === "function";
    if (!isErrnoFn(errnoValue)) throw unavailableError(lockPath, platform, `missing ${spec.errnoSymbol} in ${spec.lib}`);
    const errnoFn = errnoValue;
    cachePosixLockLib(
      platform,
      (fd, operation) => lib.symbols.flock(fd, operation),
      () => errnoFn(),
      spec.wouldBlock,
    );
  } catch (err) {
    throw unavailableError(lockPath, platform, err instanceof Error ? err.message : String(err));
  }
  const cached = posixLockLib;
  if (cached === undefined) throw unavailableError(lockPath, platform, "flock library not loaded");
  return cached.lib;
}

const makeLockHandle = (releaseFn: () => void): FileLockHandle => {
  let released = false;
  return {
    release: (): void => {
      if (released) return;
      released = true;
      releaseFn();
    },
  };
};

function acquirePosixLock(lockPath: string, platform: string): FileLockHandle {
  const lib = loadPosixLockLib(lockPath, platform);
  ensureLockDir(lockPath);
  let fd: number;
  try {
    fd = openSync(lockPath, constants.O_CREAT | constants.O_RDWR, 0o600);
  } catch (err) {
    throw ioUpstreamError(`cannot open lock file ${lockPath}`, err);
  }
  if (lib.flock(fd, LOCK_EX | LOCK_NB) !== 0) {
    const errno = lib.errno();
    closeSync(fd);
    if (errno === lib.wouldBlock) throw heldError(lockPath);
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `flock ${lockPath} failed (errno ${errno}); refusing to run unlocked`,
      culprit: "engine",
    });
  }
  return makeLockHandle(() => {
    try {
      lib.flock(fd, LOCK_UN);
    } finally {
      closeSync(fd);
    }
  });
}

interface WindowsLockLib {
  readonly createFileW: (path: string) => bigint;
  readonly getLastError: () => number;
  readonly closeHandle: (handle: bigint) => number;
}

let windowsLockLib: WindowsLockLib | undefined;

function loadWindowsLockLib(lockPath: string): WindowsLockLib {
  if (windowsLockLib !== undefined) return windowsLockLib;
  try {
    const kernel32 = dlopen("kernel32.dll", {
      CreateFileW: {
        args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr],
        returns: FFIType.u64,
      },
      GetLastError: { args: [], returns: FFIType.u32 },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    });
    windowsLockLib = {
      createFileW: (path) => {
        const utf16 = Buffer.from(`${path}\0`, "utf16le");
        return kernel32.symbols.CreateFileW(ptr(utf16), 0xc0000000, 0, null, 4, 0x80, null);
      },
      getLastError: () => kernel32.symbols.GetLastError(),
      closeHandle: (handle) => kernel32.symbols.CloseHandle(handle),
    };
  } catch (err) {
    throw unavailableError(lockPath, "win32", err instanceof Error ? err.message : String(err));
  }
  return windowsLockLib;
}

const windowsLockPath = (lockPath: string): string => {
  const native = lockPath.replaceAll("/", "\\");
  if (/^[a-zA-Z]:\\/.test(native)) return `\\\\?\\${native}`;
  if (native.startsWith("\\\\")) return `\\\\?\\UNC\\${native.slice(2)}`;
  return native;
};

function acquireWindowsLock(lockPath: string): FileLockHandle {
  const lib = loadWindowsLockLib(lockPath);
  ensureLockDir(lockPath);
  const handle = lib.createFileW(windowsLockPath(lockPath));
  if (handle === 0n || handle === 0xffffffffffffffffn) {
    const error = lib.getLastError();
    if (error === 32 || error === 33) throw heldError(lockPath);
    throw createCapcliError({
      code: DiagCode.E_IO_UPSTREAM,
      remedy: `CreateFileW ${lockPath} failed (error ${error}); refusing to run unlocked`,
      culprit: "engine",
    });
  }
  return makeLockHandle(() => {
    lib.closeHandle(handle);
  });
}

export function acquireExclusiveFileLock(lockPath: string, opts?: ExclusiveFileLockOptions): FileLockHandle {
  const platform = opts?.platform ?? process.platform;
  if (platform === "win32") return acquireWindowsLock(lockPath);
  if (platform === "linux" || platform === "darwin") return acquirePosixLock(lockPath, platform);
  throw unavailableError(lockPath, platform, "no flock or share-none handle implementation");
}
