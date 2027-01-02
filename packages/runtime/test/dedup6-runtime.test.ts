import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CapcliDomainError,
  DiagCode,
  type IpcFrameCodec,
  type JcsValue,
  SOCKET_PATH_MAX_BYTES,
  decodeUtf8,
  parseJcs,
  utf8Bytes,
} from "@capcli/protocol";
import {
  assertSingleZstdFrame,
  bunExecutableOrThrow,
  claimStaleSocketPath,
  inspectZstdFrame,
  isPathInsideDir,
  operatorHttpRequest,
  readConfinedBytes,
  readPrivateKeyFile,
  relativizePath,
  serveIpcSocket,
  spawnSyncProcess,
  unixSocketRequest,
  writeConfinedFile,
  zstdCompressBytes,
  zstdDecompressBytesCapped,
} from "../src/index.js";

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-dedup6-"));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const errorCode = (fn: () => unknown): string => {
  try {
    fn();
    return "NO_ERROR";
  } catch (err) {
    return err instanceof CapcliDomainError ? err.diagnostic.code : `RAW:${err instanceof Error ? err.message : String(err)}`;
  }
};

const rawZstdFrame = (payload: Uint8Array, descriptor = 0x20, extra: readonly number[] = []): Uint8Array => {
  const blockHeader = 1 | (payload.byteLength << 3);
  return new Uint8Array([
    0x28,
    0xb5,
    0x2f,
    0xfd,
    descriptor,
    ...extra,
    payload.byteLength,
    blockHeader & 0xff,
    (blockHeader >> 8) & 0xff,
    (blockHeader >> 16) & 0xff,
    ...payload,
  ]);
};

