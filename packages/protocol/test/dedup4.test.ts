import { describe, expect, test } from "bun:test";
import {
  ARCHIVE_LIMITS,
  IPC_METHODS,
  STATE_EPOCH_SEMANTICS,
  assertTokenCage,
  contractFail,
  daysFromCivilCore,
  decodeExternalViewSpecCore,
  decodeIpcRequest,
  decodeStruct,
  estimateTokenCountCore,
  floorDivCore,
  frozen,
  hasRequestedOutFileCore,
  ignoreEnoentCore,
  ioUpstreamError,
  isJcsObject,
  isLeapYearCore,
  mapValueWithSchemaCore,
  matchesMetaTagsCore,
  parseDurationMsCore,
  parseHttpDateMsCore,
  parseJcsObjectCore,
  parseServerBinSpec,
  parseServerEnvSpec,
  propertyValueCore,
  registeredViewKeyCore,
  resolvePartition,
  resolvedViewSpecOfJcsCore,
  secretPathsCore,
  viewColCore,
  wireStr,
} from "../src/index.js";
import type { ParsedCommand, PatchPhase, ResolvedViewSpec, SchemaNode, ViewSpec } from "../src/index.js";

describe("unified decoders", () => {
  test("decodeStruct strict types, labels, fail override, nullable", () => {
    expect(decodeStruct({ a: "x" }, { a: { kind: "string" } }, { label: "thing" }).a).toBe("x");
    expect(() => decodeStruct({ a: 1 }, { a: { kind: "string", label: "thing.a" } }, { label: "thing" })).toThrow(
      "thing.a must be a string",
    );
    expect(decodeStruct({}, { a: { kind: "string", optional: true } }, { label: "thing" }).a).toBeUndefined();
    expect(decodeStruct({ a: null }, { a: { kind: "string", optional: true, nullable: true } }, { label: "thing" }).a).toBeNull();
    expect(() => decodeStruct({ a: "" }, { a: { kind: "string", optional: true, non_empty: true } }, { label: "thing" })).toThrow(
      "non-empty string",
    );
    expect(decodeStruct({ b: true }, { b: { kind: "boolean" } }, { label: "thing" }).b).toBe(true);
    expect(decodeStruct({}, { b: { kind: "boolean", optional: true } }, { label: "thing" }).b).toBeUndefined();
    expect(() => decodeStruct({ b: "yes" }, { b: { kind: "boolean" } }, { label: "thing" })).toThrow("must be a boolean");
    expect(decodeStruct({ n: -3 }, { n: { kind: "int" } }, { label: "thing" }).n).toBe(-3);
    expect(decodeStruct({}, { n: { kind: "int", optional: true, min: 0 } }, { label: "thing" }).n).toBeUndefined();
    expect(() => decodeStruct({ n: -1 }, { n: { kind: "int", optional: true, min: 0 } }, { label: "thing" })).toThrow("integer >= 0");
    expect(() => decodeStruct({ n: "3" }, { n: { kind: "int" } }, { label: "thing" })).toThrow("must be an integer");
    expect(decodeStruct({ m: "b" }, { m: { kind: "enum", values: ["a", "b"] as const } }, { label: "thing" }).m).toBe("b");
    expect(() => decodeStruct({ m: "z" }, { m: { kind: "enum", values: ["a", "b"] as const, label: "mode" } }, { label: "thing" })).toThrow(
      "mode must be one of: a, b",
    );
    expect(decodeStruct({ o: { x: 1 } }, { o: { kind: "object" } }, { label: "thing" }).o).toEqual({ x: 1 });
    expect(decodeStruct({}, { o: { kind: "object", optional: true } }, { label: "thing" }).o).toBeUndefined();
    expect(() => decodeStruct({ o: [] }, { o: { kind: "object" } }, { label: "thing" })).toThrow("plain object");
    const strArr = { a: { kind: "array", optional: true, items: { kind: "string" } } } as const;
    expect(decodeStruct({ a: ["x"] }, strArr, { label: "thing" }).a).toEqual(["x"]);
    expect(() => decodeStruct({ a: ["x", 1] }, strArr, { label: "thing" })).toThrow("must be a string");
    const objArr = { a: { kind: "array", items: { kind: "object" } } } as const;
    expect(decodeStruct({ a: [{ x: 1 }] }, objArr, { label: "thing" }).a).toEqual([{ x: 1 }]);
    expect(() => decodeStruct({ a: [1] }, objArr, { label: "thing" })).toThrow("must be a plain object");
    const record = { a: { kind: "record", values: { kind: "object" } } } as const;
    expect(decodeStruct({ a: { k: { x: 1 } } }, record, { label: "thing" }).a).toEqual({ k: { x: 1 } });
    expect(() => decodeStruct({ a: { k: 1 } }, record, { label: "thing" })).toThrow("must be a plain object");
    expect(() =>
      decodeStruct(
        { a: 1 },
        { a: { kind: "string", label: "a" } },
        {
          label: "thing",
          fail: (message) => {
            throw new Error(`custom:${message}`);
          },
        },
      ),
    ).toThrow("custom:a must be a string");
    expect(() => decodeStruct({ a: 1, bogus: 2 }, { a: { kind: "int" } }, { label: "thing" })).toThrow("unknown thing key");
    expect(() => decodeStruct(null, { a: { kind: "int" } }, { label: "thing" })).toThrow("thing must be a plain object");
    expect(() => decodeStruct({}, { a: { kind: "int" } }, { label: "thing" })).toThrow("thing a must be an integer");
  });
});

