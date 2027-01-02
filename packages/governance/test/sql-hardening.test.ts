import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initRuntimeMeta, openEngineStore, withReadonlyViewDb } from "@capcli/engine";
import type { SchemaNode } from "@capcli/protocol";
import { buildViewDefinition } from "@capcli/protocol";
import { type SqliteSession, openSqliteDatabase } from "@capcli/runtime";
import { executeViewQuery } from "@capcli/sql-view-server";
import { SQL_TABLES } from "../src/sql-parse.core.js";
import { proveViewEntryWithRefsCore } from "../src/sql-proof.core.js";

const inImmediateTxn = (store: { readonly db_path: string }, fn: (db: SqliteSession) => void): void => {
  const db = openSqliteDatabase(store.db_path, { pragmas: { busyTimeoutMs: 500 } });
  try {
    db.session.transaction(() => fn(db.session));
  } finally {
    db.close();
  }
};

const prim = (primitive: "string" | "int" | "boolean"): SchemaNode => ({ kind: "primitive", primitive, meta: {} });
const obj = (properties: Readonly<Record<string, SchemaNode>>): SchemaNode => ({
  kind: "object",
  properties,
  required: Object.keys(properties),
  additional_properties: false,
  meta: {},
});

const stateSchemas: Readonly<Record<string, SchemaNode>> = {
  order: obj({
    blocked: prim("boolean"),
    tier: prim("string"),
    token: { kind: "primitive", primitive: "string", meta: { secret: true } },
    vault: obj({ pin: { kind: "primitive", primitive: "string", meta: { secret: true } } }),
  }),
  buyer_profile: obj({ blocked: prim("boolean"), manual_review: prim("boolean"), tier: prim("string") }),
  escrow_order: obj({
    approval_gate: prim("string"),
    status: prim("string"),
    buyer: obj({ account_id: prim("string") }),
    escrow: obj({ gross_cents: prim("int") }),
  }),
  risk_policy: obj({ high_value_cents: prim("int"), freeze_captures: prim("boolean") }),
};

const SIGNALS_SQL =
  "SELECT id AS id, status AS status FROM signals WHERE (:cursor IS NULL OR id > :cursor) AND scope_key = :scope_key ORDER BY id ASC LIMIT :limit";
const PENDING_SQL =
  "SELECT id AS id, status AS status FROM pending_applies WHERE (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit";
const PENDING_CTE_SQL =
  "WITH p AS (SELECT id AS id, status AS status FROM pending_applies) SELECT id, status FROM p WHERE (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit";
const PENDING_SUB_SQL =
  "SELECT id, status FROM (SELECT id AS id, status AS status FROM pending_applies) AS p WHERE (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit";
const LITERAL_SQL =
  "SELECT id AS id, (status || ':limit') AS tag FROM signals WHERE (:cursor IS NULL OR id > :cursor) AND scope_key = :scope_key AND status != 'it''s :scope_key' ORDER BY id ASC LIMIT :limit";
const JOIN_SQL =
  "SELECT s.id AS id, c.partition_key AS partition_key FROM signals AS s INNER JOIN cells AS c ON c.partition_key = s.id WHERE (:cursor IS NULL OR s.id > :cursor) AND s.scope_key = :scope_key AND c.scope_key = :scope_key ORDER BY id ASC LIMIT :limit";
const GROUP_SQL =
  "SELECT status AS status, COUNT(*) AS runs FROM signals WHERE (:cursor IS NULL OR status > :cursor) AND scope_key = :scope_key GROUP BY status HAVING runs >= 1 ORDER BY status ASC LIMIT :limit";
const CASE_SQL =
  "SELECT id AS id, CASE WHEN attempts > 2 THEN 'hot' ELSE 'cold' END AS heat FROM signals WHERE (:cursor IS NULL OR id > :cursor) AND scope_key = :scope_key AND status IN ('queued', 'leased') AND target LIKE 'order%' ORDER BY id ASC LIMIT :limit";

