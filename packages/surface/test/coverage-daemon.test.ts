import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readActiveRegistry } from "@capcli/engine";
import { type ServerSupervisor, startServerSupervisor } from "@capcli/engine";
import { openEngineStore } from "@capcli/engine";
import { busSocketPath, readBusToken, writeBusToken } from "@capcli/engine";
import type { JcsObject, QueryRouteResult } from "@capcli/protocol";
import { extractErrCode } from "@capcli/protocol";
import { createIpcSocketTransport, kernelSocketTransport } from "@capcli/runtime";
import { createWireClient } from "@capcli/wire";
import { resolveRequestPermit } from "../src/auth.wire.js";
import { handleDaemonControlVerb } from "../src/daemon-control.wire.js";
import { loadDaemonRuntime } from "../src/daemon-runtime.wire.js";
import { engineOptionsFor } from "../src/engine-options.wire.js";
import { runInitVerb } from "../src/init.wire.js";
import { dispatchVerb } from "../src/lifecycle.wire.js";
import { runPermitSecretReloadVerb, runPermitSecretSetVerb } from "../src/permit-secret.wire.js";
import { createRpcGate, drainActive } from "../src/rpc-gate.wire.js";
import { startRpcHttpServer } from "../src/rpc-http.wire.js";
import {
  createDaemonRpcLineHandler,
  resolveDaemonBindSocket,
  startDaemonRpcHttpListener,
  startDaemonRpcListener,
  trustedUidFromPeer,
} from "../src/rpc-server.wire.js";
import type { RpcTransportHandler } from "../src/rpc-server.wire.js";
import { isStaleSocketCleanupAllowed, normalizeRpcSocketPath, startRpcSocketServer } from "../src/rpc-socket.wire.js";
import { hydrateBundleDir, listPendingAppliesForSurface, readAttentionForSurface } from "../src/store.wire.js";
import type { LocalSurfaceContext, SurfaceContext } from "../src/surface.types.js";
import { buildSyncCryptoProvider, openSyncCacheDb } from "../src/sync-cache.wire.js";
import {
  type HmacKeyAclDeps,
  assertHmacKeyPermissions,
  hardenHmacKeyAcl,
  loadOrCreateHmacKey,
  parseIcaclsAces,
} from "../src/sync-key.wire.js";
import { buildSyncDbConfig } from "../src/sync-options.core.js";
import { runUpCommand } from "../src/up-command.wire.js";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const tempWs = (): string => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-covdaemon-"));
  roots.push(dir);
  return dir;
};
type CtxOver = Partial<Omit<LocalSurfaceContext, "mode">> & { mode?: "local" | "remote" };
const ctxFor = (ws: string, over: CtxOver = {}): SurfaceContext => {
  const base: LocalSurfaceContext = {
    mode: "local",
    workspaceDir: ws,
    stateDir: join(ws, ".capcli"),
    storePath: join(ws, ".capcli", "private", "capcli.db"),
    isTty: false,
    hostUid: process.getuid?.(),
  };
  return over.mode === "remote" ? { ...base, ...over, mode: "remote" } : { ...base, ...over, mode: "local" };
};
const noRpc = {
  invokeControlVerb: async (): Promise<never> => {
    throw new Error("no rpc");
  },
};
const strField = (value: unknown, key: string): string | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const field: unknown = Reflect.get(value, key);
  return typeof field === "string" ? field : undefined;
};
const fakeSupervisor = (stateDir: string, over: Partial<ServerSupervisor> = {}): ServerSupervisor => ({
  stateDir,
  token: "fake-token",
  projections: async () => [],
  queryRoute: async (): Promise<QueryRouteResult> => ({
    items: [],
    pagination: { has_more: false, next_cursor: null },
    read_epoch: 0,
    taint: "clean",
  }),
  repair: async () => ({ rebuilt: true, high_water_commit_seq: 0, quarantined_count: 0 }),
  vaultScan: async () => ({ leaked: false }),
  vaultSecretSet: async () => ({}),
  vaultReload: async () => ({}),
  vaultCheck: async () => undefined,
  serverConfig: () => undefined,
  profile: "embedded",
  sqlViewQuery: async () => ({
    items: [],
    pagination: { has_more: false, next_cursor: null },
    view_sha256: "0".repeat(64),
    result_sha256: "0".repeat(64),
    read_epoch: 0,
    taint: "clean" as const,
  }),
  restartServer: async () => undefined,
  stop: async () => undefined,
  ...over,
});
const codeOf = async (promise: Promise<unknown>): Promise<string> => {
  try {
    await promise;
    return "OK";
  } catch (err) {
    const diagnostic: unknown = typeof err === "object" && err !== null ? Reflect.get(err, "diagnostic") : undefined;
    const code = strField(diagnostic, "code") ?? strField(err, "code") ?? "";
    const remedy = strField(diagnostic, "remedy") ?? (err instanceof Error ? err.message : String(err));
    return `${code} ${remedy}`;
  }
};
const waitFor = async (label: string, check: () => boolean, timeoutMs = 15_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};
const rpcLine = (socketPath: string, line: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const socket = connect(socketPath);
    let buf = "";
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("rpc line timeout"));
    }, 10_000);
    socket.on("connect", () => socket.write(`${line}\n`));
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const idx = buf.indexOf("\n");
      if (idx >= 0) {
        clearTimeout(timer);
        socket.end();
        resolve(buf.slice(0, idx));
      }
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
const transportLine = (command: string, args: Record<string, unknown>, token: string): string =>
  JSON.stringify({
    kind: "transport",
    input: { command, args, sync: { format: "json" }, headers: {}, traceId: "cov-daemon", authHeader: `Bearer ${token}` },
  });

