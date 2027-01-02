import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerHealth, VaultMethod } from "@capcli/protocol";
import type { IpcHandlerTable } from "@capcli/wire";
import { envForServerKind, spawnPolicyForServerKind } from "../src/bus-launch.core.js";
import type { EmbeddedServerHandler } from "../src/bus.core.js";

import { createKernelBus } from "../src/bus.wire.js";
import { startServerSupervisor } from "../src/bus.wire.js";
import { initRuntimeMeta, openEngineStore } from "../src/instance.wire.js";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const CONFIG = JSON.stringify({
  env: "sim",
  mirror_sync: false,
  topology_mode: "standalone",
  journal_archive_mode: "disabled",
  sim: { mode: "mock" },
  endpoints: {},
  vault: { backend: "plaintext" },
  max_workers: 2,
  profile: "isolated",
  servers: [],
});

const openStore = (): { readonly dir: string; readonly store: ReturnType<typeof openEngineStore> } => {
  const dir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-iso-sup-"));
  roots.push(dir);
  const store = openEngineStore(join(dir, "private", "capcli.db"), { kind: "bootstrap" });
  initRuntimeMeta(store, "inst_iso", CONFIG);
  return { dir, store };
};

const upHealth = {
  status: "up",
  ok: true,
  high_water_commit_seq: 0,
  lag_commit_seq: 0,
  quarantined_count: 0,
  degraded: false,
  rebuilding: false,
} satisfies ServerHealth;

const vaultHandlerFixture: IpcHandlerTable<VaultMethod> = {
  health: async () => upHealth,
  "vault.scan": async () => ({ leaked: false }),
  "vault.secret_set": async () => ({
    vault_ref: "vault://probe/key",
    set: true,
    vault_backend: "plaintext",
    source: "vault_file",
  }),
  "vault.reload": async () => ({ reloaded_count: 0, vault_backend: "plaintext", env_sourced_refs: [] }),
  "vault.check": async () => ({ ok: true, checked_count: 0 }),
};

const embeddedHandlerFixture: EmbeddedServerHandler = {
  health: async () => upHealth,
};

const codeOf = (err: unknown): string | undefined => {
  const diagnostic: unknown = typeof err === "object" && err !== null ? Reflect.get(err, "diagnostic") : undefined;
  const code: unknown = typeof diagnostic === "object" && diagnostic !== null ? Reflect.get(diagnostic, "code") : undefined;
  return typeof code === "string" ? code : undefined;
};

describe("isolated supervisor fail-closed", () => {
  test("startServerSupervisor rejects vault_handler under isolated", async () => {
    const { dir, store } = openStore();
    const err = await startServerSupervisor({
      state_dir: dir,
      workspace_dir: dir,
      profile: "isolated",
      servers: [],
      spawn_defaults: true,
      store,
      commit_seq: () => 0,
      vault_handler: vaultHandlerFixture,
    }).catch((e: unknown) => e);
    expect(codeOf(err)).toBe("E_CONTRACT_VIOLATION");
    store.close();
  });

  test("createKernelBus rejects vault_handler and registerEmbedded under isolated", () => {
    const { dir, store } = openStore();
    expect(() =>
      createKernelBus(store, {
        state_dir: dir,
        profile: "isolated",
        servers: [],
        vault_handler: vaultHandlerFixture,
      }),
    ).toThrow("vault_handler is embedded-only");
    const bus = createKernelBus(store, { state_dir: dir, profile: "isolated", servers: [] });
    expect(() => bus.registerEmbedded("io", embeddedHandlerFixture)).toThrow("registerEmbedded(io) is embedded-only");
    store.close();
  });

  test("env passthrough per kind: vault and webhook env only reach io", () => {
    const extra = {
      PATH: "/usr/bin",
      CAPCLI_VAULT_KEY: "k",
      CAPCLI_SECRET_V2_AB: "s",
      CAPCLI_WEBHOOK_ADDR: "127.0.0.1:9999",
      CAPCLI_METRICS_TOKEN: "t",
      CAPCLI_WEBHOOK_ALLOW_PLAINTEXT_NONLOOPBACK: "1",
      CAPCLI_BUNDLE_PUBKEY: "pub",
      HOME: "/home/x",
    };
    expect(envForServerKind("io", extra)).toEqual({
      PATH: "/usr/bin",
      CAPCLI_VAULT_KEY: "k",
      CAPCLI_SECRET_V2_AB: "s",
      CAPCLI_WEBHOOK_ADDR: "127.0.0.1:9999",
      CAPCLI_METRICS_TOKEN: "t",
      CAPCLI_WEBHOOK_ALLOW_PLAINTEXT_NONLOOPBACK: "1",
      CAPCLI_BUNDLE_PUBKEY: "pub",
    });
    expect(envForServerKind("sql_view", extra)).toEqual({ PATH: "/usr/bin", CAPCLI_BUNDLE_PUBKEY: "pub" });
    for (const kind of ["view", "sink"] as const) {
      expect(envForServerKind(kind, extra)).toEqual({ PATH: "/usr/bin" });
    }
  });

  test("spawn policy per kind binds and network", () => {
    const io = spawnPolicyForServerKind("io", "/state", "io");
    expect(io.network).toBe("host");
    expect(io.readOnlyPaths).toContain("/state/private/capcli.db");
    expect(io.readOnlyPaths).toContain("/state/private/capcli.db-wal");
    expect(io.readOnlyPaths).toContain("/state/private/instance.json");
    expect(io.readOnlyPaths).toContain("/state/public/bundles");
    expect(io.writePaths).toEqual(["/state/private/keys/vault.key", "/state/private/vault"]);
    const view = spawnPolicyForServerKind("sql_view", "/state", "sql_view");
    expect(view.network).toBe("none");
    expect(view.writePaths).toEqual([]);
    expect(view.readOnlyPaths).toEqual(io.readOnlyPaths);
    const external = spawnPolicyForServerKind("view", "/state", "graph");
    expect(external).toEqual({
      readOnlyPaths: ["/state/private/extensions/graph"],
      writePaths: ["/state/private/servers/graph"],
      network: "none",
    });
    const sink = spawnPolicyForServerKind("sink", "/state", "audit");
    expect(sink).toEqual({
      readOnlyPaths: ["/state/private/extensions/audit"],
      writePaths: ["/state/private/servers/audit"],
      network: "host",
    });
  });
});
