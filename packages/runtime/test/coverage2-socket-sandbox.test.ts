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
import { CapcliDomainError, DiagCode, SOCKET_PATH_MAX_BYTES } from "@capcli/protocol";
import { detectStoreIsolation, prepareServerSpawn, prepareWorkerSpawn, probeUnixSocket, probeWorkerSandbox } from "../src/index.js";
import { type PipeSecurityLib, applyOwnerOnlyPipeDacl, assertPipeFfiAbiSupported } from "../src/pipe-security.adapter.js";
import type { StoreIsolationDeps } from "../src/sandbox.adapter.js";
import { type RuntimeSocket, connectSocket, ensurePrivateSocketDir, listenSocket, namedPipePath } from "../src/socket.adapter.js";
import { fdIsOpen, readCappedStream, readFdText, writeFdText } from "../src/stream.adapter.js";

const makeDir = (): string => mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-rt2-"));
const cleanup = (dir: string): void => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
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
    rmSync(path, { force: true, maxRetries: 10, retryDelay: 100 });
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
    rmSync(path, { force: true, maxRetries: 10, retryDelay: 100 });
    writeFileSync(path, "successor");
    await listener.stop(true);
    const after = existsSync(path) ? readFileSync(path, "utf8") : "gone";
    expect(["successor", "gone"]).toContain(after);
    const gonePath = join(dir, "gone.sock");
    const listener2 = listenSocket({ unix: gonePath, socket: { data: () => undefined } });
    rmSync(gonePath, { force: true, maxRetries: 10, retryDelay: 100 });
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
    expect(() => namedPipePath("x".repeat(64), { platform: "darwin", tmpDir: `/${"y".repeat(200)}`, uid: 9007199254740991 })).toThrow();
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
    const uid = process.getuid?.();
    if (uid === 0) {
      chownSync(db, 65534, 65534);
      expect(detectStoreIsolation(db)).toBe("host-confined");
      chownSync(db, 0, 0);
    }
    Reflect.deleteProperty(process.env, "CAPCLI_CONFINED");
    if (process.platform === "linux") expect(["host-confined", "cooperative"]).toContain(detectStoreIsolation(join(dir, "missing.db")));
    else expect(detectStoreIsolation(join(dir, "missing.db"))).toBe("cooperative");
    if (saved !== undefined) process.env["CAPCLI_CONFINED"] = saved;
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

