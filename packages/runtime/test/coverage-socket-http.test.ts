import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeUtf8, formatRawHttpResponse, parseManifestAnchorCore, parseRawHttpRequest, utf8Bytes } from "@capcli/protocol";

import {
  connectSocket,
  createSocketWriter,
  ensureDir,
  ensurePrivateSocketDir,
  fileUrlToPath,
  listenSocket,
  pinnedHttpRequest,
  pkgRootFromEntry,
  probeUnixSocket,
  readConfinedBytes,
  readHostUid,
  resolveEntryPath,
  resolvePkgRoot,
  sha256Bytes,
  startPolicyHttpServer,
  startRawHttpServer,
  verifyAnchoredDirectory,
  walkWorktreeEntries,
  whichExecutable,
} from "../src/index.js";

const formatRawHttpErrorJson = (status: number, message: string) => ({
  status,
  headers: { "content-type": "application/json" },
  body: utf8Bytes(JSON.stringify({ error: message })),
});

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-rtcov2-"));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});
const sleep = (ms: number): Promise<void> => new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

describe("socket adapter", () => {
  test("unix listen/connect echo, probe, peer uid, terminate", async () => {
    const dir = makeDir();
    const sockPath = join(dir, "echo.sock");
    const received: string[] = [];
    const serverPeerUid: { value: number | null } = { value: null };
    const listener = listenSocket({
      unix: sockPath,
      socket: {
        open: (socket) => {
          serverPeerUid.value = socket.peerUid();
        },
        data: (socket, chunk) => {
          received.push(new TextDecoder().decode(chunk));
          socket.write(utf8Bytes("pong"));
        },
      },
    });
    try {
      expect(await probeUnixSocket(sockPath)).toBe(true);
      const chunks: string[] = [];
      const client = await connectSocket({
        unix: sockPath,
        socket: {
          data: (_socket, chunk) => chunks.push(new TextDecoder().decode(chunk)),
        },
      });
      client.write(utf8Bytes("ping"));
      await sleep(50);
      expect(received.join("")).toBe("ping");
      expect(chunks.join("")).toBe("pong");
      expect(client.peerUid()).toBe(readHostUid() ?? null);
      expect(serverPeerUid.value).toBe(readHostUid() ?? null);
      client.end();
      await sleep(20);
    } finally {
      await listener.stop(true);
    }
    expect(await probeUnixSocket(sockPath)).toBe(false);
    expect(await probeUnixSocket(join(dir, "missing.sock"))).toBe(false);
  });
  test("tcp connect echo and long-path rejection", async () => {
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data: (socket, chunk) => {
          socket.write(chunk);
        },
      },
    });
    try {
      const chunks: string[] = [];
      const client = await connectSocket({
        hostname: "127.0.0.1",
        port: listener.port,
        socket: { data: (_socket, chunk) => chunks.push(new TextDecoder().decode(chunk)) },
      });
      client.write(utf8Bytes("tcp-echo"));
      await sleep(50);
      expect(chunks.join("")).toBe("tcp-echo");
      expect(client.peerUid()).toBeNull();
      client.terminate();
    } finally {
      listener.stop(true);
    }
    const longPath = join(makeDir(), `${"x".repeat(120)}.sock`);
    await expect(probeUnixSocket(longPath)).rejects.toThrow("exceeds 103 bytes");
    await expect(connectSocket({ unix: longPath, socket: {} })).rejects.toThrow("exceeds 103 bytes");
    expect(() => listenSocket({ unix: longPath, socket: {} })).toThrow("exceeds 103 bytes");
  });
  test("ensurePrivateSocketDir guards", () => {
    const dir = makeDir();
    const target = join(dir, "sockdir");
    ensurePrivateSocketDir(target);
    ensurePrivateSocketDir(target);
    const existing = join(dir, "existing");
    mkdirSync(existing);
    if (process.platform !== "win32") chmodSync(existing, 0o755);
    ensurePrivateSocketDir(existing);
    if (process.platform !== "win32") expect(statSync(existing).mode & 0o777).toBe(0o700);
    const cwd = process.cwd();
    try {
      process.chdir(existing);
      if (process.platform !== "win32") chmodSync(existing, 0o755);
      ensurePrivateSocketDir(".");
      ensurePrivateSocketDir("./");
      ensureDir(".");
      ensureDir(existing);
      if (process.platform !== "win32") expect(statSync(existing).mode & 0o777).toBe(0o755);
    } finally {
      process.chdir(cwd);
    }
    const file = join(dir, "file.txt");
    writeFileSync(file, "x");
    expect(() => ensurePrivateSocketDir(file)).toThrow();
    symlinkSync(target, join(dir, "linkdir"), "junction");
    expect(() => ensurePrivateSocketDir(join(dir, "linkdir"))).toThrow("real directory");
  });
  test("process which/uid", () => {
    expect(whichExecutable("bun")).not.toBeNull();
    expect(whichExecutable("capcli-definitely-missing-binary-xyz")).toBeNull();
    expect(readHostUid()).toBe(process.getuid?.());
  });
});

