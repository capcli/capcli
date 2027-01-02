import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderReadonlySvcMetrics } from "@capcli/engine";
import { decodeIpcFrame, encodeIpcFrame, isJcsObject } from "@capcli/protocol";
import { connectSocket, serveIpcSocket } from "@capcli/runtime";
import { type SurfaceContext, runInitVerb } from "@capcli/surface";
import { createIpcFrameCodec } from "@capcli/wire";
import { SVC_NAMES, readSvcEnv, runSvcMain, startSvcMain } from "../src/svc.wire.js";

const roots: string[] = [];
let ws = "";
let ctx: SurfaceContext;

const SVC_ENV_KEYS = [
  "CAPCLI_CHAN_SOCKET",
  "CAPCLI_CHAN_TOKEN",
  "CAPCLI_SERVER_DATA_DIR",
  "CAPCLI_KERNEL_SOCKET",
  "CAPCLI_STATE_DIR",
  "CAPCLI_SERVER_ID",
  "CAPCLI_WEBHOOK_ADDR",
] as const;
const savedEnv = new Map<string, string | undefined>();
const setEnv = (key: string, value: string | undefined): void => {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) Reflect.deleteProperty(process.env, key);
  else process.env[key] = value;
};
const restoreEnv = (): void => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  savedEnv.clear();
};

beforeAll(async () => {
  ws = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-cov2svc-"));
  roots.push(ws);
  ctx = {
    mode: "local",
    workspaceDir: ws,
    stateDir: join(ws, ".capcli"),
    storePath: join(ws, ".capcli", "private", "capcli.db"),
    isTty: false,
    hostUid: process.getuid?.(),
  };
  const init = await runInitVerb(ctx, { seed: true }, [], {
    invokeControlVerb: async () => {
      throw new Error("no rpc in coverage2 svc test");
    },
  });
  expect(init.ok).toBe(true);
});

