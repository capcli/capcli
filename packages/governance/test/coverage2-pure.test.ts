import { describe, expect, test } from "bun:test";
import {
  type CellFixtureTurn,
  type CellManifest,
  DEFAULT_SYSTEM_BLOBS,
  DEFAULT_SYSTEM_LIMITS,
  type Effect,
  FROZEN_LIMITS,
  type RegistryCellEntry,
  type RegistryJson,
  type SafeRetireMetrics,
  type SchemaNode,
} from "@capcli/protocol";
import { computeModuleComplexitiesCore, enforceLibCeilingsCore, enforceVerifyCeilingsCore } from "../src/ast-metrics.core.js";
import { parseTsSource } from "../src/ast-util.core.js";
import { assertFixtureExpectEffectsCore } from "../src/fixture-assert.core.js";
import { assertOpenApiServersSafeCore, parseOpenApiJsonCore } from "../src/openapi-parse.core.js";
import { syncOpenApiResource } from "../src/openapi.wire.js";
import { checkSafeRetireCore } from "../src/safe-retire.core.js";

const strSchema: SchemaNode = { kind: "primitive", primitive: "string", meta: {} };

const fixture = (expectEffects: CellFixtureTurn["expectEffects"]): CellFixtureTurn => ({
  name: "fx1",
  golden: true,
  state: null,
  message: "go",
  payload: {},
  expectEffects,
});

describe("fixture expect-effects assert", () => {
  test("matching send/io/cancel/mutate targets pass", () => {
    const effects: readonly Effect[] = [
      { kind: "Send", target: "order:1.pay", payload: {} },
      { kind: "Io", resource_id: "pay", op: "charge", request: {}, reply_to: "order.done" },
      { kind: "Cancel", match_kind: "cancel_key", match_value: "k1" },
      { kind: "Mutate", mode: "set", next_state: { n: 1 } },
      { kind: "Fail", terminal_reason: "nope" },
    ];
    const want = fixture([
      { kind: "Send", target: "order:1.pay" },
      { kind: "Io", target: "pay.charge" },
      { kind: "Cancel", target: "k1" },
      { kind: "Mutate" },
      { kind: "Fail" },
    ]);
    expect(assertFixtureExpectEffectsCore("order", want, { effects, logs: [] })).toEqual([]);
  });
  test("count mismatch reports measured and ceiling", () => {
    const diags = assertFixtureExpectEffectsCore("order", fixture([{ kind: "Send" }]), { effects: [], logs: ["x"] });
    expect(diags.length).toBe(1);
    expect(diags[0]?.measured).toBe(0);
    expect(diags[0]?.ceiling).toBe(1);
    expect(diags[0]?.remedy).toContain("expected 1 effects, got 0");
  });
  test("kind mismatch and target mismatch each diagnosed", () => {
    const effects: readonly Effect[] = [
      { kind: "Mutate", mode: "delete" },
      { kind: "Send", target: "a.b", payload: null },
      { kind: "Io", resource_id: "r", op: "op", request: null, reply_to: "c.m" },
    ];
    const want = fixture([{ kind: "Send" }, { kind: "Send", target: "x.y" }, { kind: "Io", target: "r.other" }]);
    const diags = assertFixtureExpectEffectsCore("order", want, { effects, logs: [] });
    expect(diags.length).toBe(3);
    expect(diags[0]?.remedy).toContain("expected Send, got Mutate");
    expect(diags[1]?.remedy).toContain("expected target x.y, got a.b");
    expect(diags[2]?.remedy).toContain("expected target r.other, got r.op");
  });
  test("target expected on targetless effect reports none", () => {
    const diags = assertFixtureExpectEffectsCore("order", fixture([{ kind: "Mutate", target: "t" }]), {
      effects: [{ kind: "Mutate", mode: "delete" }],
      logs: [],
    });
    expect(diags.length).toBe(1);
    expect(diags[0]?.remedy).toContain("got none");
  });
});

const cellEntry = (retired?: boolean): RegistryCellEntry => ({
  doc: "cell doc",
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
  ...(retired === undefined ? {} : { retired }),
});

const registry = (cells: Readonly<Record<string, RegistryCellEntry>>): RegistryJson => ({
  bundle_sha256: "a".repeat(64),
  limits: DEFAULT_SYSTEM_LIMITS,
  blobs: DEFAULT_SYSTEM_BLOBS,
  cells,
  views: {},
  resources: {},
});

