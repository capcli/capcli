import { describe, expect, test } from "bun:test";
import { DEFAULT_SYSTEM_BLOBS, DEFAULT_SYSTEM_LIMITS, type RegistryCellEntry, type RegistryJson, type SchemaNode } from "@capcli/protocol";
import { inferCellRightsCore } from "../src/ast.core.js";
import { parseTsSource } from "../src/ast.core.js";
import { emitContractsDtsCore } from "../src/bundle.core.js";
import { checkFixturesCore, checkPartitionAndIndexesCore } from "../src/graph.core.js";
import { checkPrefetchParamsCore } from "../src/graph.core.js";
import { checkInternalSendersCore, checkRightsVsSendsCore } from "../src/graph.core.js";
import { proveViewEntryWithRefsCore } from "../src/sql-proof.core.js";
import { readTsLibBundle, resolveAnchoredTsLibDir } from "../src/verify-compile.wire.js";
import { runTypecheckFilesCore } from "../src/verify-compile.wire.js";

const str: SchemaNode = { kind: "primitive", primitive: "string", meta: {} };
const int: SchemaNode = { kind: "primitive", primitive: "int", meta: {} };
const bool: SchemaNode = { kind: "primitive", primitive: "boolean", meta: {} };
const obj = (properties: Readonly<Record<string, SchemaNode>>, required: readonly string[]): SchemaNode =>
  ({
    kind: "object",
    properties,
    required,
    additional_properties: false,
    meta: {},
  }) satisfies SchemaNode;

const orderState = obj(
  {
    status: { kind: "enum", values: ["reserved", "awaiting_approval", "captured"], meta: {} },
    buyer: obj({ account_id: str }, ["account_id"]),
    blocked: bool,
    tier: str,
  },
  ["status", "buyer", "blocked", "tier"],
);

const cellEntry = (overrides: Partial<RegistryCellEntry> = {}): RegistryCellEntry => ({
  doc: "test cell",
  schema_ver: 1,
  concurrency: { mode: "partitioned", partition_by: "order_id" },
  required_rights: [],
  indexes: [],
  refs: [],
  outbound_edges: [],
  transitions: {},
  state_schema: orderState,
  messages: {},
  subscribes: {},
  fixtures: [],
  ...overrides,
});

const registry = (cells: Readonly<Record<string, RegistryCellEntry>>, views: RegistryJson["views"] = {}): RegistryJson => ({
  bundle_sha256: "aa".repeat(32),
  limits: DEFAULT_SYSTEM_LIMITS,
  blobs: DEFAULT_SYSTEM_BLOBS,
  cells,
  views,
  resources: {},
});

const riskView: RegistryJson["views"] = {
  buyer_risk: {
    key_col: "account_id",
    key_cell: "order",
    optional_params: ["account_id"],
    params: [{ name: "account_id", type: "string", optional: true }],
    fence_cols: ["blocked"],
    volatile_cols: [],
    secret_cols: [],
    root_only: false,
    columns: [
      { name: "account_id", type: "string", field_class: "key" },
      { name: "blocked", type: "int", field_class: "semantic" },
      { name: "tier", type: "string", field_class: "semantic" },
    ],
  },
};

const approvalCell = (extraRequired: readonly string[]): RegistryCellEntry =>
  cellEntry({
    transitions: { steward_approved: [["awaiting_approval", "captured"]] },
    messages: {
      steward_approved: {
        require_clean: false,
        schema: obj(
          {
            gate_id: str,
            decision: { kind: "enum", values: ["approve", "reject"], meta: {} },
            approver_note: str,
          },
          ["gate_id", "decision", ...extraRequired],
        ),
      },
    },
  });

describe("internal sender graph check (4b)", () => {
  test("constructible approval payload passes", () => {
    expect(checkInternalSendersCore(registry({ order: approvalCell([]) }))).toEqual([]);
  });

  test("required field permit approve cannot construct fails naming sender and field", () => {
    const diags = checkInternalSendersCore(registry({ order: approvalCell(["approver_note"]) }));
    expect(diags.length).toBe(1);
    expect(diags[0]?.remedy).toContain("permit approve -> order.steward_approved");
    expect(diags[0]?.remedy).toContain("approver_note");
  });
});