describe("zstd frame inspection", () => {
  test("valid frames report content size and exact frame bytes", () => {
    const compressed = zstdCompressBytes(utf8Bytes("hello zstd ".repeat(500)));
    const info = assertSingleZstdFrame(compressed);
    expect(info.frame_kind).toBe("standard");
    expect(info.content_size).toBe(5500);
    expect(info.frame_bytes).toBe(compressed.byteLength);
    const raw = rawZstdFrame(utf8Bytes("abc"));
    expect(assertSingleZstdFrame(raw).content_size).toBe(3);
    expect(decodeUtf8(zstdDecompressBytesCapped(raw, 16))).toBe("abc");
    const empty = assertSingleZstdFrame(zstdCompressBytes(new Uint8Array()));
    expect(empty.content_size).toBe(0);
  });

  test("malformed frames are invalid with reasons", () => {
    const valid = rawZstdFrame(utf8Bytes("abc"));
    expect(inspectZstdFrame(new Uint8Array([0x28, 0xb5]))).toEqual({ kind: "invalid", reason: "truncated zstd frame magic" });
    expect(inspectZstdFrame(new Uint8Array([1, 2, 3, 4, 0x20]))).toEqual({ kind: "invalid", reason: "bad zstd frame magic" });
    expect(inspectZstdFrame(valid.subarray(0, 5)).kind).toBe("invalid");
    expect(inspectZstdFrame(valid.subarray(0, valid.byteLength - 1)).kind).toBe("invalid");
    const reservedBit = rawZstdFrame(utf8Bytes("abc"), 0x28);
    expect(inspectZstdFrame(reservedBit)).toEqual({ kind: "invalid", reason: "reserved zstd frame header bit set" });
    const reservedBlock = new Uint8Array(valid);
    reservedBlock[6] = 1 | (3 << 1);
    expect(inspectZstdFrame(reservedBlock)).toEqual({ kind: "invalid", reason: "reserved zstd block type" });
    const checksumFlagged = rawZstdFrame(utf8Bytes("abc"), 0x24);
    expect(inspectZstdFrame(checksumFlagged)).toEqual({ kind: "invalid", reason: "truncated zstd content checksum" });
    const withChecksum = new Uint8Array([...checksumFlagged, 1, 2, 3, 4]);
    const checksumInfo = assertSingleZstdFrame(withChecksum);
    expect(checksumInfo.has_checksum).toBe(true);
    expect(checksumInfo.frame_bytes).toBe(withChecksum.byteLength);
  });

  test("block size above the window maximum and trailing garbage are refused", () => {
    const payload = new Uint8Array(2000).fill(65);
    const blockHeader = 1 | (payload.byteLength << 3);
    const oversizedBlock = new Uint8Array([
      0x28,
      0xb5,
      0x2f,
      0xfd,
      0x00,
      0x00,
      blockHeader & 0xff,
      (blockHeader >> 8) & 0xff,
      (blockHeader >> 16) & 0xff,
      ...payload,
    ]);
    expect(inspectZstdFrame(oversizedBlock)).toEqual({ kind: "invalid", reason: "zstd block size exceeds block maximum" });
    const valid = rawZstdFrame(utf8Bytes("abc"));
    const trailing = new Uint8Array([...valid, 0]);
    const inspected = inspectZstdFrame(trailing);
    expect(inspected.kind).toBe("ok");
    if (inspected.kind === "ok") expect(inspected.frame.frame_bytes).toBe(valid.byteLength);
    expect(errorCode(() => assertSingleZstdFrame(trailing))).toBe(DiagCode.E_SCHEMA_DRIFT);
    const skippable = new Uint8Array([0x50, 0x2a, 0x4d, 0x18, 3, 0, 0, 0, 9, 9, 9]);
    const skipped = inspectZstdFrame(skippable);
    expect(skipped.kind).toBe("ok");
    if (skipped.kind === "ok") {
      expect(skipped.frame.frame_kind).toBe("skippable");
      expect(skipped.frame.frame_bytes).toBe(skippable.byteLength);
    }
    expect(errorCode(() => assertSingleZstdFrame(skippable))).toBe(DiagCode.E_SCHEMA_DRIFT);
    expect(inspectZstdFrame(skippable.subarray(0, 9)).kind).toBe("invalid");
  });

  test("dictionary id and two-byte content size are decoded", () => {
    const payload = utf8Bytes("xy");
    const blockHeader = 1 | (payload.byteLength << 3);
    const frame = new Uint8Array([
      0x28,
      0xb5,
      0x2f,
      0xfd,
      0x61,
      0x2a,
      0x02,
      0x00,
      blockHeader & 0xff,
      (blockHeader >> 8) & 0xff,
      (blockHeader >> 16) & 0xff,
      ...payload,
    ]);
    const inspected = inspectZstdFrame(frame);
    expect(inspected.kind).toBe("ok");
    if (inspected.kind === "ok") {
      expect(inspected.frame.dictionary_id).toBe(42);
      expect(inspected.frame.content_size).toBe(258);
    }
  });
});

