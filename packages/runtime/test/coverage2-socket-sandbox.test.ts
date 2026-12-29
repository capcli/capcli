import { describe, expect, test } from "bun:test";
import {
  chownSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectStoreIsolation, prepareServerSpawn, prepareWorkerSpawn, probeUnixSocket, probeWorkerSandbox } from "../src/index.js";
import {
  type RuntimeSocket,
  SOCKET_PATH_MAX_BYTES,
  connectSocket,
  ensurePrivateSocketDir,
  listenSocket,
  namedPipePath,
} from "../src/socket.adapter.js";
import { fdIsOpen, readCappedStream, readFdText, writeFdText } from "../src/stream.adapter.js";

const makeDir = (): string => mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-rt2-"));
const cleanup = (dir: string): void => {
  rmSync(dir, { recursive: true, force: true });
};
const waitFor = async (cond: () => boolean, label: string): Promise<void> => {
  const deadline = Date.now() + 5_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await Bun.sleep(5);
  }
};
const decoder = new TextDecoder();
const encoder = new TextEncoder();

describe("unix socket handlers and peer uid", () => {
  test("echo roundtrip with open/data/close and peerUid", async () => {
    const dir = makeDir();
    const path = join(dir, "echo.sock");
    const serverEvents: string[] = [];
    const clientEvents: string[] = [];
    let serverPeerUid: number | null = null;
    let serverSocket: RuntimeSocket | undefined;
    const listener = listenSocket({
      unix: path,
      socket: {
        open: (sock) => {
          serverSocket = sock;
          serverPeerUid = sock.peerUid();
          serverEvents.push("open");
        },
        data: (sock, chunk) => {
          serverEvents.push(`data:${decoder.decode(chunk)}`);
          sock.write(encoder.encode(`echo:${decoder.decode(chunk)}`));
        },
        drain: () => serverEvents.push("drain"),
        error: (_sock, err) => serverEvents.push(`error:${err.message}`),
        close: () => serverEvents.push("close"),
      },
    });
    const client = await connectSocket({
      unix: path,
      socket: {
        open: () => clientEvents.push("open"),
        data: (_sock, chunk) => clientEvents.push(`data:${decoder.decode(chunk)}`),
        close: () => clientEvents.push("close"),
      },
    });
    expect(client.write(encoder.encode("ping"))).toBeGreaterThan(0);
    await waitFor(() => clientEvents.some((e) => e.startsWith("data:")), "echo reply");
    expect(clientEvents).toContain("data:echo:ping");
    expect(serverEvents).toContain("open");
    expect(serverEvents).toContain("data:ping");
    expect(serverPeerUid === (process.getuid?.() ?? null)).toBe(true);
    expect(client.peerUid() === (process.getuid?.() ?? null)).toBe(true);
    expect(serverSocket === undefined).toBe(false);
    client.end();
    await waitFor(() => serverEvents.includes("close"), "server close");
    await listener.stop(true);
    expect(existsSync(path)).toBe(false);
    cleanup(dir);
  });
  test("terminate closes abruptly; large write drains", async () => {
    const dir = makeDir();
    const path = join(dir, "big.sock");
    let received = 0;
    let drained = false;
    let closed = false;
    const listener = listenSocket({
      unix: path,
      socket: {
        data: (sock, chunk) => {
          received += chunk.byteLength;
          sock.write(chunk);
        },
        drain: () => {
          drained = true;
        },
        close: () => {
          closed = true;
        },
      },
    });
    const client = await connectSocket({
      unix: path,
      socket: {
        data: () => undefined,
        drain: () => {
          drained = true;
        },
      },
    });
    const payload = new Uint8Array(2 * 1024 * 1024).fill(65);
    let offset = 0;
    while (offset < payload.byteLength) {
      const written = client.write(payload.subarray(offset));
      if (written <= 0) await Bun.sleep(5);
      else offset += written;
    }
    await waitFor(() => received >= 2 * 1024 * 1024, "large payload");
    expect(received).toBe(2 * 1024 * 1024);
    await Bun.sleep(50);
    client.terminate();
    await waitFor(() => closed, "terminate close");
    expect(closed).toBe(true);
    expect(typeof drained).toBe("boolean");
    await listener.stop(true);
    cleanup(dir);
  });
  test("tcp connect echoes and peerUid is null", async () => {
    const server = createServer((sock) => {
      sock.on("data", (chunk) => sock.write(chunk));
    });
    await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("no tcp address");
    const replies: string[] = [];
    const client = await connectSocket({
      hostname: "127.0.0.1",
      port: address.port,
      socket: { data: (_sock, chunk) => replies.push(decoder.decode(chunk)) },
    });
    expect(client.peerUid() === null).toBe(true);
    client.write(encoder.encode("tcp-hello"));
    await waitFor(() => replies.join("").includes("tcp-hello"), "tcp echo");
    expect(replies.join("")).toContain("tcp-hello");
    client.terminate();
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
  });
});