describe("socket writer", () => {
  test("partial writes, overflow, write error, close after drain", () => {
    let budget = 3;
    const written: number[] = [];
    let ended = false;
    const sock = {
      write: (bytes: Uint8Array): number => {
        const n = Math.min(budget, bytes.byteLength);
        written.push(n);
        budget = 0;
        return n;
      },
      end: (): void => {
        ended = true;
      },
      terminate: (): void => undefined,
    };
    const writer = createSocketWriter(sock);
    expect(writer.write(utf8Bytes("hello"))).toBe(true);
    expect(writer.pendingBytes()).toBe(2);
    writer.markCloseAfterDrain();
    budget = 10;
    writer.flush();
    expect(writer.pendingBytes()).toBe(0);
    expect(ended).toBe(true);
    writer.flush();

    let overflowed = false;
    const stuck = createSocketWriter(
      { write: () => 0, end: () => undefined, terminate: () => undefined },
      {
        maxPendingBytes: 4,
        onOverflow: () => {
          overflowed = true;
        },
      },
    );
    expect(stuck.write(utf8Bytes("12345"))).toBe(false);
    expect(overflowed).toBe(true);

    const writeError: { value: Error | null } = { value: null };
    const failing = createSocketWriter(
      {
        write: () => {
          throw new Error("write boom");
        },
        end: () => undefined,
        terminate: () => undefined,
      },
      {
        onWriteError: (err) => {
          writeError.value = err;
        },
      },
    );
    failing.write(utf8Bytes("x"));
    expect(writeError.value?.message).toBe("write boom");
    const silent = createSocketWriter({
      write: () => {
        throw new Error("quiet boom");
      },
      end: () => undefined,
      terminate: () => undefined,
    });
    expect(() => silent.write(utf8Bytes("x"))).toThrow("quiet boom");
  });
});

const rawDeps = { parse: parseRawHttpRequest, format: formatRawHttpResponse };