describe("canonical helpers", () => {
  test("frozen, isJcsObject, PatchPhase shape", () => {
    const frozenObj = frozen({ a: 1 });
    expect(Object.isFrozen(frozenObj)).toBe(true);
    expect(isJcsObject({})).toBe(true);
    expect(isJcsObject(Object.create(null))).toBe(true);
    expect(isJcsObject([])).toBe(false);
    expect(isJcsObject(new Date(0))).toBe(false);
    type Phase = PatchPhase<{ readonly hasDoc: boolean; readonly hasRow: boolean }, { readonly hasDoc: true }>;
    const phase: Phase = { hasDoc: true, hasRow: false };
    expect(phase).toEqual({ hasDoc: true, hasRow: false });
  });
  test("civil date", () => {
    expect(floorDivCore(-3, 2)).toBe(-2);
    expect(daysFromCivilCore(1970, 1, 1)).toBe(0);
    expect(isLeapYearCore(2024)).toBe(true);
    expect(isLeapYearCore(1900)).toBe(false);
    expect(isLeapYearCore(2000)).toBe(true);
    const expected = Date.UTC(2026, 11, 26, 10, 30, 0);
    expect(parseHttpDateMsCore("Sat, 26 Dec 2026 10:30:00 GMT")).toBe(expected);
    expect(parseHttpDateMsCore("Saturday, 26-Dec-26 10:30:00 GMT")).toBe(expected);
    expect(parseHttpDateMsCore("Sat Dec 26 10:30:00 2026")).toBe(expected);
    expect(parseHttpDateMsCore("Sat, 29 Feb 2025 10:30:00 GMT")).toBeNaN();
  });
  test("meta tags, registered view key, token cage skill", () => {
    expect(matchesMetaTagsCore(undefined, undefined)).toBe(true);
    expect(matchesMetaTagsCore({ fs: "rw" }, undefined)).toBe(true);
    expect(matchesMetaTagsCore(undefined, { fs: "rw" })).toBe(false);
    expect(matchesMetaTagsCore({ fs: "rw", tier: 2 }, { fs: "rw" })).toBe(true);
    expect(matchesMetaTagsCore({ fs: "ro" }, { fs: "rw" })).toBe(false);
    expect(registeredViewKeyCore("graph", "nodes")).toBe("graph.nodes");
    expect(estimateTokenCountCore(0)).toBe(0);
    expect(estimateTokenCountCore(5)).toBe(2);
    expect(() => assertTokenCage("skill", 2000)).not.toThrow();
    expect(() => assertTokenCage("skill", 2004)).toThrow("skill payload 501 tokens exceeds 500");
  });
  test("secretPathsCore and mapValueWithSchemaCore", () => {
    const schema: SchemaNode = {
      kind: "object",
      properties: {
        name: { kind: "primitive", primitive: "string", meta: {} },
        api_key: { kind: "primitive", primitive: "string", meta: { secret: true } },
        nested: {
          kind: "array",
          items: {
            kind: "object",
            properties: { token: { kind: "primitive", primitive: "string", meta: { secret: true } } },
            required: [],
            additional_properties: false,
            meta: {},
          },
          meta: {},
        },
      },
      required: [],
      additional_properties: false,
      meta: {},
    };
    expect(secretPathsCore(schema, "row")).toEqual(["row.api_key", "row.nested[].token"]);
    const mapped = mapValueWithSchemaCore(
      { name: "n", api_key: "s3cr3t", nested: [{ token: "t" }], extra: 1 },
      schema,
      (_value, node, unwrapped) => (node.meta.secret === true || unwrapped.meta.secret === true ? "[REDACTED]" : undefined),
    );
    expect(mapped).toEqual({ name: "n", api_key: "[REDACTED]", nested: [{ token: "[REDACTED]" }], extra: 1 });
    expect(mapValueWithSchemaCore(null, schema, () => "x")).toBeNull();
    expect(mapValueWithSchemaCore({ a: 1 }, null, () => "x")).toEqual({ a: 1 });
  });
});

