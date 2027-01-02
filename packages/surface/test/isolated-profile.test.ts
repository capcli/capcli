import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { busSocketPath, openEngineStore, readBusToken, syncInstanceConfigFromFile } from "@capcli/engine";
import { getDefaultViewEntryCore, getDefaultViewsSqlCore } from "@capcli/protocol";
import { buildViewDefinition } from "@capcli/protocol";
import { createIpcSocketTransport } from "@capcli/runtime";
import { createIpcFrameCodec, createWireClient } from "@capcli/wire";
import { engineOptionsFor } from "../src/bus.wire.js";
import { runUpDaemon } from "../src/daemon.wire.js";
import { runInitVerb } from "../src/init.wire.js";
import type { SurfaceContext } from "../src/surface.types.js";

const roots: string[] = [];
let selfExe = "";

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-selfexe-"));
  roots.push(dir);
  const entry = resolve(import.meta.dir, "../../cli/src/bin.wire.ts");
  const built = await Bun.build({ entrypoints: [entry], target: "bun", format: "esm" });
  const output = built.outputs[0];
  if (output === undefined) throw new Error("selfExe bundle failed");
  selfExe = join(dir, "capcli-self.js");
  const text = await output.text();
  writeFileSync(selfExe, text.startsWith("#!") ? text : `#!/usr/bin/env bun\n${text}`);
  chmodSync(selfExe, 0o755);
});

afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const noRpc = {
  invoke_control_verb: async (): Promise<never> => {
    throw new Error("no rpc");
  },
};

const ctxFor = (ws: string): SurfaceContext => ({
  mode: "local",
  workspace_dir: ws,
  state_dir: join(ws, ".capcli"),
  store_path: join(ws, ".capcli", "private", "capcli.db"),
  is_tty: false,
  host_uid: process.getuid?.(),
  self_exe: selfExe,
});

const initWorkspace = async (profile: "embedded" | "isolated"): Promise<{ readonly ws: string; readonly ctx: SurfaceContext }> => {
  const ws = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-iso-profile-"));
  roots.push(ws);
  const ctx = ctxFor(ws);
  await runInitVerb(ctx, { env: "sim" }, [], noRpc);
  expect(existsSync(join(ctx.state_dir, "private", "keys", "vault.key"))).toBe(true);
  const instancePath = join(ctx.state_dir, "private", "instance.json");
  const parsed: unknown = JSON.parse(readFileSync(instancePath, "utf8"));
  if (typeof parsed !== "object" || parsed === null) throw new Error("instance config must be an object");
  const config: Record<string, unknown> = { ...parsed, profile, servers: [] };
  writeFileSync(instancePath, `${JSON.stringify(config, null, 2)}\n`);
  const syncStore = openEngineStore(ctx.store_path, { kind: "bootstrap", must_exist: true });
  try {
    syncInstanceConfigFromFile(syncStore, ctx.state_dir);
  } finally {
    syncStore.close();
  }
  return { ws, ctx };
};

const freePort = async (): Promise<number> =>
  new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolvePort(port));
    });
  });

const PROBE_DEF = buildViewDefinition("inbox", getDefaultViewsSqlCore()["inbox"], getDefaultViewEntryCore("inbox"));

const codeOf = (err: unknown): string | undefined => {
  const diagnostic: unknown = typeof err === "object" && err !== null ? Reflect.get(err, "diagnostic") : undefined;
  const code: unknown = typeof diagnostic === "object" && diagnostic !== null ? Reflect.get(diagnostic, "code") : undefined;
  return typeof code === "string" ? code : undefined;
};