const ORDER_CELL = `
import { cell, int, s } from "@capcli/sdk";
export default cell("order").doc("Order approval cell.").summary("Orders").partitioned("id")
.state(s.object({ id: s.string(), status: s.enum(["awaiting_approval","approved","open"]).index(), amount: s.int(), gate_id: s.string().nullable() }))
.messages({
 open: { schema: s.object({ id: s.string(), amount: s.int() }), requireClean: true, transitions: [["null","awaiting_approval"]] },
 approve: { schema: s.object({ id: s.string(), gate_id: s.string(), decision: s.string(), note: s.string().optional() }), requireClean: true, requireRight: "approve:order.gate", transitions: [["awaiting_approval","approved"]] },
 ping2: { schema: s.object({ id: s.string() }), transitions: [["approved","open"],["open","open"]] },
})
.handlers({
 open: ({ctx,payload}) => [ctx.mutate({ id: payload.id, status: "awaiting_approval", amount: payload.amount, gate_id: "gate-1" })],
 approve: ({ctx,state,payload}) => [ctx.mutate({ id: payload.id, status: "approved", amount: state?.amount ?? int(0), gate_id: null })],
 ping2: ({ctx,state,payload}) => [ctx.mutate({ id: payload.id, status: "open", amount: state?.amount ?? int(0), gate_id: null })],
})
.fixtures((f)=>[f.turn({ name:"open_happy", golden:true, state:null, message:"open", payload:{id:"o1",amount:int(5)}, expectEffects:[{kind:"Mutate"}] })])
.build();
`;

let ws = "";
let ctx: SurfaceContext;
let rootToken = "";
let agentToken = "";

beforeAll(async () => {
  ws = tempWs();
  ctx = ctxFor(ws);
  await runInitVerb(ctx, { seed: true }, [], noRpc);
  writeFileSync(join(ws, "cells", "order.ts"), ORDER_CELL);
  writeFileSync(
    join(ws, "views", "orders.sql"),
    "SELECT partition_key, scope_key, json_extract(json_state,'$.status') AS status, CAST(json_extract(json_state,'$.amount') AS INTEGER) AS amount FROM cells WHERE cell_type='order' AND deleted_at IS NULL AND (:scope_key='*' OR scope_key=:scope_key) AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY partition_key ASC LIMIT :limit\n",
  );
  rootToken = readFileSync(join(ws, ".capcli", "private", "keys", "root.key"), "utf8").trim();
  agentToken = readFileSync(join(ws, ".capcli", "private", "keys", "agent.key"), "utf8").trim();
  const verify = await dispatchVerb(ctx, { verb: "verify", positional: [], options: { permit: rootToken, fast: true } }, noRpc);
  expect(verify.ok).toBe(true);
  const apply = await dispatchVerb(ctx, { verb: "apply", positional: [], options: { permit: rootToken } }, noRpc);
  expect(apply.data["outcome"]).toBe("applied");
}, 60_000);