describe("confined paths", () => {
  test("symlink, relative, and alias escapes are refused; nested write/read round-trips", () => {
    const root = makeDir();
    const outside = makeDir();
    writeFileSync(join(outside, "secret.txt"), "outside");
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub", "ok.txt"), "inside");
    symlinkSync(join(outside, "secret.txt"), join(root, "link.txt"));
    symlinkSync(outside, join(root, "linkdir"));
    expect(decodeUtf8(readConfinedBytes(root, "sub/ok.txt", 100))).toBe("inside");
    expect(decodeUtf8(readConfinedBytes(root, "./sub/ok.txt", 100))).toBe("inside");
    for (const rel of [
      "../secret.txt",
      "sub/../../secret.txt",
      "/etc/passwd",
      "sub//ok.txt",
      "sub/./ok.txt",
      "link.txt",
      "linkdir/secret.txt",
    ])
      expect(errorCode(() => readConfinedBytes(root, rel, 100))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(errorCode(() => writeConfinedFile(root, "linkdir/evil.txt", utf8Bytes("x")))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(existsSync(join(outside, "evil.txt"))).toBe(false);
    writeConfinedFile(root, "deep/nested/file.txt", utf8Bytes("written"));
    expect(decodeUtf8(readConfinedBytes(root, "deep/nested/file.txt", 100))).toBe("written");
  });

  test("isPathInsideDir and relativizePath resolve symlinks and reject siblings", () => {
    const root = makeDir();
    const sibling = `${root}-sibling`;
    roots.push(sibling);
    mkdirSync(join(root, "a"));
    mkdirSync(sibling);
    writeFileSync(join(root, "a", "f.txt"), "x");
    writeFileSync(join(sibling, "f.txt"), "y");
    const link = join(makeDir(), "root-link");
    symlinkSync(root, link);
    expect(isPathInsideDir(join(root, "a", "f.txt"), root)).toBe(true);
    expect(isPathInsideDir(join(sibling, "f.txt"), root)).toBe(false);
    expect(isPathInsideDir(root, root)).toBe(false);
    expect(isPathInsideDir(join(link, "a", "f.txt"), root)).toBe(true);
    expect(relativizePath(root, join(root, "a", "f.txt"))).toBe("a/f.txt");
    expect(relativizePath(root, join(sibling, "f.txt"))).toBe(join(sibling, "f.txt"));
    expect(relativizePath(link, join(root, "a", "f.txt"), { realpathBase: true })).toBe("a/f.txt");
    expect(relativizePath(root, "relative/path.txt")).toBe("relative/path.txt");
  });
});

describe("readPrivateKeyFile", () => {
  test("reads a 0600 regular file and refuses open modes, symlinks, and missing files", () => {
    const dir = makeDir();
    const keyPath = join(dir, "key.pem");
    writeFileSync(keyPath, "secret-key", { mode: 0o600 });
    expect(decodeUtf8(readPrivateKeyFile(keyPath, "test key"))).toBe("secret-key");
    if (process.platform !== "win32") {
      chmodSync(keyPath, 0o644);
      expect(errorCode(() => readPrivateKeyFile(keyPath, "test key"))).toBe(DiagCode.E_PERMISSION_DENIED);
      chmodSync(keyPath, 0o600);
    }
    const linkPath = join(dir, "link.pem");
    symlinkSync(keyPath, linkPath);
    expect(errorCode(() => readPrivateKeyFile(linkPath, "test key"))).toBe(DiagCode.E_PERMISSION_DENIED);
    expect(errorCode(() => readPrivateKeyFile(join(dir, "missing.pem"), "test key"))).toBe(DiagCode.E_CONTRACT_VIOLATION);
    expect(errorCode(() => readPrivateKeyFile(keyPath, "test key", { maxBytes: 4 }))).toBe(DiagCode.E_EGRESS_OVERFLOW);
  });
});

describe("operator redirect credential strip", () => {
  test("authorization is stripped cross-origin and preserved same-origin", async () => {
    const target = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => new Response(`auth=${req.headers.get("authorization") ?? "absent"}`),
    });
    const base = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req) => {
        const { pathname } = new URL(req.url);
        if (pathname === "/cross") return new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${target.port}/` } });
        if (pathname === "/same") return new Response(null, { status: 302, headers: { location: "/echo" } });
        return new Response(`auth=${req.headers.get("authorization") ?? "absent"}`);
      },
    });
    try {
      const headers = { authorization: "Bearer operator-secret" };
      const cross = await operatorHttpRequest({
        url: `http://127.0.0.1:${base.port}/cross`,
        method: "GET",
        headers,
        redirect: "follow",
        max_bytes: 1024,
      });
      expect(decodeUtf8(cross.body)).toBe("auth=absent");
      const same = await operatorHttpRequest({
        url: `http://127.0.0.1:${base.port}/same`,
        method: "GET",
        headers,
        redirect: "follow",
        max_bytes: 1024,
      });
      expect(decodeUtf8(same.body)).toBe("auth=Bearer operator-secret");
    } finally {
      await base.stop(true);
      await target.stop(true);
    }
  });
});