describe("view spec", () => {
  test("viewColCore and snake_case resolved spec decode", () => {
    expect(viewColCore("id", "string", "key")).toEqual({ name: "id", type: "string", field_class: "key" });
    expect(viewColCore("note", "string", "secret", { nullable: true, values: ["a"] })).toEqual({
      name: "note",
      type: "string",
      field_class: "secret",
      nullable: true,
      values: ["a"],
    });
    const spec: ResolvedViewSpec = {
      id: "orders",
      sql: "SELECT id FROM orders",
      key_col: "id",
      optional_params: [],
      fence_cols: ["id"],
      volatile_cols: ["ts"],
      secret_cols: ["note"],
      root_only: false,
      columns: [viewColCore("id", "string", "key")],
    };
    const viewSpec: ViewSpec = spec;
    expect(viewSpec.key_col).toBe("id");
    expect(
      resolvedViewSpecOfJcsCore({
        id: "orders",
        sql: "SELECT id FROM orders",
        key_col: "id",
        optional_params: [],
        fence_cols: ["id"],
        volatile_cols: ["ts"],
        secret_cols: ["note"],
        root_only: false,
        columns: [{ name: "id", type: "string", field_class: "key" }],
      }),
    ).toEqual(spec);
    expect(() =>
      resolvedViewSpecOfJcsCore({
        id: "orders",
        sql: "SELECT id",
        keyCol: "id",
        rootOnly: false,
        optionalParams: [],
        fenceCols: [],
        volatileCols: [],
        secretCols: [],
        columns: [],
      }),
    ).toThrow("unknown view def key");
    expect(resolvedViewSpecOfJcsCore(undefined)).toBeUndefined();
  });
  test("external view decode uses registered key semantics", () => {
    const decoded = decodeExternalViewSpecCore({
      provider: "graph",
      view: "nodes",
      doc: "nodes",
      taint_policy: "aggregate",
      params: { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} },
      row: { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} },
      sim_mock: [],
    });
    expect(registeredViewKeyCore(decoded.provider, decoded.view)).toBe("graph.nodes");
    expect(() => decodeExternalViewSpecCore({ ...decoded, taint_policy: "mixed" })).toThrow(/taint_policy/);
  });
});

describe("template server specs", () => {
  test("env banned union and bin policies", () => {
    expect(parseServerEnvSpec({ env: { FOO: "bar" } }, "servers[graph]")).toEqual({ FOO: "bar" });
    expect(parseServerEnvSpec({}, "servers[graph]")).toBeUndefined();
    expect(() => parseServerEnvSpec({ env: { path: "x" } }, "servers[graph]")).toThrow("banned");
    expect(() => parseServerEnvSpec({ env: { SYSTEMROOT: "x" } }, "servers[graph]")).toThrow("banned");
    expect(() => parseServerEnvSpec({ env: { FOO: "a\nb" } }, "servers[graph]")).toThrow("must be a string");
    expect(
      parseServerBinSpec(
        { bin: "private/extensions/graph/entry.js" },
        { id: "graph", kind: "view", label: "servers[graph]", require_extension_bin: true },
      ),
    ).toEqual({ bin: "private/extensions/graph/entry.js" });
    expect(() =>
      parseServerBinSpec({ bin: "/abs/entry.js" }, { id: "graph", kind: "view", label: "servers[graph]", require_extension_bin: true }),
    ).toThrow("unsafe relative path");
    expect(parseServerBinSpec({}, { id: "io1", kind: "io", label: "servers[io1]" })).toEqual({});
    expect(() => parseServerBinSpec({ bin: "bare" }, { id: "io1", kind: "io", label: "servers[io1]" })).toThrow("absolute path");
    expect(() =>
      parseServerBinSpec({ bin: "/abs/entry.js" }, { id: "graph", kind: "view", label: "servers[graph]", require_bin_sha: true }),
    ).toThrow("requires bin_sha256");
  });
});

