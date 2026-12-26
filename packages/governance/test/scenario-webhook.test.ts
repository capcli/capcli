import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initRuntimeMeta, openEngineStore, withEngineDb } from "@capcli/engine";
import { type RegistryCellEntry, type ResourceSpec, type SchemaNode, parseSystemManifest } from "@capcli/protocol";
import { createScenarioHarness } from "../src/scenario-run.wire.js";
import type { ScenarioHarnessArtifacts } from "../src/verify.types.js";

const str: SchemaNode = { kind: "primitive", primitive: "string", meta: {} };

const cellEntry: RegistryCellEntry = {
  doc: "test cell",
  schema_ver: 1,
  concurrency: { mode: "partitioned", partition_by: "order_id" },
  required_rights: [],
  indexes: [],
  refs: [],
  outbound_edges: [],
  transitions: {},
  state_schema: null,
  messages: {
    stripe_webhook_captured: {
      require_clean: false,
      schema: {
        kind: "object",
        properties: { order_id: str },
        required: ["order_id"],
        additionalProperties: false,
        meta: {},
      },
    },
  },
  subscribes: {},
  fixtures: [],
};

const stripe: ResourceSpec = {
  id: "stripe",
  http: {
    base_url_ref: "endpoint://stripe",
    auth: { type: "bearer", vault_ref: "vault://stripe_sk" },
    rate_limit: { calls_per_min: 60, calls_per_month: 10_000 },
  },
  operations: {},
  webhook: {
    signature_header: "stripe-signature",
    scheme: "stripe_v1",
    vault_ref: "vault://stripe_whsec",
    tolerance_seconds: 300,
    target: "escrow_order.stripe_webhook_captured",
    scope_key_from: "$.data.object.metadata.scope_key",
    partition_key_from: "$.data.object.metadata.order_id",
    payload_map: { order_id: "$.data.object.metadata.order_id" },
  },
  vault_refs: ["vault://stripe_sk", "vault://stripe_whsec"],
};

const artifacts: ScenarioHarnessArtifacts = {
  systemManifest: parseSystemManifest(null),
  registryCells: { escrow_order: cellEntry },
  views: {},
  resources: { stripe },
  externalViews: {},
  cellManifests: {},
};

const instanceConfigJson = JSON.stringify({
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
});

describe("scenario injectWebhook dedup", () => {
  test("duplicate event id injects one signal; distinct event injects another", async () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-scenario-webhook-"));
    const store = openEngineStore({ dbPath: join(dir, "capcli.db"), policy: { kind: "bootstrap" } });
    try {
      initRuntimeMeta(store, "inst_test", instanceConfigJson);
      const harness = createScenarioHarness(store, dir, artifacts, "tenant_acme", 1_700_000_000_000);
      const body = (eventId: string) => ({
        id: eventId,
        created: 1_700_000_000,
        data: { object: { id: "pi_1", metadata: { scope_key: "tenant_acme", order_id: "ord_1" } } },
      });
      harness.injectWebhook("stripe", body("evt_1"));
      harness.injectWebhook("stripe", body("evt_1"));
      harness.injectWebhook("stripe", body("evt_2"));
      // Admission is async (vault.scan seam) and queued by the harness;
      // drain() flushes it in scenario runs, a macrotask suffices here.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const rows = withEngineDb(store, "ro", (db) =>
        db.all<{ readonly target: string; readonly idempotency_key: string }>(
          "SELECT target, idempotency_key FROM signals ORDER BY idempotency_key",
        ),
      );
      expect(rows.map((r) => r.idempotency_key)).toEqual(["wh:stripe:evt:evt_1", "wh:stripe:evt:evt_2"]);
      expect(rows.map((r) => r.target)).toEqual([
        "escrow_order:ord_1.stripe_webhook_captured",
        "escrow_order:ord_1.stripe_webhook_captured",
      ]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
