import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ServerSupervisor, initRuntimeMeta, openEngineStore } from "@capcli/engine";
import {
  CapcliDomainError,
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type ExternalViewSpec,
  type RegistryCellEntry,
  type RegistryJson,
  type SchemaNode,
  canonicalizeJcs,
} from "@capcli/protocol";
import { type SqliteSession, openSqliteDatabase } from "@capcli/runtime";
import { runDataVerb } from "../src/data.wire.js";
import type { SurfaceContext } from "../src/surface.types.js";

const inImmediateTxn = (store: { readonly db_path: string }, fn: (db: SqliteSession) => void): void => {
  const db = openSqliteDatabase(store.db_path, { pragmas: { busyTimeoutMs: 500 } });
  try {
    db.session.transaction(() => fn(db.session));
  } finally {
    db.close();
  }
};

const str: SchemaNode = { kind: "primitive", primitive: "string", meta: {} };
const obj = (properties: Readonly<Record<string, SchemaNode>>, required: readonly string[]): SchemaNode => ({
  kind: "object",
  properties,
  required,
  additional_properties: false,
  meta: {},
});

const cellEntry = (overrides: Partial<RegistryCellEntry> = {}): RegistryCellEntry => ({
  doc: "test cell",
  schema_ver: 1,
  concurrency: { mode: "partitioned", partition_by: "id" },
  required_rights: [],
  indexes: [],
  refs: [],
  outbound_edges: [],
  transitions: {},
  state_schema: null,
  messages: {},
  subscribes: {},
  fixtures: [],
  ...overrides,
});

const spec = (provider: string, view: string): ExternalViewSpec => ({
  provider,
  view,
  doc: `${provider} ${view}`,
  taint_policy: "aggregate",
  params: obj({ id: str }, ["id"]),
  row: obj({ id: str }, ["id"]),
  sim_mock: [{ id: "n1" }],
});

describe("data repair cell/provider collision", () => {
  test("ambiguous bare target errors naming both; cell:pk repairs; provider-only routes", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "capcli-repair-collision-"));
    const store = openEngineStore(join(stateDir, "private", "capcli.db"), { kind: "bootstrap" });
    const repairedProviders: string[] = [];
    const supervisor: ServerSupervisor = {
      state_dir: stateDir,
      token: "test-token",
      projections: async () => [],
      query_route: async () => ({ items: [], pagination: { has_more: false, next_cursor: null }, read_epoch: 0, taint: "clean" }),
      repair: async (req) => {
        repairedProviders.push(req.provider);
        return { rebuilt: true, high_water_commit_seq: 7, quarantined_count: 0 };
      },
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
    const ctx: SurfaceContext = {
      mode: "local",
      workspace_dir: stateDir,
      state_dir: stateDir,
      store_path: join(stateDir, "private", "capcli.db"),
      is_tty: false,
      supervisor,
      pre_auth: {
        id: "perm_root",
        root_id: "root",
        principal: "human",
        taint: "clean",
        scope_key: "tenant",
        rights: ["*"],
        turn_budget: 100,
      },
    };
    try {
      initRuntimeMeta(
        store,
        "inst_repair_collision",
        JSON.stringify({
          env: "sim",
          profile: "embedded",
          servers: [
            {
              id: "graph",
              kind: "view",
              bin: "private/extensions/graph/entry.js",
              bin_sha256: "d".repeat(64),
              data_dir: "private/servers/graph",
              read_after_write: false,
              max_restart_attempts: 1,
            },
            {
              id: "search",
              kind: "view",
              bin: "private/extensions/search/entry.js",
              bin_sha256: "d".repeat(64),
              data_dir: "private/servers/search",
              read_after_write: false,
              max_restart_attempts: 1,
            },
          ],
          mirror_sync: false,
          topology_mode: "standalone",
          journal_archive_mode: "disabled",
          sim: { mode: "mock" },
          endpoints: {},
          vault: { backend: "plaintext" },
          max_workers: 2,
        }),
      );
      const sha = "b".repeat(64);
      const registry: RegistryJson = {
        bundle_sha256: sha,
        limits: DEFAULT_SYSTEM_LIMITS,
        blobs: DEFAULT_SYSTEM_BLOBS,
        cells: { graph: cellEntry({ retired: true }), search: cellEntry(), order: cellEntry() },
        views: {
          order: {
            key_col: "id",
            optional_params: [],
            fence_cols: [],
            volatile_cols: [],
            secret_cols: [],
            root_only: false,
            columns: [{ name: "id", type: "string", field_class: "key" }],
          },
        },
        resources: {
          order: {
            id: "order",
            http: {
              base_url_ref: "endpoint://order_api",
              auth: { type: "bearer", vault_ref: "vault://order/key" },
              rate_limit: { calls_per_min: 60, calls_per_month: 1000 },
            },
            operations: {},
            vault_refs: ["vault://order/key"],
          },
        },
        external_views: { "graph.impact": spec("graph", "impact"), "metrics.daily": spec("metrics", "daily") },
      };
      inImmediateTxn(store, (db) => {
        db.run(
          "INSERT INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, '', X'', 1000)",
          [sha, canonicalizeJcs(registry)],
        );
        db.run("UPDATE runtime_meta SET active_bundle_sha = ? WHERE id = 1", [sha]);
        db.run(
          "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, last_ts) VALUES ('graph', 'tenant', 'pk1', 1, 1, 'clean', '{}', 'quarantined', 1000)",
        );
      });
      const repairError = async (target: string): Promise<CapcliDomainError | null> => {
        try {
          await runDataVerb(store, ctx, "repair", target, { confirm: true });
          return null;
        } catch (err) {
          return err instanceof CapcliDomainError ? err : null;
        }
      };
      for (const target of ["graph", "search"]) {
        const err = await repairError(target);
        expect(err?.diagnostic.code).toBe(DiagCode.E_CONTRACT_VIOLATION);
        expect(err?.diagnostic.remedy).toContain(`cell ${target} and view provider ${target}`);
        expect(err?.diagnostic.remedy).toContain(`${target}:<partition_key>`);
        expect(err?.diagnostic.remedy).toContain("renaming the cell or the provider and re-applying");
      }
      expect(repairedProviders).toEqual([]);
      const cellRepair = await runDataVerb(store, ctx, "repair", "graph:pk1", { confirm: true });
      expect(cellRepair.data).toEqual({ cell_type: "graph", partition_key: "pk1" });
      const providerRepair = await runDataVerb(store, ctx, "repair", "metrics", {});
      expect(providerRepair.data["provider"]).toBe("metrics");
      expect(providerRepair.data["rebuilt"]).toBeTrue();
      expect(repairedProviders).toEqual(["metrics"]);
      const orderErr = await repairError("order");
      expect(orderErr?.diagnostic.remedy).toContain("missing partition key");
    } finally {
      store.close();
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