const escrowView = (name: string): string => readFileSync(join(import.meta.dir, "../../../examples/escrow-system/views", name), "utf8");

const corpus: readonly { readonly id: string; readonly sql: string; readonly rootOnly: boolean }[] = [
  { id: "v_signals", sql: SIGNALS_SQL, rootOnly: false },
  { id: "my_pending", sql: PENDING_SQL, rootOnly: true },
  { id: "v_pending_cte", sql: PENDING_CTE_SQL, rootOnly: true },
  { id: "v_pending_sub", sql: PENDING_SUB_SQL, rootOnly: true },
  { id: "v_literal", sql: LITERAL_SQL, rootOnly: false },
  { id: "v_join", sql: JOIN_SQL, rootOnly: false },
  { id: "v_group", sql: GROUP_SQL, rootOnly: false },
  { id: "v_case", sql: CASE_SQL, rootOnly: false },
  { id: "buyer_risk_profile", sql: escrowView("buyer_risk_profile.sql"), rootOnly: false },
  { id: "escrow_queue", sql: escrowView("escrow_queue.sql"), rootOnly: false },
  { id: "risk_policy_current", sql: escrowView("risk_policy_current.sql"), rootOnly: false },
];

const sqliteType = (type: string): string => {
  if (type === "int" || type === "boolean") return "INTEGER";
  return type === "number" ? "REAL" : "TEXT";
};

const proofDb = (): Database => {
  const db = new Database(":memory:");
  for (const [table, cols] of Object.entries(SQL_TABLES)) {
    const defs = Object.entries(cols)
      .map(([col, type]) => `${col} ${sqliteType(type)}`)
      .join(", ");
    db.run(`CREATE TABLE ${table} (${defs})`);
  }
  return db;
};

describe("sql prover canonical emission differential", () => {
  test("every corpus view proves, prepares in bun:sqlite, and columns match the registry entry", () => {
    const db = proofDb();
    for (const view of corpus) {
      const proven = proveViewEntryWithRefsCore(view.id, view.sql, stateSchemas).entry;
      expect(proven.root_only).toBe(view.rootOnly);
      const stmt = db.prepare(proven.canonical_sql);
      expect(stmt.columnNames).toEqual(proven.columns.map((c) => c.name));
      const reproven = proveViewEntryWithRefsCore(view.id, proven.canonical_sql, stateSchemas).entry;
      expect(reproven.canonical_sql).toBe(proven.canonical_sql);
      expect(reproven.root_only).toBe(view.rootOnly);
    }
    db.close();
  });

  test("canonical emission lowercases params and re-escapes literals", () => {
    const sql =
      "SELECT id AS id FROM signals WHERE (:CURSOR IS NULL OR id > :CURSOR) AND scope_key = :SCOPE_KEY AND status != 'it''s' ORDER BY id ASC LIMIT :LIMIT";
    const proven = proveViewEntryWithRefsCore("v_upper", sql, stateSchemas).entry;
    expect(proven.canonical_sql).toContain(":scope_key");
    expect(proven.canonical_sql).toContain("'it''s'");
    expect(proven.canonical_sql).not.toContain(":SCOPE_KEY");
  });

  test("NBSP and unicode whitespace are rejected by the lexer", () => {
    const sql = SIGNALS_SQL.replace("SELECT id", "SELECT\u00a0id");
    expect(() => proveViewEntryWithRefsCore("v_nbsp", sql, stateSchemas).entry).toThrow("unicode whitespace forbidden");
  });

  test("whole-column projection of JSON payload columns is denied", () => {
    const denied = [
      "SELECT partition_key AS id, json_state AS json_state FROM cells WHERE scope_key = :scope_key AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY id ASC LIMIT :limit",
      "SELECT id AS id, payload_ref AS payload_ref FROM signals WHERE scope_key = :scope_key AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
      "SELECT id AS id, req_json AS req_json FROM io_outbox WHERE scope_key = :scope_key AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
      "SELECT turn_id AS turn_id, input_json AS input_json FROM journal WHERE scope_key = :scope_key AND (:cursor IS NULL OR turn_id > :cursor) ORDER BY turn_id ASC LIMIT :limit",
      "SELECT turn_id AS turn_id, pre_state_json AS pre_state_json FROM journal WHERE scope_key = :scope_key AND (:cursor IS NULL OR turn_id > :cursor) ORDER BY turn_id ASC LIMIT :limit",
      "SELECT turn_id AS turn_id, audit_meta_json AS audit_meta_json FROM journal WHERE scope_key = :scope_key AND (:cursor IS NULL OR turn_id > :cursor) ORDER BY turn_id ASC LIMIT :limit",
      "SELECT id AS id, precondition_json AS precondition_json FROM signals WHERE scope_key = :scope_key AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
      "SELECT id AS id, CAST(payload_ref AS TEXT) AS payload FROM signals WHERE scope_key = :scope_key AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
      "SELECT turn_id AS turn_id, json_extract(audit_meta_json, '$.session_id') AS session_id FROM journal WHERE scope_key = :scope_key AND (:cursor IS NULL OR turn_id > :cursor) ORDER BY turn_id ASC LIMIT :limit",
    ];
    for (const sql of denied) {
      expect(() => proveViewEntryWithRefsCore("v_whole_json", sql, stateSchemas).entry).toThrow("whole-column use of");
    }
  });

  test("json_extract on checked json_state paths still proves", () => {
    const sql =
      "-- @cell order\n-- @key account_id\nSELECT partition_key AS account_id, json_extract(json_state, '$.tier') AS tier FROM cells WHERE cell_type = 'order' AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY account_id ASC LIMIT :limit";
    expect(proveViewEntryWithRefsCore("v_tier", sql, stateSchemas).entry.key_col).toBe("account_id");
  });
});