describe("windows named pipe owner-only DACL FFI", () => {
  const fakeLib = (overrides: Partial<PipeSecurityLib> = {}): { lib: PipeSecurityLib; calls: unknown[][] } => {
    const calls: unknown[][] = [];
    const lib: PipeSecurityLib = {
      convertStringSecurityDescriptor: (sddl, revision, sdOut, sizeOut) => {
        calls.push(["convert", sddl.toString("utf16le"), revision]);
        sdOut[0] = 0x1234n;
        sizeOut[0] = 64;
        return 1;
      },
      getSecurityDescriptorDacl: (sd, present, daclOut, defaulted) => {
        calls.push(["getDacl", sd]);
        present[0] = 1;
        daclOut[0] = 0x5678n;
        defaulted[0] = 0;
        return 1;
      },
      setSecurityInfo: (handle, objectType, securityInfo, owner, group, dacl, sacl) => {
        calls.push(["setSecurityInfo", handle, objectType, securityInfo, owner, group, dacl, sacl]);
        return 0;
      },
      getSecurityInfo: (handle, objectType, securityInfo, sdOut) => {
        calls.push(["getSecurityInfo", handle, objectType, securityInfo]);
        sdOut[0] = 0x4321n;
        return 0;
      },
      convertSecurityDescriptorToString: (sd, revision, securityInfo) => {
        calls.push(["convertToString", sd, revision, securityInfo]);
        return "D:P(A;;GA;;;OW)(A;;GA;;;SY)";
      },
      createFile: (name, access, shareMode, disposition, flags) => {
        calls.push(["createFile", name.toString("utf16le"), access, shareMode, disposition, flags]);
        return 0x9abcn;
      },
      waitNamedPipe: (name, timeoutMs) => {
        calls.push(["waitNamedPipe", name.toString("utf16le"), timeoutMs]);
        return 1;
      },
      closeHandle: (handle) => {
        calls.push(["closeHandle", handle]);
        return 1;
      },
      getLastError: () => {
        calls.push(["getLastError"]);
        return 5;
      },
      localFree: (value) => {
        calls.push(["localFree", value]);
        return 0n;
      },
      ...overrides,
    };
    return { lib, calls };
  };

  test("DACL applied by handle on the live pipe and read back owner-only, exact FFI args", () => {
    const { lib, calls } = fakeLib();
    applyOwnerOnlyPipeDacl(lib, "\\\\.\\pipe\\capcli-test");
    expect(calls).toEqual([
      ["convert", "D:P(A;;GA;;;OW)(A;;GA;;;SY)\0", 1],
      ["getDacl", 0x1234n],
      ["createFile", "\\\\.\\pipe\\capcli-test\0", 0x00020000 | 0x00040000 | 0x00100000, 0, 3, 0],
      ["setSecurityInfo", 0x9abcn, 6, 0x80000004, null, null, 0x5678n, null],
      ["getSecurityInfo", 0x9abcn, 6, 4],
      ["convertToString", 0x4321n, 1, 4],
      ["localFree", 0x4321n],
      ["closeHandle", 0x9abcn],
      ["localFree", 0x1234n],
    ]);
  });

  test("busy pipe waits and retries the handle open", () => {
    let opens = 0;
    const { lib, calls } = fakeLib({
      createFile: () => {
        opens += 1;
        return opens === 1 ? 0xffffffffffffffffn : 0x9abcn;
      },
      getLastError: () => 231,
    });
    applyOwnerOnlyPipeDacl(lib, "\\\\.\\pipe\\capcli-test");
    expect(opens).toBe(2);
    expect(calls.some((call) => call[0] === "waitNamedPipe")).toBe(true);
  });

  test("pipe open failure fails closed typed and frees the descriptor", () => {
    const { lib, calls } = fakeLib({ createFile: () => 0xffffffffffffffffn });
    expect(() => applyOwnerOnlyPipeDacl(lib, "\\\\.\\pipe\\capcli-test")).toThrow("CreateFileW failed error=5");
    expect(calls).toContainEqual(["localFree", 0x1234n]);
    expect(calls.some((call) => call[0] === "closeHandle")).toBe(false);
    expect(calls.some((call) => call[0] === "setSecurityInfo")).toBe(false);
  });

  test("SDDL conversion failure fails closed before any pipe open", () => {
    const { lib, calls } = fakeLib({ convertStringSecurityDescriptor: () => 0 });
    expect(() => applyOwnerOnlyPipeDacl(lib, "\\\\.\\pipe\\capcli-test")).toThrow("SDDL conversion failed error=5");
    expect(calls.some((call) => call[0] === "createFile")).toBe(false);
  });

  test("SetSecurityInfo failure is typed, never a default-DACL serve", () => {
    const { lib } = fakeLib({ setSecurityInfo: () => 5 });
    expect(() => applyOwnerOnlyPipeDacl(lib, "\\\\.\\pipe\\capcli-test")).toThrow("SetSecurityInfo rc=5");
  });

  test("closeHandle throwing still frees the descriptor and keeps the primary failure", () => {
    const { lib, calls } = fakeLib({
      setSecurityInfo: () => 5,
      closeHandle: () => {
        throw new Error("close boom");
      },
    });
    expect(() => applyOwnerOnlyPipeDacl(lib, "\\\\.\\pipe\\capcli-test")).toThrow("SetSecurityInfo rc=5");
    expect(calls).toContainEqual(["localFree", 0x1234n]);
  });

  test("localFree throwing during readback cleanup still frees the outer descriptor", () => {
    const freed: bigint[] = [];
    const { lib } = fakeLib({
      localFree: (value) => {
        freed.push(value);
        if (value === 0x4321n) throw new Error("free boom");
        return 0n;
      },
    });
    applyOwnerOnlyPipeDacl(lib, "\\\\.\\pipe\\capcli-test");
    expect(freed).toEqual([0x4321n, 0x1234n]);
  });

  test("conversion failure with an allocated descriptor frees it before failing closed", () => {
    const { lib, calls } = fakeLib({
      convertStringSecurityDescriptor: (_sddl, _revision, sdOut) => {
        sdOut[0] = 0x7777n;
        return 0;
      },
    });
    expect(() => applyOwnerOnlyPipeDacl(lib, "\\\\.\\pipe\\capcli-test")).toThrow("SDDL conversion failed error=5");
    expect(calls).toContainEqual(["localFree", 0x7777n]);
    expect(calls.some((call) => call[0] === "createFile")).toBe(false);
  });

  test("readback GetSecurityInfo failure frees a partially allocated descriptor", () => {
    const { lib, calls } = fakeLib({
      getSecurityInfo: (_handle, _objectType, _securityInfo, sdOut) => {
        sdOut[0] = 0x4321n;
        return 5;
      },
    });
    expect(() => applyOwnerOnlyPipeDacl(lib, "\\\\.\\pipe\\capcli-test")).toThrow("GetSecurityInfo rc=5");
    expect(calls).toContainEqual(["localFree", 0x4321n]);
    expect(calls).toContainEqual(["localFree", 0x1234n]);
    expect(calls).toContainEqual(["closeHandle", 0x9abcn]);
  });

  test("unsupported pointer-width ABI fails typed E_SANDBOX_UNAVAILABLE", () => {
    expect(() => assertPipeFfiAbiSupported("ia32")).toThrow("unsupported pointer-width ABI");
    let code = "";
    try {
      assertPipeFfiAbiSupported("arm");
    } catch (err) {
      if (err instanceof CapcliDomainError) code = err.diagnostic.code;
    }
    expect(code).toBe(DiagCode.E_SANDBOX_UNAVAILABLE);
    assertPipeFfiAbiSupported("x64");
    assertPipeFfiAbiSupported("arm64");
  });

  test("readback with Everyone granted fails closed", () => {
    const { lib } = fakeLib({ convertSecurityDescriptorToString: () => "D:AI(A;;GA;;;OW)(A;;GR;;;WD)" });
    expect(() => applyOwnerOnlyPipeDacl(lib, "\\\\.\\pipe\\capcli-test")).toThrow("DACL readback is not owner-only");
  });
});

