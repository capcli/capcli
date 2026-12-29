import { FFIType, dlopen, ptr, read } from "bun:ffi";
import { constants, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DiagCode, createCapcliError, ioUpstreamError, propertyValueCore } from "@capcli/protocol";

export interface FileLockHandle {
  readonly release: () => void;
}

export interface PosixLockLib {
  readonly flock: (fd: number, operation: number) => number;
  readonly errno: () => number;
  readonly wouldBlock: number;
}

export interface WindowsLockLib {
  readonly createFileW: (path: string) => bigint;
  readonly lockFileEx: (handle: bigint) => number;
  readonly unlockFileEx: (handle: bigint) => number;
  readonly getLastError: () => number;
  readonly closeHandle: (handle: bigint) => number;
}

export interface ExclusiveFileLockOptions {
  readonly platform?: string | undefined;
  readonly posixLib?: PosixLockLib | undefined;
  readonly windowsLib?: WindowsLockLib | undefined;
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
        if (location === 0 || location === 0n) return -1;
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
  const spec = POSIX_LOCK_SPECS[platform];
  if (spec === undefined) throw unavailableError(lockPath, platform, `unsupported platform ${platform}`);
  let lib: ReturnType<typeof dlopen<{ flock: { args: [typeof FFIType.i32, typeof FFIType.i32]; returns: typeof FFIType.i32 } }>>;
  try {
    lib = dlopen(spec.lib, {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      [spec.errnoSymbol]: { args: [], returns: FFIType.ptr },
    });
  } catch (err) {
    throw unavailableError(lockPath, platform, err instanceof Error ? err.message : String(err));
  }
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
  const cached = posixLockLib;
  if (cached === undefined || cached.platform !== platform) throw unavailableError(lockPath, platform, "flock library not loaded");
  return cached.lib;
}

const bestEffort = (fn: () => void): void => {
  try {
    fn();
  } catch {
    return;
  }
};

const makeLockHandle = (releaseFn: () => void): FileLockHandle => {
  let released = false;
  return {
    release: (): void => {
      if (released) return;
      released = true;
      bestEffort(releaseFn);
    },
  };
};

function acquirePosixLock(lockPath: string, platform: string, injected: PosixLockLib | undefined): FileLockHandle {
  const lib = injected ?? loadPosixLockLib(lockPath, platform);
  ensureLockDir(lockPath);
  let fd: number;
  try {
    fd = openSync(lockPath, constants.O_CREAT | constants.O_RDWR, 0o600);
  } catch (err) {
    throw ioUpstreamError(`cannot open lock file ${lockPath}`, err);
  }
  if (lib.flock(fd, LOCK_EX | LOCK_NB) !== 0) {
    const errno = lib.errno();
    bestEffort(() => closeSync(fd));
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

const GENERIC_READ_WRITE = 0xc0000000;
const FILE_SHARE_READ_WRITE_DELETE = 0x00000007;
const OPEN_ALWAYS = 4;
const FILE_ATTRIBUTE_NORMAL = 0x00000080;
const LOCKFILE_EXCLUSIVE_FAIL_IMMEDIATELY = 0x00000003;
const ERROR_SHARING_VIOLATION = 32;
const ERROR_LOCK_VIOLATION = 33;
const INVALID_HANDLE_VALUE = 0xffffffffffffffffn;

let windowsLockLib: WindowsLockLib | undefined;

function loadWindowsLockLib(lockPath: string): WindowsLockLib {
  if (windowsLockLib !== undefined) return windowsLockLib;
  try {
    const kernel32 = dlopen("kernel32.dll", {
      CreateFileW: {
        args: [FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.ptr, FFIType.u32, FFIType.u32, FFIType.u64],
        returns: FFIType.u64,
      },
      LockFileEx: { args: [FFIType.u64, FFIType.u32, FFIType.u32, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
      UnlockFileEx: { args: [FFIType.u64, FFIType.u32, FFIType.u32, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
      GetLastError: { args: [], returns: FFIType.u32 },
      CloseHandle: { args: [FFIType.u64], returns: FFIType.i32 },
    });
    windowsLockLib = {
      createFileW: (path) => {
        const utf16 = Buffer.from(`${path}\0`, "utf16le");
        return kernel32.symbols.CreateFileW(
          ptr(utf16),
          GENERIC_READ_WRITE,
          FILE_SHARE_READ_WRITE_DELETE,
          null,
          OPEN_ALWAYS,
          FILE_ATTRIBUTE_NORMAL,
          0n,
        );
      },
      lockFileEx: (handle) => {
        const overlapped = new BigUint64Array(4);
        return kernel32.symbols.LockFileEx(handle, LOCKFILE_EXCLUSIVE_FAIL_IMMEDIATELY, 0, 1, 0, ptr(overlapped));
      },
      unlockFileEx: (handle) => {
        const overlapped = new BigUint64Array(4);
        return kernel32.symbols.UnlockFileEx(handle, 0, 1, 0, ptr(overlapped));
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
  if (native.startsWith("\\\\?\\")) return native;
  if (/^[a-zA-Z]:\\/.test(native)) return `\\\\?\\${native}`;
  if (native.startsWith("\\\\")) return `\\\\?\\UNC\\${native.slice(2)}`;
  return native;
};

const windowsFailure = (lockPath: string, operation: string, error: number): Error =>
  error === ERROR_SHARING_VIOLATION || error === ERROR_LOCK_VIOLATION
    ? heldError(lockPath)
    : createCapcliError({
        code: DiagCode.E_IO_UPSTREAM,
        remedy: `${operation} ${lockPath} failed (error ${error}); refusing to run unlocked`,
        culprit: "engine",
      });

function acquireWindowsLock(lockPath: string, injected: WindowsLockLib | undefined): FileLockHandle {
  const lib = injected ?? loadWindowsLockLib(lockPath);
  ensureLockDir(lockPath);
  const handle = lib.createFileW(windowsLockPath(lockPath));
  if (handle === 0n || handle === INVALID_HANDLE_VALUE) throw windowsFailure(lockPath, "CreateFileW", lib.getLastError());
  if (lib.lockFileEx(handle) === 0) {
    const error = lib.getLastError();
    bestEffort(() => lib.closeHandle(handle));
    throw windowsFailure(lockPath, "LockFileEx", error);
  }
  return makeLockHandle(() => {
    try {
      lib.unlockFileEx(handle);
    } finally {
      lib.closeHandle(handle);
    }
  });
}

export function acquireExclusiveFileLock(lockPath: string, opts?: ExclusiveFileLockOptions): FileLockHandle {
  const platform = opts?.platform ?? process.platform;
  if (platform === "win32") return acquireWindowsLock(lockPath, opts?.windowsLib);
  if (platform === "linux" || platform === "darwin") return acquirePosixLock(lockPath, platform, opts?.posixLib);
  throw unavailableError(lockPath, platform, "no flock or LockFileEx implementation");
}