describe("prefetch param binding check (11e)", () => {
  const withPrefetch = (params: Readonly<Record<string, { source: "payload"; path: string }>>): RegistryJson =>
    registry(
      {
        order: cellEntry({
          messages: {
            checkout: {
              require_clean: false,
              schema: obj({ order_id: str, buyer_account_id: str }, ["order_id", "buyer_account_id"]),
              prefetch: { risk: { view_id: "buyer_risk", params } },
            },
          },
        }),
      },
      riskView,
    );

  test("exact param binding passes", () => {
    expect(checkPrefetchParamsCore(withPrefetch({ account_id: { source: "payload", path: "buyer_account_id" } }))).toEqual([]);
  });

  test("param typo fails naming typo and unbound param", () => {
    const diags = checkPrefetchParamsCore(withPrefetch({ account_idX: { source: "payload", path: "buyer_account_id" } }));
    const text = diags.map((d) => d.remedy).join("\n");
    expect(text).toContain("account_idX is not a view param");
    expect(text).toContain("view param account_id is unbound");
  });

  test("binding path typo fails", () => {
    const diags = checkPrefetchParamsCore(withPrefetch({ account_id: { source: "payload", path: "buyer_account_idX" } }));
    expect(diags.map((d) => d.remedy).join("\n")).toContain("payload.buyer_account_idX not in payload schema");
  });
});

describe("rights vs sends (14a/14c)", () => {
  test("undeclared handler right fails", () => {
    const reg = registry({ order: cellEntry({ required_rights: [] }) });
    const diags = checkRightsVsSendsCore(reg, { order: ["emit:ledger.reserve"] });
    expect(diags[0]?.remedy).toContain("without declaring it");
  });

  test("unused declared right fails", () => {
    const reg = registry({ order: cellEntry({ required_rights: ["emit:ledger.reserve"] }) });
    const diags = checkRightsVsSendsCore(reg, { order: [] });
    expect(diags[0]?.remedy).toContain("unused right emit:ledger.reserve");
  });

  test("declared and used right passes; dynamic send covers declared", () => {
    const reg = registry({ order: cellEntry({ required_rights: ["emit:ledger.reserve"] }) });
    expect(checkRightsVsSendsCore(reg, { order: ["emit:ledger.reserve"] })).toEqual([]);
    expect(checkRightsVsSendsCore(reg, { order: ["emit:*"] })).toEqual([]);
  });

  test("prefetch tuple under as const infers the view right", () => {
    const source = 'const m = () => ({ prefetch: { schema: ["schema_def_by_kind", { kind: bind.payload("kind") }] as const } });';
    expect(inferCellRightsCore(parseTsSource("module.ts", source))).toEqual(["view:schema_def_by_kind"]);
  });
});

describe("fixture validation (6c/6d)", () => {
  const withFixture = (payload: Readonly<Record<string, string>>, row: Readonly<Record<string, string | number>>): RegistryJson =>
    registry(
      {
        order: cellEntry({
          messages: {
            checkout: {
              require_clean: false,
              schema: obj({ order_id: str }, ["order_id"]),
              prefetch: { risk: { view_id: "buyer_risk", params: { account_id: { source: "const", value: "acct_1" } } } },
            },
          },
          fixtures: [
            {
              name: "fx",
              golden: false,
              message: "checkout",
              payload,
              state: null,
              prefetched: { risk: { items: [row] } },
              expect_effects: [],
            },
          ],
        }),
      },
      riskView,
    );

  test("valid fixture passes", () => {
    expect(checkFixturesCore(withFixture({ order_id: "o1" }, { account_id: "a", blocked: 0, tier: "standard" }))).toEqual([]);
  });

  test("extra fixture payload field fails (6c)", () => {
    const diags = checkFixturesCore(withFixture({ order_id: "o1", bogus: "x" }, { account_id: "a", blocked: 0, tier: "standard" }));
    expect(diags.map((d) => d.remedy).join("\n")).toContain("bogus");
  });

  test("renamed prefetched row key fails (6d)", () => {
    const diags = checkFixturesCore(withFixture({ order_id: "o1" }, { account_id: "a", blocked: 0, tierX: "standard" }));
    const text = diags.map((d) => d.remedy).join("\n");
    expect(text).toContain("row key tierX is not a view column");
    expect(text).toContain("missing view column tier");
  });
});

describe("partition and index backstops", () => {
  test("partition_by typo fails", () => {
    const reg = registry({ order: cellEntry({ concurrency: { mode: "partitioned", partition_by: "order_idX" } }) });
    expect(checkPartitionAndIndexesCore(reg)[0]?.remedy).toContain('partitioned("order_idX")');
  });

  test("index path typo fails", () => {
    const reg = registry({ order: cellEntry({ indexes: ["buyer.account_idX"] }) });
    expect(
      checkPartitionAndIndexesCore(reg)
        .map((d) => d.remedy)
        .join("\n"),
    ).toContain("index path buyer.account_idX");
  });
});