const metrics = (queued: Readonly<Record<string, number>>, pending: Readonly<Record<string, number>>): SafeRetireMetrics => ({
  queued_signals_by_cell: queued,
  pending_io_by_cell: pending,
});

describe("safe retire core", () => {
  test("null previous registry retires freely", () => {
    expect(checkSafeRetireCore(null, registry({}), metrics({ a: 5 }, { a: 5 }), { a: 5 })).toEqual([]);
  });
  test("kept active cell is not checked even with live work", () => {
    const prev = registry({ a: cellEntry() });
    const next = registry({ a: cellEntry(false) });
    expect(checkSafeRetireCore(prev, next, metrics({ a: 3 }, { a: 2 }), { a: 1 })).toEqual([]);
  });
  test("removed cell with live cells, queued signals and pending io yields three diags", () => {
    const prev = registry({ a: cellEntry(), b: cellEntry() });
    const next = registry({ b: cellEntry() });
    const diags = checkSafeRetireCore(prev, next, metrics({ a: 2 }, { a: 4 }), { a: 3 });
    expect(diags.length).toBe(3);
    expect(diags.map((d) => d.remedy)).toEqual([
      "cannot retire a: 3 live cells",
      "cannot retire a: 2 queued signals",
      "cannot retire a: 4 pending io",
    ]);
    expect(diags.map((d) => d.measured)).toEqual([3, 2, 4]);
  });
  test("retired flag with no live work passes; missing metric keys count zero", () => {
    const prev = registry({ a: cellEntry(), b: cellEntry() });
    const next = registry({ a: cellEntry(true) });
    expect(checkSafeRetireCore(prev, next, metrics({}, {}), {})).toEqual([]);
  });
  test("only the nonzero blockers are reported per cell", () => {
    const prev = registry({ a: cellEntry(), b: cellEntry() });
    const diags = checkSafeRetireCore(prev, registry({}), metrics({ b: 1 }, { a: 1 }), { a: 0, b: 2 });
    expect(diags.map((d) => d.remedy)).toEqual([
      "cannot retire a: 1 pending io",
      "cannot retire b: 2 live cells",
      "cannot retire b: 1 queued signals",
    ]);
  });
});

const manifest = (over: Partial<CellManifest> = {}): CellManifest => ({
  id: "order",
  doc: "order cell",
  schema_ver: 1,
  concurrency: { mode: "stateless" },
  retired: false,
  indexes: [],
  state_schema: null,
  required_rights: [],
  limits: {},
  messages: { go: { schema: strSchema, require_clean: true } },
  subscribes: {},
  ...over,
});