describe("sql prover adversarial rejection", () => {
  const cellsView = (proj: string, where = "cell_type = 'order'"): string =>
    `-- @cell order\n-- @key account_id\nSELECT partition_key AS account_id, ${proj} FROM cells WHERE ${where} AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY account_id ASC LIMIT :limit`;
  const denied: readonly (readonly [string, string])[] = [
    ["secret direct", cellsView("json_extract(json_state, '$.token') AS token")],
    ["secret nested parent", cellsView("json_extract(json_state, '$.vault') AS vault")],
    ["secret nested leaf", cellsView("json_extract(json_state, '$.vault.pin') AS pin")],
    ["secret via case", cellsView("CASE WHEN blocked = 1 THEN json_extract(json_state, '$.token') ELSE 'x' END AS token")],
    ["secret via concat", cellsView("(json_extract(json_state, '$.token') || '') AS token")],
    ["secret uppercase func", cellsView("JSON_EXTRACT(json_state, '$.token') AS token")],
    ["secret mixed case column", cellsView("Json_Extract(JSON_STATE, '$.token') AS token")],
    ["secret escaped path", cellsView("json_extract(json_state, '$.tok''en') AS token")],
    ["secret double-quoted ident", cellsView("json_extract(\"json_state\", '$.token') AS token")],
    ["secret backtick ident", cellsView("json_extract(`json_state`, '$.token') AS token")],
    ["secret bracket ident", cellsView("json_extract([json_state], '$.token') AS token")],
    ["secret comment-obfuscated", cellsView("json_extract/**/ (json_state, '$.token') AS token")],
    [
      "secret via cte",
      "-- @cell order\n-- @key account_id\nWITH t AS (SELECT partition_key AS account_id, json_extract(json_state, '$.token') AS token FROM cells WHERE cell_type = 'order' AND (:scope_key = '*' OR scope_key = :scope_key)) SELECT account_id, token FROM t WHERE (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR account_id > :cursor) ORDER BY account_id ASC LIMIT :limit",
    ],
    [
      "secret via subquery",
      "-- @cell order\n-- @key account_id\nSELECT account_id, token FROM (SELECT partition_key AS account_id, json_extract(json_state, '$.token') AS token FROM cells WHERE cell_type = 'order' AND (:scope_key = '*' OR scope_key = :scope_key)) AS t WHERE (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR account_id > :cursor) ORDER BY account_id ASC LIMIT :limit",
    ],
    ["whole json via alias", cellsView("json_state AS state")],
    ["whole json via cast", cellsView("CAST(json_state AS TEXT) AS state")],
    ["whole json via concat", cellsView("(json_state || '') AS state")],
    ["whole json via case", cellsView("CASE WHEN blocked = 1 THEN json_state ELSE '{}' END AS state")],
    [
      "star projection",
      "SELECT * FROM signals WHERE scope_key = :scope_key AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
    ],
    [
      "qualified star",
      "SELECT signals.* FROM signals WHERE scope_key = :scope_key AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
    ],
    ["scope guard missing", "SELECT id AS id FROM signals WHERE (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit"],
    [
      "scope guard only in or branch",
      "SELECT id AS id FROM signals WHERE (:cursor IS NULL OR id > :cursor) AND (scope_key = :scope_key OR status = 'queued') ORDER BY id ASC LIMIT :limit",
    ],
    [
      "scope literal",
      "SELECT id AS id FROM signals WHERE (:cursor IS NULL OR id > :cursor) AND scope_key = 'tenant_a' ORDER BY id ASC LIMIT :limit",
    ],
    [
      "scope star only",
      "SELECT id AS id FROM signals WHERE (:cursor IS NULL OR id > :cursor) AND :scope_key = '*' ORDER BY id ASC LIMIT :limit",
    ],
    [
      "scope param in literal only",
      "SELECT id AS id FROM signals WHERE (:cursor IS NULL OR id > :cursor) AND status != ':scope_key' ORDER BY id ASC LIMIT :limit",
    ],
    [
      "scope guard wrong join alias",
      "SELECT s.id AS id FROM signals AS s INNER JOIN cells AS c ON c.partition_key = s.id WHERE (:cursor IS NULL OR s.id > :cursor) AND c.scope_key = :scope_key ORDER BY id ASC LIMIT :limit",
    ],
    ["multi statement select", `${SIGNALS_SQL}; SELECT id FROM signals`],
    ["multi statement drop", `${SIGNALS_SQL}; DROP TABLE signals`],
    ["multi statement comment separated", `${SIGNALS_SQL} /*x*/; DELETE FROM signals`],
    ["missing limit", "SELECT id AS id FROM signals WHERE (:cursor IS NULL OR id > :cursor) AND scope_key = :scope_key ORDER BY id ASC"],
    [
      "literal limit",
      "SELECT id AS id FROM signals WHERE (:cursor IS NULL OR id > :cursor) AND scope_key = :scope_key ORDER BY id ASC LIMIT 10",
    ],
    [
      "wrong limit param",
      "SELECT id AS id FROM signals WHERE (:cursor IS NULL OR id > :cursor) AND scope_key = :scope_key ORDER BY id ASC LIMIT :other",
    ],
    [
      "limit only in cte",
      "WITH t AS (SELECT id AS id FROM signals WHERE scope_key = :scope_key LIMIT :limit) SELECT id FROM t WHERE (:cursor IS NULL OR id > :cursor) ORDER BY id ASC",
    ],
    [
      "union",
      "SELECT id AS id FROM signals WHERE scope_key = :scope_key AND (:cursor IS NULL OR id > :cursor) UNION SELECT id AS id FROM signals WHERE scope_key = :scope_key ORDER BY id ASC LIMIT :limit",
    ],
    [
      "scalar subquery",
      "SELECT id AS id, (SELECT status FROM signals) AS status FROM signals WHERE scope_key = :scope_key AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
    ],
    [
      "forbidden function",
      "SELECT id AS id, randomblob(4) AS blob FROM signals WHERE scope_key = :scope_key AND (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit",
    ],
    ["delete statement", "DELETE FROM signals WHERE scope_key = :scope_key"],
    ["pragma statement", "PRAGMA table_info(signals)"],
  ];
  for (const [label, sql] of denied) {
    test(`rejects ${label}`, () => {
      expect(() => proveViewEntryWithRefsCore("v_adv", sql, stateSchemas).entry).toThrow();
    });
  }
  test("secret rejection names the secret ban", () => {
    expect(
      () => proveViewEntryWithRefsCore("v_adv", cellsView("json_extract(json_state, '$.token') AS token"), stateSchemas).entry,
    ).toThrow("@secret");
  });
});

