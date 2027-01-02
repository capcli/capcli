import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  type JcsObject,
  type JcsValue,
  canonicalizeJcs,
  isKernelRightCore,
  matchPermitRightCore,
} from "@capcli/protocol";
import { findApprovalGateCandidatesCore } from "../src/permit-authorize.wire.js";
import {
  assertActivePermitCore,
  assertAgentIntentCore,
  assertPermitRowActiveCore,
  buildNewPermitRecordCore,
  canSatisfyTaintCore,
  narrowScopeKey,
  parseRightsJsonCore,
} from "../src/permit.wire.js";
import { decodeRegistryView, decodeResourceSpecCore, parseRegistryJsonCore } from "../src/registry.core.js";

const objSchema = { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} };
const strSchema = { kind: "primitive", primitive: "string", meta: {} };
const closedObjSchema = { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} };

const richRegistry = (): JcsObject => ({
  bundle_sha256: "a".repeat(64),
  limits: { ...DEFAULT_SYSTEM_LIMITS },
  blobs: { ...DEFAULT_SYSTEM_BLOBS },
  cells: {
    order: {
      doc: "order cell",
      summary: "orders",
      supersedes: "legacy_order",
      schema_ver: 2,
      concurrency: { mode: "partitioned", partition_by: "payload.id" },
      turn_budget_ceiling: 50,
      required_rights: ["io:probe.echo", "emit:user.notify"],
      prefetch: {
        summary: {
          view_id: "order.summary",
          params: {
            fixed: { source: "const", value: "x" },
            fromPayload: { source: "payload", path: "id", fallback: "none" },
            fromState: { source: "state", path: "status" },
          },
        },
      },
      indexes: ["status", ["status", "total"]],
      refs: [{ path: "$.owner", target_cell: "user" }],
      outbound_edges: ["user"],
      transitions: { create: [["init", "open"]] },
      state_schema: objSchema,
      messages: {
        create: {
          schema: objSchema,
          require_clean: true,
          require_right: "order.create",
          transitions: [["init", "open"]],
          prefetch: { detail: { view_id: "order.detail", params: { id: { source: "payload", path: "id" } } } },
        },
      },
      subscribes: { "topic.order.created": { schema: strSchema, require_clean: false, transitions: [["init", "open"]] } },
      fixtures: [
        {
          name: "golden1",
          golden: true,
          schema_ver: 2,
          state: { total: 1 },
          payload: { id: "1" },
          message: "create",
          prefetched: { summary: { items: [{ total: 1 }] } },
          taint: "clean",
          ts: 1000,
          expect_effects: [{ kind: "Mutate" }, { kind: "Send", target: "user.notify" }],
        },
      ],
    },
    legacy: {
      doc: "legacy",
      schema_ver: 1,
      concurrency: { mode: "stateless" },
      retired: true,
      required_rights: [],
      transitions: {},
      state_schema: null,
      messages: {},
      subscribes: {},
    },
  },
  views: {
    "order.summary": {
      key_col: "id",
      key_cell: "order",
      priority_col: "priority",
      optional_params: ["status"],
      params: [{ name: "status", type: "string", optional: true }],
      fence_cols: ["id"],
      columns: [{ name: "id", type: "string", field_class: "identity" }],
      sql: "SELECT id FROM cells",
      root_only: false,
    },
  },
  external_views: {
    "billing.report": {
      provider: "billing",
      view: "report",
      doc: "billing report",
      taint_policy: "aggregate",
      params: closedObjSchema,
      row: closedObjSchema,
      sim_mock: [{ total: 1 }],
    },
  },
  resources: {
    probe: {
      id: "probe",
      http: {
        base_url_ref: "endpoint://probe_api",
        auth: { type: "hmac", vault_ref: "vault://probe/key" },
        rate_limit: { calls_per_min: 60, calls_per_month: 1000 },
      },
      operations: {
        echo: {
          method: "POST",
          path: "/echo",
          delivery: "idempotent",
          idempotency_header: "Idempotency-Key",
          req: objSchema,
          res: objSchema,
          sim_mock: { total: 1 },
        },
      },
      webhook: {
        signature_header: "x-signature",
        scheme: "stripe_v1",
        vault_ref: ["vault://probe/key"],
        tolerance_seconds: 300,
        target: "order.create",
        scope_key_from: "$.tenant",
        partition_key_from: "$.id",
        payload_map: { id: "$.id" },
      },
      vault_refs: ["vault://probe/key"],
    },
  },
});