describe("raw http server", () => {
  test("handler throw, HEAD, oversize, expect-continue", async () => {
    const server = startRawHttpServer(
      { hostname: "127.0.0.1", port: 0, maxBodyBytes: 64, maxConnections: 8 },
      async (req) => {
        if (req.path === "/boom") throw new Error("handler boom");
        return { status: 200, headers: { "content-type": "text/plain" }, body: utf8Bytes(`path=${req.path}`) };
      },
      formatRawHttpErrorJson,
      rawDeps,
    );
    try {
      const ok = await fetch(`http://127.0.0.1:${server.port}/hello`);
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe("path=/hello");
      const boom = await fetch(`http://127.0.0.1:${server.port}/boom`);
      expect(boom.status).toBe(500);
      await boom.text();
      const head = await fetch(`http://127.0.0.1:${server.port}/hello`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
      const big = await fetch(`http://127.0.0.1:${server.port}/hello`, { method: "POST", body: "x".repeat(5000) });
      expect([400, 413]).toContain(big.status);
      await big.text();
    } finally {
      await server.stop();
    }
  });
  test("saturation rejects extra connections", async () => {
    const server = startRawHttpServer(
      { hostname: "127.0.0.1", port: 0, maxBodyBytes: 1024, maxConnections: 1 },
      async () => {
        await sleep(300);
        return { status: 200, headers: {}, body: utf8Bytes("slow") };
      },
      formatRawHttpErrorJson,
      rawDeps,
    );
    try {
      const first = fetch(`http://127.0.0.1:${server.port}/a`);
      await sleep(50);
      const second = await fetch(`http://127.0.0.1:${server.port}/b`);
      expect(second.status).toBe(503);
      await second.text();
      const firstRes = await first;
      expect(firstRes.status).toBe(200);
      await firstRes.text();
    } finally {
      await server.stop();
    }
  });
});

describe("policy http server", () => {
  test("bearer required/mismatch/malformed and host rejection", async () => {
    const server = startPolicyHttpServer(
      { hostname: "127.0.0.1", port: 0, requireBearer: true, permitToken: "secret-token" },
      async (ctx) => ({ status: 200, headers: {}, body: utf8Bytes(`token=${ctx.bearerToken}`) }),
      formatRawHttpErrorJson,
    );
    try {
      const missing = await fetch(`http://127.0.0.1:${server.port}/x`);
      expect(missing.status).toBe(401);
      await missing.text();
      const malformed = await fetch(`http://127.0.0.1:${server.port}/x`, { headers: { authorization: "Basic abc" } });
      expect(malformed.status).toBe(401);
      await malformed.text();
      const mismatch = await fetch(`http://127.0.0.1:${server.port}/x`, { headers: { authorization: "Bearer wrong" } });
      expect(mismatch.status).toBe(401);
      await mismatch.text();
      const ok = await fetch(`http://127.0.0.1:${server.port}/x`, { headers: { authorization: "Bearer secret-token" } });
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe("token=secret-token");
      expect(server.requireBearer).toBe(true);
    } finally {
      await server.stop();
    }
    expect(() =>
      startPolicyHttpServer(
        { hostname: "0.0.0.0", port: 0, allow_plaintext_non_loopback: true },
        async () => ({ status: 200, headers: {}, body: utf8Bytes("") }),
        formatRawHttpErrorJson,
      ),
    ).toThrow("permit token");
  });
});

describe("pinned http request", () => {
  test("loopback round trip via injected lookup and rejections", async () => {
    const server = startRawHttpServer(
      { hostname: "127.0.0.1", port: 0, maxBodyBytes: 4096, maxConnections: 4 },
      async (req) => ({
        status: 201,
        headers: { "x-echo": req.path },
        body: utf8Bytes(`body=${new TextDecoder().decode(req.body)}`),
      }),
      formatRawHttpErrorJson,
      rawDeps,
    );
    try {
      const res = await pinnedHttpRequest(
        {
          url: `http://localhost:${server.port}/rpc?q=1`,
          method: "POST",
          headers: { "content-type": "application/json", host: "evil.example" },
          body: utf8Bytes("{}"),
          https_only: false,
          maxBytes: 4096,
          timeoutMs: 5000,
        },
        { allow_loopback: true, lookupFn: async () => [{ address: "127.0.0.1", family: 4 }] },
      );
      expect(res.status).toBe(201);
      expect(new TextDecoder().decode(res.body)).toBe("body={}");
      await expect(
        pinnedHttpRequest(
          { url: "not a url", method: "GET", headers: {}, https_only: false, maxBytes: 100, timeoutMs: 1000 },
          { allow_loopback: true, lookupFn: async () => [{ address: "127.0.0.1", family: 4 }] },
        ),
      ).rejects.toThrow();
      await expect(
        pinnedHttpRequest(
          { url: `http://localhost:${server.port}/rpc`, method: "GET", headers: {}, https_only: true, maxBytes: 100, timeoutMs: 1000 },
          { allow_loopback: true, lookupFn: async () => [{ address: "127.0.0.1", family: 4 }] },
        ),
      ).rejects.toThrow("blocked egress protocol");
      await expect(
        pinnedHttpRequest(
          {
            url: `http://localhost:${server.port}/rpc`,
            method: "GET",
            headers: {},
            https_only: false,
            egress_hosts: ["example.com"],
            maxBytes: 100,
            timeoutMs: 1000,
          },
          { allow_loopback: true, lookupFn: async () => [{ address: "127.0.0.1", family: 4 }] },
        ),
      ).rejects.toThrow("not allowlisted");
      await expect(
        pinnedHttpRequest(
          { url: `http://localhost:${server.port}/rpc`, method: "GET", headers: {}, https_only: false, maxBytes: 100, timeoutMs: 1000 },
          { allow_loopback: true, lookupFn: async () => [] },
        ),
      ).rejects.toThrow("dns empty");
      await expect(
        pinnedHttpRequest(
          { url: `http://localhost:${server.port}/rpc`, method: "GET", headers: {}, https_only: false, maxBytes: 100, timeoutMs: 1000 },
          { allow_loopback: true, lookupFn: async () => [{ address: "8.8.8.8", family: 4 }] },
        ),
      ).rejects.toThrow("non-loopback");
      await expect(
        pinnedHttpRequest(
          { url: `http://localhost:${server.port}/rpc`, method: "POST", headers: {}, https_only: false, maxBytes: 2, timeoutMs: 5000 },
          { allow_loopback: true, lookupFn: async () => [{ address: "127.0.0.1", family: 4 }] },
        ),
      ).rejects.toThrow("exceeded");
    } finally {
      await server.stop();
    }
  });
});

describe("manifest anchor, module loader, worktree", () => {
  test("verifyAnchoredDirectory success and drift paths", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "a.txt"), "alpha");
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "b.txt"), "beta");
    const manifest = {
      version: "1.0.0",
      files: {
        "a.txt": sha256Bytes(utf8Bytes("alpha")),
        "sub/b.txt": sha256Bytes(utf8Bytes("beta")),
      },
    };
    const manifestText = JSON.stringify(manifest);
    writeFileSync(join(dir, "manifest.json"), manifestText);
    const manifestSha = sha256Bytes(utf8Bytes(manifestText));
    expect(verifyAnchoredDirectory(dir, manifestSha, "1.0.0")).toEqual(manifest.files);
    expect(parseManifestAnchorCore(manifestText, { label: "anchored directory", expectedVersion: "1.0.0" }).version).toBe("1.0.0");
    expect(() => verifyAnchoredDirectory(dir, "0".repeat(64))).toThrow("mismatch");
    const empty = makeDir();
    expect(() => verifyAnchoredDirectory(empty, manifestSha)).toThrow("manifest.json missing");
    if (process.platform === "win32") symlinkSync(dir, join(dir, "link.txt"), "junction");
    else symlinkSync(join(dir, "a.txt"), join(dir, "link.txt"));
    expect(() => verifyAnchoredDirectory(dir, manifestSha)).toThrow("symlink forbidden");
  });
  test("module loader helpers", () => {
    expect(fileUrlToPath("file:///tmp/x.js")).toBe(process.platform === "win32" ? "\\tmp\\x.js" : "/tmp/x.js");
    expect(fileUrlToPath("/tmp/x.js")).toBe("/tmp/x.js");
    expect(fileUrlToPath("file:///tmp/x.js", "win32")).toBe("\\tmp\\x.js");
    expect(fileUrlToPath("file:///C:/a%20b/x.js", "win32")).toBe("C:\\a b\\x.js");
    expect(fileUrlToPath("file://host/share/x.js", "win32")).toBe("\\\\host\\share\\x.js");
    expect(fileUrlToPath("file:///tmp/x.js", "darwin")).toBe("/tmp/x.js");
    expect(resolveEntryPath("node:path")).not.toBeNull();
    expect(resolveEntryPath("capcli-missing-pkg-xyz")).toBeNull();
    const dir = makeDir();
    mkdirSync(join(dir, "dist"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "my-pkg" }));
    expect(pkgRootFromEntry(join(dir, "dist", "index.js"), "my-pkg")).toBe(dir);
    expect(pkgRootFromEntry(join(dir, "dist", "index.js"), "other-pkg")).toBeNull();
    expect(resolvePkgRoot(join(dir, "dist", "index.js"), "my-pkg")).toBe(dir);
    expect(resolvePkgRoot(null, "my-pkg")).toBeNull();
    expect(resolvePkgRoot("/$bunfs/root/index.js", "my-pkg")).toBeNull();
  });
  test("walkWorktreeEntries caps and confined text", () => {
    const dir = makeDir();
    writeFileSync(join(dir, "a.txt"), "alpha");
    writeFileSync(join(dir, "b.txt"), "beta!");
    mkdirSync(join(dir, "node_modules"));
    writeFileSync(join(dir, "node_modules", "dep.js"), "dep");
    const entries = walkWorktreeEntries(dir);
    expect(entries.map((e) => e.path).sort()).toEqual(["a.txt", "b.txt"]);
    expect(walkWorktreeEntries(dir, { maxFiles: 1 }).length).toBe(1);
    expect(() => walkWorktreeEntries(dir, { maxBytes: 6 })).toThrow("exceeded 6 bytes");
    expect(decodeUtf8(readConfinedBytes(dir, "a.txt", 100))).toBe("alpha");
  });
});