describe("view execution scope enforcement", () => {
  test("seeded tenants see zero cross-scope rows and custom pending view is root-only", () => {
    const dir = mkdtempSync(join(tmpdir(), "capcli-view-scope-"));
    const dbPath = join(dir, "capcli.db");
    const store = openEngineStore(dbPath, { kind: "bootstrap" });
    try {
      initRuntimeMeta(
        store,
        "inst_view_scope",
        JSON.stringify({
          env: "dev",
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
      const insertSignal =
        "INSERT INTO signals (id, target, payload_ref, permit_id, root_id, scope_key, corr_id, deliver_at, idempotency_key, priority, schema_ver, taint, attempts, status) VALUES (?, 'order:1', '{}', 'permit_1', 'root', ?, 'corr_1', 0, ?, 'WORK', 1, 'clean', 0, 'queued')";
      inImmediateTxn(store, (db) => {
        db.run(insertSignal, ["sig_a", "tenant_a", "idem_a"]);
        db.run(insertSignal, ["sig_b", "tenant_b", "idem_b"]);
        db.run(
          "INSERT INTO pending_applies (id, root_id, bundle_sha256, env, change_class, proposed_by, created_at, status) VALUES ('p1', 'root', 'abc', 'dev', 'additive_test', 'human', 1, 'pending')",
        );
      });
      const signals = proveViewEntryWithRefsCore("v_signals", SIGNALS_SQL, stateSchemas).entry;
      const def = buildViewDefinition("v_signals", signals.canonical_sql, signals);
      expect(
        withReadonlyViewDb(store, (db) => executeViewQuery(db, def, { scope_key: "tenant_a", params: {} })).items.map((r) => r["id"]),
      ).toEqual(["sig_a"]);
      expect(
        withReadonlyViewDb(store, (db) => executeViewQuery(db, def, { scope_key: "tenant_b", params: {} })).items.map((r) => r["id"]),
      ).toEqual(["sig_b"]);
      const pending = proveViewEntryWithRefsCore("my_pending", PENDING_SQL, stateSchemas).entry;
      const pendingDef = buildViewDefinition("my_pending", pending.canonical_sql, pending);
      expect(() => withReadonlyViewDb(store, (db) => executeViewQuery(db, pendingDef, { scope_key: "tenant_a", params: {} }))).toThrow(
        "root-only",
      );
      expect(
        withReadonlyViewDb(store, (db) => executeViewQuery(db, pendingDef, { scope_key: "*", params: {} })).items.map((r) => r["id"]),
      ).toEqual(["p1"]);
      const literal = proveViewEntryWithRefsCore("v_literal", LITERAL_SQL, stateSchemas).entry;
      const literalDef = buildViewDefinition("v_literal", literal.canonical_sql, literal);
      const literalRows = withReadonlyViewDb(store, (db) => executeViewQuery(db, literalDef, { scope_key: "tenant_a", params: {} })).items;
      expect(literalRows.map((r) => r["tag"])).toEqual(["queued:limit"]);
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});
