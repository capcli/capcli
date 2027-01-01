import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeUtf8, parseManifestAnchorCore, utf8Bytes } from "@capcli/protocol";

import { startHttpServerWithDeps } from "../src/http-server.adapter.js";
import {
  collectCappedBytes,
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
  verifyAnchoredDirectory,
  walkWorktreeEntries,
  whichExecutable,
} from "../src/index.js";

const formatHttpErrorJson = (status: number, message: string) => ({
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

const rawHttp = (port: number, payload: string, waitMs = 2_000): Promise<string> =>
  new Promise((resolveRaw, rejectRaw) => {
    const socket = createConnection(port, "127.0.0.1", () => socket.write(payload));
    let data = "";
    const timer = setTimeout(() => {
      socket.destroy();
      resolveRaw(data);
    }, waitMs);
    socket.on("data", (chunk) => {
      data += chunk.toString();
    });
    socket.on("end", () => {
      clearTimeout(timer);
      resolveRaw(data);
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      if (data.length > 0) resolveRaw(data);
      else rejectRaw(err);
    });
  });

const statusOf = (raw: string): number => Number(/HTTP\/1\.1 (\d+)/.exec(raw)?.[1] ?? 0);

describe("bun http server", () => {
  test("handler throw, HEAD, oversize formatted 413, expect-continue", async () => {
    const server = startHttpServerWithDeps(
      collectCappedBytes,
      { hostname: "127.0.0.1", port: 0, maxBodyBytes: 64 },
      async (req) => {
        if (req.path === "/boom") throw new Error("handler boom");
        return { status: 200, headers: { "content-type": "text/plain" }, body: utf8Bytes(`path=${req.path}`) };
      },
      formatHttpErrorJson,
    );
    try {
      const ok = await fetch(`http://127.0.0.1:${server.port}/hello`);
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe("path=/hello");
      const boom = await fetch(`http://127.0.0.1:${server.port}/boom`);
      expect(boom.status).toBe(500);
      expect(await boom.text()).toContain("internal server error");
      const head = await fetch(`http://127.0.0.1:${server.port}/hello`, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("content-length")).toBe("11");
      expect(await head.text()).toBe("");
      const big = await fetch(`http://127.0.0.1:${server.port}/hello`, { method: "POST", body: "x".repeat(5000) });
      expect(big.status).toBe(413);
      expect(await big.text()).toContain("request body too large");
      const continued = await rawHttp(
        server.port,
        `POST /hello HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nContent-Length: 2\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n{}`,
      );
      expect(continued).toContain("100 Continue");
      expect(statusOf(continued.split("\r\n\r\n").slice(1).join("\r\n\r\n"))).toBe(200);
    } finally {
      await server.stop();
    }
  });
  test("streaming chunked overflow is capped mid-stream with formatted 413", async () => {
    const server = startPolicyHttpServer(
      { hostname: "127.0.0.1", port: 0, maxBodyBytes: 64 },
      async () => ({ status: 200, headers: {}, body: utf8Bytes("unreachable") }),
      formatHttpErrorJson,
    );
    try {
      const chunk = "x".repeat(4096);
      const overflow = await rawHttp(
        server.port,
        `POST /x HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${chunk.length.toString(16)}\r\n${chunk}\r\n0\r\n\r\n`,
      );
      expect(statusOf(overflow)).toBe(413);
      expect(overflow).toContain("request body too large");
      const huge = await rawHttp(
        server.port,
        `POST /x HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nContent-Length: 5000000\r\nConnection: close\r\n\r\n${"x".repeat(1024)}`,
      );
      expect(statusOf(huge)).toBe(413);
    } finally {
      await server.stop();
    }
  });
  test("saturation rejects extra in-flight requests with 503", async () => {
    const server = startPolicyHttpServer(
      { hostname: "127.0.0.1", port: 0, maxConnections: 1 },
      async () => {
        await sleep(300);
        return { status: 200, headers: {}, body: utf8Bytes("slow") };
      },
      formatHttpErrorJson,
    );
    try {
      const first = fetch(`http://127.0.0.1:${server.port}/a`);
      await sleep(50);
      const second = await fetch(`http://127.0.0.1:${server.port}/b`);
      expect(second.status).toBe(503);
      expect(await second.text()).toContain("server saturated");
      const firstRes = await first;
      expect(firstRes.status).toBe(200);
      expect(await firstRes.text()).toBe("slow");
      const third = await fetch(`http://127.0.0.1:${server.port}/c`);
      expect(third.status).toBe(200);
      await third.text();
    } finally {
      await server.stop();
    }
  });
  test("malformed chunked, CL+TE smuggling, bare LF, dup/absent host, oversized headers rejected", async () => {
    const server = startPolicyHttpServer(
      { hostname: "127.0.0.1", port: 0, maxBodyBytes: 1024 },
      async () => ({ status: 200, headers: {}, body: utf8Bytes("ok") }),
      formatHttpErrorJson,
    );
    try {
      const host = `Host: 127.0.0.1:${server.port}`;
      const cases: readonly (readonly [string, number])[] = [
        [`POST /x HTTP/1.1\r\n${host}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\nZZZ\r\nhello\r\n0\r\n\r\n`, 400],
        [
          `POST /x HTTP/1.1\r\n${host}\r\nContent-Length: 2\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n0\r\n\r\nGET /evil HTTP/1.1\r\nHost: x\r\n\r\n`,
          400,
        ],
        [`POST /x HTTP/1.1\n${host}\nContent-Length: 2\nConnection: close\n\n{}`, 505],
        ["POST /x HTTP/1.1\r\nHost: a\r\nHost: a\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}", 403],
        ["POST /x HTTP/1.1\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}", 400],
        [`POST /x HTTP/1.1\r\n${host}\r\nX-Big: ${"y".repeat(200_000)}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`, 431],
        [`POST /x HTTP/1.1\r\n${host}\r\nContent-Length: 2\r\nContent-Length: 5\r\nConnection: close\r\n\r\n{}abc`, 400],
        [`OPTIONS * HTTP/1.1\r\n${host}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`, 400],
      ];
      for (const [payload, status] of cases) {
        expect(statusOf(await rawHttp(server.port, payload))).toBe(status);
      }
      const dupHost = await rawHttp(
        server.port,
        `POST /x HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nHost: 127.0.0.1:${server.port}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      );
      expect(statusOf(dupHost)).toBe(403);
      expect(dupHost).toContain("host header rejected");
    } finally {
      await server.stop();
    }
  });
  test("slow drip body hits idle timeout with 408 and handler never runs", async () => {
    let handled = false;
    const server = startHttpServerWithDeps(
      collectCappedBytes,
      { hostname: "127.0.0.1", port: 0, maxBodyBytes: 1024, idleTimeoutMs: 300 },
      async () => {
        handled = true;
        return { status: 200, headers: {}, body: utf8Bytes("ok") };
      },
      formatHttpErrorJson,
    );
    try {
      const drip = await new Promise<string>((resolveDrip, rejectDrip) => {
        const socket = createConnection(server.port, "127.0.0.1", () => {
          socket.write(`POST /x HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nContent-Length: 4\r\nConnection: close\r\n\r\nab`);
          setTimeout(() => {
            try {
              socket.write("cd");
            } catch {
              void 0;
            }
          }, 900);
        });
        let data = "";
        const timer = setTimeout(() => {
          socket.destroy();
          resolveDrip(data);
        }, 3_000);
        socket.on("data", (chunk) => {
          data += chunk.toString();
        });
        socket.on("end", () => {
          clearTimeout(timer);
          resolveDrip(data);
        });
        socket.on("error", (err) => {
          clearTimeout(timer);
          if (data.length > 0) resolveDrip(data);
          else rejectDrip(err);
        });
      });
      expect(statusOf(drip)).toBe(408);
      expect(drip).toContain("request timeout");
      expect(handled).toBe(false);
    } finally {
      await server.stop();
    }
  });
});

describe("policy http server", () => {
  test("bearer auth, origin reject, and host spoof rejection", async () => {
    const server = startPolicyHttpServer(
      { hostname: "127.0.0.1", port: 0, requireBearer: true, permitToken: "permit-token-value" },
      async (ctx) => ({ status: 200, headers: {}, body: utf8Bytes(`token:${ctx.bearerToken}`) }),
      formatHttpErrorJson,
    );
    try {
      const missing = await fetch(`http://127.0.0.1:${server.port}/x`);
      expect(missing.status).toBe(401);
      await missing.text();
      const malformed = await fetch(`http://127.0.0.1:${server.port}/x`, { headers: { authorization: "Basic abc" } });
      expect(malformed.status).toBe(401);
      await malformed.text();
      const mismatch = await fetch(`http://127.0.0.1:${server.port}/x`, {
        headers: { authorization: "Bearer wrong-token-value" },
      });
      expect(mismatch.status).toBe(401);
      await mismatch.text();
      const ok = await fetch(`http://127.0.0.1:${server.port}/x`, {
        headers: { authorization: "Bearer permit-token-value" },
      });
      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe("token:permit-token-value");
      expect(server.requireBearer).toBe(true);
      const origin = await fetch(`http://127.0.0.1:${server.port}/x`, {
        headers: { authorization: "Bearer permit-token-value", origin: "https://evil.example" },
      });
      expect(origin.status).toBe(403);
      expect(await origin.text()).toContain("browser origin rejected");
      const spoofed = await rawHttp(
        server.port,
        `GET /x HTTP/1.1\r\nHost: evil.example:${server.port}\r\nAuthorization: Bearer permit-token-value\r\nConnection: close\r\n\r\n`,
      );
      expect(statusOf(spoofed)).toBe(403);
      expect(spoofed).toContain("host header rejected");
    } finally {
      await server.stop();
    }
    expect(() =>
      startPolicyHttpServer(
        { hostname: "0.0.0.0", port: 0, allow_plaintext_non_loopback: true },
        async () => ({ status: 200, headers: {}, body: utf8Bytes("") }),
        formatHttpErrorJson,
      ),
    ).toThrow("permit token");
  });
});

describe("pinned http request", () => {
  test("loopback round trip via injected lookup and rejections", async () => {
    const server = startHttpServerWithDeps(
      collectCappedBytes,
      { hostname: "127.0.0.1", port: 0, maxBodyBytes: 4096 },
      async (req) => ({
        status: 201,
        headers: { "x-echo": req.path },
        body: utf8Bytes(`body=${new TextDecoder().decode(req.body)}`),
      }),
      formatHttpErrorJson,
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
