import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { DEFAULT_SYSTEM_BLOBS, DEFAULT_SYSTEM_LIMITS, type SchemaNode, utf8Bytes } from "@capcli/protocol";
import { assertBundleViewsCanonicalCore } from "../src/bundle.core.js";
import { SQL_TABLES } from "../src/sql-parse.core.js";
import { proveViewEntryWithRefsCore } from "../src/sql-proof.core.js";

const BASE_SQL =
  "SELECT id AS id FROM signals WHERE (:cursor IS NULL OR id > :cursor) AND scope_key = :scope_key ORDER BY id ASC LIMIT :limit";

const OPT_PARAM_SQL =
  "SELECT id AS id FROM signals WHERE (:cursor IS NULL OR id > :cursor) AND scope_key = :scope_key AND (:min_ver IS NULL OR schema_ver >= :min_ver) ORDER BY id ASC LIMIT :limit";

const UNPAIRED_PARAM_SQL =
  "SELECT id AS id FROM signals WHERE (:cursor IS NULL OR id > :cursor) AND scope_key = :scope_key AND (:a IS NULL OR schema_ver >= :b) ORDER BY id ASC LIMIT :limit";

const stateSchemas: Readonly<Record<string, SchemaNode>> = {
  order: { kind: "primitive", primitive: "string", meta: {} },
};

describe("sql-proof TABLES sync with canonical engine DDL", () => {
  test("pending_applies table present with canonical columns", () => {
    const cols = SQL_TABLES["pending_applies"];
    expect(Object.keys(cols ?? {}).length).toBe(9);
    for (const col of ["id", "root_id", "bundle_sha256", "base_bundle_sha", "env", "change_class", "proposed_by", "created_at", "status"]) {
      expect(hasCol(cols, col)).toBeTrue();
    }
  });

  test("io_outbox carries the full outbox column set", () => {
    const cols = SQL_TABLES["io_outbox"];
    expect(Object.keys(cols ?? {}).length).toBe(16);
    for (const col of [
      "permit_id",
      "leased_until",
      "http_status",
      "error_code",
      "created_at",
      "id",
      "signal_id",
      "resource_id",
      "op",
      "status",
    ]) {
      expect(hasCol(cols, col)).toBeTrue();
    }
  });

  test("deleted tables and columns stay out of the proof surface", () => {
    expect(SQL_TABLES["dedup_keys"]).toBeUndefined();
    const signals = SQL_TABLES["signals"];
    expect(hasCol(signals, "reply_to")).toBeFalse();
    expect(hasCol(signals, "target_cell")).toBeTrue();
  });
});

describe("sql-proof expression type compatibility", () => {
  test("rejects string arithmetic ('a' + 'b')", () => {
    const sql = "SELECT ('a' + 'b') AS v, id AS id FROM signals WHERE scope_key = :scope_key ORDER BY id ASC LIMIT :limit";
    expect(() => proveViewEntryWithRefsCore("v_bad_add", sql, stateSchemas).entry).toThrow();
  });

  test("rejects int/boolean mixing (1 AND 'x')", () => {
    const sql = `${BASE_SQL.slice(0, BASE_SQL.indexOf("ORDER BY"))}AND 1 AND 'x' ${BASE_SQL.slice(BASE_SQL.indexOf("ORDER BY"))}`;
    expect(() => proveViewEntryWithRefsCore("v_bad_and", sql, stateSchemas).entry).toThrow();
  });

  test("rejects mismatched comparison operands ('a' > 5 and scope_key = 123)", () => {
    expect(
      () =>
        proveViewEntryWithRefsCore(
          "v_cmp_bad",
          "SELECT id AS id FROM signals WHERE scope_key = :scope_key AND 'a' > 5 ORDER BY id ASC LIMIT :limit",
          stateSchemas,
        ).entry,
    ).toThrow(/incompatible operand types/);
    expect(
      () =>
        proveViewEntryWithRefsCore(
          "v_scope_int",
          "SELECT id AS id FROM signals WHERE scope_key = 123 ORDER BY id ASC LIMIT :limit",
          stateSchemas,
        ).entry,
    ).toThrow(/incompatible operand types/);
  });

  test("proves root-only pending_applies default view", () => {
    const sql = "SELECT id FROM pending_applies WHERE (:cursor IS NULL OR id > :cursor) ORDER BY id ASC LIMIT :limit";
    expect(proveViewEntryWithRefsCore("pending_applies", sql, stateSchemas).entry.key_col).toBe("id");
  });
  test("accepts numeric arithmetic and boolean logic on well-typed operands", () => {
    const sql =
      "SELECT attempts + 1 AS next_attempts, id AS id FROM signals WHERE (:cursor IS NULL OR id > :cursor) AND scope_key = :scope_key AND leased_until > :now AND attempts >= 0 ORDER BY id ASC LIMIT :limit";
    const entry = proveViewEntryWithRefsCore("v_numeric", sql, stateSchemas).entry;
    expect(entry.columns.map((c) => c.name)).toContain("next_attempts");
  });
});

