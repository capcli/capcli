import { describe, expect, test } from "bun:test";
import { emitContractsDtsCore } from "@capcli/engine";
import {
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  DiagCode,
  type RegistryCellEntry,
  type RegistryJson,
  type SchemaNode,
  sortRecord,
} from "@capcli/protocol";
import { assertBaseBundleCasCore, assertQueuedApplyQuota, buildApplyDecisionCore, evaluateApplyGateMatrixCore } from "../src/apply.wire.js";
import { countCodeLoc, externalViewSourceId, isExternalViewSourcePath, parseCellPath } from "../src/bundle.core.js";
import { parseLoadResult, parseScenarioOutcomes, stripBunBanner } from "../src/bundler.wire.js";
import { toRegistryCell } from "../src/bundler.wire.js";
import { analyzeDeltaCore, diffGoldenNamesCore } from "../src/diff.core.js";
import { classifySchemaChangeCore, classifyViewChangeCore, diffTransitions, setDelta } from "../src/diff.core.js";
import { checkFixturesCore, checkPartitionAndIndexesCore } from "../src/graph.core.js";
import {
  checkExternalViewProvidersCore,
  checkPrefetchParamsCore,
  checkRefReachabilityCore,
  detectNearDuplicateCellsCore,
  goldenFixtureMapCore,
} from "../src/graph.core.js";
import { checkInternalSendersCore, checkRightsVsSendsCore } from "../src/graph.core.js";
import { diagCore } from "../src/modules.core.js";
import {
  assertOpenApiServersSafeCore,
  assertOpenApiSsrfSafeCore,
  assertResourceEntityIdCore,
  parseOpenApiJsonCore,
} from "../src/openapi.wire.js";
import { assertViewTenantIsolationCore, buildViewTestParamsCore } from "../src/verify-views.wire.js";

const strSchema: SchemaNode = { kind: "primitive", primitive: "string", meta: {} };
const intSchema: SchemaNode = { kind: "primitive", primitive: "int", meta: {} };
const objSchema = (props: Record<string, SchemaNode>, required: string[] = []): SchemaNode => ({
  kind: "object",
  properties: props,
  required,
  additional_properties: false,
  meta: {},
});

