import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initRuntimeMeta, openEngineStore, withReadonlyViewDb } from "@capcli/engine";
import { createVaultCacheCore, writeVaultSecret } from "@capcli/io-server";
import {
  CapcliDomainError,
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type RegistryCellEntry,
  type RegistryJson,
  type ResourceSpec,
  type SchemaNode,
  canonicalizeJcs,
  parseSystemManifest,
} from "@capcli/protocol";
import { type SqliteSession, openSqliteDatabase } from "@capcli/runtime";
import { createScenarioHarness } from "../src/scenario.wire.js";
import type { ScenarioHarnessArtifacts } from "../src/verify.types.js";

const inImmediateTxn = (store: { readonly db_path: string }, fn: (db: SqliteSession) => void): void => {
  const db = openSqliteDatabase(store.db_path, { pragmas: { busyTimeoutMs: 500 } });
  try {
    db.session.transaction(() => fn(db.session));
  } finally {
    db.close();
  }
};

const secretSchema: SchemaNode = {
  kind: "object",
  properties: { token: { kind: "primitive", primitive: "string", meta: { secret: true } } },
  required: ["token"],
  additional_properties: false,
  meta: {},
};

const cellEntry: RegistryCellEntry = {
  doc: "order cell",
  schema_ver: 1,
  concurrency: { mode: "singleton" },
  required_rights: [],
  indexes: [],
  refs: [],
  outbound_edges: [],
  transitions: {},
  state_schema: secretSchema,
  messages: { capture: { schema: secretSchema, require_clean: true } },
  subscribes: {},
  fixtures: [],
};

const probe: ResourceSpec = {
  id: "probe",
  http: {
    base_url_ref: "endpoint://probe_api",
    auth: { type: "bearer", vault_ref: "vault://probe/key" },
    rate_limit: { calls_per_min: 600, calls_per_month: 10_000 },
  },
  operations: {},
  vault_refs: ["vault://probe/key"],
};

const WORKER_JS = `
for await (const chunk of process.stdin) void chunk;
process.stdout.write(JSON.stringify({ effects: [{ kind: "Mutate", mode: "set", next_state: { token: "stored" } }], logs: [] }));
`;

describe("scenario admission vault scan semantics", () => {
  test("emit admits a real vault secret in an @secret field; denial journal is schema-redacted; drain worker scan rejects", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "capcli-scenario-secret-"));
    const bundle_dir = join(stateDir, "bundle");
    mkdirSync(join(bundle_dir, "cells"), { recursive: true });
    writeFileSync(join(bundle_dir, "cells", "order.js"), WORKER_JS);
    const store = openEngineStore(join(stateDir, "private", "capcli.db"), { kind: "bootstrap" });
    try {
      initRuntimeMeta(
        store,
        "inst_scenario_secret",
        JSON.stringify({
          env: "sim",
          profile: "embedded",
          servers: [],
          mirror_sync: false,
          topology_mode: "standalone",
          journal_archive_mode: "disabled",
          sim: { mode: "mock" },
          endpoints: {},
          vault: { backend: "plaintext" },
          max_workers: 2,
        }),
      );
      const secret = "scenario-secret-value-1234567890";
      writeVaultSecret(stateDir, "vault://probe/key", secret, { backend: "plaintext" }, createVaultCacheCore());
      const sha = "a".repeat(64);
      const registry: RegistryJson = {
        bundle_sha256: sha,
        limits: DEFAULT_SYSTEM_LIMITS,
        blobs: DEFAULT_SYSTEM_BLOBS,
        cells: { order: cellEntry },
        views: {},
        resources: { probe },
      };
      inImmediateTxn(store, (db) => {
        db.run(
          "INSERT INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, '', X'', 1000)",
          [sha, canonicalizeJcs(registry)],
        );
        db.run("UPDATE runtime_meta SET active_bundle_sha = ? WHERE id = 1", [sha]);
      });
      const artifacts: ScenarioHarnessArtifacts = {
        system_manifest: parseSystemManifest(null),
        registry_cells: { order: cellEntry },
        views: {},
        resources: { probe },
        external_views: {},
        resource_owners: {},
        cell_manifests: {},
      };
      const harness = createScenarioHarness(store, bundle_dir, artifacts, "tenant", 1_700_000_000_000);
      let denialCode = "NO_ERROR";
      try {
        await harness.emitUntrusted("order.capture", { token: secret });
      } catch (err) {
        denialCode = err instanceof CapcliDomainError ? err.diagnostic.code : "RAW";
      }
      expect(denialCode).toBe(DiagCode.E_TAINT_REJECTED);
      const denial = withReadonlyViewDb(store, (db) =>
        db.get<{ readonly input_json: string }>("SELECT input_json FROM journal WHERE error_code = ?", [DiagCode.E_TAINT_REJECTED]),
      );
      expect(denial?.input_json).toContain("[REDACTED]");
      expect(denial?.input_json).not.toContain(secret);
      await harness.emit("order.capture", { token: secret });
      const queued = withReadonlyViewDb(store, (db) =>
        db.get<{ readonly status: string }>("SELECT status FROM signals WHERE target = 'order.capture'"),
      );
      expect(queued?.status).toBe("queued");
      let drainCode = "NO_ERROR";
      try {
        await harness.drain();
      } catch (err) {
        drainCode = err instanceof CapcliDomainError ? err.diagnostic.code : "RAW";
      }
      expect(drainCode).toBe(DiagCode.E_SECRET_LEAK);
      const after = withReadonlyViewDb(store, (db) => ({
        journal: db.all<{ readonly error_code: string | null; readonly input_json: string }>(
          "SELECT error_code, input_json FROM journal ORDER BY seq",
        ),
        signals: db.all<{ readonly status: string }>("SELECT status FROM signals"),
        cells: db.all<{ readonly cell_type: string }>("SELECT cell_type FROM cells"),
      }));
      expect(after.journal.every((row) => !row.input_json.includes(secret))).toBeTrue();
      expect(after.signals.every((row) => row.status !== "committed")).toBeTrue();
      expect(after.cells).toEqual([]);
    } finally {
      store.close();
      rmSync(stateDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