describe("sql-proof optional-null param pairing", () => {
  test("paired (:p IS NULL OR col <op> :p) is recorded as optional", () => {
    const entry = proveViewEntryWithRefsCore("v_opt", OPT_PARAM_SQL, stateSchemas).entry;
    expect(entry.optional_params).toEqual(["min_ver"]);
  });

  test("mismatched param names are not recorded as optional", () => {
    const entry = proveViewEntryWithRefsCore("v_unpaired", UNPAIRED_PARAM_SQL, stateSchemas).entry;
    expect(entry.optional_params).toEqual([]);
  });
});

describe("sql-proof DISTINCT recording", () => {
  test("DISTINCT is recorded on the proven select AST", () => {
    const distinct = proveViewEntryWithRefsCore(
      "v_distinct",
      "SELECT DISTINCT id AS id FROM signals WHERE (:cursor IS NULL OR id > :cursor) AND scope_key = :scope_key ORDER BY id ASC LIMIT :limit",
      stateSchemas,
    ).entry;
    expect(distinct.distinct).toBeTrue();
  });

  test("plain SELECT records distinct = false", () => {
    const plain = proveViewEntryWithRefsCore("v_plain", BASE_SQL, stateSchemas).entry;
    expect(plain.distinct).toBeFalse();
  });
});

describe("sql-proof baseline proving", () => {
  test("minimal valid view proves with key column field class", () => {
    const entry = proveViewEntryWithRefsCore("v_ok", BASE_SQL, stateSchemas).entry;
    expect(entry.key_col).toBe("id");
    const keyCol = entry.columns.find((c) => c.name === "id");
    expect(keyCol?.field_class).toBe("key");
  });

  test("missing tenant scope guard is rejected", () => {
    const sql = "SELECT id AS id FROM signals ORDER BY id ASC LIMIT :limit";
    expect(() => proveViewEntryWithRefsCore("v_no_scope", sql, stateSchemas).entry).toThrow();
  });
});

const hasCol = (cols: Readonly<Record<string, string>> | undefined, name: string): boolean =>
  cols !== undefined && cols[name] !== undefined;

describe("proveViewEntryCore shared verify and apply proof", () => {
  test("verify path proves; apply path re-proves against expected entry and rejects drift", () => {
    const entry = proveViewEntryWithRefsCore("v_shared", BASE_SQL, stateSchemas).entry;
    expect(entry.volatile_cols).toEqual([]);
    expect(entry.secret_cols).toEqual([]);
    expect(entry.root_only).toBeFalse();
    expect(proveViewEntryWithRefsCore("v_shared", entry.canonical_sql, stateSchemas, entry).entry.key_col).toBe("id");
    expect(() => proveViewEntryWithRefsCore("v_shared", entry.canonical_sql, stateSchemas, { ...entry, root_only: true }).entry).toThrow(
      "does not match re-proven view SQL",
    );
    expect(
      () => proveViewEntryWithRefsCore("v_shared", entry.canonical_sql, stateSchemas, { ...entry, volatile_cols: ["id"] }).entry,
    ).toThrow("does not match re-proven view SQL");
    const bundle = {
      bundle_sha256: "aa".repeat(32),
      bundle_dir: "/tmp/bundle",
      registry: {
        bundle_sha256: "aa".repeat(32),
        limits: DEFAULT_SYSTEM_LIMITS,
        blobs: DEFAULT_SYSTEM_BLOBS,
        cells: {},
        views: { v_shared: entry },
        resources: {},
      },
      contracts_dts: "export {};\n",
      cell_js_files: { "views/v_shared.sql": utf8Bytes(entry.canonical_sql) },
      vault_refs: [],
    };
    const shaOf = (files: Readonly<Record<string, Uint8Array>>): string =>
      createHash("sha256")
        .update(JSON.stringify(Object.entries(files).map(([k, v]) => [k, Buffer.from(v).toString("utf8")])))
        .digest("hex");
    const verifySha = shaOf(bundle.cell_js_files);
    assertBundleViewsCanonicalCore(bundle);
    expect(shaOf(bundle.cell_js_files)).toBe(verifySha);
    expect(bundle.bundle_sha256).toBe("aa".repeat(32));
    const nonCanonical = { ...bundle, cell_js_files: { "views/v_shared.sql": utf8Bytes(BASE_SQL) } };
    expect(() => assertBundleViewsCanonicalCore(nonCanonical)).toThrow();
    const drifted = { ...bundle, registry: { ...bundle.registry, views: { v_shared: { ...entry, secret_cols: ["id"] } } } };
    expect(() => assertBundleViewsCanonicalCore(drifted)).toThrow("does not match re-proven view SQL");
  });
});
