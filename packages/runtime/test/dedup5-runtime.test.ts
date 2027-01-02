import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { utf8Bytes } from "@capcli/protocol";
import {
  UnixSocketRequestError,
  assertRuntimeEnvConfigCore,
  createAsyncLock,
  createSemaphore,
  homeDir,
  ipVersion,
  joinPath,
  listenSocket,
  loadTlsEnv,
  makeTempDir,
  openSqlitePair,
  parentDir,
  pathExists,
  pinnedHttpRequest,
  prepareServerSpawn,
  readDirNames,
  reqSqlBlob,
  reqSqlNum,
  reqSqlStr,
  tempDir,
  unixSocketRequest,
  verifyAnchoredDirectory,
} from "../src/index.js";
import { bunExecutableNotFoundError, retryOnWindowsBusyCore } from "../src/process.adapter.js";
import { sandboxUnavailableError } from "../src/sandbox.adapter.js";

describe("createSemaphore/createAsyncLock", () => {
  test("fifo queue, active/waiting, idempotent release, tryAcquire null when full", async () => {
    const sem = createSemaphore(2);
    expect(sem.max).toBe(2);
    const order: string[] = [];
    let releaseFirst: () => void = () => undefined;
    let releaseSecond: () => void = () => undefined;
    const first = sem.run(
      () =>
        new Promise<void>((resolve) => {
          order.push("first-start");
          releaseFirst = resolve;
        }),
    );
    const second = sem.run(
      () =>
        new Promise<void>((resolve) => {
          order.push("second");
          releaseSecond = resolve;
        }),
    );
    const third = sem.run(async () => {
      order.push("third");
    });
    await Bun.sleep(10);
    expect(sem.active).toBe(2);
    expect(sem.waiting).toBe(1);
    expect(sem.tryAcquire()).toBeNull();
    releaseFirst();
    await Bun.sleep(10);
    expect(order).toEqual(["first-start", "second", "third"]);
    releaseSecond();
    await Promise.all([first, second, third]);
    expect(order).toEqual(["first-start", "second", "third"]);
    expect(sem.active).toBe(0);
    expect(sem.waiting).toBe(0);
    const slot = sem.tryAcquire();
    expect(slot).not.toBeNull();
    slot?.();
    slot?.();
    expect(sem.active).toBe(0);
    expect(() => createSemaphore(0)).toThrow("positive integer");
    expect(() => createSemaphore(1.5)).toThrow("positive integer");
  });

  test("async lock serializes and releases on throw", async () => {
    const lock = createAsyncLock();
    expect(lock.max).toBe(1);
    const order: number[] = [];
    await Promise.all([
      lock.run(async () => {
        await Bun.sleep(20);
        order.push(1);
      }),
      lock.run(async () => {
        order.push(2);
      }),
    ]);
    expect(order).toEqual([1, 2]);
    await expect(
      lock.run(async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(lock.active).toBe(0);
    expect(lock.tryAcquire()).not.toBeNull();
  });
});

describe("unixSocketRequest line framing", () => {
  test("line framing, close body, overflow and closed-empty phases", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-line-"));
    try {
      const sockPath = join(dir, "line.sock");
      const listener = listenSocket({
        unix: sockPath,
        socket: {
          data: (socket, chunk) => {
            const text = new TextDecoder().decode(chunk);
            if (text.includes("overflow")) socket.write(utf8Bytes("x".repeat(100)));
            else if (text.includes("close-body")) {
              socket.write(utf8Bytes("partial-body"));
              socket.end();
            } else if (text.includes("close-empty")) socket.end();
            else if (text.includes("silent")) return;
            else socket.write(utf8Bytes(`echo:${text.trim()}\nrest`));
          },
        },
      });
      try {
        const reply = await unixSocketRequest(sockPath, utf8Bytes("hello\n"), { framing: "line", timeoutMs: 2_000 });
        expect(new TextDecoder().decode(reply)).toBe("echo:hello");
        const closedBody = await unixSocketRequest(sockPath, utf8Bytes("close-body\n"), { framing: "line", timeoutMs: 2_000 });
        expect(new TextDecoder().decode(closedBody)).toBe("partial-body");
        const overflow = await unixSocketRequest(sockPath, utf8Bytes("overflow\n"), {
          framing: "line",
          timeoutMs: 2_000,
          maxBytes: 10,
        }).catch((err: unknown) => err);
        expect(overflow).toBeInstanceOf(UnixSocketRequestError);
        if (overflow instanceof UnixSocketRequestError) {
          expect(overflow.phase).toBe("overflow");
          expect(overflow.opened).toBe(true);
        }
        const closedEmpty = await unixSocketRequest(sockPath, utf8Bytes("close-empty\n"), { framing: "line", timeoutMs: 2_000 }).catch(
          (err: unknown) => err,
        );
        if (closedEmpty instanceof UnixSocketRequestError) expect(closedEmpty.phase).toBe("closed");
        else throw new Error("expected UnixSocketRequestError");
        const timedOut = await unixSocketRequest(sockPath, utf8Bytes("silent\n"), { framing: "line", timeoutMs: 100 }).catch(
          (err: unknown) => err,
        );
        if (timedOut instanceof UnixSocketRequestError) {
          expect(timedOut.phase).toBe("timeout");
          expect(timedOut.opened).toBe(true);
        } else throw new Error("expected UnixSocketRequestError");
      } finally {
        await listener.stop(true);
      }
      const missing = await unixSocketRequest(join(dir, "missing.sock"), utf8Bytes("x\n"), { framing: "line", timeoutMs: 2_000 }).catch(
        (err: unknown) => err,
      );
      expect(missing).toBeInstanceOf(UnixSocketRequestError);
      if (missing instanceof UnixSocketRequestError) expect(missing.opened).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("loadTlsEnv", () => {
  test("pair rule, ca-only, materialize with env-name labels", () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-tlsenv-"));
    try {
      const certPath = join(dir, "cert.pem");
      writeFileSync(certPath, "-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----");
      const names = { cert: "CERT", key: "KEY", ca: "CA" };
      expect(loadTlsEnv({}, names, { pairMessage: "pair", allowCaOnly: false })).toBeUndefined();
      expect(loadTlsEnv({ CA: "ca.pem" }, names, { pairMessage: "pair", allowCaOnly: true })).toEqual({ ca: "ca.pem" });
      expect(() => loadTlsEnv({ CERT: "c" }, names, { pairMessage: "pair required", allowCaOnly: false })).toThrow("pair required");
      const materialized = loadTlsEnv({ CERT: certPath, KEY: "-----BEGIN PRIVATE KEY-----x", CA: certPath }, names, {
        pairMessage: "pair",
        allowCaOnly: false,
        materialize: true,
        errorDetail: true,
      });
      expect(materialized?.cert).toContain("CERTIFICATE");
      expect(materialized?.key).toContain("PRIVATE KEY");
      expect(() =>
        loadTlsEnv({ CA: join(dir, "missing.pem") }, names, {
          pairMessage: "pair",
          allowCaOnly: true,
          materialize: true,
          errorDetail: true,
        }),
      ).toThrow("CA file");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("sandbox fail-closed", () => {
  const base = {
    cmd: ["/bin/true"],
    cwd: "/tmp",
    env: {},
    profile: "isolated" as const,
    serverId: "srv",
    dataDir: "/tmp",
  };
  test("win32 isolated throws, linux bwrap missing with failed probe throws, darwin sandbox-exec missing throws", async () => {
    await expect(prepareServerSpawn({ ...base, deps: { platform: "win32" } })).rejects.toThrow("windows restricted token");
    await expect(
      prepareServerSpawn({
        ...base,
        deps: { platform: "linux", which: () => null, exists: () => false, probe: async () => null, warn: () => undefined },
      }),
    ).rejects.toThrow("canary probe failed");
    await expect(
      prepareServerSpawn({
        ...base,
        deps: { platform: "linux", which: () => null, exists: () => false, probe: async () => "fresh", warn: () => undefined },
      }),
    ).rejects.toThrow("bwrap not found");
    await expect(prepareServerSpawn({ ...base, deps: { platform: "darwin", which: () => null, warn: () => undefined } })).rejects.toThrow(
      "sandbox-exec not found",
    );
    await expect(prepareServerSpawn({ ...base, deps: { platform: "freebsd", warn: () => undefined } })).rejects.toThrow(
      "unsupported platform freebsd",
    );
  });
});

describe("renamed builtin leaves", () => {
  test("path/fs/env/net leaves keep builtin semantics under canonical names", () => {
    expect(joinPath("/a", "b")).toBe(join("/a", "b"));
    expect(parentDir("/a/b")).toBe("/a");
    expect(pathExists("/definitely/missing/capcli")).toBe(false);
    expect(homeDir().length).toBeGreaterThan(0);
    expect(tempDir().length).toBeGreaterThan(0);
    expect(ipVersion("127.0.0.1")).toBe(4);
    expect(ipVersion("not-an-ip")).toBe(0);
    const dir = makeTempDir(join(tmpdir(), "capcli-leaf-"));
    try {
      writeFileSync(join(dir, "a.txt"), "a");
      expect(readDirNames(dir)).toEqual(["a.txt"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("sqlite ensureDbDir", () => {
  test("symlink-to-dir db parent rejected, real dir accepted", () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-dbdir-"));
    try {
      const real = join(dir, "real");
      mkdirSync(real);
      const link = join(dir, "link");
      symlinkSync(real, link, "junction");
      expect(() => openSqlitePair(join(link, "capcli.db"))).toThrow("symlink forbidden");
      const db = openSqlitePair(join(real, "capcli.db"));
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("evicted protocol helpers", () => {
  test("reqSql* accept exact types and reject corrupt columns", () => {
    expect(reqSqlStr("x", "name")).toBe("x");
    expect(reqSqlNum(3, "n")).toBe(3);
    expect(reqSqlBlob(new Uint8Array([1]))).toEqual(new Uint8Array([1]));
    expect(() => reqSqlStr(1, "name")).toThrow("corrupt sqlite text column name");
    expect(() => reqSqlNum(Number.NaN)).toThrow("corrupt sqlite numeric column");
    expect(() => reqSqlBlob("x", "bytes")).toThrow("corrupt sqlite blob column bytes");
  });

  test("assertRuntimeEnvConfigCore validates env values", () => {
    assertRuntimeEnvConfigCore({});
    assertRuntimeEnvConfigCore({ CAPCLI_ENV: "prod", CAPCLI_WORKER_SANDBOX: "required" });
    expect(() => assertRuntimeEnvConfigCore({ CAPCLI_ENV: "staging" })).toThrow("invalid CAPCLI_ENV");
    expect(() => assertRuntimeEnvConfigCore({ CAPCLI_WORKER_SANDBOX: "off" })).toThrow("invalid CAPCLI_WORKER_SANDBOX");
  });

  test("retryOnWindowsBusyCore retries windows busy codes only", () => {
    let attempts = 0;
    const sleeps: number[] = [];
    const out = retryOnWindowsBusyCore(
      () => {
        attempts += 1;
        if (attempts < 3) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        return "ok";
      },
      (ms) => sleeps.push(ms),
      true,
    );
    expect(out).toBe("ok");
    expect(sleeps).toEqual([25, 25]);
    expect(() =>
      retryOnWindowsBusyCore(
        () => {
          throw Object.assign(new Error("busy"), { code: "EBUSY" });
        },
        () => undefined,
        false,
      ),
    ).toThrow("busy");
  });

  test("bun and sandbox errors carry exact remedies", () => {
    expect(bunExecutableNotFoundError("/x/bun").message).toContain("bun executable not found (process.execPath=/x/bun)");
    expect(sandboxUnavailableError("no sandbox").message).toContain("no sandbox");
  });
});

describe("manifest anchor bunfs bypass", () => {
  test("bunfs dir skips sha rehash, disk dir verifies", () => {
    const root = mkdtempSync(join(tmpdir(), "capcli-anchor-"));
    try {
      const manifest = JSON.stringify({ version: "1.0.0", files: { "a.txt": "0".repeat(64) } });
      const bunfsDir = join(root, "$bunfs", "assets");
      mkdirSync(bunfsDir, { recursive: true });
      writeFileSync(join(bunfsDir, "manifest.json"), manifest);
      writeFileSync(join(bunfsDir, "a.txt"), "tampered");
      expect(verifyAnchoredDirectory(bunfsDir, "f".repeat(64), "1.0.0")).toEqual({ "a.txt": "0".repeat(64) });
      const diskDir = join(root, "assets");
      mkdirSync(diskDir, { recursive: true });
      writeFileSync(join(diskDir, "manifest.json"), manifest);
      writeFileSync(join(diskDir, "a.txt"), "tampered");
      expect(() => verifyAnchoredDirectory(diskDir, "f".repeat(64), "1.0.0")).toThrow("mismatch with embedded anchor");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("pinned http redirect and signal", () => {
  test("follow opt-in, manual default, abort signal", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === "/redir") return new Response(null, { status: 302, headers: { location: "/target" } });
        return new Response("target");
      },
    });
    try {
      const base = { headers: {}, https_only: false, maxBytes: 1024, timeoutMs: 5000 };
      const manual = await pinnedHttpRequest(
        { ...base, url: `http://127.0.0.1:${server.port}/redir`, method: "GET" },
        { allow_loopback: true },
      );
      expect(manual.status).toBe(302);
      const followed = await pinnedHttpRequest(
        { ...base, url: `http://127.0.0.1:${server.port}/redir`, method: "GET", redirect: "follow" },
        { allow_loopback: true },
      );
      expect(new TextDecoder().decode(followed.body)).toBe("target");
      const controller = new AbortController();
      controller.abort();
      let aborted = false;
      try {
        await pinnedHttpRequest(
          { ...base, url: `http://127.0.0.1:${server.port}/target`, method: "GET", signal: controller.signal },
          { allow_loopback: true },
        );
      } catch (err) {
        aborted = err instanceof Error && err.name === "AbortError";
      }
      expect(aborted).toBe(true);
    } finally {
      await server.stop(true);
    }
  });
});
