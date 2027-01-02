import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ServerSupervisor, openEngineStore } from "@capcli/engine";
import { CapcliDomainError, DiagCode, type ServerConfig } from "@capcli/protocol";
import { restartBundlePeers } from "../src/daemon-runtime.wire.js";
import { dispatchControlVerb, executeTransportCommand } from "../src/dispatch.wire.js";
import { runPermitSecretReloadVerb } from "../src/permit.wire.js";
import type { SurfaceContext } from "../src/surface.types.js";

const roots: string[] = [];
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});
const tempRoot = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-dedup4-surface-"));
  roots.push(dir);
  return dir;
};

const serverConfig = (id: string, kind: ServerConfig["kind"]): ServerConfig => ({
  id,
  kind,
  data_dir: `private/servers/${id}`,
  read_after_write: false,
  max_restart_attempts: 5,
});

describe("dedup-4 surface", () => {
  test("bundle cutover restarts every configured peer including custom view/sink", async () => {
    const configured = new Map<string, ServerConfig>([
      ["io", serverConfig("io", "io")],
      ["sql_view", serverConfig("sql_view", "sql_view")],
      ["graph_io", serverConfig("graph_io", "io")],
      ["graph", serverConfig("graph", "view")],
      ["audit_sink", serverConfig("audit_sink", "sink")],
    ]);
    const restarted: string[] = [];
    const supervisor: ServerSupervisor = {
      state_dir: tempRoot(),
      token: "t",
      profile: "isolated",
      projections: async () => [],
      query_route: async () => {
        throw new Error("unused");
      },
      sql_view_query: async () => {
        throw new Error("unused");
      },
      repair: async () => {
        throw new Error("unused");
      },
      vault_scan: async () => ({ leaked: false }),
      vault_secret_set: async (ref) => ({ vault_ref: ref, set: true, vault_backend: "plaintext", source: "vault_file" }),
      vault_reload: async (refs) => ({ reloaded_count: refs.length, vault_backend: "plaintext", env_sourced_refs: [] }),
      vault_check: async (refs) => ({ ok: true, checked_count: refs.length }),
      server_config: (id) => configured.get(id),
      restart_server: async (id) => {
        restarted.push(id);
      },
      stop: async () => undefined,
    };
    await restartBundlePeers(supervisor, [...configured.values(), serverConfig("ghost_io", "io")]);
    expect(restarted).toEqual(["io", "sql_view", "graph_io", "graph", "audit_sink"]);
  });

  test("vault.reload without daemon refuses typed naming capcli up", async () => {
    const root = tempRoot();
    const store = openEngineStore(join(root, "private", "capcli.db"), { kind: "bootstrap" });
    try {
      const ctx: SurfaceContext = {
        mode: "local",
        workspace_dir: root,
        state_dir: root,
        store_path: join(root, "private", "capcli.db"),
        is_tty: false,
      };
      const auth = {
        id: "root",
        root_id: "root",
        principal: "human" as const,
        taint: "clean" as const,
        scope_key: "*",
        rights: ["*"],
        turn_budget: 100,
      };
      let caught: unknown;
      try {
        await runPermitSecretReloadVerb(store, auth, ctx, "");
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(CapcliDomainError);
      if (caught instanceof CapcliDomainError) {
        expect(caught.diagnostic.code).toBe(DiagCode.E_IO_UPSTREAM);
        expect(caught.diagnostic.remedy).toContain("capcli up");
      }
    } finally {
      store.close();
    }
  });

  test("dispatch is a single module; old trio deleted", () => {
    expect(typeof dispatchControlVerb).toBe("function");
    expect(typeof executeTransportCommand).toBe("function");
    for (const name of ["transport-dispatch.wire.ts", "verb-route.wire.ts", "verbs.wire.ts", "emit-admit.wire.ts"])
      expect(existsSync(join(import.meta.dir, "..", "src", name))).toBe(false);
    expect(existsSync(join(import.meta.dir, "..", "src", "dispatch.wire.ts"))).toBe(true);
    expect(existsSync(join(import.meta.dir, "..", "src", "admit-signal.wire.ts"))).toBe(false);
  });

  test("engine store OS lock excludes a second opener until close", () => {
    const root = tempRoot();
    const db_path = join(root, "private", "capcli.db");
    const first = openEngineStore(db_path, { kind: "bootstrap" });
    try {
      expect(() => openEngineStore(db_path, { kind: "bootstrap" })).toThrow();
    } finally {
      first.close();
    }
    const second = openEngineStore(db_path, { kind: "bootstrap" });
    second.close();
  });
});