describe("ast metrics ceilings", () => {
  test("complexities count branches per function, nested functions separate", () => {
    const src = [
      "export function a(x: number): number { if (x > 0 && x < 9) return 1; return x > 9 ? 2 : 3; }",
      "export const b = (xs: number[]): number => { let s = 0; for (const x of xs) { s += x ?? 0; } while (s > 100) s--; return s; };",
      "export function c(): number { try { return 1; } catch { return 0; } }",
      "export function d(x: number): number { const inner = (): number => (x > 0 ? 1 : 0); switch (x) { case 1: return inner(); default: return 0; } }",
      "export function e(o: Record<string, number>): number { let s = 0; for (const k in o) s += o[k] ?? 0; do { s++; } while (s < 0); return s || 7; }",
    ].join("\n");
    expect(computeModuleComplexitiesCore(parseTsSource("module.ts", src))).toEqual([4, 4, 2, 2, 2, 5]);
    expect(computeModuleComplexitiesCore(parseTsSource("module.ts", "export const x = 1;"))).toEqual([]);
  });
  test("clean manifest within ceilings passes", () => {
    expect(
      enforceVerifyCeilingsCore(manifest({ summary: "short" }), [fixture([])], [1, FROZEN_LIMITS.MAX_HANDLER_COMPLEXITY], 100, 4),
    ).toEqual([]);
  });
  test("every ceiling breach is diagnosed with measured values", () => {
    const manyMessages = Object.fromEntries(
      Array.from({ length: FROZEN_LIMITS.MAX_CELL_MESSAGES + 1 }, (_, i) => [`m${i}`, { schema: strSchema, require_clean: true }]),
    );
    const bad = manifest({
      doc: "  ",
      summary: "",
      messages: manyMessages,
      required_rights: Array.from({ length: FROZEN_LIMITS.MAX_CELL_RIGHTS + 1 }, (_, i) => `emit:c${i}.go`),
      indexes: ["a", "b", "c"],
    });
    const diags = enforceVerifyCeilingsCore(
      bad,
      [],
      [FROZEN_LIMITS.MAX_HANDLER_COMPLEXITY + 2],
      FROZEN_LIMITS.MAX_WORKER_BUNDLE_BYTES + 1,
      2,
    );
    expect(diags.length).toBe(8);
    const remedies = diags.map((d) => d.remedy).join("\n");
    expect(remedies).toContain("messages");
    expect(remedies).toContain("rights");
    expect(remedies).toContain("indexes");
    expect(remedies).toContain("worker bytes");
    expect(remedies).toContain("fn[0] complexity");
    expect(remedies).toContain("missing doc()");
    expect(remedies).toContain("summary length invalid");
    expect(remedies).toContain("at least one fixture");
  });
  test("overlong summary, duplicate fixtures, retired cell needs no fixture", () => {
    const long = manifest({ summary: "x".repeat(FROZEN_LIMITS.MAX_CELL_SUMMARY_CHARS + 1) });
    const dup = enforceVerifyCeilingsCore(long, [fixture([]), fixture([]), { ...fixture([]), name: "other" }, fixture([])], [1], 10, 4);
    expect(dup.map((d) => d.remedy)).toEqual([
      "cell order summary length invalid",
      "cell order duplicate fixture fx1",
      "cell order duplicate fixture fx1",
    ]);
    expect(enforceVerifyCeilingsCore(manifest({ retired: true }), [], [1], 10, 4)).toEqual([]);
  });
  test("lib ceilings per file and total", () => {
    expect(enforceLibCeilingsCore([10, FROZEN_LIMITS.MAX_LIB_FILE_LOC])).toEqual([]);
    const perFile = enforceLibCeilingsCore([FROZEN_LIMITS.MAX_LIB_FILE_LOC + 5, 10]);
    expect(perFile.length).toBe(1);
    expect(perFile[0]?.remedy).toContain("lib file[0]");
    const many = Array.from({ length: 6 }, () => FROZEN_LIMITS.MAX_LIB_FILE_LOC);
    const total = enforceLibCeilingsCore(many);
    expect(total.length).toBe(1);
    expect(total[0]?.remedy).toContain("lib total");
    expect(total[0]?.measured).toBe(6 * FROZEN_LIMITS.MAX_LIB_FILE_LOC);
  });
});

const richSpec = JSON.stringify({
  openapi: "3.1.0",
  info: { title: "Rich", version: "2" },
  servers: [{ url: "https://{host}/v1", variables: { host: { default: "api.example.com", enum: ["api.example.com", "eu.example.com"] } } }],
  components: {
    schemas: {
      Item: {
        type: "object",
        properties: {
          id: { type: "integer" },
          tag: { type: "string", nullable: true },
          kind: { enum: ["a", "b", 3, true, null] },
          scores: { type: "array", items: { type: "number" } },
          nested: { properties: { flag: { type: "boolean" } } },
          refd: { $ref: "#/components/schemas/Leaf" },
        },
        required: ["id"],
      },
      Leaf: { type: "string" },
    },
    parameters: { Tenant: { name: "tenant", in: "query", required: true, schema: { type: "string" } } },
  },
  paths: {
    "/items/{id}": {
      parameters: [
        { name: "id", in: "path", schema: { type: "integer" } },
        { name: "x-trace", in: "header", schema: { type: "string" } },
        { name: "", in: "query", schema: { type: "string" } },
      ],
      get: {
        operationId: "getItem",
        parameters: [{ $ref: "#/components/parameters/Tenant" }, { name: "id", in: "query", schema: { type: "string" } }],
        responses: { "201": { description: "made", content: { "application/json": { schema: { $ref: "#/components/schemas/Item" } } } } },
      },
      delete: { operationId: "deleteItem", responses: { default: { description: "gone" } } },
      summary: "not an op",
    },
    "/plain": { post: { responses: { "200": { description: "ok" } } } },
    "/broken": "not an object",
  },
});

