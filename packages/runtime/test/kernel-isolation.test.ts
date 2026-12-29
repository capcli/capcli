import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ServerSpawnPlan,
  appendTextFile,
  connectSocket,
  ensurePrivateSocketDir,
  listenSocket,
  namedPipePath,
  prepareServerSpawn,
  probeWorkerSandbox,
  spawnSyncProcess,
} from "../src/index.js";

const IS_WIN32 = process.platform === "win32";
const root = mkdtempSync(join(tmpdir(), "capcli-kernel-iso-"));
afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

describe("sandbox probe", () => {
  test("probe result is a genuine boolean from the canary", async () => {
    const ok = await probeWorkerSandbox();
    expect(typeof ok).toBe("boolean");
    if (process.platform === "linux" && existsSync("/usr/bin/bwrap")) expect(ok).toBe(true);
  });
});

describe("prepareServerSpawn", () => {
  test("embedded returns the command unchanged, sandboxed false", async () => {
    const plan = await prepareServerSpawn({
      profile: "embedded",
      serverId: "graph",
      cmd: ["/bin/true"],
      cwd: root,
      env: {},
      dataDir: root,
    });
    expect(plan.sandboxed).toBe(false);
    expect(plan.cmd).toEqual(["/bin/true"]);
  });

  test("isolated either sandboxes genuinely or fails typed, never downgrades", async () => {
    const dataDir = join(root, "server-data");
    ensurePrivateSocketDir(dataDir);
    writeFileSync(join(root, "sentinel.txt"), "secret");
    let plan: ServerSpawnPlan;
    try {
      plan = await prepareServerSpawn({
        profile: "isolated",
        serverId: "graph",
        cmd: ["/bin/sh", "-c", `echo hi > ${join(dataDir, "out.txt")}; cat ${join(root, "sentinel.txt")} || echo SENTINEL_DENIED`],
        cwd: dataDir,
        env: { CAPCLI_CHAN_TOKEN: "tok" },
        dataDir,
      });
    } catch (err) {
      const diagnostic: unknown = typeof err === "object" && err !== null ? Reflect.get(err, "diagnostic") : undefined;
      const code: unknown = typeof diagnostic === "object" && diagnostic !== null ? Reflect.get(diagnostic, "code") : undefined;
      if (code !== "E_SANDBOX_UNAVAILABLE") throw err;
      return;
    }
    expect(plan.sandboxed).toBe(true);
    if (process.platform === "linux") {
      const res = spawnSyncProcess(plan.cmd, { cwd: plan.cwd, env: { ...plan.env } });
      const out = new TextDecoder().decode(res.stdout);
      expect(out).toContain("SENTINEL_DENIED");
      expect(readFileSync(join(dataDir, "out.txt"), "utf8")).toContain("hi");
    }
  });

  test("invalid input fails typed", async () => {
    await expect(prepareServerSpawn({ profile: "embedded", serverId: "x", cmd: [], cwd: root, env: {}, dataDir: root })).rejects.toThrow(
      "non-empty",
    );
    await expect(
      prepareServerSpawn({ profile: "embedded", serverId: "x", cmd: ["/bin/true"], cwd: "relative", env: {}, dataDir: root }),
    ).rejects.toThrow("must be absolute");
  });
});

describe("named pipe channel", () => {
  test("namedPipePath shape and validation", () => {
    const path = namedPipePath("graph-1");
    if (IS_WIN32) expect(path).toBe("\\\\.\\pipe\\capcli-graph-1");
    else expect(path.endsWith("graph-1.sock")).toBe(true);
    expect(() => namedPipePath("../evil")).toThrow("invalid pipe name");
    expect(() => namedPipePath("")).toThrow("invalid pipe name");
  });

  test("pipe listen/connect round-trip, honest peerUid", async () => {
    const name = `test-${process.pid}`;
    let resolveData: (text: string) => void = () => undefined;
    const seen = new Promise<string>((resolvePromise) => {
      resolveData = resolvePromise;
    });
    const listener = listenSocket({
      pipe: name,
      socket: {
        open: (socket) =>
          expect(IS_WIN32 ? socket.peerUid() === null : socket.peerUid() === null || socket.peerUid() === process.getuid?.()).toBe(true),
        data: (_socket, chunk) => resolveData(new TextDecoder().decode(chunk)),
      },
    });
    try {
      await listener.ready;
      const client = await connectSocket({ pipe: name, socket: { data: () => undefined } });
      client.write(new TextEncoder().encode("ping"));
      expect(await seen).toBe("ping");
      client.end();
    } finally {
      await listener.stop(true);
    }
  });

  test("ensurePrivateSocketDir tightens to 0700 on POSIX", () => {
    const dir = join(root, "sockdir");
    ensurePrivateSocketDir(dir);
    if (!IS_WIN32) expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  test("appendTextFile appends NDJSON lines", () => {
    const file = join(root, "quarantine.ndjson");
    appendTextFile(file, '{"commit_seq":1}\n');
    appendTextFile(file, '{"commit_seq":2}\n');
    expect(readFileSync(file, "utf8")).toBe('{"commit_seq":1}\n{"commit_seq":2}\n');
    if (!IS_WIN32) expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});