const cellEntry = (overrides: Partial<RegistryCellEntry> = {}): RegistryCellEntry => ({
  doc: "test cell",
  schema_ver: 1,
  concurrency: { mode: "stateless" },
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

const registry = (cells: Readonly<Record<string, RegistryCellEntry>>, overrides?: Partial<RegistryJson>): RegistryJson => ({
  bundle_sha256: "aa".repeat(32),
  limits: DEFAULT_SYSTEM_LIMITS,
  blobs: DEFAULT_SYSTEM_BLOBS,
  cells,
  views: {},
  resources: {},
  ...overrides,
});

describe("staging and bundler cores", () => {
  test("countCodeLoc, cell paths, external view paths", () => {
    expect(countCodeLoc("const a = 1;\n// comment\n\n/* block\nmore */\nconst b = 2;\n/* inline */ const c = 3;")).toBe(2);
    expect(countCodeLoc("")).toBe(0);
    expect(parseCellPath("cells/order.ts")).toEqual({ cellId: "order", isEntry: true });
    expect(parseCellPath("cells/order/index.ts")).toEqual({ cellId: "order", isEntry: true });
    expect(parseCellPath("cells/order/helper.ts")).toEqual({ cellId: "order", isEntry: false });
    expect(externalViewSourceId("contracts/views/report.ts")).toBe("report");
    expect(isExternalViewSourcePath("contracts/views/report.ts")).toBe(true);
    expect(isExternalViewSourcePath("contracts/views/nested/report.ts")).toBe(false);
    expect(isExternalViewSourcePath("cells/order.ts")).toBe(false);
  });
  test("parseLoadResult and parseScenarioOutcomes", () => {
    const loaded = parseLoadResult(
      JSON.stringify({ cells: [{ id: "order" }], resources: [], external_views: [], errors: { "a.ts": "boom", "b.ts": 5 } }),
    );
    expect(loaded.raw_cells.length).toBe(1);
    expect(loaded.errors).toEqual({ "a.ts": "boom" });
    expect(() => parseLoadResult('["x"]')).toThrow("descriptor loader output must be a plain object");
    expect(() => parseLoadResult('{"cells":{},"resources":[],"external_views":[]}')).toThrow("cells must be an array");
    expect(() => parseLoadResult('{"cells":[],"resources":{},"external_views":[]}')).toThrow("resources must be an array");
    expect(() => parseLoadResult('{"cells":[],"resources":[],"external_views":{}}')).toThrow("external_views must be an array");
    expect(parseScenarioOutcomes("not json")).toBeNull();
    expect(parseScenarioOutcomes('{"outcomes":{}}')).toBeNull();
    const outcomes = parseScenarioOutcomes(
      JSON.stringify({ outcomes: [{ id: "s1", ok: true }, { ok: false, code: "E_X", message: "bad" }, "junk", {}] }),
    );
    expect(outcomes?.length).toBe(3);
    expect(outcomes?.[0]?.ok).toBe(true);
    expect(outcomes?.[1]?.code).toBe("E_X");
    expect(outcomes?.[2]?.id).toBe("scenario");
  });
});

describe("apply gate core", () => {
  test("cas, matrix, decision, quota", () => {
    assertBaseBundleCasCore("a", "a");
    assertBaseBundleCasCore(null, undefined);
    expect(() => assertBaseBundleCasCore("a", "b")).toThrow("drifted");
    expect(() => assertBaseBundleCasCore(null, "b")).toThrow("none");
    expect(evaluateApplyGateMatrixCore("loosening", "dev", "human", true)).toBe("confirm");
    expect(evaluateApplyGateMatrixCore("tightening", "prod", "agent", true)).toBe("confirm");
    expect(evaluateApplyGateMatrixCore("tightening", "dev", "human", true)).toBe("auto");
    expect(evaluateApplyGateMatrixCore("additive_test", "prod", "agent", false)).toBe("auto");
    expect(evaluateApplyGateMatrixCore("additive_surface", "prod", "human", false)).toBe("confirm");
    expect(evaluateApplyGateMatrixCore("additive_surface", "dev", "agent", false)).toBe("auto");
    expect(evaluateApplyGateMatrixCore("retire", "dev", "human", false)).toBe("auto");
    expect(evaluateApplyGateMatrixCore("retire", "prod", "human", false)).toBe("confirm");
    const decision = buildApplyDecisionCore({
      bundle_sha: "aa".repeat(32),
      change_class: "tightening",
      outcome: "applied",
      risk_card: { authority_delta: [], egress_delta: [], golden_changed: [], affected_cells: 1 },
      pending_id: "p1",
      snapshot_id: "s1",
    });
    expect(decision.pending_id).toBe("p1");
    expect(decision.snapshot_id).toBe("s1");
    assertQueuedApplyQuota(1, 3);
    expect(() => assertQueuedApplyQuota(3, 3)).toThrow("reached cap");
  });
});

describe("view isolation and schema diff", () => {
  test("tenant isolation diagnostics", () => {
    expect(assertViewTenantIsolationCore("v1", [], [])).toEqual([]);
    expect(assertViewTenantIsolationCore("v1", [{ scope_key: "tenant_a" }], [{ scope_key: "tenant_b" }])).toEqual([]);
    const leaked = assertViewTenantIsolationCore("v1", [{ scope_key: "tenant_b" }, { other: 1 }], [{ scope_key: "tenant_a" }]);
    expect(leaked.length).toBe(2);
    expect(
      buildViewTestParamsCore({
        key_col: "id",
        optional_params: ["a", "b"],
        fence_cols: [],
        volatile_cols: [],
        secret_cols: [],
        root_only: false,
        columns: [],
      }),
    ).toEqual({
      a: null,
      b: null,
    });
  });
  test("schema change classification", () => {
    expect(setDelta(["a", "b"], ["b", "c"])).toEqual({ added: ["c"], removed: ["a"] });
    expect(classifySchemaChangeCore(strSchema, strSchema)).toBe("same");
    expect(classifySchemaChangeCore(objSchema({ a: strSchema }, ["a"]), objSchema({ a: strSchema, b: intSchema }, ["a"]))).toBe(
      "loosening",
    );
    expect(classifySchemaChangeCore(objSchema({ a: strSchema, b: intSchema }, ["a", "b"]), objSchema({ a: strSchema }, ["a"]))).toBe(
      "tightening",
    );
    expect(classifySchemaChangeCore(intSchema, strSchema)).toBe("tightening");
    expect(diffTransitions("create", [["init", "open"]], [["init", "closed"]])).toEqual({
      added: ["+transition:create:init->closed"],
      removed: ["-transition:create:init->open"],
    });
    expect(diffTransitions("create", [], [])).toEqual({ added: [], removed: [] });
    expect(
      classifyViewChangeCore(
        [{ name: "id", type: "string", field_class: "identity" }],
        [
          { name: "id", type: "string", field_class: "identity" },
          { name: "total", type: "number", field_class: "semantic" },
        ],
      ),
    ).toBe("loosening");
  });
});

describe("diff delta and graph checks", () => {
  const richCell = cellEntry({
    concurrency: { mode: "partitioned", partition_by: "payload.id" },
    required_rights: ["emit:user.notify", "io:probe.echo"],
    indexes: [["status"], ["status", "total"]],
    refs: [{ path: "$.owner", target_cell: "user" }],
    outbound_edges: ["user"],
    transitions: { create: [["init", "open"]] },
    state_schema: objSchema({ status: strSchema, owner: { ...strSchema, meta: { ref_cell: "user" } } }),
    messages: { create: { schema: objSchema({ id: strSchema }, ["id"]), require_clean: true } },
    subscribes: { "topic.order.created": { schema: strSchema, require_clean: false } },
    fixtures: [{ name: "golden1", golden: true, state: null, message: "create", payload: { id: "1" }, expect_effects: [] }],
  });
  test("analyzeDelta and golden names", () => {
    const prev = registry({ order: cellEntry() });
    const next = registry({ order: richCell, user: cellEntry() });
    expect(analyzeDeltaCore(prev, next)).toMatchObject({ loosening: true, tightening: true, additive_surface: true });
    expect(analyzeDeltaCore(null, next)).toMatchObject({ loosening: false, tightening: false, additive_surface: true });
    expect(analyzeDeltaCore(next, prev)).toMatchObject({ loosening: true, tightening: true, additive_surface: false });
    expect(diffGoldenNamesCore(prev, next)).toEqual([]);
    expect(diffGoldenNamesCore(null, next)).toEqual([]);
  });
  test("graph refs, fixtures, security", () => {
    const reg = registry({ order: richCell, user: cellEntry(), orders: cellEntry() });
    expect(diagCore(DiagCode.E_VERIFY_COMPILE, "boom").code).toBe(DiagCode.E_VERIFY_COMPILE);
    expect(checkRefReachabilityCore(reg)).toEqual([]);
    expect(checkRefReachabilityCore(reg, true)).toEqual([]);
    expect(checkRefReachabilityCore(registry({ order: cellEntry({ refs: [{ path: "$.x", target_cell: "missing" }] }) }))).toMatchObject([
      { code: DiagCode.E_VERIFY_SCENARIO },
    ]);
    expect(detectNearDuplicateCellsCore(reg)).toEqual([]);
    expect(goldenFixtureMapCore(reg).size).toBeGreaterThanOrEqual(0);
    expect(checkPrefetchParamsCore(reg)).toEqual([]);
    expect(
      checkExternalViewProvidersCore(
        {
          report: {
            provider: "billing",
            view: "report",
            doc: "billing report",
            taint_policy: "aggregate",
            params: strSchema,
            row: strSchema,
            sim_mock: [],
          },
        },
        ["billing"],
        ["order", "user"],
      ),
    ).toEqual([]);
    expect(checkFixturesCore(reg)).toEqual([]);
    expect(checkPartitionAndIndexesCore(reg)).toMatchObject([{ code: DiagCode.E_VERIFY_COMPILE }, { code: DiagCode.E_VERIFY_COMPILE }]);
    expect(checkInternalSendersCore(reg)).toEqual([]);
    expect(checkRightsVsSendsCore(reg, { order: ["emit:user.notify", "io:probe.echo", "emit:other.ping"] })).toMatchObject([
      { code: DiagCode.E_VERIFY_COMPILE },
    ]);
  });
  test("contracts dts and registry mapper", () => {
    const reg = registry({ order: richCell });
    const dts = emitContractsDtsCore(reg);
    expect(dts).toContain("order");
    expect(sortRecord({ b: 1, a: 2 })).toEqual({ a: 2, b: 1 });
    const mapped = toRegistryCell({
      manifest: {
        id: "order",
        retired: false,
        doc: "order cell",
        summary: "orders",
        schema_ver: 2,
        concurrency: { mode: "singleton" },
        required_rights: ["emit:user.notify", "emit:topic.order.created"],
        indexes: [["status"]],
        limits: { turn_budget_ceiling: 10 },
        state_schema: objSchema({
          owner: { ...strSchema, meta: { ref_cell: "user" } },
          items: { kind: "array", items: { ...strSchema, meta: { ref_cell: "item" } }, meta: {} },
        }),
        messages: { create: { schema: objSchema({ id: strSchema }), require_clean: true, transitions: [["init", "open"]] } },
        subscribes: {},
      },
      fixtures: [{ name: "f1", golden: true, state: null, message: "create", payload: {}, expect_effects: [] }],
    });
    expect(mapped.outbound_edges).toEqual(["user"]);
    expect(mapped.refs.length).toBe(2);
    expect(mapped.transitions).toEqual({ create: [["init", "open"]] });
  });
});

describe("openapi parse core", () => {
  const spec = JSON.stringify({
    openapi: "3.0.0",
    info: { title: "Probe", version: "1.0.0" },
    servers: [{ url: "https://api.example.com/v1" }],
    paths: {
      "/echo": {
        post: {
          operationId: "echo",
          requestBody: {
            content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } } },
          },
          responses: {
            "200": {
              description: "ok",
              content: { "application/json": { schema: { type: "object", properties: { id: { type: "string" } } } } },
            },
          },
        },
        get: { operationId: "fetchEcho", responses: { "200": { description: "ok" } } },
      },
    },
  });
  test("entity id, ssrf, servers, parse ops", () => {
    expect(assertResourceEntityIdCore("probe", "resource")).toBe("probe");
    expect(() => assertResourceEntityIdCore("Bad Id!", "resource")).toThrow();
    assertOpenApiSsrfSafeCore("https://api.example.com/openapi.json");
    expect(() => assertOpenApiSsrfSafeCore("http://169.254.169.254/latest/meta-data")).toThrow();
    expect(() => assertOpenApiSsrfSafeCore("not a url")).toThrow();
    assertOpenApiServersSafeCore(spec);
    expect(() => assertOpenApiServersSafeCore(JSON.stringify({ servers: [{ url: "http://127.0.0.1:8080" }] }))).toThrow();
    assertOpenApiServersSafeCore(JSON.stringify({ servers: [{ url: "http://127.0.0.1:8080" }] }), { allowLocalServers: true });
    const ops = parseOpenApiJsonCore(spec, ["echo"], "a".repeat(64));
    expect(ops.length).toBe(1);
    expect(ops[0]?.op_id).toBe("echo");
    expect(() => parseOpenApiJsonCore(spec, ["missing"], "a".repeat(64))).toThrow();
    expect(() => parseOpenApiJsonCore("not json", ["echo"], "a".repeat(64))).toThrow();
  });
  test("stripBunBanner strips LF and CRLF banners only at offset zero", () => {
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    expect(dec.decode(stripBunBanner(enc.encode("// @bun\ncode();")))).toBe("code();");
    expect(dec.decode(stripBunBanner(enc.encode("// @bun\r\ncode();")))).toBe("code();");
    expect(dec.decode(stripBunBanner(enc.encode("code(); // @bun\n")))).toBe("code(); // @bun\n");
    expect(dec.decode(stripBunBanner(enc.encode("// @bun")))).toBe("// @bun");
  });
});
