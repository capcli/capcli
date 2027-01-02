import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ServerSupervisor,
  busSocketPath,
  openEngineStore,
  pendingApplies,
  readActiveRegistry,
  readBusToken,
  readEngineScopedCounts,
  startServerSupervisor,
  writeBusToken,
} from "@capcli/engine";
import { hydrateBundleDir, loadRuntimeSnapshot } from "@capcli/engine";
import { type QueryRouteResult, extractErrCode } from "@capcli/protocol";
import { createIpcSocketTransport, createSemaphore } from "@capcli/runtime";
import { createIpcFrameCodec, createWireClient } from "@capcli/wire";
import { engineOptionsFor, resolveRequestPermit } from "../src/bus.wire.js";
import { handleDaemonControlVerb } from "../src/daemon-control.wire.js";
import { runUpCommand } from "../src/daemon-control.wire.js";
import { dispatchVerb } from "../src/dispatch.wire.js";
import { runInitVerb } from "../src/init.wire.js";
import { runPermitSecretReloadVerb, runPermitSecretSetVerb } from "../src/permit.wire.js";
import { AWAITING_APPROVAL, projectAttentionSnapshot } from "../src/projection.core.js";
import { isStaleSocketCleanupAllowed, normalizeRpcSocketPath, startRpcSocketServer } from "../src/rpc-socket.wire.js";
import { startRpcHttpServer } from "../src/rpc.wire.js";
import {
  type RpcTransportHandler,
  createDaemonRpcLineHandler,
  resolveDaemonBindSocket,
  startDaemonRpcHttpListener,
  startDaemonRpcListener,
  trustedUidFromPeer,
} from "../src/rpc.wire.js";
import type { LocalSurfaceContext, SurfaceContext } from "../src/surface.types.js";
import { assertHmacKeyPermissions, buildSyncCryptoProvider, loadOrCreateHmacKey, openSyncCacheDb } from "../src/sync-cache.wire.js";
import { buildSyncDbConfig } from "../src/sync.core.js";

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
    workspace_dir: ws,
    state_dir: join(ws, ".capcli"),
    store_path: join(ws, ".capcli", "private", "capcli.db"),
    is_tty: false,
    host_uid: process.getuid?.(),
  };
  return over.mode === "remote" ? { ...base, ...over, mode: "remote" } : { ...base, ...over, mode: "local" };
};
const noRpc = {
  invoke_control_verb: async (): Promise<never> => {
    throw new Error("no rpc");
  },
};
const strField = (value: unknown, key: string): string | undefined => {
  if (typeof value !== "object" || value === null) return undefined;
  const field: unknown = Reflect.get(value, key);
  return typeof field === "string" ? field : undefined;
};
const fakeSupervisor = (stateDir: string, over: Partial<ServerSupervisor> = {}): ServerSupervisor => ({
  state_dir: stateDir,
  token: "fake-token",
  projections: async () => [],
  query_route: async (): Promise<QueryRouteResult> => ({
    items: [],
    pagination: { has_more: false, next_cursor: null },
    read_epoch: 0,
    taint: "clean",
  }),
  repair: async () => ({ rebuilt: true, high_water_commit_seq: 0, quarantined_count: 0 }),
  vault_scan: async () => ({ leaked: false }),
  vault_secret_set: async (ref) => ({ vault_ref: ref, set: true, vault_backend: "plaintext", source: "vault_file" }),
  vault_reload: async (refs) => ({ reloaded_count: refs.length, vault_backend: "plaintext", env_sourced_refs: [] }),
  vault_check: async (refs) => ({ ok: true, checked_count: refs.length }),
  server_config: () => undefined,
  profile: "embedded",
  sql_view_query: async () => ({
    items: [],
    pagination: { has_more: false, next_cursor: null },
    view_sha256: "0".repeat(64),
    result_sha256: "0".repeat(64),
    read_epoch: 0,
    taint: "clean" as const,
  }),
  restart_server: async () => undefined,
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
    input: { command, args, sync: { format: "json" }, headers: {}, trace_id: "cov-daemon", auth_header: `Bearer ${token}` },
  });