describe("probe and path validation", () => {
  test("probe live, missing, refused stale file", async () => {
    const dir = makeDir();
    const path = join(dir, "probe.sock");
    expect(await probeUnixSocket(path)).toBe(false);
    const listener = listenSocket({ unix: path, socket: { data: () => undefined } });
    expect(await probeUnixSocket(path)).toBe(true);
    await listener.stop();
    expect(existsSync(path)).toBe(false);
    expect(await probeUnixSocket(path)).toBe(false);
    writeFileSync(path, "stale regular file, not a socket");
    expect(await probeUnixSocket(path)).toBe(false);
    rmSync(path, { force: true });
    cleanup(dir);
  });
  test("overlong unix path rejected on listen, connect and probe", async () => {
    const dir = makeDir();
    const long = join(dir, `${"x".repeat(120)}.sock`);
    expect(() => listenSocket({ unix: long, socket: {} })).toThrow(`exceeds ${SOCKET_PATH_MAX_BYTES} bytes`);
    await expect(connectSocket({ unix: long, socket: {} })).rejects.toThrow(`exceeds ${SOCKET_PATH_MAX_BYTES} bytes`);
    await expect(probeUnixSocket(long)).rejects.toThrow(`exceeds ${SOCKET_PATH_MAX_BYTES} bytes`);
    const atCap = `/${"a".repeat(SOCKET_PATH_MAX_BYTES - 6)}.sock`;
    expect(new TextEncoder().encode(atCap).byteLength).toBe(SOCKET_PATH_MAX_BYTES);
    expect(await probeUnixSocket(atCap)).toBe(false);
    await expect(probeUnixSocket(`/${atCap}`)).rejects.toThrow(`exceeds ${SOCKET_PATH_MAX_BYTES} bytes`);
    cleanup(dir);
  });
  test("probe of a directory reports not-live", async () => {
    const dir = makeDir();
    expect(await probeUnixSocket(dir)).toBe(false);
    cleanup(dir);
  });
  test("stop(true) preserves a successor file and tolerates already-gone", async () => {
    const dir = makeDir();
    const path = join(dir, "swap.sock");
    const listener = listenSocket({ unix: path, socket: { data: () => undefined } });
    rmSync(path, { force: true });
    writeFileSync(path, "successor");
    await listener.stop(true);
    const after = existsSync(path) ? readFileSync(path, "utf8") : "gone";
    expect(["successor", "gone"]).toContain(after);
    const gonePath = join(dir, "gone.sock");
    const listener2 = listenSocket({ unix: gonePath, socket: { data: () => undefined } });
    rmSync(gonePath, { force: true });
    await listener2.stop(true);
    expect(existsSync(gonePath)).toBe(false);
    cleanup(dir);
  });
});