describe("registry decode", () => {
  test("rich registry round trip", () => {
    const text = canonicalizeJcs(richRegistry());
    const parsed = parseRegistryJsonCore(text);
    expect(parsed.cells["order"]?.schema_ver).toBe(2);
    expect(parsed.external_views?.["billing.report"]?.provider).toBe("billing");
    const engine = parseRegistryJsonCore(text);
    expect(engine.cells["order"]?.schema_ver).toBe(2);
    const summaryView = parsed.views["order.summary"];
    if (summaryView === undefined) throw new Error("order.summary view missing");
    expect(summaryView.key_col).toBe("id");
    expect(summaryView.root_only).toBe(false);
    expect(
      decodeRegistryView({ key_col: "id", optional_params: [], fence_cols: [], columns: [], sql: "SELECT 1" }, "order_summary").key_col,
    ).toBe("id");
    expect(() =>
      decodeRegistryView(
        { key_col: "id", optional_params: [], fence_cols: [], columns: [], sql: "SELECT 1", root_only: "yes" },
        "order_summary",
      ),
    ).toThrow("root_only");
  });
  test("invalid registry variants throw typed", () => {
    expect(() => parseRegistryJsonCore('["x"]')).toThrow("must be object");
    expect(() => parseRegistryJsonCore("{}")).toThrow();
    const DELETE = Symbol("delete");
    const mutate = (path: readonly string[], value: unknown): string => {
      const reg: Record<string, unknown> = JSON.parse(JSON.stringify(richRegistry()));
      let cur: unknown = reg;
      for (const key of path.slice(0, -1)) {
        if (typeof cur !== "object" || cur === null) throw new Error(`mutate path ${path.join(".")} not an object`);
        cur = Reflect.get(cur, key);
      }
      const last = path[path.length - 1];
      if (typeof cur !== "object" || cur === null || last === undefined) throw new Error(`mutate path ${path.join(".")} not settable`);
      if (value === DELETE) Reflect.deleteProperty(cur, last);
      else Reflect.set(cur, last, value);
      return canonicalizeJcs(JSON.parse(JSON.stringify(reg)));
    };
    expect(() => parseRegistryJsonCore(mutate(["external_views", "billing.report", "view"], "other"))).toThrow("external_views key");
    expect(() => parseRegistryJsonCore(mutate(["external_views", "billing.report", "sim_mock"], {}))).toThrow("sim_mock must be an array");
    expect(() => parseRegistryJsonCore(mutate(["cells", "order", "concurrency"], { mode: "weird" }))).toThrow("concurrency.mode");
    expect(() => parseRegistryJsonCore(mutate(["cells", "order", "transitions"], { create: [["init"]] }))).toThrow("must be a pair");
    expect(() => parseRegistryJsonCore(mutate(["cells", "order", "indexes"], [5]))).toThrow("indexes entries");
    expect(() => parseRegistryJsonCore(mutate(["cells", "order", "indexes"], "status"))).toThrow("indexes must be array");
    const fixedPath = ["cells", "order", "prefetch", "summary", "params", "fixed"] as const;
    expect(() => parseRegistryJsonCore(mutate(fixedPath, { source: "const", value: { nested: true } }))).toThrow("must be scalar");
    expect(() => parseRegistryJsonCore(mutate(fixedPath, { source: "weird" }))).toThrow("source invalid");
    expect(() => parseRegistryJsonCore(mutate(fixedPath, "x"))).toThrow("must be object");
    expect(() => parseRegistryJsonCore(mutate(["cells", "order", "prefetch", "summary"], "x"))).toThrow("must be object");
    expect(() => parseRegistryJsonCore(mutate(["cells", "order", "fixtures", "0", "payload"], DELETE))).toThrow("fixture payload");
    expect(() => parseRegistryJsonCore(mutate(["cells", "order", "fixtures", "0", "prefetched"], { summary: { items: "x" } }))).toThrow(
      "items must be object[]",
    );
  });
  test("resource spec decode variants", () => {
    const isJcsObject = (v: JcsValue | undefined): v is JcsObject => typeof v === "object" && v !== null && !Array.isArray(v);
    const resources = richRegistry()["resources"];
    const spec = isJcsObject(resources) ? resources["probe"] : undefined;
    expect(decodeResourceSpecCore(spec).id).toBe("probe");
    expect(() => decodeResourceSpecCore(null)).toThrow();
    expect(() => decodeResourceSpecCore({ id: "probe" })).toThrow();
  });
});

