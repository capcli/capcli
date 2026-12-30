import { afterEach, describe, expect, test } from "bun:test";
import {
  type CellMessageManifest,
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  type JcsValue,
  type SchemaNode,
  isJcsObject,
} from "@capcli/protocol";
import type { RegistryCellEntry, RegistryJson } from "@capcli/protocol";
import { findApprovalGateCandidatesCore } from "../src/approval-gate.core.js";
import {
  buildFenceViewDefCore,
  computeLeaseExpiryCore,
  computeWorkerBatchSizeCore,
  ioResResolverOf,
  parsePrecondition,
  resourceVaultRefsOf,
  statusOfJson,
} from "../src/dispatch-shared.core.js";
import { assertRuntimeEnvConfig, resolveWorkerSandboxMode } from "../src/env-policy.wire.js";
import { resolveRegistry } from "../src/registry.core.js";
import { synthesizePii } from "../src/schema-redact.core.js";
import {
  assertBootPragmaCore,
  assertDiskMarginCore,
  assertEnvMatchCore,
  assertTopologySupportedCore,
  buildJournalArchiveFilenameCore,
  deriveStateDirFromDbPathCore,
} from "../src/store-policy.core.js";
import type { CellRow } from "../src/store.types.js";

const strSchema: SchemaNode = { kind: "primitive", primitive: "string", meta: {} };
const objSchema = (props: readonly string[]): SchemaNode => ({
  kind: "object",
  properties: Object.fromEntries(props.map((p) => [p, strSchema])),
  required: [],
  additional_properties: false,
  meta: {},
});

const approveMsg: CellMessageManifest = {
  schema: objSchema(["gate_id", "decision", "order_id", "note"]),
  require_clean: true,
  transitions: [["awaiting", "approved"]],
};
const plainMsg: CellMessageManifest = { schema: strSchema, require_clean: false, require_right: "emit:order.plain" };

const registryCell = (over: Partial<RegistryCellEntry> = {}): RegistryCellEntry => ({
  doc: "test cell",
  schema_ver: 1,
  indexes: [],
  concurrency: { mode: "partitioned", partition_by: "order_id" },
  required_rights: [],
  state_schema: null,
  transitions: { approve: [["pending", "done"]] },
  messages: { approve: approveMsg, plain: plainMsg },
  subscribes: {},
  prefetch: {},
  refs: [],
  outbound_edges: [],
  fixtures: [],

  ...over,
});

const registry = (cells: Readonly<Record<string, RegistryCellEntry>>): RegistryJson => ({
  limits: DEFAULT_SYSTEM_LIMITS,
  blobs: DEFAULT_SYSTEM_BLOBS,
  bundle_sha256: "a".repeat(64),
  cells,
  views: {},
  resources: {},
  external_views: {},
});

const cellRow = (over: Partial<CellRow> = {}): CellRow => ({
  cell_type: "order",
  scope_key: "tenant_a",
  partition_key: "ord1",
  schema_ver: 1,
  state_epoch: 7,
  taint: "clean",
  json_state: JSON.stringify({ status: "awaiting_approval", approval_gate: { gate_id: "gate9" } }),
  status: "active",
  paused_until: null,
  retired_at: null,
  deleted_at: null,
  last_ts: 100,
  ...over,
});

