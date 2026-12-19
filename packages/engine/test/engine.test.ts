import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveTurnUuid, canonicalizeJcs } from "@capcli/sdk";
import type { EngineStoreHandle, SchemaNode } from "@capcli/protocol";
import {
  buildClaimedTurnContextCore,
  assertSignalEffectsAllowedCore,
  deriveRequiredRightCore,
} from "../src/dispatch.core";
import { buildCoreSchemaDdlCore, buildJournalIndexDdlCore } from "../src/store.core";
import { openEngineDbAdapter, withEngineDb, inImmediateTxn } from "../src/sqlite-pool.adapter";
import {
  claimNextSignalsAdapter,
  insertSignalInTxn,
  insertDeniedJournalAdapter,
  readJournalByCorrAdapter,
} from "../src/sqlite-signals.adapter";
import { readIoOutboxItemAdapter } from "../src/sqlite-outbox.adapter";
import { redactSecrets } from "../src/privacy.core";
import { writeFileAtomicAdapter } from "../src/fs-safe.adapter";
import type { SignalRow, JournalInsert } from "../src/store.types";
import type { SqlScalar } from "../src/sqlite-row.core";

const tmpRoots: string[] = [];

const makeStore = (label: string): EngineStoreHandle => {
  const dir = mkdtempSync(join(tmpdir(), `capcli-engine-${label}-`));
  tmpRoots.push(dir);
  const store = openEngineDbAdapter(join(dir, "capcli.db"));
  for (const ddl of buildCoreSchemaDdlCore()) withEngineDb(store, "rw", (db) => void db.exec(ddl));
  for (const ddl of buildJournalIndexDdlCore()) withEngineDb(store, "rw", (db) => void db.exec(ddl));
  withEngineDb(store, "rw", (db) =>
    db.run("INSERT INTO runtime_meta (id, instance_id, instance_config_json) VALUES (1, 'itest', '{}')"),
  );
  return store;
};

afterAll(() => {
  for (const dir of tmpRoots) rmSync(dir, { recursive: true, force: true });
});

const syntheticSignal = (overrides: Partial<SignalRow> & { readonly id: string }): SignalRow => ({
  target: `${overrides.id}.go`,
  target_cell: null,
  payload_ref: "payload://p",
  permit_id: "perm_1",
  root_id: "perm_root",
  scope_key: "s1",
  corr_id: "corr_1",
  causation_id: null,
  cancel_key: null,
  deliver_at: 1_000,
  idempotency_key: `idem_${overrides.id}`,
  priority: "WORK",
  schema_ver: 1,
  precondition_json: null,
  taint: "clean",
  status: "queued",
  leased_until: null,
  attempts: 0,
  audit_meta_json: null,
  ...overrides,
});

const sha64 = "a".repeat(64);

const registryWithSubscriber = (): string =>
  canonicalizeJcs({
    bundle_sha256: sha64,
    cells: {
      subscriber: {
        schema_ver: 3,
        concurrency: { mode: "singleton" },
        required_rights: [],
        state_schema: null,
        transitions: {},
        messages: {},
        subscribes: {
          "topic.order.created": { schema: { kind: "primitive", primitive: "string" }, require_clean: true },
        },
        prefetch: {},
      },
    },
    views: {},
    resources: {},
  });

const journalInsert = (overrides: Partial<JournalInsert> & { readonly turn_id: string; readonly corr_id: string }): JournalInsert => ({
  signal_id: "sig_1",
  target: "order.create",
  cell_type: "order",
  partition_key: "_singleton",
  scope_key: "s1",
  permit_id: "perm_1",
  audit_meta_json: null,
  input_json: '{"value":1}',
  pre_state_json: null,
  prefetched_json: null,
  ctx_ts: 1_000,
  outcome: "denied",
  duration_ms: 1,
  attempts: 1,
  budget_spent: 0,
  error_code: "E_PERMISSION_DENIED",
  state_diff_json: null,
  effects_json: "[]",
  logs_json: "[]",
  ingest_ts: 1_000,
  ...overrides,
});

describe("topic fan-out dispatch", () => {
  test("topic signal resolves subscribe spec via target_cell, not cell messages", () => {
    const signal = syntheticSignal({ id: "sig_topic", target: "topic.order.created", target_cell: "subscriber", taint: "untrusted" });
    const ctx = buildClaimedTurnContextCore(
      signal,
      null,
      { cell: null, permit: null, rootPermit: null, corrTurnCount: 0, registryJson: registryWithSubscriber() },
      { max_attempts: 3, max_call_egress_bytes: 65_536 },
    );
    expect(ctx.requireClean).toBe(true);
    expect(ctx.cellMode).toBe("partitioned");
    expect(ctx.partitionKey).toBe("");
    expect(ctx.inputSchema).toEqual({ kind: "primitive", primitive: "string", meta: {} });
    expect(ctx.topicSubscribers["topic.order.created"]).toEqual(["subscriber"]);
    expect(ctx.cellSchemaVers["subscriber"]).toBe(3);
    expect(ctx.requiredRights).toEqual([]);
  });
});

describe("claim filters unhealthy cells", () => {
  test("quarantined/paused/retired cell signals are not claimed", () => {
    const store = makeStore("claim");
    inImmediateTxn(store, (db) => {
      for (const [type, status] of [
        ["c_ok", "active"],
        ["c_quar", "quarantined"],
        ["c_pause", "paused"],
        ["c_ret", "retired"],
      ] as const) {
        db.run(
          "INSERT INTO cells (cell_type, scope_key, partition_key, schema_ver, state_epoch, taint, json_state, status, paused_until, retired_at, deleted_at, last_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)",
          [type, "s1", "_singleton", 1, 1, "clean", "{}", status, 1_000],
        );
        insertSignalInTxn(db, syntheticSignal({ id: `sig_${type}`, target: `${type}.go` }));
      }
    });
    const claimed = claimNextSignalsAdapter(store, 2_000, 10, 1_500);
    const ids = claimed.map((s) => s.id).sort();
    expect(ids).toEqual(["sig_c_ok"]);
    store.close();
  });
});

