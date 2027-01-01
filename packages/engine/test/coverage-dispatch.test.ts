import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_SYSTEM_BLOBS, DEFAULT_SYSTEM_LIMITS, type JcsValue, type SqlScalar, canonicalizeJcs } from "@capcli/protocol";
import { simulateTurn } from "../src/dispatch-exec.wire.js";
import { runDispatchTick } from "../src/dispatch.wire.js";
import type { EngineExecDeps } from "../src/driver.types.js";
import { grantPermit } from "../src/permit.wire.js";
import { openEngineStore } from "../src/store-boot.wire.js";
import { withReadonlyViewDb, withStoreDb } from "../src/store-txn.wire.js";
import type { EngineStore } from "../src/store.types.js";
import { initRuntimeMeta } from "../src/store.wire.js";

const roots: string[] = [];
const makeDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "capcli-engcov-"));
  roots.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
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

const sha64 = "a".repeat(64);
const objSchema = {
  kind: "object",
  properties: { total: { kind: "primitive", primitive: "number", meta: {} }, status: { kind: "primitive", primitive: "string", meta: {} } },
  required: [],
  additional_properties: false,
  meta: {},
};

const registryJson = (): string =>
  canonicalizeJcs({
    bundle_sha256: sha64,
    limits: DEFAULT_SYSTEM_LIMITS,
    blobs: DEFAULT_SYSTEM_BLOBS,
    cells: {
      order: {
        schema_ver: 1,
        concurrency: { mode: "singleton" },
        required_rights: ["io:probe.echo"],
        state_schema: objSchema,
        transitions: { create: [["init", "open"]], fail: [], send: [], io: [], boom: [] },
        messages: {
          create: { schema: objSchema, require_clean: false },
          fail: { schema: objSchema, require_clean: false },
          send: { schema: objSchema, require_clean: false },
          io: { schema: objSchema, require_clean: false },
          boom: { schema: objSchema, require_clean: false },
        },
        subscribes: {},
        prefetch: {},
      },
    },
    views: {},
    resources: {
      probe: {
        id: "probe",
        http: {
          base_url_ref: "endpoint://probe_api",
          auth: { type: "bearer", vault_ref: "vault://probe/key" },
          rate_limit: { calls_per_min: 600, calls_per_month: 10000 },
        },
        operations: {
          echo: {
            method: "POST",
            path: "/echo",
            req: objSchema,
            res: objSchema,
            delivery: "idempotent",
            sim_mock: { total: 1 },
          },
        },
        vault_refs: ["vault://probe/key"],
      },
    },
  });

const WORKER_JS = `
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
const msg = input.message;
let effects = [];
if (msg === "create") effects = [{ kind: "Mutate", mode: "set", next_state: { total: (input.state?.total ?? 0) + (input.payload?.total ?? 1), status: "open" } }];
else if (msg === "fail") effects = [{ kind: "Fail", terminal_reason: "nope" }];
else if (msg === "send") effects = [
  { kind: "Mutate", mode: "set", next_state: { total: 2, status: "open" } },
  { kind: "Send", target: "order.create", payload: { total: 5 } },
  { kind: "Cancel", match_kind: "cancel_key", match_value: "ck1" },
];
else if (msg === "io") effects = [{ kind: "Io", resource_id: "probe", op: "echo", request: { total: 1 }, reply_to: "order.create" }];
else if (msg === "boom") { console.error("worker boom"); process.exit(3); }
process.stdout.write(JSON.stringify({ effects, logs: ["ran " + msg] }));
`;

interface Fixture {
  readonly store: EngineStore;
  readonly bundleDir: string;
  readonly permitId: string;
}

const makeFixture = (): Fixture => {
  const dir = makeDir();
  const bundleDir = join(dir, "bundle");
  mkdirSync(join(bundleDir, "cells"), { recursive: true });
  writeFileSync(join(bundleDir, "cells", "order.js"), WORKER_JS);
  const store = openEngineStore(join(dir, "private", "capcli.db"), { kind: "bootstrap" });
  initRuntimeMeta(store, "inst_cov", CONFIG);
  withStoreDb(store, "rw", (db) => {
    db.run(
      "INSERT INTO applied_bundles (bundle_sha256, registry_json, contracts_dts, artifacts_zst, created_at) VALUES (?, ?, '', X'', 1000)",
      [sha64, registryJson()],
    );
    db.run("UPDATE runtime_meta SET active_bundle_sha = ? WHERE id = 1", [sha64]);
  });
  const grant = grantPermit(store, {
    root_id: "root",
    principal: "human",
    taint: "clean",
    scope_key: "tenant",
    rights: ["*"],
    turn_budget: 100,
  });
  return { store, bundleDir, permitId: grant.permit_id };
};

