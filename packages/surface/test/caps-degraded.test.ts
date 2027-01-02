import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type EngineStore, type ServerSupervisor, initRuntimeMeta, openEngineStore } from "@capcli/engine";
import { CapcliDomainError, DiagCode } from "@capcli/protocol";
import { createSurfaceBusClient } from "../src/bus.wire.js";
import { runPermitSecretReloadVerb } from "../src/permit.wire.js";
import { readServerProjections } from "../src/projection.wire.js";
import type { SurfaceContext } from "../src/surface.types.js";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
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
  profile: "embedded",
  servers: [],
});

const openState = (): { readonly state_dir: string; readonly store: EngineStore } => {
  const stateDir = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "capcli-caps-degraded-"));
  roots.push(stateDir);
  const store = openEngineStore(join(stateDir, "private", "capcli.db"), { kind: "bootstrap" });
  initRuntimeMeta(store, "inst_caps_degraded", CONFIG);
  return { state_dir: stateDir, store };
};

const expectDegraded = (servers: Awaited<ReturnType<typeof readServerProjections>>, errorPart: string): void => {
  expect(servers.map((server) => server.id)).toEqual(["io", "sql_view"]);
  for (const server of servers) {
    expect(server.status).toBe("down");
    expect(server.degraded).toBe(true);
    expect(server.health_error ?? "").toContain(errorPart);
  }
};

describe("caps server projections degrade instead of throwing", () => {
  test("missing bus token and dead bus socket return degraded entries carrying the health error", async () => {
    const { store } = openState();
    try {
      const servers = await readServerProjections(store);
      expect(servers.map((server) => server.id)).toEqual(["io", "sql_view"]);
      for (const server of servers) {
        expect(server.status).toBe("down");
        expect(server.degraded).toBe(true);
        expect((server.health_error ?? "").length).toBeGreaterThan(0);
      }
    } finally {
      store.close();
    }
  });

  test("dead bus socket file with a token present returns degraded entries", async () => {
    const { state_dir: stateDir, store } = openState();
    try {
      writeFileSync(join(stateDir, "private", "bus.token"), "dead-bus-token\n");
      writeFileSync(join(stateDir, "private", "bus.sock"), "not a socket");
      const servers = await readServerProjections(store);
      expect(servers.map((server) => server.id)).toEqual(["io", "sql_view"]);
      for (const server of servers) {
        expect(server.status).toBe("down");
        expect(server.degraded).toBe(true);
        expect((server.health_error ?? "").length).toBeGreaterThan(0);
      }
    } finally {
      store.close();
    }
  });

  test("malformed bus token returns degraded entries and the bus client throws typed, never raw", async () => {
    const { state_dir: stateDir, store } = openState();
    try {
      writeFileSync(join(stateDir, "private", "bus.token"), new Uint8Array([0xff, 0xfe, 0xfd]));
      expectDegraded(await readServerProjections(store), "E_");
      let thrown: unknown;
      try {
        createSurfaceBusClient(stateDir, 500);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(CapcliDomainError);
      expect(thrown instanceof CapcliDomainError ? thrown.diagnostic.code : "").toBe(DiagCode.E_IO_UPSTREAM);
    } finally {
      store.close();
    }
  });

  test("bus token path that is a directory returns degraded entries carrying the contract error", async () => {
    const { state_dir: stateDir, store } = openState();
    try {
      mkdirSync(join(stateDir, "private", "bus.token"));
      const servers = await readServerProjections(store);
      expect(servers.map((server) => server.id)).toEqual(["io", "sql_view"]);
      for (const server of servers) {
        expect(server.status).toBe("down");
        expect(server.degraded).toBe(true);
        expect(server.health_error ?? "").toMatch(/^E_[A-Z_]+$/);
      }
      let thrown: unknown;
      try {
        createSurfaceBusClient(stateDir, 500);
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(CapcliDomainError);
    } finally {
      store.close();
    }
  });

  test("supervisor projections failure returns degraded entries instead of escaping caps", async () => {
    const { state_dir: stateDir, store } = openState();
    const supervisor: ServerSupervisor = {
      state_dir: stateDir,
      token: "tok",
      projections: async () => {
        throw new Error("bus health exploded");
      },
      query_route: async () => ({ items: [], pagination: { has_more: false, next_cursor: null }, read_epoch: 0, taint: "clean" }),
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
    };
    try {
      const servers = await readServerProjections(store, supervisor);
      expect(servers.length).toBe(2);
      expectDegraded(servers, "E_IO_UPSTREAM");
    } finally {
      store.close();
    }
  });

  test("permit secret reload with a malformed bus token fails typed naming the daemon, never raw", async () => {
    const { state_dir: stateDir, store } = openState();
    try {
      writeFileSync(join(stateDir, "private", "bus.token"), new Uint8Array([0xff, 0xfe, 0xfd]));
      const ctx: SurfaceContext = {
        mode: "local",
        workspace_dir: stateDir,
        state_dir: stateDir,
        store_path: join(stateDir, "private", "capcli.db"),
        is_tty: false,
      };
      const auth = {
        id: "perm_root",
        root_id: "root",
        principal: "human" as const,
        taint: "clean" as const,
        scope_key: "*",
        rights: ["*"],
        turn_budget: 100,
      };
      let thrown: unknown;
      try {
        await runPermitSecretReloadVerb(store, auth, ctx, "");
      } catch (err) {
        thrown = err;
      }
      expect(thrown).toBeInstanceOf(CapcliDomainError);
      expect(thrown instanceof CapcliDomainError ? thrown.diagnostic.code : "").toBe(DiagCode.E_IO_UPSTREAM);
      expect(thrown instanceof Error ? thrown.message : "").toContain("capcli up");
    } finally {
      store.close();
    }
  });
});