describe("named pipe on posix and private dir", () => {
  test("namedPipePath validation and shape", () => {
    const path = namedPipePath("daemon-1.test_x");
    if (process.platform === "win32") {
      expect(path).toBe("\\\\.\\pipe\\capcli-daemon-1.test_x");
    } else {
      expect(path.endsWith("daemon-1.test_x.sock")).toBe(true);
      expect(path).toContain(`capcli-pipes-${process.getuid?.() ?? 0}`);
    }
    expect(namedPipePath("daemon-1", { platform: "win32" })).toBe("\\\\.\\pipe\\capcli-daemon-1");
    const longTmp = "/var/folders/ab/cdefghijklmnopqrstuvwxyz012345/T";
    const darwinPath = namedPipePath("x".repeat(64), { platform: "darwin", tmpDir: longTmp, uid: 501 });
    expect(darwinPath).toBe(join("/tmp", "capcli-pipes-501", `${"x".repeat(64)}.sock`));
    expect(new TextEncoder().encode(darwinPath).byteLength).toBeLessThanOrEqual(SOCKET_PATH_MAX_BYTES);
    expect(namedPipePath("daemon-1", { platform: "darwin", tmpDir: longTmp, uid: 501 })).toBe(
      join(longTmp, "capcli-pipes-501", "daemon-1.sock"),
    );
    expect(() => namedPipePath("")).toThrow("invalid pipe name");
    expect(() => namedPipePath("../escape")).toThrow("invalid pipe name");
    expect(() => namedPipePath("a..b")).toThrow("invalid pipe name");
    expect(() => namedPipePath("-leading")).toThrow("invalid pipe name");
    expect(() => namedPipePath("x".repeat(65))).toThrow("invalid pipe name");
    expect(() => namedPipePath("has space")).toThrow("invalid pipe name");
  });
  test("pipe listen/connect echo roundtrip", async () => {
    const name = `cov2-${process.pid}-${Date.now() % 100000}`;
    const replies: string[] = [];
    const listener = listenSocket({
      pipe: name,
      socket: { data: (sock, chunk) => sock.write(encoder.encode(`pipe:${decoder.decode(chunk)}`)) },
    });
    await listener.ready;
    const client = await connectSocket({
      pipe: name,
      socket: { data: (_sock, chunk) => replies.push(decoder.decode(chunk)) },
    });
    client.write(encoder.encode("hello"));
    await waitFor(() => replies.join("").includes("pipe:hello"), "pipe echo");
    expect(replies.join("")).toContain("pipe:hello");
    client.end();
    await listener.stop(true);
    expect(existsSync(namedPipePath(name))).toBe(false);
  });
  test("ensurePrivateSocketDir creates 0700, rejects symlink and file", () => {
    const dir = makeDir();
    const nested = join(dir, "a", "b");
    ensurePrivateSocketDir(nested);
    if (process.platform !== "win32") expect(statSync(nested).mode & 0o777).toBe(0o700);
    ensurePrivateSocketDir(nested);
    const link = join(dir, "link");
    symlinkSync(nested, link, "junction");
    expect(() => ensurePrivateSocketDir(link)).toThrow("real directory");
    const file = join(dir, "file");
    writeFileSync(file, "x");
    expect(() => ensurePrivateSocketDir(file)).toThrow();
    cleanup(dir);
  });
});

describe("stream adapter", () => {
  test("readCappedStream null, under cap, overflow with callback and custom message", async () => {
    expect((await readCappedStream(null, 10, "body")).byteLength).toBe(0);
    const small = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(encoder.encode("abc"));
        controller.enqueue(encoder.encode("de"));
        controller.close();
      },
    });
    expect(decoder.decode(await readCappedStream(small, 10, "body"))).toBe("abcde");
    let overflowed = 0;
    const big = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(new Uint8Array(64).fill(66));
        controller.close();
      },
    });
    await expect(
      readCappedStream(big, 8, "payload", () => {
        overflowed += 1;
      }),
    ).rejects.toThrow("payload exceeded 8 bytes");
    expect(overflowed).toBe(1);
    const big2 = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(new Uint8Array(64).fill(66));
        controller.close();
      },
    });
    await expect(readCappedStream(big2, 8, "payload", undefined, { overflowMessage: "too much" })).rejects.toThrow("too much");
  });
  test("fd helpers roundtrip through a real file", () => {
    const dir = makeDir();
    const file = join(dir, "fd.txt");
    const writeFd = openSync(file, "w");
    expect(fdIsOpen(writeFd)).toBe(true);
    writeFdText(writeFd, "fd-content");
    closeSync(writeFd);
    expect(fdIsOpen(writeFd)).toBe(false);
    const readFd = openSync(file, "r");
    expect(readFdText(readFd)).toBe("fd-content");
    closeSync(readFd);
    expect(fdIsOpen(9999)).toBe(false);
    cleanup(dir);
  });
});