describe("approval gate candidates", () => {
  const reg = registry({ order: registryCell() });
  test("null registry yields no candidates", () => {
    expect(findApprovalGateCandidatesCore([cellRow()], "gate9", null)).toEqual([]);
  });
  test("gate matched via approval_gate object; payload filtered to schema props", () => {
    const facts = findApprovalGateCandidatesCore([cellRow()], "gate9", reg, "looks fine");
    expect(facts.length).toBe(2);
    const approve = facts[0];
    expect(approve?.target).toBe("order:ord1.approve");
    expect(approve?.payload).toEqual({ gate_id: "gate9", decision: "approve", order_id: "ord1", note: "looks fine" });
    expect(approve?.expectedEpoch).toBe(7);
    expect(approve?.scopeKey).toBe("tenant_a");
    expect(approve?.requireRight).toBe("emit:order.approve");
    expect(approve?.messageName).toBe("approve");
    expect(approve?.transitions).toEqual([["pending", "done"]]);
    expect(approve?.stateStatus).toBe("awaiting_approval");
    const plain = facts[1];
    expect(plain?.requireRight).toBe("emit:order.plain");
    expect(plain?.transitions).toEqual([]);
    expect(plain?.payload).toEqual({ gate_id: "gate9", decision: "approve", order_id: "ord1", note: "looks fine" });
  });
  test("match by type:partition, partition alone, and state gate_id", () => {
    expect(findApprovalGateCandidatesCore([cellRow()], "order:ord1", reg).length).toBe(2);
    expect(findApprovalGateCandidatesCore([cellRow()], "ord1", reg).length).toBe(2);
    const byState = cellRow({ json_state: JSON.stringify({ gate_id: "g2" }) });
    const facts = findApprovalGateCandidatesCore([byState], "g2", reg);
    expect(facts.length).toBe(2);
    expect(facts[0]?.stateStatus).toBeNull();
    expect(facts[0]?.payload).toEqual({ gate_id: "g2", decision: "approve", order_id: "ord1" });
  });
  test("non-matching, deleted, inactive, non-object state, unknown type skipped", () => {
    const cells = [
      cellRow(),
      cellRow({ deleted_at: 5 }),
      cellRow({ status: "paused" }),
      cellRow({ json_state: JSON.stringify("just a string") }),
      cellRow({ json_state: JSON.stringify({ status: 3, approval_gate: "gate9" }) }),
      cellRow({ cell_type: "ghost" }),
    ];
    expect(findApprovalGateCandidatesCore(cells, "no-such-gate", reg)).toEqual([]);
    expect(findApprovalGateCandidatesCore(cells.slice(1), "gate9", reg)).toEqual([]);
  });
  test("stateless cell carries no partition field; msg transitions fallback", () => {
    const stateless = registry({
      order: registryCell({ concurrency: { mode: "stateless" }, transitions: {}, messages: { approve: approveMsg } }),
    });
    const facts = findApprovalGateCandidatesCore([cellRow()], "gate9", stateless);
    expect(facts.length).toBe(1);
    expect(facts[0]?.payload).toEqual({ gate_id: "gate9", decision: "approve" });
    expect(facts[0]?.transitions).toEqual([["awaiting", "approved"]]);
  });
});

const fakeHmac = (seed: string, msg: string): string => {
  let h = 0;
  for (const ch of `${seed}:${msg}`) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h.toString(16).padStart(16, "0").repeat(4);
};

describe("pii synthesis", () => {
  const piiStr: SchemaNode = { kind: "primitive", primitive: "string", meta: { pii: true } };
  const schema: SchemaNode = {
    kind: "object",
    properties: {
      email: piiStr,
      age: { kind: "primitive", primitive: "int", meta: { pii: true } },
      vip: { kind: "primitive", primitive: "boolean", meta: { pii: true } },
      name: strSchema,
      tags: { kind: "array", items: piiStr, meta: {} },
      nested: {
        kind: "optional",
        inner: { kind: "object", properties: { secret: piiStr }, required: [], additional_properties: false, meta: {} },
        meta: {},
      },
      wrapped: { kind: "nullable", inner: piiStr, meta: {} },
    },
    required: [],
    additional_properties: false,
    meta: {},
  };
  test("pii scalars replaced deterministically, plain values untouched", () => {
    const value: JcsValue = { email: "a@b.c", age: 42, vip: true, name: "Ann", tags: ["x", "y"], nested: { secret: "s" }, extra: "keep" };
    const out = synthesizePii(value, schema, "seed1", fakeHmac);
    const again = synthesizePii(value, schema, "seed1", fakeHmac);
    expect(out).toEqual(again);
    if (isJcsObject(out)) {
      expect(String(out["email"])).toMatch(/^pii_[0-9a-f]{12}$/);
      expect(typeof out["age"]).toBe("number");
      expect(Number(out["age"]) >= 0 && Number(out["age"]) < 1_000_000).toBe(true);
      expect(typeof out["vip"]).toBe("boolean");
      expect(out["name"]).toBe("Ann");
      expect(out["extra"]).toBe("keep");
      const tags = out["tags"];
      expect(Array.isArray(tags) && tags.every((t) => typeof t === "string" && t.startsWith("pii_"))).toBe(true);
      expect(tags).not.toEqual(["x", "y"]);
    }
    const otherSeed = synthesizePii(value, schema, "seed2", fakeHmac);
    expect(otherSeed).not.toEqual(out);
  });
  test("null values and non-pii containers pass through", () => {
    expect(synthesizePii(null, piiStr, "s", fakeHmac)).toBeNull();
    expect(synthesizePii("plain", strSchema, "s", fakeHmac)).toBe("plain");
    expect(synthesizePii(5, strSchema, "s", fakeHmac)).toBe(5);
    const wrapped = synthesizePii("hidden", { kind: "nullable", inner: piiStr, meta: {} }, "s", fakeHmac);
    expect(String(wrapped)).toMatch(/^pii_/);
    const objPii: SchemaNode = { kind: "object", properties: {}, required: [], additional_properties: false, meta: { pii: true } };
    expect(synthesizePii({ a: 1 }, objPii, "s", fakeHmac)).toEqual({ a: 1 });
    expect(synthesizePii([1, 2], { kind: "array", items: strSchema, meta: {} }, "s", fakeHmac)).toEqual([1, 2]);
  });
});