describe("command wire and help", () => {
  test("duration, out file, wireStr, ParsedCommand, help", () => {
    expect(parseDurationMsCore("500")).toBe(500);
    expect(parseDurationMsCore("2s")).toBe(2000);
    expect(parseDurationMsCore("2m")).toBe(120000);
    expect(parseDurationMsCore("2h")).toBe(7200000);
    expect(parseDurationMsCore("2d")).toBe(172800000);
    expect(parseDurationMsCore("2x")).toBeNull();
    expect(parseDurationMsCore("99999999999999999999d")).toBeNull();
    expect(hasRequestedOutFileCore({ args: { out: "f.json" } })).toBe(true);
    expect(hasRequestedOutFileCore({ args: {}, headers: { "x-capcli-out": "f.json" } })).toBe(true);
    expect(hasRequestedOutFileCore({ args: { out: "" }, headers: {} })).toBe(false);
    expect(wireStr({ a: "x", b: "", c: 1 }, "a")).toBe("x");
    expect(wireStr({ b: "" }, "b")).toBeUndefined();
    const parsed: ParsedCommand = { verb: "emit", positional: ["orders.place"], options: { dedup_key: "k1" } };
    expect(parsed.verb).toBe("emit");
  });
});

describe("partition named functions", () => {
  test("claim stored wins, insert stored wins", () => {
    const parsed = { kind: "cell", cell_id: "orders", msg_name: "place" } as const;
    expect(resolvePartition({ parsed, stored: "tenant1" }, "claim")).toEqual({ cell_id: "orders", partition_key: "tenant1" });
    expect(resolvePartition({ parsed: { kind: "io", resource_id: "r1", op: "get" } }, "claim")).toEqual({
      cell_id: null,
      partition_key: null,
    });
    expect(resolvePartition({ parsed, stored: "tenant2" }, "insert")).toEqual({ cell_id: "orders", partition_key: "tenant2" });
    expect(resolvePartition({ target_cell: "orders", stored: null }, "insert")).toEqual({ cell_id: "orders", partition_key: null });
  });
});

describe("ipc contract", () => {
  test("outbox.authorize present, signal.emit banned, state_epoch post-write", () => {
    expect(IPC_METHODS).toContain("outbox.authorize");
    expect(IPC_METHODS).not.toContain("signal.emit");
    expect(decodeIpcRequest("outbox.authorize", { io_id: "io1" })).toEqual({ io_id: "io1" });
    expect(() => decodeIpcRequest("outbox.authorize", { io_id: "io1", extra: 1 })).toThrow("unknown outbox.authorize params key");
    expect(STATE_EPOCH_SEMANTICS).toBe("post_write_live_partition_epoch");
    expect(decodeIpcRequest("log.snapshot", { mode: "state", limit: 10, after_key: "k", max_taint: "clean" })).toEqual({
      mode: "state",
      limit: 10,
      after_key: "k",
      max_taint: "clean",
    });
    expect(() => decodeIpcRequest("log.tail", { after_seq: 0, limit: 1, mode: "state", max_taint: "bogus" })).toThrow("max_taint");
  });
});

describe("canonical error and io helpers", () => {
  test("contractFail and ioUpstreamError", () => {
    expect(() => contractFail("boom")).toThrow("boom");
    const io = ioUpstreamError("spawn failed", Object.assign(new Error("nope"), { code: "ENOENT" }));
    expect(io.diagnostic.code).toBe("E_IO_UPSTREAM");
    expect(io.diagnostic.remedy).toBe("spawn failed (ENOENT): nope");
  });

  test("ignoreEnoentCore swallows missing, rethrows other", () => {
    expect(ignoreEnoentCore(() => 7)).toBe(7);
    expect(
      ignoreEnoentCore(() => {
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      }),
    ).toBeUndefined();
    expect(() =>
      ignoreEnoentCore(() => {
        throw Object.assign(new Error("denied"), { code: "EACCES" });
      }),
    ).toThrow("denied");
  });

  test("parseJcsObjectCore and archive skip dirs", () => {
    expect(parseJcsObjectCore('{"a":1}', "thing")).toEqual({ a: 1 });
    expect(() => parseJcsObjectCore("[1]", "thing")).toThrow("thing must be a JSON object");
    expect(propertyValueCore(Promise.resolve(1), "then")).toBeFunction();
    expect(propertyValueCore({ a: 2 }, "a")).toBe(2);
    expect(propertyValueCore(null, "a")).toBeUndefined();
    expect(ARCHIVE_LIMITS.SKIP_DIRS).toContain("node_modules");
    expect(Object.isFrozen(ARCHIVE_LIMITS.SKIP_DIRS)).toBe(true);
  });
});