describe("daemon up/down over unix rpc", () => {
  test.serial(
    "ready line, transport emit/query/approve, control down",
    async () => {
      const lines: string[] = [];
      const up = runUpCommand(
        ctx,
        { permit: rootToken },
        "json",
        { webhookAddr: "127.0.0.1:0" },
        {
          render: (result) => JSON.stringify(result.data),
          writeLine: (text) => lines.push(text),
        },
      );
      await waitFor("daemon ready", () => lines.length > 0);
      const ready: { rpc: string; webhook: string } = JSON.parse(lines[0] ?? "{}");
      expect(ready.rpc).toContain("capcli.sock");
      expect(ready.webhook).toContain("127.0.0.1:");
      const status = await rpcLine(ready.rpc, transportLine("status", { caps: true }, rootToken));
      expect(status).toContain("order");
      const emit = await rpcLine(
        ready.rpc,
        transportLine("emit", { target: "order:o1.open", payload: JSON.stringify({ id: "o1", amount: 5 }), wait: true }, rootToken),
      );
      expect(emit).toContain("OK");
      const query = await rpcLine(ready.rpc, transportLine("query", { view: "orders" }, rootToken));
      expect(query).toContain("o1");
      const approve = await rpcLine(
        ready.rpc,
        transportLine("permit", { sub: "approve", arg: "gate-1", wait: true, note: "cov" }, rootToken),
      );
      expect(approve).toContain("OK");
      const queryAfter = await rpcLine(ready.rpc, transportLine("query", { view: "orders" }, rootToken));
      expect(queryAfter).toContain("approved");
      const denied = await rpcLine(ready.rpc, transportLine("status", { caps: true }, "bogus-token"));
      expect(denied).toContain("ERROR");
      const down = await dispatchVerb(
        ctxFor(ws, { endpoint: ready.rpc, permitToken: rootToken }),
        { verb: "down", positional: [], options: {} },
        {
          invokeControlVerb: async (endpoint, verb, payload, token) => {
            const line = await rpcLine(endpoint, JSON.stringify({ kind: "control", verb, payload, permit_token: token }));
            return JSON.parse(line);
          },
        },
      );
      expect(down.data["stopped"]).toBe(true);
      const stopped = await up;
      expect(stopped.data["stopped"]).toBe(true);
    },
    60_000,
  );

  test("http rpc bind + compact ready text + quiet", async () => {
    const httpWs = tempWs();
    const httpCtx = ctxFor(httpWs);
    await runInitVerb(httpCtx, { seed: true }, [], noRpc);
    const httpRoot = readFileSync(join(httpWs, ".capcli", "private", "keys", "root.key"), "utf8").trim();
    const verify = await dispatchVerb(httpCtx, { verb: "verify", positional: [], options: { permit: httpRoot, fast: true } }, noRpc);
    expect(verify.ok).toBe(true);
    const apply = await dispatchVerb(httpCtx, { verb: "apply", positional: [], options: { permit: httpRoot } }, noRpc);
    expect(apply.data["outcome"]).toBe("applied");
    const lines: string[] = [];
    const port = await new Promise<number>((resolve) => {
      const probe = createServer();
      probe.listen(0, "127.0.0.1", () => {
        const addr = probe.address();
        probe.close(() => resolve(typeof addr === "object" && addr !== null ? addr.port : 0));
      });
    });
    const up = runUpCommand(
      httpCtx,
      { permit: httpRoot },
      "json",
      { webhookAddr: "127.0.0.1:0", rpcAddr: `http://127.0.0.1:${port}` },
      {
        render: (result) => `ready:${JSON.stringify(result.data)}`,
        writeLine: (text) => lines.push(text),
      },
    );
    await waitFor("http daemon ready", () => lines.length > 0);
    const ready: { rpc: string; webhook: string } = JSON.parse(lines[0] ?? "{}");
    expect(ready.rpc).toContain("127.0.0.1:");
    const discovery: Record<string, unknown> = JSON.parse(readFileSync(join(httpWs, ".capcli", "public", "daemon.json"), "utf8"));
    const rawEndpoint = String(discovery["rpc"] ?? discovery["endpoint"] ?? ready.rpc);
    const endpoint = rawEndpoint.startsWith("http") ? rawEndpoint : `http://${rawEndpoint}`;
    let status: Response | undefined;
    const deadline = Date.now() + 10_000;
    while (status === undefined) {
      try {
        status = await fetch(endpoint, {
          method: "POST",
          headers: { authorization: `Bearer ${httpRoot}`, "content-type": "application/json" },
          body: transportLine("status", { caps: true }, httpRoot),
        });
      } catch (err) {
        if (Date.now() > deadline) throw err;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    expect(await status.text()).toContain("starter");
    const down = await fetch(endpoint, {
      method: "POST",
      headers: { authorization: `Bearer ${httpRoot}`, "content-type": "application/json" },
      body: JSON.stringify({ kind: "control", verb: "down", payload: {}, permit_token: httpRoot }),
    });
    expect(await down.text()).toContain("stopped");
    const stopped = await up;
    expect(stopped.data["stopped"]).toBe(true);
  }, 60_000);
});

describe("daemon control + permit-secret seams", () => {
  test.serial("control verb validation, blob_put, worktree_sync, down gates", async () => {
    const store = openEngineStore({
      dbPath: ctx.storePath,
      mustExist: true,
      policy: { kind: "existing", workspaceDir: ws, stateDir: ctx.stateDir },
    });
    try {
      const base = { activeStore: store, ctx: ctxFor(ws, { mode: "remote" }), stopFn: undefined };
      expect(await codeOf(handleDaemonControlVerb({ ...base, verb: "bogus", payload: {}, token: rootToken }))).toContain(
        "unsupported control verb",
      );
      expect(await codeOf(handleDaemonControlVerb({ ...base, verb: "down", payload: {}, token: agentToken }))).toContain("human");
      const blob = await handleDaemonControlVerb({
        ...base,
        verb: "blob_put",
        payload: { b64: Buffer.from(JSON.stringify({ a: 1 })).toString("base64"), mime: "application/json" },
        token: rootToken,
      });
      expect(blob.state_modified).toBe(true);
      expect(await codeOf(handleDaemonControlVerb({ ...base, verb: "blob_put", payload: {}, token: rootToken }))).toContain("E_");
      const sync = await handleDaemonControlVerb({ ...base, verb: "worktree_sync", payload: {}, token: rootToken });
      expect(String(sync.data["contracts_dts"]).length).toBeGreaterThan(10);
      let stopped = false;
      const down = await handleDaemonControlVerb({
        ...base,
        verb: "down",
        payload: {},
        token: rootToken,
        stopFn: async () => {
          stopped = true;
        },
      });
      expect(down.data["stopped"]).toBe(true);
      await waitFor("scheduled stop", () => stopped, 3000);
    } finally {
      store.close();
    }
  });

  test.serial("permit secret reload/set via fake supervisor; gates without supervisor", async () => {
    const store = openEngineStore({
      dbPath: ctx.storePath,
      mustExist: true,
      policy: { kind: "existing", workspaceDir: ws, stateDir: ctx.stateDir },
    });
    const calls: string[] = [];
    const secretStateDir = join(tempWs(), ".capcli");
    const secretCtx: SurfaceContext = {
      ...ctxFor(ws, { stateDir: secretStateDir }),
      supervisor: fakeSupervisor(secretStateDir, {
        vaultSecretSet: async (ref) => {
          calls.push(`set:${ref}`);
          return { vault_ref: ref, stored: true };
        },
        vaultReload: async (refs) => {
          calls.push(`reload:${refs.join(",")}`);
          return { reloaded: [...refs], env_sourced_refs: [] };
        },
      }),
    };
    try {
      const rootAuth = resolveRequestPermit(store, ctx, { permit: rootToken });
      const reload = await runPermitSecretReloadVerb(store, rootAuth, secretCtx, "");
      expect(reload.ok).toBe(true);
      expect(await codeOf(runPermitSecretSetVerb(store, rootAuth, secretCtx, ""))).toContain("E_");
      expect(
        await codeOf(
          runPermitSecretSetVerb(store, rootAuth, ctxFor(ws, { mode: "remote", stateDir: secretCtx.stateDir }), "vault://api_sk"),
        ),
      ).toContain("E_");
      expect(await codeOf(runPermitSecretReloadVerb(store, { ...rootAuth, scope_key: "tenant_a" }, secretCtx, ""))).toContain("root scope");
    } finally {
      store.close();
    }
    expect(calls.some((c) => c.startsWith("reload:"))).toBe(true);
  });

  test.serial("engine options vault scan + sql view query; store helpers", async () => {
    const fakeStateDir = join(tempWs(), ".capcli");
    const store = openEngineStore({
      dbPath: ctx.storePath,
      mustExist: true,
      policy: { kind: "existing", workspaceDir: ws, stateDir: ctx.stateDir },
    });
    try {
      expect(readActiveRegistry(store)?.cells["order"]?.schema_ver).toBeGreaterThanOrEqual(1);
      expect(listPendingAppliesForSurface(store)).toEqual([]);
      expect(readAttentionForSurface(store, "*").quarantined).toBe(0);
      const sha = readActiveRegistry(store)?.bundle_sha256 ?? "";
      const dest = join(tempWs(), "bundle");
      expect(hydrateBundleDir(store, sha, dest)).toBe(dest);
      expect(existsSync(join(dest, "registry.json"))).toBe(true);
      const options = engineOptionsFor(
        store,
        fakeStateDir,
        fakeSupervisor(fakeStateDir, { vaultScan: async (text) => ({ leaked: text.includes("secret") }) }),
      );
      expect((await options.vaultScan?.("clean text"))?.leaked).toBe(false);
      expect((await options.vaultScan?.("a secret here"))?.leaked).toBe(true);
      const runtime = loadDaemonRuntime(store, ctx.stateDir);
      expect(runtime.activeBundleSha).toBe(sha);
    } finally {
      store.close();
    }
  });
});

describe("rpc server units", () => {
  test("bind socket resolution, peer uid, gate, drain", async () => {
    expect(resolveDaemonBindSocket(ctx.stateDir)).toContain("capcli.sock");
    expect(resolveDaemonBindSocket(ctx.stateDir, "127.0.0.1:0")).toBe("127.0.0.1:0");
    expect(trustedUidFromPeer(501)).toBe(501);
    expect(trustedUidFromPeer(null)).toBeUndefined();
    expect(trustedUidFromPeer(undefined)).toBeUndefined();
    const gate = createRpcGate(1);
    const release = gate.tryAcquire();
    expect(release).not.toBeNull();
    expect(gate.tryAcquire()).toBeNull();
    release?.();
    expect(gate.tryAcquire()).not.toBeNull();
    await drainActive(new Set([Promise.resolve()]));
    expect(normalizeRpcSocketPath(join(ws, "x.sock"))).toContain("x.sock");
    expect(isStaleSocketCleanupAllowed("linux", join(ws, "x.sock"), { isSocket: true, isFile: false })).toBe(true);
    expect(isStaleSocketCleanupAllowed("linux", join(ws, "x.sock"), { isSocket: false, isFile: true })).toBe(false);
    expect(isStaleSocketCleanupAllowed("win32", join(ws, "x.sock"), { isSocket: false, isFile: true })).toBe(true);
  });

  test("line handler transport/control/malformed + unix & http listeners", async () => {
    const onTransport: RpcTransportHandler = async (input) => ({
      result: { outcome: "OK", exitCode: 0, frame: { kind: "snapshot", token: null, text: input.command, json: "{}" } },
    });
    const onControl = async (verb: string) => ({ state_modified: false, data: { verb } });
    const handler = createDaemonRpcLineHandler(onTransport, onControl);
    expect(await handler(transportLine("status", {}, rootToken), null)).toContain("status");
    expect(await handler(JSON.stringify({ kind: "control", verb: "down", payload: {}, permit_token: rootToken }), null)).toContain("down");
    expect(await codeOf(handler("{bad json", null))).toContain("E_");
    expect(await codeOf(handler(JSON.stringify({ kind: "mystery" }), null))).toContain("unknown RPC frame kind");
    const sockDir = tempWs();
    const listener = await startDaemonRpcListener(join(sockDir, "rpc.sock"), onTransport, onControl);
    expect(await rpcLine(listener.endpoint, transportLine("status", {}, rootToken))).toContain("status");
    await listener.stop();
    const http = await startDaemonRpcHttpListener("127.0.0.1:0", handler);
    const res = await fetch(http.endpoint.startsWith("http") ? http.endpoint : `http://${http.endpoint}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: transportLine("status", {}, rootToken),
    });
    expect(await res.text()).toContain("status");
    await http.stop();
    const raw = await startRpcHttpServer("127.0.0.1:0", handler, (msg) => JSON.stringify({ error: msg }));
    expect(raw.endpoint.length).toBeGreaterThan(0);
    await raw.stop();
    const socketServer = await startRpcSocketServer(join(sockDir, "raw.sock"), handler, (msg) => JSON.stringify({ error: msg }), {
      createGate: createRpcGate,
      drainActive,
    });
    expect(await rpcLine(socketServer.endpoint, transportLine("status", {}, rootToken))).toContain("status");
    await socketServer.stop();
  }, 30_000);
});

describe("server supervisor (engine) with injected vault handler", () => {
  test("bus dispatch: vault/peer methods, wrong token, projections, stop", async () => {
    const stateDir = join(tempWs(), ".capcli");
    mkdirSync(join(stateDir, "private"), { recursive: true });
    const seen: string[] = [];
    const supervisor = await startServerSupervisor({
      stateDir,
      workspaceDir: ws,
      profile: "embedded",
      servers: [],
      spawnDefaults: false,
      commitSeq: () => 42,
      vaultHandler: async (method, params) => {
        seen.push(method);
        if (method === "vault.scan")
          return String(params["text"] ?? "").includes("secret")
            ? { leaked: true, redacted: "[redacted]", confidence: "high", kind: "raw" }
            : { leaked: false };
        if (method === "vault.secret_set")
          return { vault_ref: String(params["vault_ref"] ?? ""), set: true, vault_backend: "plaintext", source: "vault_file" };
        if (method === "vault.reload") return { reloaded_count: 1, vault_backend: "plaintext", env_sourced_refs: [] };
        return { ok: true, checked_count: 1 };
      },
    });
    try {
      expect(supervisor.stateDir).toBe(stateDir);
      expect(readBusToken(stateDir)).toBe(supervisor.token);
      const bus = createWireClient(
        kernelSocketTransport({
          kernelSocketPath: busSocketPath(stateDir),
          dataDir: join(stateDir, "private", "servers", "surface"),
          token: supervisor.token,
        }),
      );
      expect((await bus.health({})).ok).toBe(true);
      expect((await bus.vaultScan({ text: "clean" })).leaked).toBe(false);
      expect((await bus.vaultScan({ text: "a secret" })).leaked).toBe(true);
      await bus.vaultSecretSet({ vault_ref: "vault://api_sk", secret: "s3cr3t" });
      await bus.vaultReload({ vault_refs: ["vault://api_sk"] });
      await bus.vaultCheck({ vault_refs: ["vault://api_sk"] });
      expect(await codeOf(bus.serverRegister({ id: "graph", kind: "view" }))).toContain("E_");
      expect(await codeOf(bus.queryRoute({ provider: "graph", view: "impact", scope_key: "*", params: {} }))).toContain("E_");
      expect(await codeOf(bus.repair({ provider: "graph" }))).toContain("E_");
      const wrong = createWireClient(
        kernelSocketTransport({
          kernelSocketPath: busSocketPath(stateDir),
          dataDir: join(stateDir, "private", "servers", "surface"),
          token: "wrong-token",
        }),
      );
      expect(await codeOf(wrong.health({}))).toContain("E_");
      expect(extractErrCode(new Error("plain"))).toBeUndefined();
      const projections = await supervisor.projections();
      expect(projections).toEqual([]);
      expect(supervisor.serverConfig("graph")).toBeUndefined();
      expect(await codeOf(supervisor.queryRoute({ provider: "graph", view: "impact", scope_key: "*", params: {} }))).toContain(
        "not a configured server",
      );
      expect(await codeOf(supervisor.repair({ provider: "graph" }))).toContain("unknown view provider");
      expect((await supervisor.vaultScan("clean")).leaked).toBe(false);
      expect((await supervisor.vaultSecretSet("vault://api_sk", "x"))["set"]).toBe(true);
      expect((await supervisor.vaultReload(["vault://api_sk"]))["reloaded_count"]).toBe(1);
      await supervisor.vaultCheck(["vault://api_sk"]);
      expect(seen).toContain("vault.scan");
      expect(seen).toContain("vault.check");
    } finally {
      await supervisor.stop();
    }
  }, 30_000);

  test("duplicate server id, view without bin, isolated bin_sha256 gates", async () => {
    const stateDir = join(tempWs(), ".capcli");
    mkdirSync(join(stateDir, "private"), { recursive: true });
    const graph = {
      id: "graph",
      kind: "view" as const,
      data_dir: "private/servers/graph",
      read_after_write: false,
      max_restart_attempts: 1,
    };
    const binPath = join(ws, "fake-provider");
    writeFileSync(binPath, "#!/bin/sh\nexit 0\n");
    chmodSync(binPath, 0o755);
    expect(
      await codeOf(
        startServerSupervisor({
          stateDir,
          workspaceDir: ws,
          profile: "embedded",
          servers: [
            { ...graph, bin: binPath, bin_sha256: "306c6ca7407560340797866e077e053627ad409277d1b9da58106fce4cf717cb" },
            { ...graph, bin: binPath, bin_sha256: "306c6ca7407560340797866e077e053627ad409277d1b9da58106fce4cf717cb" },
          ],
          spawnDefaults: false,
          commitSeq: () => 0,
        }),
      ),
    ).toContain("duplicate server id");
    expect(
      await codeOf(
        startServerSupervisor({
          stateDir,
          workspaceDir: ws,
          profile: "embedded",
          servers: [graph],
          spawnDefaults: false,
          commitSeq: () => 0,
        }),
      ),
    ).toContain("requires an external bin");
    expect(
      await codeOf(
        startServerSupervisor({
          stateDir,
          workspaceDir: ws,
          profile: "isolated",
          servers: [{ ...graph, bin: binPath }],
          spawnDefaults: false,
          commitSeq: () => 0,
        }),
      ),
    ).toContain("bin_sha256");
    expect(
      await codeOf(
        startServerSupervisor({
          stateDir,
          workspaceDir: ws,
          profile: "embedded",
          servers: [{ ...graph, bin: binPath, bin_sha256: "0".repeat(64) }],
          spawnDefaults: false,
          commitSeq: () => 0,
        }),
      ),
    ).toContain("bin_sha256 mismatch");
    expect(
      await codeOf(
        startServerSupervisor({
          stateDir,
          workspaceDir: ws,
          profile: "embedded",
          servers: [
            {
              ...graph,
              data_dir: "elsewhere/graph",
              bin: binPath,
              bin_sha256: "306c6ca7407560340797866e077e053627ad409277d1b9da58106fce4cf717cb",
            },
          ],
          spawnDefaults: false,
          commitSeq: () => 0,
        }),
      ),
    ).toContain("must be private/servers/graph");
    expect(
      await codeOf(
        startServerSupervisor({
          stateDir,
          workspaceDir: ws,
          profile: "embedded",
          servers: [
            {
              ...graph,
              data_dir: "private/servers/graph/nested",
              bin: binPath,
              bin_sha256: "306c6ca7407560340797866e077e053627ad409277d1b9da58106fce4cf717cb",
            },
          ],
          spawnDefaults: false,
          commitSeq: () => 0,
        }),
      ),
    ).toContain("data_dir must be private/servers/graph");
    expect(
      await codeOf(
        startServerSupervisor({
          stateDir,
          workspaceDir: ws,
          profile: "embedded",
          servers: [{ id: "audit", kind: "sink", data_dir: "private/servers/audit", read_after_write: false, max_restart_attempts: 1 }],
          spawnDefaults: false,
          commitSeq: () => 0,
        }),
      ),
    ).toContain("requires an external bin");
    rmSync(binPath, { force: true });
  }, 30_000);

  test("fake provider child serves health/query/repair over its channel socket", async () => {
    const stateDir = join(tempWs(), ".capcli");
    mkdirSync(join(stateDir, "private"), { recursive: true });
    const binPath = join(tempWs(), "fake-provider.js");
    writeFileSync(
      binPath,
      `#!/usr/bin/env bun
import { createServer } from "node:net";
import { unlinkSync } from "node:fs";
const sockPath = process.env.CAPCLI_CHAN_SOCKET;
try { unlinkSync(sockPath); } catch {}
const server = createServer((socket) => {
  let buf = Buffer.alloc(0);
  socket.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 4) return;
      const len = buf.readUInt32BE(0);
      if (buf.length < 4 + len) return;
      const frame = JSON.parse(buf.subarray(4, 4 + len).toString("utf8"));
      buf = buf.subarray(4 + len);
      let result = { ok: true };
      if (frame.method === "health") result = { ok: true, high_water_commit_seq: 9, quarantined_count: 0 };
      if (frame.method === "query.route") result = { items: [{ id: "n2", depth: 1, title: "Downstream" }], pagination: { has_more: false, next_cursor: null }, read_epoch: 9, taint: "clean" };
      if (frame.method === "repair") result = { rebuilt: true, high_water_commit_seq: 9, quarantined_count: 0 };
      const payload = Buffer.from(JSON.stringify({ id: frame.id, ok: true, result }), "utf8");
      const header = Buffer.alloc(4);
      header.writeUInt32BE(payload.length, 0);
      socket.write(Buffer.concat([header, payload]));
    }
  });
});
server.listen(sockPath);
setInterval(() => undefined, 60_000);
`,
    );
    chmodSync(binPath, 0o755);
    const supervisor = await startServerSupervisor({
      stateDir,
      workspaceDir: ws,
      profile: "embedded",
      servers: [
        {
          id: "graph",
          kind: "view",
          bin: binPath,
          bin_sha256: createHash("sha256").update(readFileSync(binPath)).digest("hex"),
          data_dir: "private/servers/graph",
          read_after_write: false,
          max_restart_attempts: 1,
        },
      ],
      spawnDefaults: false,
      commitSeq: () => 10,
    });
    try {
      let routed: QueryRouteResult | undefined;
      const deadline = Date.now() + 15_000;
      while (routed === undefined) {
        try {
          routed = await supervisor.queryRoute({ provider: "graph", view: "impact", scope_key: "*", params: { root: "n1" } });
        } catch (err) {
          if (Date.now() > deadline) throw err;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      expect(JSON.stringify(routed)).toContain("Downstream");
      expect((await supervisor.repair({ provider: "graph" })).rebuilt).toBe(true);
      const projections = await supervisor.projections();
      expect(projections.find((p) => p.id === "graph")?.status).toBe("up");
      expect(supervisor.serverConfig("graph")?.kind).toBe("view");
    } finally {
      await supervisor.stop();
    }
  }, 30_000);

  test("two supervisors on different stateDirs run concurrently with independent state", async () => {
    const stateA = join(tempWs(), ".capcli");
    const stateB = join(tempWs(), ".capcli");
    mkdirSync(join(stateA, "private"), { recursive: true });
    mkdirSync(join(stateB, "private"), { recursive: true });
    const seenA: string[] = [];
    const seenB: string[] = [];
    const vaultHandlerFor =
      (seen: string[]) =>
      async (method: string): Promise<JcsObject> => {
        seen.push(method);
        return { ok: true, leaked: false };
      };
    const [supA, supB] = await Promise.all([
      startServerSupervisor({
        stateDir: stateA,
        workspaceDir: ws,
        profile: "embedded",
        servers: [{ id: "io", kind: "io", data_dir: "private/servers/io", read_after_write: false, max_restart_attempts: 1 }],
        spawnDefaults: false,
        commitSeq: () => 5,
        vaultHandler: vaultHandlerFor(seenA),
      }),
      startServerSupervisor({
        stateDir: stateB,
        workspaceDir: ws,
        profile: "embedded",
        servers: [],
        spawnDefaults: false,
        commitSeq: () => 7,
        vaultHandler: vaultHandlerFor(seenB),
      }),
    ]);
    try {
      expect(supA.token).not.toBe(supB.token);
      expect((await supA.projections()).map((p) => p.id)).toEqual(["io"]);
      expect(await supB.projections()).toEqual([]);
      await supA.vaultCheck(["vault://api_sk"]);
      expect(seenA).toContain("vault.check");
      expect(seenB).toEqual([]);
      expect(await codeOf(supB.queryRoute({ provider: "io", view: "impact", scope_key: "*", params: {} }))).toContain(
        "not a configured server",
      );
      await supA.stop();
      expect((await supB.vaultScan("clean")).leaked).toBe(false);
      expect(seenB).toContain("vault.scan");
    } finally {
      await supB.stop();
    }
  }, 30_000);
});

describe("sync cache db + hmac key", () => {
  test("put/get baseline + scope meta, prefix lookup, crypto provider", () => {
    const dir = tempWs();
    const config = buildSyncDbConfig(dir);
    const db = openSyncCacheDb(config);
    try {
      expect(db.consumeRebuildOutcome()).toBeNull();
      expect(db.hmacKey().length).toBeGreaterThan(0);
      expect(db.getBaseline("scope_aaa", "state_111")).toBeNull();
      expect(db.getScopeMeta("scope_aaa")).toBeNull();
      db.putState(
        {
          scope: "scope_aaa",
          command: "query",
          canonical_filters: { params: {} },
          authz_identity: "perm_1:*",
          schema_hash: "hash1",
        },
        { scope: "scope_aaa", state_digest: "state_111", cas: "cas1", entities: [{ id: "o1" }], read_epoch: 1, bundle_sha: "sha1" },
      );
      expect(db.getBaseline("scope_aaa", "state_111")?.entities).toEqual([{ id: "o1" }]);
      expect(db.getBaseline("scope_aa", "state_11")?.cas).toBe("cas1");
      expect(db.getScopeMeta("scope_aa")?.schema_hash).toBe("hash1");
      const crypto = buildSyncCryptoProvider(db);
      const hmacOnce = crypto.hmac("value");
      expect(hmacOnce).toMatch(/^[0-9a-f]{32,}$/);
      expect(crypto.hmac("value")).toBe(hmacOnce);
      expect(crypto.hmac("value", "field")).not.toBe(crypto.hmac("value"));
    } finally {
      db.close();
    }
  });

  test("corrupt cache file rebuilds; allowRebuild false refuses", () => {
    const dir = tempWs();
    const config = buildSyncDbConfig(dir);
    mkdirSync(join(dir, "private"), { recursive: true });
    writeFileSync(config.dbPath, "not a sqlite database at all, just junk bytes........");
    const db = openSyncCacheDb(config);
    try {
      expect(db.getBaseline("scope_x", "state_y")).toBeNull();
    } finally {
      db.close();
    }
    const dir2 = tempWs();
    const config2 = buildSyncDbConfig(dir2);
    mkdirSync(join(dir2, "private"), { recursive: true });
    writeFileSync(config2.dbPath, "junk junk junk junk junk junk junk junk");
    const refusing = openSyncCacheDb(config2, { allowRebuild: false });
    expect(() => refusing.getBaseline("scope_x", "state_y")).toThrow();
    refusing.close();
  });

  test("hmac key create/reuse and validation failures", () => {
    const dir = tempWs();
    const keyPath = join(dir, "keys", "sync_hmac.key");
    const key = loadOrCreateHmacKey(keyPath);
    expect(loadOrCreateHmacKey(keyPath)).toBe(key);
    const emptyPath = join(dir, "empty.key");
    writeFileSync(emptyPath, "", { mode: 0o600 });
    if (process.platform === "win32") hardenHmacKeyAcl(emptyPath);
    expect(() => loadOrCreateHmacKey(emptyPath)).toThrow(/empty hmac key/);
    const openPath = join(dir, "open.key");
    writeFileSync(openPath, "abc123", { mode: 0o644 });
    chmodSync(openPath, 0o644);
    expect(() => loadOrCreateHmacKey(openPath)).toThrow(/permissions too open/);
    expect(() => loadOrCreateHmacKey(dir)).toThrow(/regular file/);
    writeBusToken(dir, "bus-token-1");
    expect(readBusToken(dir)).toBe("bus-token-1");
    expect(readBusToken(join(dir, "missing"))).toBeUndefined();
    const client = createWireClient(
      createIpcSocketTransport({ kernelSocketPath: join(dir, "nope.sock"), dataDir: dir, token: "t", timeoutMs: 500 }),
    );
    expect(typeof client.health).toBe("function");
    expect(typeof client.queryRoute).toBe("function");
  });

  test("win32 hmac key ACL: created keys hardened owner-only, broad pre-existing ACL refused, POSIX mode still enforced", () => {
    const dir = tempWs();
    const keyPath = join(dir, "keys", "sync_hmac.key");
    const calls: string[][] = [];
    let aces: { principal: string; rights: string }[] = [
      { principal: "NT AUTHORITY\\Authenticated Users", rights: "(I)(RX)" },
      { principal: "BUILTIN\\Users", rights: "(I)(RX)" },
      { principal: "BUILTIN\\Administrators", rights: "(I)(F)" },
    ];
    const deps: HmacKeyAclDeps = {
      platform: "win32",
      principal: "DESKTOP-1\\alice",
      runIcacls: (cmd) => {
        calls.push([...cmd]);
        if (cmd.includes("/inheritance:r")) {
          aces = [
            ...aces.filter((a) => a.principal !== "DESKTOP-1\\alice").map((a) => ({ ...a, rights: a.rights.replace("(I)", "") })),
            { principal: "DESKTOP-1\\alice", rights: "(R,W)" },
          ];
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes("/remove")) {
          const removed = cmd.filter((_, i) => cmd[i - 1] === "/remove");
          aces = aces.filter((a) => !removed.includes(a.principal));
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        const lines = aces.map((a, i) => (i === 0 ? `${cmd[1]} ${a.principal}:${a.rights}` : `    ${a.principal}:${a.rights}`));
        return {
          exitCode: 0,
          stdout: `${lines.join("\r\n")}\r\nSuccessfully processed 1 files; failed processing 0 files\r\n`,
          stderr: "",
        };
      },
    };
    const key = loadOrCreateHmacKey(keyPath, deps);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(keyPath, "utf8")).toBe(key);
    expect(aces).toEqual([{ principal: "DESKTOP-1\\alice", rights: "(R,W)" }]);
    expect(calls[0]).toEqual(["icacls", keyPath, "/inheritance:r", "/remove:d", "DESKTOP-1\\alice", "/grant:r", "DESKTOP-1\\alice:(R,W)"]);
    expect(calls).toContainEqual([
      "icacls",
      keyPath,
      "/remove",
      "NT AUTHORITY\\Authenticated Users",
      "/remove",
      "BUILTIN\\Users",
      "/remove",
      "BUILTIN\\Administrators",
    ]);
    expect(loadOrCreateHmacKey(keyPath, deps)).toBe(key);
    aces = [...aces, { principal: "BUILTIN\\Users", rights: "(RX)" }];
    expect(() => loadOrCreateHmacKey(keyPath, deps)).toThrow(/permissions too open.*BUILTIN\\Users.*icacls/);
    expect(readFileSync(keyPath, "utf8")).toBe(key);
    aces = [{ principal: "DESKTOP-1\\alice", rights: "(R,W)" }];
    expect(() => assertHmacKeyPermissions(keyPath, 0o666, deps)).not.toThrow();
    expect(parseIcaclsAces("C:\\a b\\k.key", "C:\\a b\\k.key NT AUTHORITY\\SYSTEM:(F)\r\n    Everyone:(DENY)(W)\r\n")).toEqual([
      { principal: "NT AUTHORITY\\SYSTEM", rights: ["F"], deny: false },
      { principal: "Everyone", rights: ["DENY", "W"], deny: true },
    ]);
    expect(() => assertHmacKeyPermissions(keyPath, 0o666, { ...deps, principal: undefined })).toThrow(/unverifiable/);
    expect(() =>
      assertHmacKeyPermissions(keyPath, 0o666, { ...deps, runIcacls: () => ({ exitCode: 5, stdout: "", stderr: "Access is denied" }) }),
    ).toThrow(/unverifiable.*Access is denied/);
    const posix: HmacKeyAclDeps = {
      platform: "linux",
      principal: undefined,
      runIcacls: () => {
        throw new Error("icacls must not run on POSIX");
      },
    };
    expect(() => assertHmacKeyPermissions(keyPath, 0o600, posix)).not.toThrow();
    expect(() => assertHmacKeyPermissions(keyPath, 0o644, posix)).toThrow(/permissions too open.*chmod 600/);
    expect(() => hardenHmacKeyAcl(keyPath, posix)).toThrow(/win32-only/);
  });
});
