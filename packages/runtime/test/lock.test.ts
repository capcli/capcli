import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapcliDomainError, DiagCode } from "@capcli/protocol";
import { withSqliteRebuildLock } from "../src/compose.wire.js";
import { type PosixLockLib, type WindowsLockLib, acquireExclusiveFileLock, assertLockFfiAbiSupported } from "../src/lock.adapter.js";

const IS_WIN32 = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "capcli-lock-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

const thrownCode = (fn: () => unknown): string => {
  try {
    fn();
  } catch (err) {
    if (err instanceof CapcliDomainError) return err.diagnostic.code;
    throw err;
  }
  throw new Error("expected function to throw");
};

interface FakeWindows {
  readonly lib: WindowsLockLib;
  readonly calls: string[];
  readonly paths: string[];
}

const fakeWindows = (over: {
  readonly handle?: bigint;
  readonly lockRc?: number;
  readonly error?: number;
  readonly unlockThrows?: boolean;
  readonly lockThrows?: boolean;
}): FakeWindows => {
  const calls: string[] = [];
  const paths: string[] = [];
  return {
    calls,
    paths,
    lib: {
      createFileW: (path, shareDelete, noFollow) => {
        calls.push(`create:shareDelete=${shareDelete}:noFollow=${noFollow}`);
        paths.push(path);
        return over.handle ?? 4242n;
      },
      lockFileEx: (handle, offset) => {
        calls.push(`lock:${handle}:${offset}`);
        if (over.lockThrows === true) throw new Error("lock boom");
        return over.lockRc ?? 1;
      },
      unlockFileEx: (handle, offset) => {
        calls.push(`unlock:${handle}:${offset}`);
        if (over.unlockThrows === true) throw new Error("unlock boom");
        return 1;
      },
      getLastError: () => over.error ?? 0,
      closeHandle: (handle) => {
        calls.push(`close:${handle}`);
        return 1;
      },
    },
  };
};

describe("windows lock branch via injected lib", () => {
  test("first acquire locks the created handle; release unlocks and closes exactly once", () => {
    const fake = fakeWindows({});
    const lockPath = join(root, "win-ok", "private", "capcli.lock");
    const lock = acquireExclusiveFileLock(lockPath, { platform: "win32", windowsLib: fake.lib });
    expect(fake.calls).toEqual(["create:shareDelete=false:noFollow=false", "lock:4242:0"]);
    expect(fake.paths[0]?.endsWith("private\\capcli.lock")).toBe(true);
    expect(fake.paths[0]?.includes("/")).toBe(false);
    lock.release();
    lock.release();
    expect(fake.calls).toEqual(["create:shareDelete=false:noFollow=false", "lock:4242:0", "unlock:4242:0", "close:4242"]);
  });

  test("already namespaced path is not prefixed twice", () => {
    if (IS_WIN32) return;
    const fake = fakeWindows({});
    const lockPath = "\\\\?\\C:\\state\\private\\capcli.lock";
    acquireExclusiveFileLock(lockPath, { platform: "win32", windowsLib: fake.lib }).release();
    expect(fake.paths).toEqual([lockPath]);
  });

  test("LockFileEx contention is typed held and closes the handle without unlocking", () => {
    const fake = fakeWindows({ lockRc: 0, error: 33 });
    const lockPath = join(root, "win-held", "capcli.lock");
    expect(thrownCode(() => acquireExclusiveFileLock(lockPath, { platform: "win32", windowsLib: fake.lib }))).toBe(DiagCode.E_TXN_TIMEOUT);
    expect(fake.calls).toEqual(["create:shareDelete=false:noFollow=false", "lock:4242:0", "close:4242"]);
  });

  test("LockFileEx non-contention failure is typed IO, never held, and closes the handle", () => {
    const fake = fakeWindows({ lockRc: 0, error: 5 });
    const lockPath = join(root, "win-io", "capcli.lock");
    expect(thrownCode(() => acquireExclusiveFileLock(lockPath, { platform: "win32", windowsLib: fake.lib }))).toBe(DiagCode.E_IO_UPSTREAM);
    expect(fake.calls).toEqual(["create:shareDelete=false:noFollow=false", "lock:4242:0", "close:4242"]);
  });

  test("CreateFileW sharing violation is held; other errors are IO; neither locks nor closes", () => {
    const held = fakeWindows({ handle: 0xffffffffffffffffn, error: 32 });
    expect(
      thrownCode(() => acquireExclusiveFileLock(join(root, "win-share", "capcli.lock"), { platform: "win32", windowsLib: held.lib })),
    ).toBe(DiagCode.E_TXN_TIMEOUT);
    expect(held.calls).toEqual(["create:shareDelete=false:noFollow=false"]);
    const io = fakeWindows({ handle: 0n, error: 3 });
    expect(
      thrownCode(() => acquireExclusiveFileLock(join(root, "win-missing", "capcli.lock"), { platform: "win32", windowsLib: io.lib })),
    ).toBe(DiagCode.E_IO_UPSTREAM);
    expect(io.calls).toEqual(["create:shareDelete=false:noFollow=false"]);
  });

  test("share-delete, no-follow and byte-range offset are opt-in and threaded through", () => {
    const fake = fakeWindows({});
    const lock = acquireExclusiveFileLock(join(root, "win-opts", "capcli.db"), {
      platform: "win32",
      windowsLib: fake.lib,
      shareDelete: true,
      noFollow: true,
      lockOffset: 0x4000000000000000n,
    });
    lock.release();
    expect(fake.calls).toEqual([
      "create:shareDelete=true:noFollow=true",
      "lock:4242:4611686018427387904",
      "unlock:4242:4611686018427387904",
      "close:4242",
    ]);
  });

  test("LockFileEx throwing closes the handle and surfaces typed IO", () => {
    const fake = fakeWindows({ lockThrows: true });
    expect(
      thrownCode(() => acquireExclusiveFileLock(join(root, "win-lock-throws", "capcli.lock"), { platform: "win32", windowsLib: fake.lib })),
    ).toBe(DiagCode.E_IO_UPSTREAM);
    expect(fake.calls).toEqual(["create:shareDelete=false:noFollow=false", "lock:4242:0", "close:4242"]);
  });

  test("release still closes when unlock throws and never throws itself", () => {
    const fake = fakeWindows({ unlockThrows: true });
    const lock = acquireExclusiveFileLock(join(root, "win-unlock-throws", "capcli.lock"), { platform: "win32", windowsLib: fake.lib });
    lock.release();
    lock.release();
    expect(fake.calls).toEqual(["create:shareDelete=false:noFollow=false", "lock:4242:0", "unlock:4242:0", "close:4242"]);
  });
});