describe("permit core", () => {
  const row = {
    id: "perm_1",
    root_id: "root",
    token_hash: "h".repeat(64),
    principal: "human" as const,
    taint: "clean" as const,
    scope_key: "tenant",
    rights_json: '["order.create","view:*"]',
    webhook_resource: null,
    turn_budget: 10,
    paused_until: null,
    expires_at: null,
    revoked_at: null,
  };
  test("rights, intent, scope, taint", () => {
    expect(parseRightsJsonCore('["a","b"]')).toEqual(["a", "b"]);
    expect(() => parseRightsJsonCore('{"a":1}')).toThrow("corrupt permit rights");
    expect(() => parseRightsJsonCore("[1]")).toThrow("corrupt permit rights");
    expect(isKernelRightCore("view:journal")).toBe(true);
    expect(isKernelRightCore(["bundle", "swap"].join(":"))).toBe(false);
    expect(isKernelRightCore("view:billing.report")).toBe(true);
    expect(isKernelRightCore("outbox:claim:probe")).toBe(true);
    expect(isKernelRightCore("order.create")).toBe(false);
    expect(matchPermitRightCore(["*"], "anything")).toBe(true);
    expect(matchPermitRightCore(["order.*"], "order.create")).toBe(true);
    expect(matchPermitRightCore(["view:*"], "view:journal")).toBe(true);
    expect(matchPermitRightCore(["order.create"], "order.delete")).toBe(false);
    assertAgentIntentCore("human", "prod", undefined);
    assertAgentIntentCore("agent", "dev", undefined);
    assertAgentIntentCore("agent", "prod", "do the thing");
    expect(() => assertAgentIntentCore("agent", "prod", undefined)).toThrow("requires --intent");
    expect(() => assertAgentIntentCore("agent", "prod", "x".repeat(500))).toThrow("requires --intent");
    expect(narrowScopeKey("tenant")).toBe("tenant");
    expect(narrowScopeKey("*", "tenant")).toBe("tenant");
    expect(narrowScopeKey("tenant", "tenant")).toBe("tenant");
    expect(() => narrowScopeKey("")).toThrow("empty permit scope");
    expect(() => narrowScopeKey("tenant", "")).toThrow("empty requested scope");
    expect(() => narrowScopeKey("tenant", "other")).toThrow("escapes permit scope");
    expect(canSatisfyTaintCore("clean", true)).toBe(true);
    expect(canSatisfyTaintCore("untrusted", true)).toBe(false);
    expect(canSatisfyTaintCore("untrusted", false)).toBe(true);
  });
  test("active permit assertions and record build", () => {
    expect(assertPermitRowActiveCore(row, "permit", 1000).id).toBe("perm_1");
    expect(() => assertPermitRowActiveCore(null, "permit", 1000)).toThrow("missing permit");
    expect(() => assertPermitRowActiveCore({ ...row, revoked_at: 5 }, "permit", 1000)).toThrow("revoked");
    expect(() => assertPermitRowActiveCore({ ...row, expires_at: 500 }, "permit", 1000)).toThrow("expired");
    expect(() => assertPermitRowActiveCore({ ...row, paused_until: 2000 }, "permit", 1000)).toThrow("paused");
    expect(() => assertPermitRowActiveCore({ ...row, turn_budget: 0 }, "permit", 1000)).toThrow("budget exhausted");
    expect(assertActivePermitCore(row, { bearer_token: "tok" }, 1000).rights).toEqual(["order.create", "view:*"]);
    expect(() => assertActivePermitCore(row, { bearer_token: "" }, 1000)).toThrow("missing permit token");
    const built = buildNewPermitRecordCore(
      { root_id: "root", principal: "agent", taint: "clean", scope_key: "tenant", rights: ["order.create"], turn_budget: 5 },
      "tenant",
      "perm_new",
      "cap_token",
      "h".repeat(64),
    );
    expect(built.row.id).toBe("perm_new");
    expect(built.result.permit_id).toBe("perm_new");
    expect(() =>
      buildNewPermitRecordCore(
        { root_id: "root", principal: "agent", taint: "clean", scope_key: "tenant", rights: [], turn_budget: -1 },
        "tenant",
        "perm_new",
        "cap_token",
        "h".repeat(64),
      ),
    ).toThrow("turn_budget");
    expect(findApprovalGateCandidatesCore([], "gate1", null)).toEqual([]);
  });
});