describe("store policy core", () => {
  test("boot pragma checks", () => {
    assertBootPragmaCore("wal", 2, 3, 3);
    assertBootPragmaCore("WAL", 3, 3, 3);
    expect(() => assertBootPragmaCore("delete", 2, 3, 3)).toThrow("expected WAL");
    expect(() => assertBootPragmaCore("wal", 1, 3, 3)).toThrow("synchronous");
    expect(() => assertBootPragmaCore("wal", 2, 2, 3)).toThrow("user_version 2 != 3");
  });
  test("env match, disk margin, topology", () => {
    expect(assertEnvMatchCore("prod")).toBe("prod");
    expect(assertEnvMatchCore("prod", "prod")).toBe("prod");
    expect(() => assertEnvMatchCore("prod", "dev")).toThrow("mismatches");
    assertDiskMarginCore(50, 5);
    assertDiskMarginCore(5, 5);
    expect(() => assertDiskMarginCore(4.9, 5)).toThrow("below");
    expect(() => assertDiskMarginCore(Number.NaN, 5)).toThrow("below");
    expect(() => assertDiskMarginCore(Number.POSITIVE_INFINITY, 5)).toThrow("below");
    assertTopologySupportedCore("standalone");
    expect(() => assertTopologySupportedCore("sharded")).toThrow("sharded");
  });
  test("state dir derivation and archive filename", () => {
    expect(deriveStateDirFromDbPathCore("/home/u/.capcli/private/capcli.db")).toBe("/home/u/.capcli");
    expect(deriveStateDirFromDbPathCore("C:\\Users\\u\\.capcli\\private\\capcli.db")).toBe("C:/Users/u/.capcli");
    expect(deriveStateDirFromDbPathCore("/tmp/x.db")).toBe("/tmp");
    expect(deriveStateDirFromDbPathCore("x.db")).toBe(".");
    expect(deriveStateDirFromDbPathCore("/x.db")).toBe(".");
    expect(buildJournalArchiveFilenameCore(0, 0)).toBe("journal-0000000000000000-0000000000000000.json.zst");
    expect(buildJournalArchiveFilenameCore(12, 345)).toBe("journal-0000000000000012-0000000000000345.json.zst");
    expect(() => buildJournalArchiveFilenameCore(-1, 5)).toThrow("invalid archive seq range");
    expect(() => buildJournalArchiveFilenameCore(5, 4)).toThrow("invalid archive seq range");
    expect(() => buildJournalArchiveFilenameCore(1.5, 5)).toThrow("invalid archive seq range");
    expect(() => buildJournalArchiveFilenameCore(0, Number.MAX_SAFE_INTEGER + 1)).toThrow("invalid archive seq range");
  });
});

describe("env policy wire", () => {
  const savedEnv = process.env["CAPCLI_ENV"];
  const savedSandbox = process.env["CAPCLI_WORKER_SANDBOX"];
  afterEach(() => {
    if (savedEnv === undefined) Reflect.deleteProperty(process.env, "CAPCLI_ENV");
    else process.env["CAPCLI_ENV"] = savedEnv;
    if (savedSandbox === undefined) Reflect.deleteProperty(process.env, "CAPCLI_WORKER_SANDBOX");
    else process.env["CAPCLI_WORKER_SANDBOX"] = savedSandbox;
  });
  test("valid and invalid env overrides", () => {
    Reflect.deleteProperty(process.env, "CAPCLI_ENV");
    Reflect.deleteProperty(process.env, "CAPCLI_WORKER_SANDBOX");
    assertRuntimeEnvConfig();
    process.env["CAPCLI_ENV"] = "prod";
    assertRuntimeEnvConfig();
    process.env["CAPCLI_ENV"] = "staging";
    expect(() => assertRuntimeEnvConfig()).toThrow("invalid CAPCLI_ENV");
    process.env["CAPCLI_ENV"] = "sim";
    process.env["CAPCLI_WORKER_SANDBOX"] = "off";
    expect(() => assertRuntimeEnvConfig()).toThrow("invalid CAPCLI_WORKER_SANDBOX");
    process.env["CAPCLI_WORKER_SANDBOX"] = "cooperative";
    assertRuntimeEnvConfig();
  });
  test("sandbox mode resolution precedence", () => {
    Reflect.deleteProperty(process.env, "CAPCLI_ENV");
    Reflect.deleteProperty(process.env, "CAPCLI_WORKER_SANDBOX");
    expect(resolveWorkerSandboxMode(undefined, undefined)).toBe("cooperative");
    expect(resolveWorkerSandboxMode(undefined, "prod")).toBe("required");
    expect(resolveWorkerSandboxMode(undefined, "sim")).toBe("cooperative");
    expect(resolveWorkerSandboxMode("cooperative", "prod")).toBe("cooperative");
    expect(resolveWorkerSandboxMode("required", "dev")).toBe("required");
    process.env["CAPCLI_ENV"] = "prod";
    expect(resolveWorkerSandboxMode(undefined, undefined)).toBe("required");
    process.env["CAPCLI_ENV"] = "sim";
    expect(resolveWorkerSandboxMode(undefined, undefined)).toBe("cooperative");
    process.env["CAPCLI_ENV"] = "dev";
    process.env["CAPCLI_WORKER_SANDBOX"] = "required";
    expect(resolveWorkerSandboxMode("cooperative", "dev")).toBe("required");
    process.env["CAPCLI_WORKER_SANDBOX"] = "cooperative";
    expect(resolveWorkerSandboxMode(undefined, "prod")).toBe("required");
  });
});