afterAll(() => {
  restoreEnv();
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const waitForFile = async (path: string): Promise<void> => {
  const deadline = Date.now() + 10_000;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for socket ${path}`);
    await Bun.sleep(10);
  }
};

interface FrameReply {
  readonly ok: boolean;
  readonly result: unknown;
  readonly errorMessage: string;
}

const callChan = async (socketPath: string, method: string, chanValue: string): Promise<FrameReply> => {
  const frame = encodeIpcFrame({ id: "1", method, token: chanValue, params: {} });
  const chunks: Uint8Array[] = [];
  let notify: () => void = () => undefined;
  const arrived = new Promise<void>((resolvePromise) => {
    notify = resolvePromise;
  });
  const sock = await connectSocket({
    unix: socketPath,
    socket: {
      data: (_sock, chunk) => {
        chunks.push(chunk);
        notify();
      },
    },
  });
  sock.write(frame);
  await Promise.race([arrived, Bun.sleep(5_000)]);
  sock.terminate();
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const decoded = decodeIpcFrame(merged);
  if (decoded === null || !isJcsObject(decoded.value)) throw new Error("undecodable chan reply");
  const error = decoded.value["error"];
  return {
    ok: decoded.value["ok"] === true,
    result: decoded.value["result"] ?? null,
    errorMessage: isJcsObject(error) && typeof error["message"] === "string" ? error["message"] : "",
  };
};

const startSvc = async (name: string): Promise<{ chanSocket: string; chanValue: string; stop: () => Promise<void> }> => {
  const chanSocket = join(ws, `${name}-chan.sock`);
  const dataDir = join(ws, `${name}-data`);
  mkdirSync(dataDir, { recursive: true });
  const chanValue = `chan-${name}-value`;
  setEnv("CAPCLI_CHAN_SOCKET", chanSocket);
  setEnv("CAPCLI_CHAN_TOKEN", chanValue);
  setEnv("CAPCLI_SERVER_DATA_DIR", dataDir);
  const kernelSocket = join(ws, `${name}-kernel.sock`);
  const kernel = await serveIpcSocket(
    kernelSocket,
    async (frame) => {
      const decoded = decodeIpcFrame(frame);
      const id = decoded !== null && isJcsObject(decoded.value) && typeof decoded.value["id"] === "string" ? decoded.value["id"] : "1";
      return encodeIpcFrame({ id, ok: true, result: { registered: true, commit_seq: 0 } });
    },
    createIpcFrameCodec(),
  );
  setEnv("CAPCLI_KERNEL_SOCKET", kernelSocket);
  setEnv("CAPCLI_STATE_DIR", ctx.stateDir);
  setEnv("CAPCLI_SERVER_ID", name);
  setEnv("CAPCLI_WEBHOOK_ADDR", "127.0.0.1:0");
  let svc: { readonly stop: () => Promise<void> } | null;
  try {
    svc = await startSvcMain(["__svc", name], ctx);
  } catch (err) {
    await kernel.stop().catch(() => undefined);
    throw err;
  }
  if (svc === null) {
    await kernel.stop().catch(() => undefined);
    throw new Error(`svc ${name} rejected at startup`);
  }
  const handle = svc;
  await waitForFile(chanSocket);
  return {
    chanSocket,
    chanValue,
    stop: async () => {
      try {
        await handle.stop();
      } finally {
        await kernel.stop();
      }
    },
  };
};

describe("svc env and dispatch gates", () => {
  test("readSvcEnv defaults and overrides", () => {
    for (const key of SVC_ENV_KEYS) setEnv(key, undefined);
    expect(readSvcEnv("/state/here")).toEqual({
      chanSocket: "",
      chanToken: "",
      dataDir: "",
      kernelSocket: "",
      stateDir: "/state/here",
      serverId: "",
    });
    setEnv("CAPCLI_CHAN_SOCKET", "/tmp/chan.sock");
    setEnv("CAPCLI_SERVER_ID", "io-1");
    setEnv("CAPCLI_STATE_DIR", "/other/state");
    const env = readSvcEnv("/state/here");
    expect(env.chanSocket).toBe("/tmp/chan.sock");
    expect(env.serverId).toBe("io-1");
    expect(env.stateDir).toBe("/other/state");
    restoreEnv();
  });
  test("unknown and surface svc names exit with error code", async () => {
    expect(SVC_NAMES).toEqual(["io", "view"]);
    expect(await runSvcMain(["__svc", "nope"], ctx)).not.toBe(0);
    expect(await runSvcMain(["__svc"], ctx)).not.toBe(0);
    expect(await runSvcMain(["__svc", "surface"], ctx)).not.toBe(0);
  });
});

describe("svc metrics readonly snapshot route", () => {
  test("renders daemon store counts without opening the store rw", () => {
    const text = renderReadonlySvcMetrics(ctx.storePath);
    expect(text).toContain("capcli_quarantined_cells ");
    expect(text).toContain("capcli_dlq_depth ");
    expect(text).toContain("capcli_ambiguous_io ");
    expect(text).toContain("capcli_wal_bytes ");
    expect(text).toContain("capcli_free_disk_pct ");
    expect(text).toContain("capcli_secret_leaks ");
  });
  test("missing daemon store fails typed naming the store path", () => {
    const missing = join(ws, "nope", "private", "capcli.db");
    expect(() => renderReadonlySvcMetrics(missing)).toThrow(missing);
  });
});

describe("svc peers serve health on their channel", () => {
  test("gov svc rejected: governance runs embedded in the daemon", async () => {
    expect(await runSvcMain(["__svc", "gov"], ctx)).not.toBe(0);
  });
  test("io peer health ok", async () => {
    const svc = await startSvc("io");
    try {
      const health = await callChan(svc.chanSocket, "health", svc.chanValue);
      expect(health.ok, health.errorMessage).toBe(true);
    } finally {
      await svc.stop();
      restoreEnv();
    }
  });
  test("view peer health ok", async () => {
    const svc = await startSvc("view");
    try {
      const health = await callChan(svc.chanSocket, "health", svc.chanValue);
      expect(health.ok, health.errorMessage).toBe(true);
    } finally {
      await svc.stop();
      restoreEnv();
    }
  });
  test("runSvcMain stops the peer and returns ok on SIGTERM", async () => {
    const chanSocket = join(ws, "view-sigterm-chan.sock");
    const dataDir = join(ws, "view-sigterm-data");
    mkdirSync(dataDir, { recursive: true });
    setEnv("CAPCLI_CHAN_SOCKET", chanSocket);
    setEnv("CAPCLI_CHAN_TOKEN", "chan-view-sigterm-value");
    setEnv("CAPCLI_SERVER_DATA_DIR", dataDir);
    const kernelSocket = join(ws, "view-sigterm-kernel.sock");
    const kernel = await serveIpcSocket(
      kernelSocket,
      async (frame) => {
        const decoded = decodeIpcFrame(frame);
        const id = decoded !== null && isJcsObject(decoded.value) && typeof decoded.value["id"] === "string" ? decoded.value["id"] : "1";
        return encodeIpcFrame({ id, ok: true, result: { registered: true, commit_seq: 0 } });
      },
      createIpcFrameCodec(),
    );
    setEnv("CAPCLI_KERNEL_SOCKET", kernelSocket);
    setEnv("CAPCLI_STATE_DIR", ctx.stateDir);
    setEnv("CAPCLI_SERVER_ID", "view");
    try {
      const sigtermListeners = process.listenerCount("SIGTERM");
      const running = runSvcMain(["__svc", "view"], ctx);
      await waitForFile(chanSocket);
      const deadline = Date.now() + 10_000;
      while (process.listenerCount("SIGTERM") <= sigtermListeners) {
        if (Date.now() > deadline) throw new Error("timeout waiting for svc shutdown hook");
        await Bun.sleep(10);
      }
      process.emit("SIGTERM");
      expect(await running).toBe(0);
      expect(existsSync(chanSocket)).toBe(false);
    } finally {
      await kernel.stop();
      restoreEnv();
    }
  });
});