describe("view SQL proof mutations (8a-8d)", () => {
  const schemas: Readonly<Record<string, SchemaNode>> = { order: orderState };
  const base = (select: string, directives = "-- @cell order\n-- @key account_id\n"): string =>
    `${directives}SELECT ${select} FROM cells WHERE cell_type = 'order' AND deleted_at IS NULL AND (:scope_key = '*' OR scope_key = :scope_key) AND (:cursor IS NULL OR partition_key > :cursor) ORDER BY account_id ASC LIMIT :limit`;

  test("valid view proves with typed params", () => {
    const sql = base(
      "partition_key AS account_id, CAST(json_extract(json_state, '$.blocked') AS INTEGER) AS blocked, json_extract(json_state, '$.tier') AS tier",
    );
    const entry = proveViewEntryWithRefsCore("v", sql, schemas).entry;
    expect(entry.columns.map((c) => c.name)).toEqual(["account_id", "blocked", "tier"]);
  });

  test("8a json_extract path typo fails", () => {
    const sql = base("partition_key AS account_id, json_extract(json_state, '$.tierX') AS tierX");
    expect(() => proveViewEntryWithRefsCore("v", sql, schemas).entry).toThrow("json_extract path '$.tierX'");
  });

  test("8b alias mismatch fails", () => {
    const sql = base("partition_key AS account_id, json_extract(json_state, '$.tier') AS tierX");
    expect(() => proveViewEntryWithRefsCore("v", sql, schemas).entry).toThrow("alias tierx does not match");
  });

  test("8c constant extra column fails", () => {
    const sql = base("partition_key AS account_id, 1 AS bogus");
    expect(() => proveViewEntryWithRefsCore("v", sql, schemas).entry).toThrow("bogus is a constant with no source column");
  });

  test("8d unknown fence column fails", () => {
    const sql = base(
      "partition_key AS account_id, CAST(json_extract(json_state, '$.blocked') AS INTEGER) AS blocked",
      "-- @cell order\n-- @key account_id\n-- @fence-cols blockedX\n",
    );
    expect(() => proveViewEntryWithRefsCore("v", sql, schemas).entry).toThrow("@fence-cols column blockedX");
  });
});

describe("contracts dts generation", () => {
  test("emits CellStates, typed view params, Int and boolean columns", () => {
    const reg = registry(
      {
        order: cellEntry({
          messages: { checkout: { require_clean: false, schema: obj({ order_id: str, gross_cents: int }, ["order_id", "gross_cents"]) } },
        }),
      },
      {
        buyer_risk: {
          key_col: "account_id",
          optional_params: ["account_id"],
          params: [{ name: "account_id", type: "string", optional: true }],
          fence_cols: ["blocked"],
          volatile_cols: [],
          secret_cols: [],
          root_only: false,
          columns: [
            { name: "blocked", type: "boolean", field_class: "semantic" },
            { name: "gross_cents", type: "int", field_class: "semantic" },
          ],
        },
      },
    );
    const dts = emitContractsDtsCore(reg);
    expect(dts).toContain('declare module "@capcli/sdk"');
    expect(dts).toContain("interface CellStates");
    expect(dts).not.toContain("@capcli/contracts");
    expect(dts).toContain('"gross_cents": Int');
    expect(dts).toContain('"account_id"?: string | null | undefined');
    expect(dts).toContain('"blocked": boolean');
    expect(dts).not.toContain("JcsObject");
  });

  test("verify compile loads generated contracts.d.ts so Views augmentation merges into @capcli/sdk", () => {
    const reg = registry(
      { order: cellEntry() },
      {
        buyer_risk_profile: {
          key_col: "account_id",
          optional_params: ["account_id"],
          params: [{ name: "account_id", type: "string", optional: true }],
          fence_cols: ["blocked"],
          volatile_cols: [],
          secret_cols: [],
          root_only: false,
          columns: [
            { name: "account_id", type: "string", field_class: "key" },
            { name: "blocked", type: "int", field_class: "semantic" },
            { name: "tier", type: "string", field_class: "semantic" },
          ],
        },
      },
    );
    const dts = emitContractsDtsCore(reg);
    expect(dts).toContain('"buyer_risk_profile"');
    const staged: Record<string, string> = {
      "cells/order/fixtures/turns.core.ts":
        'import type { Views } from "@capcli/sdk";\n' +
        'export const rows: readonly Views["buyer_risk_profile"]["row"][] = [];\n' +
        'export const params: Views["buyer_risk_profile"]["params"] = { account_id: "acct_1" };\n',
      "node_modules/@capcli/sdk/dist/index.d.ts": "export interface Views {\n  readonly _unaugmented?: true | undefined;\n}\n",
      "node_modules/@capcli/protocol/dist/index.d.ts":
        "export type Int = number;\nexport type JcsValue = unknown;\nexport type IoReply<T> = T;\n",
    };
    const tsLibFiles = readTsLibBundle(resolveAnchoredTsLibDir()).files;
    const unaugmented = runTypecheckFilesCore(staged, tsLibFiles);
    expect(unaugmented.map((d) => d.remedy).join("\n")).toContain("Property 'buyer_risk_profile' does not exist on type 'Views'");
    const augmented = runTypecheckFilesCore({ ...staged, ".capcli/worktree/contracts.d.ts": dts }, tsLibFiles);
    expect(augmented).toEqual([]);
  });
});