describe("isolated profile daemon", () => {
  test("isolated boot spawns io and sql_view peers; webhook, metrics, vault, view SQL run in children", async () => {
    const { ws, ctx } = await initWorkspace("isolated");
    const port = await freePort();
    const webhookAddr = `127.0.0.1:${port}`;
    const store = openEngineStore(ctx.store_path, { kind: "existing", workspace_dir: ws, state_dir: ctx.state_dir, requested_env: "sim" });
    const handle = await runUpDaemon(store, {
      env: "sim",
      workspace_dir: ws,
      state_dir: ctx.state_dir,
      webhook_addr: webhookAddr,
      self_exe: selfExe,
    });
    try {
      expect(handle.webhook_addr).toBe(webhookAddr);
      const metrics = await fetch(`http://${webhookAddr}/metrics`);
      expect(metrics.status).toBe(200);
      expect(await metrics.text()).toContain("capcli_quarantined_cells");
      const webhook = await fetch(`http://${webhookAddr}/webhooks/nope`, { method: "POST", body: "{}" });
      expect(webhook.status).toBe(400);
      expect(existsSync(join(ctx.state_dir, "private", "servers", "io", "chan.sock"))).toBe(true);
      expect(existsSync(join(ctx.state_dir, "private", "servers", "sql_view", "chan.sock"))).toBe(true);
      const bus = createWireClient(
        createIpcSocketTransport({
          codec: createIpcFrameCodec(),
          kernelSocketPath: busSocketPath(ctx.state_dir),
          dataDir: join(ctx.state_dir, "private", "servers", "surface"),
          ...(readBusToken(ctx.state_dir) !== undefined ? { token: readBusToken(ctx.state_dir) } : {}),
        }),
      );
      expect((await bus.health({ server_id: "io" })).ok).toBe(true);
      expect((await bus.health({ server_id: "sql_view" })).ok).toBe(true);
      await bus.vault_check({ vault_refs: [] });
      await bus.vault_secret_set({ vault_ref: "vault://probe", secret: "probe-secret-value" });
      expect(existsSync(join(ctx.state_dir, "private", "vault", "probe"))).toBe(true);
      const scan = await bus.vault_scan({ text: "leak probe-secret-value here" });
      expect(scan.leaked).toBe(true);
      const envelope = await engineOptionsFor(store, ctx.state_dir).sql_view_query?.({
        def: PROBE_DEF,
        scope_key: "*",
        params: {},
      });
      expect(Array.isArray(envelope?.items)).toBe(true);
      expect(envelope?.view_sha256.length).toBeGreaterThan(0);
      expect(envelope?.result_sha256.length).toBeGreaterThan(0);
    } finally {
      await handle.stop();
      store.close();
    }
    const after = await fetch(`http://${webhookAddr}/metrics`).catch(() => null);
    expect(after).toBeNull();
  }, 60_000);

  test("embedded boot still serves webhook and metrics in-process", async () => {
    const { ws, ctx } = await initWorkspace("embedded");
    const store = openEngineStore(ctx.store_path, { kind: "existing", workspace_dir: ws, state_dir: ctx.state_dir, requested_env: "sim" });
    const handle = await runUpDaemon(store, {
      env: "sim",
      workspace_dir: ws,
      state_dir: ctx.state_dir,
      webhook_addr: "127.0.0.1:0",
      self_exe: selfExe,
    });
    try {
      const metrics = await fetch(`http://${handle.webhook_addr}/metrics`);
      expect(metrics.status).toBe(200);
      expect(await metrics.text()).toContain("capcli_quarantined_cells");
      const envelope = await engineOptionsFor(store, ctx.state_dir).sql_view_query?.({
        def: PROBE_DEF,
        scope_key: "*",
        params: {},
      });
      expect(Array.isArray(envelope?.items)).toBe(true);
    } finally {
      await handle.stop();
      store.close();
    }
  }, 60_000);

  test("up with missing vault.key fails typed naming vault.key and creates nothing", async () => {
    const { ws, ctx } = await initWorkspace("isolated");
    const keyPath = join(ctx.state_dir, "private", "keys", "vault.key");
    unlinkSync(keyPath);
    const store = openEngineStore(ctx.store_path, { kind: "existing", workspace_dir: ws, state_dir: ctx.state_dir, requested_env: "sim" });
    const err = await runUpDaemon(store, {
      env: "sim",
      workspace_dir: ws,
      state_dir: ctx.state_dir,
      webhook_addr: "127.0.0.1:0",
      self_exe: selfExe,
    }).catch((e: unknown) => e);
    expect(codeOf(err)).toBe("E_MISSING_SECRET");
    expect(err instanceof Error ? err.message : "").toContain("vault.key");
    expect(existsSync(keyPath)).toBe(false);
    expect(existsSync(join(ctx.state_dir, "public", "daemon.json"))).toBe(false);
    store.close();
  }, 60_000);

  test("engine-options isolated without daemon fails typed naming capcli up, never local SQL", async () => {
    const { ctx } = await initWorkspace("isolated");
    const store = openEngineStore(ctx.store_path, {
      kind: "existing",
      workspace_dir: ctx.workspace_dir,
      state_dir: ctx.state_dir,
      requested_env: "sim",
    });
    const err = await engineOptionsFor(store, ctx.state_dir)
      .sql_view_query?.({ def: PROBE_DEF, scope_key: "*", params: {} })
      .catch((e: unknown) => e);
    expect(codeOf(err)).toBe("E_IO_UPSTREAM");
    expect(err instanceof Error ? err.message : "").toContain("capcli up");
    store.close();
  }, 60_000);
});
