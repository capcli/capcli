import { FFIType, dlopen, ptr, read } from "bun:ffi";
import { constants, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import {
  DiagCode,
  createCapcliError,
  errorMessageOfCore,
  ioUpstreamError,
  propertyValueCore,
  sandboxUnavailableError,
} from "@capcli/protocol";

export interface FileLockHandle {
  readonly release: () => void;
}

export interface PosixLockLib {
  readonly flock: (fd: number, operation: number) => number;
  readonly errno: () => number;
  readonly wouldBlock: number;
}

export interface WindowsLockLib {
  readonly createFileW: (path: string, shareDelete: boolean, noFollow: boolean) => bigint;
  readonly lockFileEx: (handle: bigint, offset: bigint) => number;
  readonly unlockFileEx: (handle: bigint, offset: bigint) => number;
  readonly getLastError: () => number;
  readonly closeHandle: (handle: bigint) => number;
}

interface ExclusiveFileLockOptions {
  readonly platform?: string | undefined;
  readonly arch?: string | undefined;
  readonly posixLib?: PosixLockLib | undefined;
  readonly windowsLib?: WindowsLockLib | undefined;
  readonly shareDelete?: boolean | undefined;
  readonly noFollow?: boolean | undefined;
  readonly lockOffset?: bigint | undefined;
}

const LOCK_FFI_SUPPORTED_ARCHES: ReadonlySet<string> = new Set(["x64", "arm64"]);

export function assertLockFfiAbiSupported(arch: string, lockPath: string): void {
  if (LOCK_FFI_SUPPORTED_ARCHES.has(arch)) return;
  throw createCapcliError({
    code: DiagCode.E_SANDBOX_UNAVAILABLE,
    remedy: `exclusive file lock unavailable on ${arch} (unsupported pointer-width ABI; requires a 64-bit x64/arm64 process); refusing to run unlocked against ${lockPath}`,
    culprit: "engine",
  });
}

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;

function ensureLockDir(lockPath: string): void {
  const dir = dirname(lockPath);
  if (dir === "." || dir.length === 0) return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (err) {
    throw ioUpstreamError(`cannot create lock directory ${dir}`, err);
  }
}

const posixLockLibs = new Map<string, PosixLockLib>();

const cachePosixLockLib = (
  platform: string,
  flock: (fd: number, operation: number) => number,
  errnoLocation: () => unknown,
  wouldBlock: number,
): void => {
  posixLockLibs.set(platform, {
    flock,
    errno: () => {
      const location = errnoLocation();
      if (location === 0 || location === 0n) return -1;
      return typeof location === "number" || typeof location === "bigint" ? read.i32(location) : -1;
    },
    wouldBlock,
  });
};

const POSIX_LOCK_SPECS: Readonly<Record<string, { readonly lib: string; readonly errnoSymbol: string; readonly wouldBlock: number }>> = {
  linux: { lib: "libc.so.6", errnoSymbol: "__errno_location", wouldBlock: 11 },
  darwin: { lib: "libSystem.B.dylib", errnoSymbol: "__error", wouldBlock: 35 },
};

function loadPosixLockLib(lockPath: string, platform: string): PosixLockLib {
  const cachedLib = posixLockLibs.get(platform);
  if (cachedLib !== undefined) return cachedLib;
  const spec = POSIX_LOCK_SPECS[platform];
  if (spec === undefined)
    throw createCapcliError({
      code: DiagCode.E_SANDBOX_UNAVAILABLE,
      remedy: `exclusive file lock unavailable on ${platform} (unsupported platform ${platform}); refusing to run unlocked against ${lockPath}`,
      culprit: "engine",
    });
  let lib: ReturnType<typeof dlopen<{ flock: { args: [typeof FFIType.i32, typeof FFIType.i32]; returns: typeof FFIType.i32 } }>>;
  try {
    lib = dlopen(spec.lib, {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
      [spec.errnoSymbol]: { args: [], returns: FFIType.ptr },
    });
  } catch (err) {
    throw sandboxUnavailableError(
      `exclusive file lock unavailable on ${platform} (${errorMessageOfCore(err)}); refusing to run unlocked against ${lockPath}`,
    );
  }
  const errnoValue = propertyValueCore(lib.symbols, spec.errnoSymbol);
  const isErrnoFn = (value: unknown): value is () => unknown => typeof value === "function";
  if (!isErrnoFn(errnoValue))
    throw createCapcliError({
      code: DiagCode.E_SANDBOX_UNAVAILABLE,
      remedy: `exclusive file lock unavailable on ${platform} (missing ${spec.errnoSymbol} in ${spec.lib}); refusing to run unlocked against ${lockPath}`,
      culprit: "engine",
    });
  const errnoFn = errnoValue;
  cachePosixLockLib(
    platform,
    (fd, operation) => lib.symbols.flock(fd, operation),
    () => errnoFn(),
    spec.wouldBlock,
  );
  const cached = posixLockLibs.get(platform);
  if (cached === undefined)
    throw createCapcliError({
      code: DiagCode.E_SANDBOX_UNAVAILABLE,
      remedy: `exclusive file lock unavailable on ${platform} (flock library not loaded); refusing to run unlocked against ${lockPath}`,
      culprit: "engine",
    });
  return cached;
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

function acquirePosixLock(lockPath: string, platform: string, opts: ExclusiveFileLockOptions | undefined): FileLockHandle {
  const lib = opts?.posixLib ?? loadPosixLockLib(lockPath, platform);
  ensureLockDir(lockPath);
  let fd: number;
  try {
    const noFollow = opts?.noFollow === true && typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
    fd = openSync(lockPath, constants.O_CREAT | constants.O_RDWR | noFollow, 0o600);
  } catch (err) {
    throw ioUpstreamError(`cannot open lock file ${lockPath}`, err);
  }
  let flockRc: number;
  try {
    flockRc = lib.flock(fd, LOCK_EX | LOCK_NB);
  } catch (err) {
    bestEffort(() => closeSync(fd));
    throw ioUpstreamError(`flock ${lockPath} failed; refusing to run unlocked`, err);
  }
  if (flockRc !== 0) {
    let errno: number;
    try {
      errno = lib.errno();
    } finally {
      bestEffort(() => closeSync(fd));
    }
    if (errno === lib.wouldBlock)
      throw createCapcliError({
        code: DiagCode.E_TXN_TIMEOUT,
        remedy: `exclusive lock ${lockPath} is already held by another capcli process; stop that process before retrying`,
        culprit: "caller",
      });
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
const FILE_SHARE_READ_WRITE = 0x00000003;
const FILE_SHARE_DELETE = 0x00000004;
const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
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
    const overlappedAt = (offset: bigint): BigUint64Array => {
      const overlapped = new BigUint64Array(4);
      overlapped[2] = offset;
      return overlapped;
    };
    windowsLockLib = {
      createFileW: (path, shareDelete, noFollow) => {
        const utf16 = Buffer.from(`${path}\0`, "utf16le");
        return kernel32.symbols.CreateFileW(
          ptr(utf16),
          GENERIC_READ_WRITE,
          FILE_SHARE_READ_WRITE | (shareDelete ? FILE_SHARE_DELETE : 0),
          null,
          OPEN_ALWAYS,
          FILE_ATTRIBUTE_NORMAL | (noFollow ? FILE_FLAG_OPEN_REPARSE_POINT : 0),
          0n,
        );
      },
      lockFileEx: (handle, offset) =>
        kernel32.symbols.LockFileEx(handle, LOCKFILE_EXCLUSIVE_FAIL_IMMEDIATELY, 0, 1, 0, ptr(overlappedAt(offset))),
      unlockFileEx: (handle, offset) => kernel32.symbols.UnlockFileEx(handle, 0, 1, 0, ptr(overlappedAt(offset))),
      getLastError: () => kernel32.symbols.GetLastError(),
      closeHandle: (handle) => kernel32.symbols.CloseHandle(handle),
    };
  } catch (err) {
    throw sandboxUnavailableError(
      `exclusive file lock unavailable on win32 (${errorMessageOfCore(err)}); refusing to run unlocked against ${lockPath}`,
    );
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
    ? createCapcliError({
        code: DiagCode.E_TXN_TIMEOUT,
        remedy: `exclusive lock ${lockPath} is already held by another capcli process; stop that process before retrying`,
        culprit: "caller",
      })
    : createCapcliError({
        code: DiagCode.E_IO_UPSTREAM,
        remedy: `${operation} ${lockPath} failed (error ${error}); refusing to run unlocked`,
        culprit: "engine",
      });

function acquireWindowsLock(lockPath: string, opts: ExclusiveFileLockOptions | undefined): FileLockHandle {
  const lib = opts?.windowsLib ?? loadWindowsLockLib(lockPath);
  ensureLockDir(lockPath);
  const offset = opts?.lockOffset ?? 0n;
  let handle: bigint;
  try {
    handle = lib.createFileW(windowsLockPath(lockPath), opts?.shareDelete === true, opts?.noFollow === true);
  } catch (err) {
    throw ioUpstreamError(`CreateFileW ${lockPath} failed; refusing to run unlocked`, err);
  }
  if (handle === 0n || handle === INVALID_HANDLE_VALUE) throw windowsFailure(lockPath, "CreateFileW", lib.getLastError());
  let lockRc: number;
  try {
    lockRc = lib.lockFileEx(handle, offset);
  } catch (err) {
    bestEffort(() => lib.closeHandle(handle));
    throw ioUpstreamError(`LockFileEx ${lockPath} failed; refusing to run unlocked`, err);
  }
  if (lockRc === 0) {
    let error: number;
    try {
      error = lib.getLastError();
    } finally {
      bestEffort(() => lib.closeHandle(handle));
    }
    throw windowsFailure(lockPath, "LockFileEx", error);
  }
  return makeLockHandle(() => {
    try {
      lib.unlockFileEx(handle, offset);
    } finally {
      lib.closeHandle(handle);
    }
  });
}

export function acquireExclusiveFileLock(lockPath: string, opts?: ExclusiveFileLockOptions): FileLockHandle {
  assertLockFfiAbiSupported(opts?.arch ?? process.arch, lockPath);
  const platform = opts?.platform ?? process.platform;
  if (platform === "win32") return acquireWindowsLock(lockPath, opts);
  if (platform === "linux" || platform === "darwin") return acquirePosixLock(lockPath, platform, opts);
  throw createCapcliError({
    code: DiagCode.E_SANDBOX_UNAVAILABLE,
    remedy: `exclusive file lock unavailable on ${platform} (no flock or LockFileEx implementation); refusing to run unlocked against ${lockPath}`,
    culprit: "engine",
  });
}
