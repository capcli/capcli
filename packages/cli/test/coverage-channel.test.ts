import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireExclusiveFileLock, readProcessArgv } from "@capcli/runtime";
import type { LocalSurfaceContext } from "@capcli/surface";
import { runCliMain } from "../src/channel.wire.js";
import { SVC_NAMES, readSvcEnv, runSvcMain } from "../src/svc.wire.js";

const roots: string[] = [];
const savedEnv = new Map<string, string | undefined>();
for (const key of ["CAPCLI_PERMIT", "CAPCLI_ENDPOINT", "CAPCLI_MIRROR", "CAPCLI_STATE_DIR"]) {
  savedEnv.set(key, process.env[key]);
  Reflect.deleteProperty(process.env, key);
}
afterAll(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const tempWs = (): string => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-covcli-"));
  roots.push(dir);
  return dir;
};
const ctxFor = (ws: string, over: Partial<LocalSurfaceContext> = {}): LocalSurfaceContext => ({
  mode: "local",
  workspace_dir: ws,
  state_dir: join(ws, ".capcli"),
  store_path: join(ws, ".capcli", "private", "capcli.db"),
  is_tty: false,
  host_uid: process.getuid?.(),
  ...over,
});
type WriteFn = typeof process.stdout.write;
const captureWrite =
  (sink: string[]): WriteFn =>
  (
    chunk: string | Uint8Array,
    encodingOrCallback?: BufferEncoding | ((err?: Error | null) => void),
    callback?: (err?: Error | null) => void,
  ): boolean => {
    sink.push(String(chunk));
    const cb = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
    cb?.(null);
    return true;
  };

interface Captured {
  readonly stdout: string;
  readonly stderr: string;
  readonly code: number;
}
const capture = async (fn: () => Promise<number>): Promise<Captured> => {
  const out: string[] = [];
  const err: string[] = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = captureWrite(out);
  process.stderr.write = captureWrite(err);
  try {
    const code = await fn();
    return { stdout: out.join(""), stderr: err.join(""), code };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
  }
};

let ws = "";
let rootToken = "";
const cli = (argv: readonly string[], over: Partial<LocalSurfaceContext> = {}): Promise<Captured> =>
  capture(() => runCliMain(argv, ctxFor(ws, over)));

beforeAll(async () => {
  ws = tempWs();
  const init = await cli(["init", "--seed"]);
  expect(init.code).toBe(0);
  rootToken = readFileSync(join(ws, ".capcli", "private", "keys", "root.key"), "utf8").trim();
}, 30_000);