describe("io quota self-exclusion", () => {
  test("current outboxId is excluded from counts", () => {
    const store = makeStore("quota");
    inImmediateTxn(store, (db) => {
      const insert = db.query<Record<string, SqlScalar>, [string, string, string, string, number, number]>(
        "INSERT INTO io_outbox (id, signal_id, permit_id, resource_id, op, scope_key, req_json, reply_to, idempotency_key, deliver_at, attempts, status, created_at) VALUES (?, ?, 'perm_1', ?, 'get', 's1', '{}', 'reply', ?, ?, 0, 'pending', ?)",
      );
      insert.run("io_a", "sig_a", "r1", `idem_a_${1}`, 1_000, 1_000);
      insert.run("io_b", "sig_b", "r1", "idem_b", 1_000, 1_000);
      insert.run("io_c", "sig_c", "r1", "idem_c", 1_000, 1_000 - 120_000);
      insert.run("io_d", "sig_d", "r2", "idem_d", 1_000, 1_000);
    });
    const rec = readIoOutboxItemAdapter(store, "io_a", 1_000);
    expect(rec.row.id).toBe("io_a");
    expect(rec.permitId).toBe("perm_1");
    expect(rec.minCount).toBe(1);
    expect(rec.monthCount).toBe(2);
    store.close();
  });
});

describe("admission deny path atomicity", () => {
  test("deny journals, inserts nothing, bumps write_seq", () => {
    const store = makeStore("deny");
    insertDeniedJournalAdapter(store, journalInsert({ turn_id: "turn_deny_1", corr_id: "corr_deny" }));
    const rows = readJournalByCorrAdapter(store, "corr_deny");
    expect(rows.length).toBe(1);
    expect(rows[0]?.outcome).toBe("denied");
    expect(rows[0]?.error_code).toBe("E_PERMISSION_DENIED");
    const seq = withEngineDb(store, "ro", (db) =>
      db.query<{ write_seq: number }, []>("SELECT write_seq FROM runtime_meta WHERE id = 1").get(),
    );
    expect(seq?.write_seq).toBe(1);
    store.close();
  });
});

describe("cell rights enforcement", () => {
  test("empty required_rights denies Send and Io", () => {
    const sendRight = deriveRequiredRightCore("other.msg");
    expect(sendRight).toBe("emit:other.msg");
    expect(() => assertSignalEffectsAllowedCore([{ kind: "Send", target: "other.msg", payload: 1 }], "singleton", [])).toThrow();
    expect(() =>
      assertSignalEffectsAllowedCore([{ kind: "Send", target: "other.msg", payload: 1 }], "singleton", [sendRight]),
    ).not.toThrow();
    expect(() =>
      assertSignalEffectsAllowedCore([{ kind: "Io", resource_id: "r1", op: "get", request: 1, reply_to: "topic.reply" }], "singleton", []),
    ).toThrow();
    expect(() =>
      assertSignalEffectsAllowedCore([{ kind: "Io", resource_id: "r1", op: "get", request: 1, reply_to: "topic.reply" }], "singleton", [
        "io:r1.get",
      ]),
    ).not.toThrow();
  });
});

describe("journal secret redaction", () => {
  test("secret-marked schema fields are removed", () => {
    const schema: SchemaNode = {
      kind: "object",
      properties: {
        name: { kind: "primitive", primitive: "string", meta: {} },
        api_key: { kind: "primitive", primitive: "string", meta: { secret: true } },
        nested: {
          kind: "object",
          properties: { token: { kind: "primitive", primitive: "string", meta: { secret: true } } },
          required: ["token"],
          additionalProperties: false,
          meta: {},
        },
      },
      required: ["name", "api_key", "nested"],
      additionalProperties: false,
      meta: {},
    };
    const out = redactSecrets({ name: "ok", api_key: "supersecret", nested: { token: "tok123456" } }, schema);
    expect(out).toEqual({ name: "ok", api_key: "[REDACTED]", nested: { token: "[REDACTED]" } });
  });
});

describe("deterministic ids and atomic writer", () => {
  test("deriveTurnUuid is deterministic and input-sensitive", () => {
    const a1 = deriveTurnUuid("perm_1", "sig_1", 0);
    const a2 = deriveTurnUuid("perm_1", "sig_1", 0);
    const b = deriveTurnUuid("perm_1", "sig_2", 0);
    const c = deriveTurnUuid("perm_1", "sig_1", 1);
    expect(a1).toBe(a2);
    expect(a1).not.toBe(b);
    expect(a1).not.toBe(c);
    expect(a1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test("writeFileAtomicAdapter refuses non-regular overwrite", () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-engine-write-"));
    tmpRoots.push(dir);
    const existing = join(dir, "existing.txt");
    writeFileSync(existing, "keep");
    const link = join(dir, "link.txt");
    symlinkSync(existing, link);
    expect(() => writeFileAtomicAdapter(link, new TextEncoder().encode("evil"))).toThrow();
    expect(readText(existing)).toBe("keep");
    writeFileAtomicAdapter(join(dir, "fresh.txt"), new TextEncoder().encode("ok"));
    expect(readText(join(dir, "fresh.txt"))).toBe("ok");
  });
});

const readText = (filePath: string): string => readFileSync(filePath, "utf8");