describe("posix lock branch via injected lib", () => {
  const fakePosix = (flockRc: number, errno: number, wouldBlock: number): { lib: PosixLockLib; ops: number[] } => {
    const ops: number[] = [];
    return {
      ops,
      lib: {
        flock: (_fd, operation) => {
          ops.push(operation);
          return operation === 8 ? 0 : flockRc;
        },
        errno: () => errno,
        wouldBlock,
      },
    };
  };

  test("darwin would-block errno 35 is typed held", () => {
    const fake = fakePosix(-1, 35, 35);
    const lockPath = join(root, "darwin-held", "capcli.lock");
    expect(thrownCode(() => acquireExclusiveFileLock(lockPath, { platform: "darwin", posixLib: fake.lib }))).toBe(DiagCode.E_TXN_TIMEOUT);
    expect(fake.ops).toEqual([6]);
  });

  test("darwin flock success releases with LOCK_UN exactly once", () => {
    const fake = fakePosix(0, 0, 35);
    const lock = acquireExclusiveFileLock(join(root, "darwin-ok", "capcli.lock"), { platform: "darwin", posixLib: fake.lib });
    lock.release();
    lock.release();
    expect(fake.ops).toEqual([6, 8]);
  });

  test("linux non-would-block errno is typed IO, never held", () => {
    const fake = fakePosix(-1, 9, 11);
    const lockPath = join(root, "linux-io", "capcli.lock");
    expect(thrownCode(() => acquireExclusiveFileLock(lockPath, { platform: "linux", posixLib: fake.lib }))).toBe(DiagCode.E_IO_UPSTREAM);
    expect(fake.ops).toEqual([6]);
  });
});

describe("real posix lock", () => {
  test("second acquire while held fails typed; reacquire after release succeeds", () => {
    if (IS_WIN32) return;
    const lockPath = join(root, "real", "private", "capcli.lock");
    const first = acquireExclusiveFileLock(lockPath);
    expect(thrownCode(() => acquireExclusiveFileLock(lockPath))).toBe(DiagCode.E_TXN_TIMEOUT);
    first.release();
    const second = acquireExclusiveFileLock(lockPath);
    second.release();
  });
});

describe("ffi abi guard and async rebuild lock", () => {
  test("unsupported pointer-width ABI fails typed before any lock attempt", () => {
    const lockPath = join(root, "abi", "capcli.lock");
    expect(thrownCode(() => assertLockFfiAbiSupported("ia32", lockPath))).toBe(DiagCode.E_SANDBOX_UNAVAILABLE);
    expect(thrownCode(() => acquireExclusiveFileLock(lockPath, { platform: "win32", arch: "ia32" }))).toBe(DiagCode.E_SANDBOX_UNAVAILABLE);
    assertLockFfiAbiSupported("x64", lockPath);
    assertLockFfiAbiSupported("arm64", lockPath);
  });

  test("withSqliteRebuildLock waits asynchronously without blocking the event loop", async () => {
    if (IS_WIN32) return;
    const dbPath = join(root, "rebuild", "cache.db");
    const held = acquireExclusiveFileLock(`${dbPath}.rebuild.lock`);
    let timerFired = false;
    const timer = setTimeout(() => {
      timerFired = true;
    }, 30);
    const pending = withSqliteRebuildLock(dbPath, async () => "rebuilt");
    await new Promise((resolveWait) => setTimeout(resolveWait, 120));
    expect(timerFired).toBe(true);
    held.release();
    expect(await pending).toBe("rebuilt");
    clearTimeout(timer);
  });
});