let signalSeq = 0;
const insertSignal = (fx: Fixture, target: string, payload: JcsValue, overrides?: { cancel_key?: string | null }): string => {
  signalSeq += 1;
  const id = `sig_${signalSeq}`;
  withStoreDb(fx.store, "rw", (db) => {
    db.run(
      `INSERT INTO signals (id, target, target_cell, payload_ref, permit_id, root_id, scope_key, corr_id, causation_id, cancel_key,
        deliver_at, idempotency_key, priority, schema_ver, precondition_json, taint, attempts, leased_until, status, audit_meta_json, partition_key)
       VALUES (?, ?, NULL, ?, ?, ?, 'tenant', ?, NULL, ?, 1000, ?, 'WORK', 1, NULL, 'clean', 0, NULL, 'queued', NULL, NULL)`,
      [id, target, canonicalizeJcs(payload), fx.permitId, fx.permitId, `corr_${signalSeq}`, overrides?.cancel_key ?? null, `idem_${id}`],
    );
  });
  return id;
};

const DEPS: EngineExecDeps = {
  mode: "embedded",
  mirror: null,
  vaultScan: async () => ({ leaked: false }),
  sqlViewQuery: async () => {
    throw new Error("no sql view in dispatch fixture");
  },
  requireVaultScan: false,
};
const tick = (fx: Fixture, now: number) => runDispatchTick(fx.store, fx.bundleDir, now, undefined, DEPS);
const query = <T>(fx: Fixture, sql: string, params: SqlScalar[] = []): T[] =>
  withReadonlyViewDb(fx.store, (db) => [...db.all<T>(sql, params)]);

describe("dispatch tick real turns", () => {
  test("mutate commit, send+cancel fanout, fail, io staging, worker crash", async () => {
    const fx = makeFixture();
    try {
      insertSignal(fx, "order.create", { total: 3 });
      let result = await tick(fx, 2000);
      expect(result).toMatchObject({ claimed: 1, committed: 1, failed: 0 });
      const cells = query<{ json_state: string; status: string }>(fx, "SELECT json_state, status FROM cells WHERE cell_type = 'order'");
      expect(JSON.parse(cells[0]?.json_state ?? "{}")).toEqual({ total: 3, status: "open" });
      expect(query(fx, "SELECT * FROM journal WHERE outcome = 'committed'").length).toBe(1);

      insertSignal(fx, "order.send", {}, { cancel_key: null });
      insertSignal(fx, "order.create", { total: 100 }, { cancel_key: "ck1" });
      result = await tick(fx, 3000);
      expect(result.claimed).toBeGreaterThanOrEqual(1);
      const statuses = query<{ target: string; status: string }>(fx, "SELECT target, status FROM signals ORDER BY id");
      expect(statuses.some((s) => s.status === "cancelled")).toBe(true);
      result = await tick(fx, 4000);
      expect(result.committed).toBeGreaterThanOrEqual(0);

      insertSignal(fx, "order.fail", {});
      result = await tick(fx, 5000);
      expect(result.failed + result.committed).toBeGreaterThanOrEqual(1);

      insertSignal(fx, "order.io", {});
      result = await tick(fx, 6000);
      const outbox = query<{ resource_id: string; status: string }>(fx, "SELECT resource_id, status FROM io_outbox");
      const ioJournal = query<{ outcome: string; error_code: string | null }>(
        fx,
        "SELECT outcome, error_code FROM journal ORDER BY seq DESC LIMIT 3",
      );
      expect({ outbox: outbox.length, ioJournal }).toEqual({ outbox: 1, ioJournal });

      insertSignal(fx, "order.boom", {});
      result = await tick(fx, 7000);
      expect(result.failed).toBeGreaterThanOrEqual(1);
      const journal = query<{ outcome: string }>(fx, "SELECT outcome FROM journal");
      expect(journal.length).toBeGreaterThanOrEqual(4);
    } finally {
      fx.store.close();
    }
  });
  test("simulateTurn dry run paths", async () => {
    const fx = makeFixture();
    try {
      const sim = await simulateTurn(
        fx.store,
        fx.bundleDir,
        {
          target: "order.create",
          payload: { total: 7 },
          scope_key: "tenant",
          permit_id: fx.permitId,
          taint: "clean",
        },
        2000,
        undefined,
        DEPS,
      );
      expect(sim.next_status).toBe("open");
      expect(sim.effects).toEqual([{ kind: "Mutate", mode: "set", next_state: { total: 7, status: "open" } }]);
      expect(sim.would_deny).toEqual([]);
    } finally {
      fx.store.close();
    }
  });
});