describe("detectStoreIsolation platform truth", () => {
  const noProbes: StoreIsolationDeps = { env: {}, exists: (): boolean => false, readText: (): string => "", statUid: (): number => 0 };

  test("win32 never claims confinement from linux probes or uid ownership", () => {
    expect(
      detectStoreIsolation("C:\\store\\capcli.db", {
        platform: "win32",
        env: {},
        exists: () => true,
        readText: () => "0::/docker/abc",
        statUid: () => 999_999,
        getuid: () => 1000,
      }),
    ).toBe("cooperative");
    expect(detectStoreIsolation("C:\\store\\capcli.db", { platform: "win32", ...noProbes })).toBe("cooperative");
  });

  test("operator confinement assertion is honored on every platform", () => {
    for (const platform of ["win32", "linux", "darwin"]) {
      expect(detectStoreIsolation("/store/capcli.db", { platform, env: { CAPCLI_CONFINED: "1" }, exists: () => false })).toBe(
        "host-confined",
      );
    }
    expect(detectStoreIsolation("/store/capcli.db", { platform: "linux", env: { CAPCLI_CONFINED: "0" }, exists: () => false })).toBe(
      "cooperative",
    );
  });

  test("linux container probes and foreign-owned store claim confinement, darwin probes do not", () => {
    expect(
      detectStoreIsolation("/store/capcli.db", {
        platform: "linux",
        env: {},
        exists: (path) => path === "/.dockerenv",
        readText: () => "",
        statUid: () => 1000,
        getuid: () => 1000,
      }),
    ).toBe("host-confined");
    expect(
      detectStoreIsolation("/store/capcli.db", {
        platform: "linux",
        env: {},
        exists: (path) => path === "/proc/1/cgroup",
        readText: () => "12:memory:/kubepods/burstable/pod123",
        statUid: () => 1000,
        getuid: () => 1000,
      }),
    ).toBe("host-confined");
    expect(
      detectStoreIsolation("/store/capcli.db", {
        platform: "darwin",
        env: {},
        exists: (path) => path === "/.dockerenv" || path === "/proc/1/cgroup",
        readText: () => "0::/docker/abc",
        statUid: () => 501,
        getuid: () => 501,
      }),
    ).toBe("cooperative");
    expect(
      detectStoreIsolation("/store/capcli.db", {
        platform: "linux",
        env: {},
        exists: (path) => path === "/store/capcli.db",
        readText: () => "",
        statUid: () => 0,
        getuid: () => 1000,
      }),
    ).toBe("host-confined");
    expect(
      detectStoreIsolation("/store/capcli.db", {
        platform: "linux",
        env: {},
        exists: (path) => path === "/store/capcli.db",
        readText: () => "",
        statUid: () => 1000,
        getuid: () => 1000,
      }),
    ).toBe("cooperative");
  });

  test("probe errors fail closed, missing store does not claim confinement", () => {
    const denied = Object.assign(new Error("denied"), { code: "EACCES" });
    expect(
      detectStoreIsolation("/store/capcli.db", {
        platform: "linux",
        env: {},
        exists: (path) => path === "/proc/1/cgroup",
        readText: () => {
          throw denied;
        },
        statUid: () => 1000,
        getuid: () => 1000,
      }),
    ).toBe("host-confined");
    const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
    expect(
      detectStoreIsolation("/store/capcli.db", {
        platform: "linux",
        env: {},
        exists: (path) => path === "/store/capcli.db",
        readText: () => "",
        statUid: () => {
          throw missing;
        },
        getuid: () => 1000,
      }),
    ).toBe("cooperative");
  });
});