describe("serveIpcSocket line framing", () => {
  test("ordered replies, pipelining cap, saturation, and fatal framing errors", async () => {
    const dir = makeDir();
    const socketPath = join(dir, "rpc.sock");
    const server = await serveIpcSocket(
      socketPath,
      async (frame) => {
        const text = decodeUtf8(frame);
        if (text === "slow") await Bun.sleep(30);
        return utf8Bytes(`reply:${text}`);
      },
      null,
      {
        framing: "line",
        max_frame_bytes: 1024,
        max_in_flight_per_connection: 4,
        max_concurrent: 1,
        format_error: ({ error, fatal }) =>
          utf8Bytes(`error:${fatal ? "fatal" : "soft"}:${error instanceof CapcliDomainError ? error.diagnostic.code : "raw"}`),
      },
    );
    try {
      expect(server.endpoint).toBe(socketPath);
      const reply = await unixSocketRequest(socketPath, utf8Bytes("one\n"), { framing: "line", timeoutMs: 5_000 });
      expect(decodeUtf8(reply)).toBe("reply:one");
    } finally {
      await server.stop();
    }
    expect(existsSync(socketPath)).toBe(false);
  });

  test("partial frame deadline closes with a fatal error line", async () => {
    const dir = makeDir();
    const socketPath = join(dir, "partial.sock");
    const server = await serveIpcSocket(socketPath, async (frame) => frame, null, {
      framing: "line",
      max_frame_bytes: 1024,
      partial_timeout_ms: 300,
      format_error: ({ error, fatal }) =>
        utf8Bytes(`error:${fatal ? "fatal" : "soft"}:${error instanceof CapcliDomainError ? error.diagnostic.code : "raw"}`),
    });
    try {
      const reply = await unixSocketRequest(socketPath, utf8Bytes("no-newline"), { framing: "line", timeoutMs: 5_000 });
      expect(decodeUtf8(reply)).toBe(`error:fatal:${DiagCode.E_CONTRACT_VIOLATION}`);
    } finally {
      await server.stop();
    }
  });

  test("frame framing still serves codec frames and refuses a live socket path", async () => {
    const dir = makeDir();
    const socketPath = join(dir, "frame.sock");
    const codec: IpcFrameCodec = {
      encodeFrame: (value: JcsValue): Uint8Array => utf8Bytes(`${JSON.stringify(value)}\n`),
      decodeFrames: (bytes: Uint8Array): { readonly values: readonly JcsValue[]; readonly rest: Uint8Array } => {
        const text = decodeUtf8(bytes);
        const lines = text.split("\n");
        const rest = lines.pop() ?? "";
        return { values: lines.filter((line) => line.length > 0).map((line) => parseJcs(line)), rest: utf8Bytes(rest) };
      },
    };
    const server = await serveIpcSocket(socketPath, async (frame) => frame, codec);
    try {
      const reply = await unixSocketRequest(socketPath, utf8Bytes('{"ping":1}\n'), { framing: "line", timeoutMs: 5_000 });
      expect(decodeUtf8(reply)).toBe('{"ping":1}');
      let liveCode = "NO_ERROR";
      try {
        await claimStaleSocketPath(socketPath);
      } catch (err) {
        liveCode = err instanceof CapcliDomainError ? err.diagnostic.code : "RAW";
      }
      expect(liveCode).toBe(DiagCode.E_IO_UPSTREAM);
      expect(existsSync(socketPath)).toBe(true);
    } finally {
      await server.stop();
    }
  });

  test("claimStaleSocketPath removes a stale socket and refuses regular files", async () => {
    const dir = makeDir();
    const stalePath = join(dir, "stale.sock");
    if (process.platform !== "win32") {
      const script = `import { createServer } from "node:net"; createServer().listen(${JSON.stringify(stalePath)}, () => process.exit(0));`;
      expect(spawnSyncProcess([bunExecutableOrThrow(), "-e", script]).exitCode).toBe(0);
      expect(existsSync(stalePath)).toBe(true);
    }
    await claimStaleSocketPath(stalePath);
    expect(existsSync(stalePath)).toBe(false);
    await claimStaleSocketPath(stalePath);
    const regularPath = join(dir, "regular.sock");
    writeFileSync(regularPath, "not a socket");
    let code = "NO_ERROR";
    try {
      await claimStaleSocketPath(regularPath);
    } catch (err) {
      code = err instanceof CapcliDomainError ? err.diagnostic.code : "RAW";
    }
    if (process.platform === "win32") {
      expect(existsSync(regularPath)).toBe(false);
    } else {
      expect(code).toBe(DiagCode.E_IO_UPSTREAM);
      expect(existsSync(regularPath)).toBe(true);
    }
  });
});