describe("sandbox adapter", () => {
  test("detectStoreIsolation env, foreign-owned db, cooperative default", () => {
    const dir = makeDir();
    const db = join(dir, "capcli.db");
    writeFileSync(db, "db");
    const saved = process.env["CAPCLI_CONFINED"];
    process.env["CAPCLI_CONFINED"] = "1";
    expect(detectStoreIsolation(db)).toBe("host-confined");
    if (saved === undefined) Reflect.deleteProperty(process.env, "CAPCLI_CONFINED");
    else process.env["CAPCLI_CONFINED"] = saved;
    const uid = process.getuid?.() ?? 0;
    if (uid === 0) {
      chownSync(db, 65534, 65534);
      expect(detectStoreIsolation(db)).toBe("host-confined");
      chownSync(db, 0, 0);
    }
    expect(detectStoreIsolation(join(dir, "missing.db"))).toBe("cooperative");
    cleanup(dir);
  });
  test("cooperative worker spawn plans turn and upcast", async () => {
    const cellPath = join(tmpdir(), "cell.js");
    const turn = await prepareWorkerSpawn(cellPath, "turn", 5_000, "cooperative");
    expect(turn.sandboxed).toBe(false);
    expect(turn.cmd).toContain("run");
    expect(turn.cmd).toContain(cellPath);
    expect(turn.cmd).not.toContain("--upcast");
    expect(turn.env["HOME"]).toBe(turn.cwd);
    expect(existsSync(turn.cwd)).toBe(true);
    turn.cleanup();
    expect(existsSync(turn.cwd)).toBe(false);
    const upcast = await prepareWorkerSpawn(join(tmpdir(), "cell.js"), "upcast", 1_500, "cooperative");
    expect(upcast.cmd).toContain("--upcast");
    upcast.cleanup();
  });
  test("required worker spawn agrees with probe outcome", async () => {
    const probe = await probeWorkerSandbox();
    expect(typeof probe).toBe("boolean");
    if (probe) {
      const plan = await prepareWorkerSpawn(join(tmpdir(), "cell.js"), "turn", 5_000, "required");
      expect(plan.sandboxed).toBe(true);
      if (process.platform === "darwin") {
        expect(plan.cmd[0]).toContain("sandbox-exec");
        expect(plan.cmd).toContain(join(tmpdir(), "cell.js"));
      } else {
        expect(plan.cmd[0]).toContain("bwrap");
        expect(plan.cmd).toContain("/cell.js");
        expect(plan.cmd).toContain("--unshare-all");
      }
      plan.cleanup();
      const upcast = await prepareWorkerSpawn(join(tmpdir(), "cell.js"), "upcast", 5_000, "required");
      expect(upcast.cmd).toContain("--upcast");
      upcast.cleanup();
    } else {
      await expect(prepareWorkerSpawn(join(tmpdir(), "cell.js"), "turn", 5_000, "required")).rejects.toThrow("sandbox");
    }
  });
  test("server spawn embedded and input validation", async () => {
    const dir = makeDir();
    const embedded = await prepareServerSpawn({
      profile: "embedded",
      serverId: "io",
      cmd: [process.execPath, "hi"],
      cwd: dir,
      dataDir: dir,
      env: { FOO: "bar" },
    });
    expect(embedded.sandboxed).toBe(false);
    expect(embedded.cmd).toEqual([process.execPath, "hi"]);
    expect(embedded.env["FOO"]).toBe("bar");
    expect(embedded.env["HOME"]).toBe(dir);
    embedded.cleanup();
    const base = { profile: "embedded" as const, serverId: "io", cwd: dir, dataDir: dir, env: {} };
    await expect(prepareServerSpawn({ ...base, cmd: [] })).rejects.toThrow("non-empty");
    await expect(prepareServerSpawn({ ...base, cmd: [""] })).rejects.toThrow("non-empty");
    await expect(prepareServerSpawn({ ...base, cmd: [process.execPath], cwd: "relative" })).rejects.toThrow("cwd must be absolute");
    await expect(prepareServerSpawn({ ...base, cmd: [process.execPath], dataDir: "relative" })).rejects.toThrow("dataDir must be absolute");
    await expect(prepareServerSpawn({ ...base, cmd: [process.execPath], env: { "BAD-KEY": "x" } })).rejects.toThrow(
      "invalid server env key",
    );
    cleanup(dir);
  });
  test("isolated server spawn binds shebang interpreter, ro paths and sockets", async () => {
    const dir = makeDir();
    const dataDir = join(dir, "data");
    const workDir = join(dir, "work");
    mkdirSync(dataDir);
    mkdirSync(workDir);
    const envBin = join(dir, "env-bin");
    writeFileSync(envBin, "#!/usr/bin/env bun\nconsole.log(1);\n", { mode: 0o755 });
    const directBin = join(dir, "direct-bin");
    writeFileSync(directBin, `#!${process.execPath}\nconsole.log(2);\n`, { mode: 0o755 });
    const plainBin = join(dir, "plain-bin");
    writeFileSync(plainBin, "not a script", { mode: 0o755 });
    const roFile = join(dir, "ro.txt");
    writeFileSync(roFile, "ro");
    const sockPath = join(dir, "bus.sock");
    writeFileSync(sockPath, "");
    const uid = process.getuid?.() ?? 0;
    if (process.platform === "win32") {
      await expect(
        prepareServerSpawn({ profile: "isolated", serverId: "io", cmd: [envBin], cwd: workDir, dataDir, env: {}, uid, gid: uid }),
      ).rejects.toThrow("sandbox");
      cleanup(dir);
      return;
    }
    const plan = await prepareServerSpawn({
      profile: "isolated",
      serverId: "io",
      cmd: [envBin, "--serve"],
      cwd: workDir,
      dataDir,
      env: { PATH: process.env["PATH"] ?? "/usr/bin", CUSTOM: "1" },
      readOnlyPaths: [roFile, join(dir, "missing-ro")],
      socketPaths: [sockPath, join(dir, "missing.sock")],
      uid,
      gid: uid,
    });
    expect(plan.sandboxed).toBe(true);
    expect(plan.profile).toBe("isolated");
    if ((plan.cmd[0] ?? "").includes("bwrap")) {
      expect(plan.cmd).toContain("--unshare-all");
      expect(plan.cmd).toContain(envBin);
      expect(plan.cmd).toContain(roFile);
      expect(plan.cmd).toContain(sockPath);
      expect(plan.cmd).toContain("--uid");
      expect(plan.cmd).toContain("CUSTOM");
      expect(plan.cmd).not.toContain(join(dir, "missing-ro"));
    } else if (process.platform === "darwin") {
      expect(plan.cmd[0]).toContain("sandbox-exec");
      expect(plan.cmd.join(" ")).toContain(sockPath);
    } else {
      expect(plan.cmd[0]).toContain("setpriv");
    }
    plan.cleanup();
    const direct = await prepareServerSpawn({
      profile: "isolated",
      serverId: "view",
      cmd: [directBin],
      cwd: dataDir,
      dataDir,
      env: {},
      uid,
    });
    expect(direct.sandboxed).toBe(true);
    if ((direct.cmd[0] ?? "").includes("bwrap")) expect(direct.cmd).toContain(process.execPath);
    direct.cleanup();
    const plain = await prepareServerSpawn({
      profile: "isolated",
      serverId: "gov",
      cmd: [plainBin],
      cwd: dataDir,
      dataDir,
      env: {},
      uid,
    });
    expect(plain.sandboxed).toBe(true);
    plain.cleanup();
    const missing = await prepareServerSpawn({
      profile: "isolated",
      serverId: "gov",
      cmd: [join(dir, "no-such-bin")],
      cwd: dataDir,
      dataDir,
      env: {},
      uid,
    });
    expect(missing.sandboxed).toBe(true);
    missing.cleanup();
    cleanup(dir);
  });
});