describe("openapi parse branches", () => {
  test("refs, enums, nullable, params merge, response fallbacks", () => {
    const ops = parseOpenApiJsonCore(richSpec, ["getItem", "deleteItem", "getItem"], "b".repeat(64));
    expect(ops.map((o) => o.op_id)).toEqual(["deleteItem", "getItem"]);
    const get = ops[1];
    expect(get?.method).toBe("GET");
    expect(get?.path).toBe("/items/{id}");
    expect(get?.req.kind).toBe("object");
    if (get?.req.kind === "object") {
      expect(Object.keys(get.req.properties).sort()).toEqual(["id", "tenant"]);
      expect(get.req.required).toEqual(["id", "tenant"]);
      expect(get.req.properties["id"]).toEqual({ kind: "primitive", primitive: "int", meta: {} });
    }
    expect(get?.res.kind).toBe("object");
    if (get?.res.kind === "object") {
      expect(get.res.required).toEqual(["id"]);
      expect(get.res.properties["tag"]?.kind).toBe("nullable");
      expect(get.res.properties["kind"]).toEqual({ kind: "enum", values: ["a", "b", 3, true], meta: {} });
      expect(get.res.properties["scores"]?.kind).toBe("array");
      expect(get.res.properties["nested"]?.kind).toBe("object");
      expect(get.res.properties["refd"]).toEqual({ kind: "primitive", primitive: "string", meta: {} });
    }
    expect(ops[0]?.res).toEqual({ kind: "object", properties: {}, required: [], additional_properties: false, meta: {} });
  });
  test("server variable expansion validates every combo", () => {
    assertOpenApiServersSafeCore(richSpec);
    const localVar = JSON.stringify({
      servers: [{ url: "http://{host}:8080", variables: { host: { default: "127.0.0.1" } } }],
    });
    expect(() => assertOpenApiServersSafeCore(localVar)).toThrow();
    assertOpenApiServersSafeCore(localVar, { allowLocalServers: true });
    assertOpenApiServersSafeCore(JSON.stringify({ servers: [{ url: "/relative/path" }] }), { allowLocalServers: true });
    assertOpenApiServersSafeCore(JSON.stringify({ openapi: "3.0.0" }));
  });
  test("server document shape errors", () => {
    expect(() => assertOpenApiServersSafeCore("[1]")).toThrow("must be JSON object");
    expect(() => assertOpenApiServersSafeCore('{"servers":{}}')).toThrow("must be array");
    expect(() => assertOpenApiServersSafeCore('{"servers":[{}]}')).toThrow("missing url");
    expect(() => assertOpenApiServersSafeCore('{"servers":[{"url":"https://{h}/","variables":{"h":{}}}]}')).toThrow("missing default");
    expect(() => assertOpenApiServersSafeCore('{"servers":[{"url":"https://{nope}.example.com/"}]}')).toThrow("unknown variable");
  });
  test("server combo explosion is bounded", () => {
    const vars = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`v${i}`, { default: "a", enum: ["a", "b"] }]));
    const doc = JSON.stringify({ servers: [{ url: "https://api.example.com/", variables: vars }] });
    expect(() => assertOpenApiServersSafeCore(doc)).toThrow("bounded combinations");
  });
});

const specWith = (schema: unknown): string =>
  JSON.stringify({
    openapi: "3.0.0",
    paths: {
      "/x": {
        post: {
          operationId: "doX",
          requestBody: { content: { "application/json": { schema } } },
          responses: { "200": { description: "ok" } },
        },
      },
    },
  });