describe("dispatch shared core", () => {
  test("status, precondition, lease, batch size", () => {
    expect(statusOfJson(null)).toBeNull();
    expect(statusOfJson(JSON.stringify({ status: "open" }))).toBe("open");
    expect(statusOfJson(JSON.stringify({ status: 3 }))).toBeNull();
    expect(statusOfJson(JSON.stringify([1]))).toBeNull();
    expect(parsePrecondition(null)).toBeNull();
    expect(parsePrecondition(JSON.stringify({ expected_epoch: 4 }))).toEqual({ expected_epoch: 4 });
    expect(() => parsePrecondition(JSON.stringify({ expected_epoch: "x" }))).toThrow();
    expect(computeLeaseExpiryCore(1000, 500)).toBe(1500);
    expect(() => computeLeaseExpiryCore(Number.NaN, 500)).toThrow("invalid lease");
    expect(() => computeLeaseExpiryCore(1000, 0)).toThrow("invalid lease");
    expect(() => computeLeaseExpiryCore(1000, Number.POSITIVE_INFINITY)).toThrow("invalid lease");
    expect(computeWorkerBatchSizeCore(0)).toBe(1);
    expect(computeWorkerBatchSizeCore(8.9)).toBe(8);
    expect(computeWorkerBatchSizeCore(1000)).toBe(64);
  });
  test("registry resolvers and fence view def", () => {
    const reg: RegistryJson = {
      ...registry({}),
      views: {
        orders: { key_col: "id", optional_params: [], fence_cols: [], columns: [], volatile_cols: [], secret_cols: [], root_only: false },
        broken: { key_col: "", optional_params: [], fence_cols: [], columns: [], volatile_cols: [], secret_cols: [], root_only: true },
      },
      resources: {
        pay: {
          id: "pay",
          http: {
            base_url_ref: "endpoint://pay",
            auth: { type: "bearer", vault_ref: "vault://pay/key" },
            rate_limit: { calls_per_min: 10, calls_per_month: 100 },
          },
          vault_refs: ["vault://pay/key"],
          operations: { charge: { method: "POST", path: "/charge", delivery: "idempotent", req: strSchema, res: objSchema(["ok"]) } },
        },
      },
    };
    expect(resolveRegistry(reg, null)).toBe(reg);
    expect(resolveRegistry(null, null)).toBeNull();
    expect(ioResResolverOf(reg)("pay", "charge")?.kind).toBe("object");
    expect(ioResResolverOf(reg)("pay", "missing")).toBeUndefined();
    expect(ioResResolverOf(null)("pay", "charge")).toBeUndefined();
    expect(ioResResolverOf(undefined)("pay", "charge")).toBeUndefined();
    expect(resourceVaultRefsOf(reg, "io.pay.charge").length).toBe(1);
    expect(resourceVaultRefsOf(reg, "order:ord1.pay")).toEqual([]);
    expect(resourceVaultRefsOf(null, "io.pay.charge")).toEqual([]);
    expect(resourceVaultRefsOf(reg, "io.other.op")).toEqual([]);
    const def = buildFenceViewDefCore("orders", "SELECT id FROM cells", reg);
    expect(def.id).toBe("orders");
    expect(def.key_col).toBe("id");
    expect(() => buildFenceViewDefCore("missing", "SELECT 1", reg)).toThrow("unknown fence view");
    expect(() => buildFenceViewDefCore("orders", "", reg)).toThrow("invalid view definition");
    expect(() => buildFenceViewDefCore("broken", "SELECT 1", reg)).toThrow("invalid view definition");
    expect(() => buildFenceViewDefCore("orders", "SELECT 1", null)).toThrow("unknown fence view");
  });
});