describe("channel embedded lifecycle", () => {
  test.serial(
    "verify/apply/status/query/inspect/emit/permit/data offline",
    async () => {
      const verify = await cli(["verify", "--fast", "--permit", rootToken]);
      expect(verify.code).toBe(0);
      const apply = await cli(["apply", "--permit", rootToken]);
      expect(apply.code).toBe(0);
      const status = await cli(["status", "--caps", "--permit", rootToken, "--format", "json"]);
      expect(status.code, `${status.stdout}\n${status.stderr}`).toBe(0);
      expect(status.stdout).toContain("starter");
      const query = await cli(["query", "starter", "--permit", rootToken, "--format", "json"]);
      expect(query.code).toBe(0);
      const inspect = await cli(["inspect", "starter", "--permit", rootToken]);
      expect(inspect.code).toBe(0);
      expect(inspect.stdout).toContain("starter");
      const emit = await cli(["emit", "starter:1.ping", JSON.stringify({ id: "1" }), "--permit", rootToken]);
      expect(emit.code).toBe(0);
      const permit = await cli(["permit", "list", "--permit", rootToken, "--format", "json"]);
      expect(permit.code).toBe(0);
      expect(permit.stdout).toContain("count");
      const backup = await cli(["data", "backup", "--dry-run", "--permit", rootToken]);
      expect(backup.code).toBe(0);
      const down = await cli(["down", "--permit", rootToken]);
      expect(down.code).toBe(0);
    },
    60_000,
  );

  test.serial("help/version/unknown verb/banned flag/mcp addr error", async () => {
    const help = await cli(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("capcli");
    const verbHelp = await cli(["status", "--help"]);
    expect(verbHelp.code).toBe(0);
    const version = await cli(["--version"]);
    expect(version.code).toBe(0);
    expect(version.stdout).toContain("capcli");
    const unknown = await cli(["frobnicate"]);
    expect(unknown.code).not.toBe(0);
    const mcpBad = await cli(["mcp", "--mcp-addr", "not an addr!!", "--permit", rootToken]);
    expect(mcpBad.code).not.toBe(0);
  });

  test.serial("tty root-key permit, state-dir override, mirror validation", async () => {
    const tty = await cli(["status", "--caps", "--format", "json"], { is_tty: true });
    expect(tty.code, `${tty.stdout}\n${tty.stderr}`).toBe(0);
    const override = await cli(["status", "--caps", "--permit", rootToken, "--state-dir", ".capcli", "--format", "json"]);
    expect(override.code, `${override.stdout}\n${override.stderr}`).toBe(0);
    const mirror = await cli(["status", "--caps", "--permit", rootToken, "--mirror", "not-a-mirror-uri"]);
    expect(mirror.code).not.toBe(0);
  });

  test.serial(
    "up then down through the channel",
    async () => {
      const out: string[] = [];
      const origOut = process.stdout.write.bind(process.stdout);
      process.stdout.write = captureWrite(out);
      const up = runCliMain(["up", "--permit", rootToken, "--webhook-addr", "127.0.0.1:0", "--format", "json"], ctxFor(ws));
      let stopped = false;
      try {
        const deadline = Date.now() + 20_000;
        while (!out.join("").includes("capcli.sock")) {
          if (Date.now() > deadline) throw new Error(`daemon ready timeout: ${out.join("")}`);
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const status = await capture(() => runCliMain(["status", "--caps", "--permit", rootToken, "--format", "json"], ctxFor(ws)));
        expect(status.code, `${status.stdout}\n${status.stderr}`).toBe(0);
        const emitWait = await capture(() =>
          runCliMain(["emit", "starter:2.ping", JSON.stringify({ id: "2" }), "--wait", "--permit", rootToken], ctxFor(ws)),
        );
        expect(emitWait.code, `${emitWait.stdout}\n${emitWait.stderr}`).toBe(0);
        const down = await runCliMain(["down", "--permit", rootToken], ctxFor(ws));
        expect(down).toBe(0);
        expect(await up).toBe(0);
        stopped = true;
      } finally {
        if (!stopped) {
          await capture(() => runCliMain(["down", "--permit", rootToken], ctxFor(ws))).catch(() => undefined);
          await Promise.race([up.catch(() => undefined), Bun.sleep(10_000)]);
        }
        process.stdout.write = origOut;
      }
    },
    60_000,
  );

  test.serial(
    "up --rpc-addr value survives channel reconstruction; status/down reach it via --rpc-addr",
    async () => {
      const out: string[] = [];
      const origOut = process.stdout.write.bind(process.stdout);
      process.stdout.write = captureWrite(out);
      const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
      const rpcPort = probe.port;
      probe.stop(true);
      const up = runCliMain(
        ["up", "--permit", rootToken, "--webhook-addr", "127.0.0.1:0", "--rpc-addr", `127.0.0.1:${rpcPort}`, "--format", "json"],
        ctxFor(ws),
      );
      let stopped = false;
      let rpcAddr = "";
      try {
        const deadline = Date.now() + 20_000;
        while (rpcAddr.length === 0) {
          const match = /127\.0\.0\.1:(\d+)/.exec(out.join(""));
          if (match !== null && match[1] !== "0") rpcAddr = `127.0.0.1:${match[1]}`;
          else if (Date.now() > deadline) throw new Error(`daemon rpc ready timeout: ${out.join("")}`);
          else await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const status = await capture(() =>
          runCliMain(["status", "--caps", "--permit", rootToken, "--rpc-addr", rpcAddr, "--format", "json"], ctxFor(ws)),
        );
        expect(status.code, `${status.stdout}\n${status.stderr}`).toBe(0);
        expect(status.stdout).toContain("starter");
        const down = await runCliMain(["down", "--permit", rootToken, "--rpc-addr", rpcAddr], ctxFor(ws));
        expect(down).toBe(0);
        expect(await up).toBe(0);
        stopped = true;
      } finally {
        if (!stopped) {
          await capture(() => runCliMain(["down", "--permit", rootToken], ctxFor(ws))).catch(() => undefined);
          await Promise.race([up.catch(() => undefined), Bun.sleep(10_000)]);
        }
        process.stdout.write = origOut;
      }
    },
    60_000,
  );
});

describe("lock-held channel fail-closed", () => {
  test.serial(
    "held daemon lock: status reads readonly degraded without stealing, writes fail typed naming endpoint",
    async () => {
      const stateDir = join(ws, ".capcli");
      const discovery = join(stateDir, "public", "daemon.json");
      const endpoint = `unix://${join(stateDir, "public", "capcli.sock")}`;
      writeFileSync(discovery, JSON.stringify({ endpoint }));
      const lockPath = join(stateDir, "private", "capcli.lock");
      const lock = acquireExclusiveFileLock(lockPath);
      try {
        const held = await cli(["status", "--caps", "--permit", rootToken, "--format", "json"]);
        expect(held.code, `${held.stdout}\n${held.stderr}`).toBe(0);
        expect(held.stdout).toContain("starter");
        const plain = await cli(["status", "--permit", rootToken, "--format", "json"]);
        expect(plain.code, `${plain.stdout}\n${plain.stderr}`).toBe(0);
        expect(plain.stdout).toContain("dispatcher_offline");
        expect(() => acquireExclusiveFileLock(lockPath)).toThrow();
        const emit = await cli(["emit", "starter:9.ping", JSON.stringify({ id: "9" }), "--permit", rootToken, "--format", "json"]);
        expect(emit.code).not.toBe(0);
        expect(`${emit.stdout}\n${emit.stderr}`).toContain("capcli.sock");
        expect(`${emit.stdout}\n${emit.stderr}`).toContain("capcli.lock");
        const deadSock = join(ws, "dead.sock");
        writeFileSync(deadSock, "not a socket");
        writeFileSync(discovery, JSON.stringify({ endpoint: `unix://${deadSock}` }));
        const dead = await cli(["emit", "starter:9.ping", JSON.stringify({ id: "9" }), "--permit", rootToken, "--format", "json"]);
        expect(dead.code).not.toBe(0);
        expect(`${dead.stdout}\n${dead.stderr}`).toContain("dead.sock");
      } finally {
        lock.release();
        rmSync(discovery, { force: true });
      }
      const offline = await cli(["status", "--caps", "--permit", rootToken, "--format", "json"]);
      expect(offline.code).toBe(0);
    },
    60_000,
  );
});

describe("svc dispatch + argv + bin imports", () => {
  test("unknown and surface svc rejected; readSvcEnv reflects env", async () => {
    expect(SVC_NAMES).toEqual(["io", "view"]);
    const unknown = await capture(() => runSvcMain(["__svc", "bogus"], ctxFor(ws)));
    expect(unknown.code).not.toBe(0);
    expect(unknown.stderr).toContain("unknown __svc");
    const surface = await capture(() => runSvcMain(["__svc", "surface"], ctxFor(ws)));
    expect(surface.code).not.toBe(0);
    const viaChannel = await cli(["__svc", "bogus"]);
    expect(viaChannel.code).not.toBe(0);
    const prev = process.env["CAPCLI_SERVER_ID"];
    process.env["CAPCLI_SERVER_ID"] = "graph";
    try {
      expect(readSvcEnv(join(ws, ".capcli")).server_id).toBe("graph");
      expect(readSvcEnv(join(ws, ".capcli")).state_dir).toBe(join(ws, ".capcli"));
    } finally {
      if (prev === undefined) Reflect.deleteProperty(process.env, "CAPCLI_SERVER_ID");
      else process.env["CAPCLI_SERVER_ID"] = prev;
    }
  });

  test("argv and bin entrypoint imports are side-effect free", async () => {
    expect(Array.isArray(readProcessArgv())).toBe(true);
    const index = await import("../src/index.js");
    expect(typeof index.runCliMain).toBe("function");
    await import("../src/bin.wire.js");
    await import("../src/remote-bin.wire.js");
    expect(existsSync(join(ws, "system.manifest"))).toBe(true);
  });
});