describe("openapi schema rejection branches", () => {
  test("combinators, untyped, bad type, array without items, empty enum", () => {
    expect(() => parseOpenApiJsonCore(specWith({ oneOf: [{ type: "string" }] }), ["doX"], "c".repeat(64))).toThrow("oneOf");
    expect(() => parseOpenApiJsonCore(specWith({ anyOf: [] }), ["doX"], "c".repeat(64))).toThrow("anyOf");
    expect(() => parseOpenApiJsonCore(specWith({ allOf: [] }), ["doX"], "c".repeat(64))).toThrow("allOf");
    expect(() => parseOpenApiJsonCore(specWith({ not: {} }), ["doX"], "c".repeat(64))).toThrow("not");
    expect(() => parseOpenApiJsonCore(specWith({ description: "x" }), ["doX"], "c".repeat(64))).toThrow("untyped");
    expect(() => parseOpenApiJsonCore(specWith({ type: "file" }), ["doX"], "c".repeat(64))).toThrow("untyped");
    expect(() => parseOpenApiJsonCore(specWith({ type: "array" }), ["doX"], "c".repeat(64))).toThrow("missing items");
    expect(() => parseOpenApiJsonCore(specWith({ enum: [null, {}] }), ["doX"], "c".repeat(64))).toThrow("no primitive values");
    expect(() => parseOpenApiJsonCore(specWith("nope"), ["doX"], "c".repeat(64))).toThrow("must be object");
  });
  test("ref errors: external, cyclic, unresolved, escaped segments", () => {
    expect(() => parseOpenApiJsonCore(specWith({ $ref: "https://example.com/x.json" }), ["doX"], "c".repeat(64))).toThrow("external");
    expect(() => parseOpenApiJsonCore(specWith({ $ref: 7 }), ["doX"], "c".repeat(64))).toThrow("external");
    expect(() => parseOpenApiJsonCore(specWith({ $ref: "#/components/schemas/Missing" }), ["doX"], "c".repeat(64))).toThrow("unresolved");
    const cyclic = JSON.stringify({
      paths: {
        "/x": {
          post: {
            operationId: "doX",
            requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/A" } } } },
            responses: {},
          },
        },
      },
      components: { schemas: { A: { $ref: "#/components/schemas/B" }, B: { $ref: "#/components/schemas/A" } } },
    });
    expect(() => parseOpenApiJsonCore(cyclic, ["doX"], "c".repeat(64))).toThrow("cyclic");
    const escaped = JSON.stringify({
      paths: {
        "/x": {
          post: {
            operationId: "doX",
            requestBody: { content: { "application/json": { schema: { $ref: "#/components/schemas/a~1b~0c" } } } },
            responses: {},
          },
        },
      },
      components: { schemas: { "a/b~c": { type: "boolean" } } },
    });
    const ops = parseOpenApiJsonCore(escaped, ["doX"], "c".repeat(64));
    expect(ops[0]?.req).toEqual({ kind: "primitive", primitive: "boolean", meta: {} });
  });
  test("document and selection errors", () => {
    expect(() => parseOpenApiJsonCore("[]", ["doX"], "c".repeat(64))).toThrow("missing paths");
    expect(() => parseOpenApiJsonCore('{"paths":[]}', ["doX"], "c".repeat(64))).toThrow("missing paths");
    expect(() => parseOpenApiJsonCore(richSpec, [], "c".repeat(64))).toThrow("selectedOps count");
    const tooMany = Array.from({ length: FROZEN_LIMITS.MAX_OPENAPI_OPS + 1 }, (_, i) => `op${i}`);
    expect(() => parseOpenApiJsonCore(richSpec, tooMany, "c".repeat(64))).toThrow("selectedOps count");
    expect(() => parseOpenApiJsonCore(richSpec, ["getItem"], "not-hex")).toThrow();
    const dup = JSON.stringify({
      paths: {
        "/a": { get: { operationId: "same", responses: {} } },
        "/b": { get: { operationId: "same", responses: {} } },
      },
    });
    expect(() => parseOpenApiJsonCore(dup, ["same"], "c".repeat(64))).toThrow("duplicate");
    const dupSamePath = JSON.stringify({
      paths: { "/a": { get: { operationId: "same", responses: {} }, post: { operationId: "same", responses: {} } } },
    });
    expect(() => parseOpenApiJsonCore(dupSamePath, ["same"], "c".repeat(64))).toThrow("duplicate");
  });
  test("syncOpenApiResource local and remote-source validation", () => {
    const local = syncOpenApiResource({ resource_id: "rich", source: "file:spec.json", ops: ["getItem"], fetch_remote: false }, richSpec);
    expect(local.resource_id).toBe("rich");
    expect(local.spec_sha256.length).toBe(64);
    expect(local.ops.map((o) => o.op_id)).toEqual(["getItem"]);
    expect(local.generated_ts).toContain("getItem");
    const remote = syncOpenApiResource(
      { resource_id: "rich", source: "https://api.example.com/openapi.json", ops: ["deleteItem"], fetch_remote: true },
      richSpec,
    );
    expect(remote.ops[0]?.op_id).toBe("deleteItem");
    expect(() =>
      syncOpenApiResource({ resource_id: "rich", source: "http://127.0.0.1/spec", ops: ["getItem"], fetch_remote: true }, richSpec),
    ).toThrow();
  });
});