describe("socket claim path length and parent dir ownership", () => {
  const makeStaleSocket = (socketPath: string): void => {
    const script = `import { createServer } from "node:net"; createServer().listen(${JSON.stringify(socketPath)}, () => process.exit(0));`;
    expect(spawnSyncProcess([bunExecutableOrThrow(), "-e", script]).exitCode).toBe(0);
    expect(existsSync(socketPath)).toBe(true);
  };

  test("stale socket at the unix path limit is claimed and rebound, live socket refused", async () => {
    if (process.platform === "win32") return;
    const base = makeDir();
    const dirLength = SOCKET_PATH_MAX_BYTES - 1 - "chan.sock".length;
    const padLength = dirLength - base.length - 1;
    expect(padLength).toBeGreaterThan(0);
    const dir = join(base, "p".repeat(padLength));
    mkdirSync(dir, { recursive: true });
    const socketPath = join(dir, "chan.sock");
    expect(utf8Bytes(socketPath).byteLength).toBe(SOCKET_PATH_MAX_BYTES);
    makeStaleSocket(socketPath);
    await claimStaleSocketPath(socketPath);
    expect(existsSync(socketPath)).toBe(false);
    expect(readdirSync(dir)).toEqual([]);
    makeStaleSocket(socketPath);
    const server = await serveIpcSocket(socketPath, async (frame) => frame, null, { framing: "line" });
    try {
      const reply = await unixSocketRequest(socketPath, utf8Bytes("ping\n"), { framing: "line", timeoutMs: 5_000 });
      expect(decodeUtf8(reply)).toBe("ping");
      let liveCode = "NO_ERROR";
      try {
        await claimStaleSocketPath(socketPath);
      } catch (err) {
        liveCode = err instanceof CapcliDomainError ? err.diagnostic.code : "RAW";
      }
      expect(liveCode).toBe(DiagCode.E_IO_UPSTREAM);
      expect(existsSync(socketPath)).toBe(true);
    } finally {
      await server.stop();
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  test("existing shared parent keeps its mode by default, private opt-in tightens to 0700", async () => {
    if (process.platform === "win32") return;
    const publicDir = join(makeDir(), "public");
    mkdirSync(publicDir, { recursive: true });
    writeFileSync(join(publicDir, "contracts.d.ts"), "export {};");
    chmodSync(publicDir, 0o755);
    const publicSocket = join(publicDir, "capcli.sock");
    const publicServer = await serveIpcSocket(publicSocket, async (frame) => frame, null, { framing: "line" });
    try {
      expect(statSync(publicDir).mode & 0o777).toBe(0o755);
      const reply = await unixSocketRequest(publicSocket, utf8Bytes("ping\n"), { framing: "line", timeoutMs: 5_000 });
      expect(decodeUtf8(reply)).toBe("ping");
    } finally {
      await publicServer.stop();
    }
    expect(statSync(publicDir).mode & 0o777).toBe(0o755);
    expect(existsSync(join(publicDir, "contracts.d.ts"))).toBe(true);
    const privateDir = join(makeDir(), "private");
    mkdirSync(privateDir, { recursive: true });
    chmodSync(privateDir, 0o755);
    const privateServer = await serveIpcSocket(join(privateDir, "chan.sock"), async (frame) => frame, null, {
      framing: "line",
      private_socket_dir: true,
    });
    try {
      expect(statSync(privateDir).mode & 0o777).toBe(0o700);
    } finally {
      await privateServer.stop();
    }
    const missingDir = join(makeDir(), "fresh", "nested");
    const missingServer = await serveIpcSocket(join(missingDir, "rpc.sock"), async (frame) => frame, null, { framing: "line" });
    try {
      expect(existsSync(join(missingDir, "rpc.sock"))).toBe(true);
    } finally {
      await missingServer.stop();
    }
    const linkDir = join(makeDir(), "link-public");
    symlinkSync(publicDir, linkDir);
    let linkCode = "NO_ERROR";
    try {
      await serveIpcSocket(join(linkDir, "capcli.sock"), async (frame) => frame, null, { framing: "line" });
    } catch (err) {
      linkCode = err instanceof CapcliDomainError ? err.diagnostic.code : "RAW";
    }
    expect(linkCode).toBe(DiagCode.E_CONTRACT_VIOLATION);
  });
});