const ORDER_CELL = `
import { cell, int, s } from "@capcli/sdk";
export default cell("order").doc("Order approval cell.").summary("Orders").partitioned("id")
.state(s.object({ id: s.string(), status: s.enum(["awaiting_approval","approved","open"]).index(), amount: s.int(), gate_id: s.string().nullable() }))
.messages({
 open: { schema: s.object({ id: s.string(), amount: s.int() }), require_clean: true, transitions: [["null","awaiting_approval"]] },
 approve: { schema: s.object({ id: s.string(), gate_id: s.string(), decision: s.string(), note: s.string().optional() }), require_clean: true, require_right: "approve:order.gate", transitions: [["awaiting_approval","approved"]] },
 ping2: { schema: s.object({ id: s.string() }), transitions: [["approved","open"],["open","open"]] },
})
.handlers({
 open: ({ctx,payload}) => [ctx.mutate({ id: payload.id, status: "awaiting_approval", amount: payload.amount, gate_id: "gate-1" })],
 approve: ({ctx,state,payload}) => [ctx.mutate({ id: payload.id, status: "approved", amount: state?.amount ?? int(0), gate_id: null })],
 ping2: ({ctx,state,payload}) => [ctx.mutate({ id: payload.id, status: "open", amount: state?.amount ?? int(0), gate_id: null })],
})
.fixtures((f)=>[f.turn({ name:"open_happy", golden:true, state:null, message:"open", payload:{id:"o1",amount:int(5)}, expect_effects:[{kind:"Mutate"}] })])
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
        { webhook_addr: "127.0.0.1:0" },
        {
          render: (result) => JSON.stringify(result.data),
          write_line: (text) => lines.push(text),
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
        ctxFor(ws, { endpoint: ready.rpc, permit_token: rootToken }),
        { verb: "down", positional: [], options: {} },
        {
          invoke_control_verb: async (endpoint, verb, payload, token) => {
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
      { webhook_addr: "127.0.0.1:0", rpc_addr: `http://127.0.0.1:${port}` },
      {
        render: (result) => `ready:${JSON.stringify(result.data)}`,
        write_line: (text) => lines.push(text),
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
    const store = openEngineStore(ctx.store_path, { kind: "existing", workspace_dir: ws, state_dir: ctx.state_dir });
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
    const store = openEngineStore(ctx.store_path, { kind: "existing", workspace_dir: ws, state_dir: ctx.state_dir });
    const calls: string[] = [];
    const secretStateDir = join(tempWs(), ".capcli");
    const secretCtx: SurfaceContext = {
      ...ctxFor(ws, { state_dir: secretStateDir }),
      supervisor: fakeSupervisor(secretStateDir, {
        vault_secret_set: async (ref) => {
          calls.push(`set:${ref}`);
          return { vault_ref: ref, set: true, vault_backend: "plaintext", source: "vault_file" };
        },
        vault_reload: async (refs) => {
          calls.push(`reload:${refs.join(",")}`);
          return { reloaded_count: refs.length, vault_backend: "plaintext", env_sourced_refs: [] };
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
          runPermitSecretSetVerb(store, rootAuth, ctxFor(ws, { mode: "remote", state_dir: secretCtx.state_dir }), "vault://api_sk"),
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
    const store = openEngineStore(ctx.store_path, { kind: "existing", workspace_dir: ws, state_dir: ctx.state_dir });
    try {
      expect(readActiveRegistry(store)?.cells["order"]?.schema_ver).toBeGreaterThanOrEqual(1);
      expect(pendingApplies(store).list("pending")).toEqual([]);
      expect(projectAttentionSnapshot(readEngineScopedCounts(store, "*", AWAITING_APPROVAL)).quarantined).toBe(0);
      const sha = readActiveRegistry(store)?.bundle_sha256 ?? "";
      const dest = join(tempWs(), "bundle");
      expect(hydrateBundleDir(store, sha, dest)).toBe(dest);
      expect(existsSync(join(dest, "registry.json"))).toBe(true);
      const options = engineOptionsFor(
        store,
        fakeStateDir,
        fakeSupervisor(fakeStateDir, { vault_scan: async (text) => ({ leaked: text.includes("secret") }) }),
      );
      expect((await options.vault_scan?.("clean text"))?.leaked).toBe(false);
      expect((await options.vault_scan?.("a secret here"))?.leaked).toBe(true);
      const runtime = loadRuntimeSnapshot(store, ctx.state_dir);
      expect(runtime.active_bundle_sha).toBe(sha);
    } finally {
      store.close();
    }
  });
});

describe("rpc server units", () => {
  test("bind socket resolution, peer uid, gate, drain", async () => {
    expect(resolveDaemonBindSocket(ctx.state_dir)).toContain("capcli.sock");
    expect(resolveDaemonBindSocket(ctx.state_dir, "127.0.0.1:0")).toBe("127.0.0.1:0");
    expect(trustedUidFromPeer(501)).toBe(501);
    expect(trustedUidFromPeer(null)).toBeUndefined();
    expect(trustedUidFromPeer(undefined)).toBeUndefined();
    const gate = createSemaphore(1);
    const release = gate.tryAcquire();
    expect(release).not.toBeNull();
    expect(gate.tryAcquire()).toBeNull();
    release?.();
    expect(gate.tryAcquire()).not.toBeNull();
    expect(normalizeRpcSocketPath(join(ws, "x.sock"))).toContain("x.sock");
    expect(isStaleSocketCleanupAllowed("linux", join(ws, "x.sock"), { isSocket: true, isFile: false })).toBe(true);
    expect(isStaleSocketCleanupAllowed("linux", join(ws, "x.sock"), { isSocket: false, isFile: true })).toBe(false);
    expect(isStaleSocketCleanupAllowed("win32", join(ws, "x.sock"), { isSocket: false, isFile: true })).toBe(true);
  });

  test("line handler transport/control/malformed + unix & http listeners", async () => {
    const onTransport: RpcTransportHandler = async (input) => ({
      result: { outcome: "OK", exit_code: 0, frame: { kind: "snapshot", token: null, text: input.command, json: "{}" } },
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
    const raw = await startRpcHttpServer("127.0.0.1:0", handler, (error) => JSON.stringify({ error: error.message }));
    expect(raw.endpoint.length).toBeGreaterThan(0);
    await raw.stop();
    const socketServer = await startRpcSocketServer(join(sockDir, "raw.sock"), handler, (error) =>
      JSON.stringify({ error: error.message }),
    );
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
      state_dir: stateDir,
      workspace_dir: ws,
      profile: "embedded",
      servers: [],
      spawn_defaults: false,
      commit_seq: () => 42,
      vault_handler: {
        health: async (req) => {
          seen.push("health");
          return {
            ...(req.server_id !== undefined ? { id: req.server_id } : {}),
            status: "up",
            ok: true,
            high_water_commit_seq: 0,
            lag_commit_seq: 0,
            quarantined_count: 0,
            degraded: false,
            rebuilding: false,
          };
        },
        "vault.scan": async (req) => {
          seen.push("vault.scan");
          return req.text.includes("secret")
            ? { leaked: true, redacted: "[redacted]", confidence: "high", kind: "raw" }
            : { leaked: false };
        },
        "vault.secret_set": async (req) => {
          seen.push("vault.secret_set");
          return { vault_ref: req.vault_ref, set: true, vault_backend: "plaintext", source: "vault_file" };
        },
        "vault.reload": async () => {
          seen.push("vault.reload");
          return { reloaded_count: 1, vault_backend: "plaintext", env_sourced_refs: [] };
        },
        "vault.check": async (req) => {
          seen.push("vault.check");
          return { ok: true, checked_count: req.vault_refs.length };
        },
      },
    });
    try {
      expect(supervisor.state_dir).toBe(stateDir);
      expect(readBusToken(stateDir)).toBe(supervisor.token);
      const bus = createWireClient(
        createIpcSocketTransport({
          codec: createIpcFrameCodec(),
          kernelSocketPath: busSocketPath(stateDir),
          dataDir: join(stateDir, "private", "servers", "surface"),
          token: supervisor.token,
        }),
      );
      expect((await bus.health({})).ok).toBe(true);
      expect((await bus.vault_scan({ text: "clean" })).leaked).toBe(false);
      expect((await bus.vault_scan({ text: "a secret" })).leaked).toBe(true);
      await bus.vault_secret_set({ vault_ref: "vault://api_sk", secret: "s3cr3t" });
      await bus.vault_reload({ vault_refs: ["vault://api_sk"] });
      await bus.vault_check({ vault_refs: ["vault://api_sk"] });
      expect(await codeOf(bus.server_register({ id: "graph", kind: "view" }))).toContain("E_");
      expect(await codeOf(bus.query_route({ provider: "graph", view: "impact", scope_key: "*", params: {} }))).toContain("E_");
      expect(await codeOf(bus.repair({ provider: "graph" }))).toContain("E_");
      const wrong = createWireClient(
        createIpcSocketTransport({
          codec: createIpcFrameCodec(),
          kernelSocketPath: busSocketPath(stateDir),
          dataDir: join(stateDir, "private", "servers", "surface"),
          token: "wrong-token",
        }),
      );
      expect(await codeOf(wrong.health({}))).toContain("E_");
      expect(extractErrCode(new Error("plain"))).toBeUndefined();
      const projections = await supervisor.projections();
      expect(projections).toEqual([]);
      expect(supervisor.server_config("graph")).toBeUndefined();
      expect(await codeOf(supervisor.query_route({ provider: "graph", view: "impact", scope_key: "*", params: {} }))).toContain(
        "not a configured server",
      );
      expect(await codeOf(supervisor.repair({ provider: "graph" }))).toContain("unknown view provider");
      expect((await supervisor.vault_scan("clean")).leaked).toBe(false);
      expect((await supervisor.vault_secret_set("vault://api_sk", "x")).set).toBe(true);
      expect((await supervisor.vault_reload(["vault://api_sk"])).reloaded_count).toBe(1);
      await supervisor.vault_check(["vault://api_sk"]);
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
          state_dir: stateDir,
          workspace_dir: ws,
          profile: "embedded",
          servers: [
            { ...graph, bin: binPath, bin_sha256: "306c6ca7407560340797866e077e053627ad409277d1b9da58106fce4cf717cb" },
            { ...graph, bin: binPath, bin_sha256: "306c6ca7407560340797866e077e053627ad409277d1b9da58106fce4cf717cb" },
          ],
          spawn_defaults: false,
          commit_seq: () => 0,
        }),
      ),
    ).toContain("duplicate server id");
    expect(
      await codeOf(
        startServerSupervisor({
          state_dir: stateDir,
          workspace_dir: ws,
          profile: "embedded",
          servers: [graph],
          spawn_defaults: false,
          commit_seq: () => 0,
        }),
      ),
    ).toContain("requires an external bin");
    expect(
      await codeOf(
        startServerSupervisor({
          state_dir: stateDir,
          workspace_dir: ws,
          profile: "isolated",
          servers: [{ ...graph, bin: binPath }],
          spawn_defaults: false,
          commit_seq: () => 0,
        }),
      ),
    ).toContain("bin_sha256");
    expect(
      await codeOf(
        startServerSupervisor({
          state_dir: stateDir,
          workspace_dir: ws,
          profile: "embedded",
          servers: [{ ...graph, bin: binPath, bin_sha256: "0".repeat(64) }],
          spawn_defaults: false,
          commit_seq: () => 0,
        }),
      ),
    ).toContain("bin_sha256 mismatch");
    expect(
      await codeOf(
        startServerSupervisor({
          state_dir: stateDir,
          workspace_dir: ws,
          profile: "embedded",
          servers: [
            {
              ...graph,
              data_dir: "elsewhere/graph",
              bin: binPath,
              bin_sha256: "306c6ca7407560340797866e077e053627ad409277d1b9da58106fce4cf717cb",
            },
          ],
          spawn_defaults: false,
          commit_seq: () => 0,
        }),
      ),
    ).toContain("must be private/servers/graph");
    expect(
      await codeOf(
        startServerSupervisor({
          state_dir: stateDir,
          workspace_dir: ws,
          profile: "embedded",
          servers: [
            {
              ...graph,
              data_dir: "private/servers/graph/nested",
              bin: binPath,
              bin_sha256: "306c6ca7407560340797866e077e053627ad409277d1b9da58106fce4cf717cb",
            },
          ],
          spawn_defaults: false,
          commit_seq: () => 0,
        }),
      ),
    ).toContain("data_dir must be private/servers/graph");
    expect(
      await codeOf(
        startServerSupervisor({
          state_dir: stateDir,
          workspace_dir: ws,
          profile: "embedded",
          servers: [{ id: "audit", kind: "sink", data_dir: "private/servers/audit", read_after_write: false, max_restart_attempts: 1 }],
          spawn_defaults: false,
          commit_seq: () => 0,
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
      if (frame.method === "health") result = { status: "up", ok: true, high_water_commit_seq: 9, lag_commit_seq: 0, quarantined_count: 0, degraded: false, rebuilding: false };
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
      state_dir: stateDir,
      workspace_dir: ws,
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
      spawn_defaults: false,
      commit_seq: () => 10,
    });
    try {
      let routed: QueryRouteResult | undefined;
      const deadline = Date.now() + 15_000;
      while (routed === undefined) {
        try {
          routed = await supervisor.query_route({ provider: "graph", view: "impact", scope_key: "*", params: { root: "n1" } });
        } catch (err) {
          if (Date.now() > deadline) throw err;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      expect(JSON.stringify(routed)).toContain("Downstream");
      expect((await supervisor.repair({ provider: "graph" })).rebuilt).toBe(true);
      const projections = await supervisor.projections();
      expect(projections.find((p) => p.id === "graph")?.status).toBe("up");
      expect(supervisor.server_config("graph")?.kind).toBe("view");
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
    const vaultHandlerFor = (seen: string[]) => ({
      health: async (req: { readonly server_id?: string | undefined }) => {
        seen.push("health");
        return {
          ...(req.server_id !== undefined ? { id: req.server_id } : {}),
          status: "up" as const,
          ok: true as const,
          high_water_commit_seq: 0,
          lag_commit_seq: 0,
          quarantined_count: 0,
          degraded: false as const,
          rebuilding: false as const,
        };
      },
      "vault.scan": async () => {
        seen.push("vault.scan");
        return { leaked: false };
      },
      "vault.secret_set": async (req: { readonly vault_ref: `vault://${string}`; readonly secret: string }) => {
        seen.push("vault.secret_set");
        return { vault_ref: req.vault_ref, set: true as const, vault_backend: "plaintext" as const, source: "vault_file" as const };
      },
      "vault.reload": async () => {
        seen.push("vault.reload");
        return { reloaded_count: 0, vault_backend: "plaintext" as const, env_sourced_refs: [] };
      },
      "vault.check": async (req: { readonly vault_refs: readonly string[] }) => {
        seen.push("vault.check");
        return { ok: true as const, checked_count: req.vault_refs.length };
      },
    });
    const [supA, supB] = await Promise.all([
      startServerSupervisor({
        state_dir: stateA,
        workspace_dir: ws,
        profile: "embedded",
        servers: [{ id: "io", kind: "io", data_dir: "private/servers/io", read_after_write: false, max_restart_attempts: 1 }],
        spawn_defaults: false,
        commit_seq: () => 5,
        vault_handler: vaultHandlerFor(seenA),
      }),
      startServerSupervisor({
        state_dir: stateB,
        workspace_dir: ws,
        profile: "embedded",
        servers: [],
        spawn_defaults: false,
        commit_seq: () => 7,
        vault_handler: vaultHandlerFor(seenB),
      }),
    ]);
    try {
      expect(supA.token).not.toBe(supB.token);
      expect((await supA.projections()).map((p) => p.id)).toEqual(["io"]);
      expect(await supB.projections()).toEqual([]);
      await supA.vault_check(["vault://api_sk"]);
      expect(seenA).toContain("vault.check");
      expect(seenB).toEqual([]);
      expect(await codeOf(supB.query_route({ provider: "io", view: "impact", scope_key: "*", params: {} }))).toContain(
        "not a configured server",
      );
      await supA.stop();
      expect((await supB.vault_scan("clean")).leaked).toBe(false);
      expect(seenB).toContain("vault.scan");
    } finally {
      await supB.stop();
    }
  }, 30_000);
});

describe("sync cache db + hmac key", () => {
  test("put/get baseline + scope meta, prefix lookup, crypto provider", async () => {
    const dir = tempWs();
    const config = buildSyncDbConfig(dir);
    const db = await openSyncCacheDb(config);
    try {
      expect(db.consumeRebuildOutcome()).toBeNull();
      expect((await db.hmacKey()).length).toBeGreaterThan(0);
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
      const crypto = await buildSyncCryptoProvider(db);
      const hmacOnce = crypto.hmac("value");
      expect(hmacOnce).toMatch(/^[0-9a-f]{32,}$/);
      expect(crypto.hmac("value")).toBe(hmacOnce);
      expect(crypto.hmac("value", "field")).not.toBe(crypto.hmac("value"));
    } finally {
      db.close();
    }
  });

  test("corrupt cache file rebuilds; allow_rebuild false refuses", async () => {
    const dir = tempWs();
    const config = buildSyncDbConfig(dir);
    mkdirSync(join(dir, "private"), { recursive: true });
    writeFileSync(config.db_path, "not a sqlite database at all, just junk bytes........");
    const db = await openSyncCacheDb(config);
    try {
      expect(db.getBaseline("scope_x", "state_y")).toBeNull();
    } finally {
      db.close();
    }
    const dir2 = tempWs();
    const config2 = buildSyncDbConfig(dir2);
    mkdirSync(join(dir2, "private"), { recursive: true });
    writeFileSync(config2.db_path, "junk junk junk junk junk junk junk junk");
    const refusing = await openSyncCacheDb(config2, { allow_rebuild: false });
    expect(() => refusing.getBaseline("scope_x", "state_y")).toThrow();
    refusing.close();
  });

  test("hmac key create/reuse and validation failures", async () => {
    const dir = tempWs();
    const keyPath = join(dir, "keys", "sync_hmac.key");
    const key = await loadOrCreateHmacKey(keyPath);
    expect(await loadOrCreateHmacKey(keyPath)).toBe(key);
    const emptyPath = join(dir, "empty.key");
    writeFileSync(emptyPath, "", { mode: 0o600 });
    await expect(loadOrCreateHmacKey(emptyPath)).rejects.toThrow(/empty hmac key/);
    const openPath = join(dir, "open.key");
    writeFileSync(openPath, "abc123", { mode: 0o644 });
    chmodSync(openPath, 0o644);
    await expect(loadOrCreateHmacKey(openPath)).rejects.toThrow(/permissions too open/);
    await expect(loadOrCreateHmacKey(dir)).rejects.toThrow(/regular file/);
    writeBusToken(dir, "bus-token-1");
    expect(readBusToken(dir)).toBe("bus-token-1");
    expect(readBusToken(join(dir, "missing"))).toBeUndefined();
    const client = createWireClient(
      createIpcSocketTransport({
        codec: createIpcFrameCodec(),
        kernelSocketPath: join(dir, "nope.sock"),
        dataDir: dir,
        token: "t",
        timeoutMs: 500,
      }),
    );
    expect(typeof client.health).toBe("function");
    expect(typeof client.query_route).toBe("function");
  });

  test("win32 hmac key: operator owns NTFS ACLs, no ACL enforcement; POSIX mode still enforced", async () => {
    const dir = tempWs();
    const keyPath = join(dir, "keys", "sync_hmac.key");
    const key = await loadOrCreateHmacKey(keyPath, "win32");
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(readFileSync(keyPath, "utf8")).toBe(key);
    expect(await loadOrCreateHmacKey(keyPath, "win32")).toBe(key);
    expect(() => assertHmacKeyPermissions(keyPath, 0o666, "win32")).not.toThrow();
    expect(() => assertHmacKeyPermissions(keyPath, 0o600, "linux")).not.toThrow();
    expect(() => assertHmacKeyPermissions(keyPath, 0o644, "linux")).toThrow(/permissions too open.*chmod 600/);
  });
});
