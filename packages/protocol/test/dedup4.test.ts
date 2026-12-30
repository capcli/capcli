import { describe, expect, test } from "bun:test";
import {
  ARCHIVE_LIMITS,
  IPC_METHODS,
  IPC_REQUEST_KEYS,
  STATE_EPOCH_SEMANTICS,
  assertIpcRequestParams,
  assertTokenCage,
  bunExecutableNotFoundError,
  contractFail,
  daysFromCivilCore,
  decodeExternalViewSpecCore,
  estimateTokenCountCore,
  floorDivCore,
  formatAmzDateCore,
  frozen,
  hasRequestedOutFileCore,
  ignoreEnoentCore,
  ioUpstreamError,
  isLeapYearCore,
  isPlainRecord,
  mapValueWithSchemaCore,
  matchesMetaTagsCore,
  optBool,
  optInt,
  optObj,
  optStr,
  optStrArr,
  parseDurationMsCore,
  parseHttpDateMsCore,
  parseJcsObjectCore,
  parseServerBinSpec,
  parseServerEnvSpec,
  propertyValueCore,
  registeredViewKeyCore,
  renderHelpTextCore,
  reqBool,
  reqEnum,
  reqInt,
  reqObj,
  reqObjArr,
  reqRecordOf,
  reqStr,
  resolveClaimPartition,
  resolveInsertPartition,
  resolvedViewSpecOfJcsCore,
  retryOnWindowsBusyCore,
  secretPathsCore,
  viewColCore,
  wireStr,
} from "../src/index.js";
import type { ParsedCommand, PatchPhase, ResolvedViewSpec, SchemaNode, ViewSpec } from "../src/index.js";

describe("unified decoders", () => {
  test("strict types, labels, fail override, nullable", () => {
    expect(reqStr({ a: "x" }, "a")).toBe("x");
    expect(() => reqStr({ a: 1 }, "a", { label: "thing.a" })).toThrow("thing.a must be a string");
    expect(optStr({}, "a")).toBeUndefined();
    expect(optStr({ a: null }, "a", { nullable: true })).toBeUndefined();
    expect(() => optStr({ a: null }, "a", { nullMessage: "a must not be null" })).toThrow("a must not be null");
    expect(() => optStr({ a: "" }, "a", { nonEmpty: true })).toThrow("non-empty string");
    expect(reqBool({ b: true }, "b")).toBe(true);
    expect(optBool({}, "b")).toBeUndefined();
    expect(() => optBool({ b: "yes" }, "b")).toThrow("must be a boolean");
    expect(reqInt({ n: -3 }, "n")).toBe(-3);
    expect(optInt({}, "n", { min: 0 })).toBeUndefined();
    expect(() => optInt({ n: -1 }, "n", { min: 0 })).toThrow("integer >= 0");
    expect(() => reqInt({ n: "3" }, "n")).toThrow("must be an integer");
    expect(reqEnum({ m: "b" }, "m", ["a", "b"] as const)).toBe("b");
    expect(() => reqEnum({ m: "z" }, "m", ["a", "b"] as const, { label: "mode" })).toThrow("mode must be one of: a, b");
    expect(reqObj({ o: { x: 1 } }, "o")).toEqual({ x: 1 });
    expect(optObj({}, "o")).toBeUndefined();
    expect(() => reqObj({ o: [] }, "o")).toThrow("plain object");
    expect(optStrArr({ a: ["x"] }, "a")).toEqual(["x"]);
    expect(() => optStrArr({ a: ["x", 1] }, "a")).toThrow("string array");
    expect(reqObjArr({ a: [{ x: 1 }] }, "a")).toEqual([{ x: 1 }]);
    expect(() => reqObjArr({ a: [1] }, "a")).toThrow("object[]");
    expect(reqRecordOf({ a: { k: { x: 1 } } }, "a")).toEqual([["k", { x: 1 }]]);
    expect(() => reqRecordOf({ a: { k: 1 } }, "a")).toThrow("a.k must be a plain object");
    expect(() =>
      reqStr({ a: 1 }, "a", {
        fail: (message) => {
          throw new Error(`custom:${message}`);
        },
      }),
    ).toThrow("custom:a must be a string");
  });
});

describe("canonical helpers", () => {
  test("frozen, isPlainRecord, PatchPhase shape", () => {
    const frozenObj = frozen({ a: 1 });
    expect(Object.isFrozen(frozenObj)).toBe(true);
    expect(isPlainRecord({})).toBe(true);
    expect(isPlainRecord(Object.create(null))).toBe(true);
    expect(isPlainRecord([])).toBe(false);
    expect(isPlainRecord(new Date(0))).toBe(false);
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
    expect(formatAmzDateCore(expected)).toBe("20261226T103000Z");
    expect(formatAmzDateCore(0)).toBe("19700101T000000Z");
    expect(formatAmzDateCore(-1)).toBe("19691231T235959Z");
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
        { id: "graph", kind: "view", label: "servers[graph]", requireExtensionBin: true },
      ),
    ).toEqual({ bin: "private/extensions/graph/entry.js" });
    expect(() =>
      parseServerBinSpec({ bin: "/abs/entry.js" }, { id: "graph", kind: "view", label: "servers[graph]", requireExtensionBin: true }),
    ).toThrow("unsafe relative path");
    expect(parseServerBinSpec({}, { id: "io1", kind: "io", label: "servers[io1]" })).toEqual({});
    expect(() => parseServerBinSpec({ bin: "bare" }, { id: "io1", kind: "io", label: "servers[io1]" })).toThrow("absolute path");
    expect(() =>
      parseServerBinSpec({ bin: "/abs/entry.js" }, { id: "graph", kind: "view", label: "servers[graph]", requireBinSha: true }),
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
    const parsed: ParsedCommand = { verb: "emit", positional: ["orders.place"], options: { dedupKey: "k1" } };
    expect(parsed.verb).toBe("emit");
    expect(renderHelpTextCore()).toContain("capcli — deterministic signal ledger");
    expect(renderHelpTextCore({ verb: "query" })).toContain("capcli query");
    expect(renderHelpTextCore({ verb: "init", remote: true })).toContain("capcli-remote init — unavailable");
    expect(renderHelpTextCore({ remote: true })).toContain("capcli-remote —");
  });
});

describe("partition named functions", () => {
  test("claim stored wins, insert stored wins", () => {
    const parsed = { kind: "cell", cellId: "orders", msgName: "place" } as const;
    expect(resolveClaimPartition({ parsed, stored: "tenant1" })).toEqual({ cellId: "orders", partitionKey: "tenant1" });
    expect(resolveClaimPartition({ parsed: { kind: "io", resourceId: "r1", op: "get" } })).toEqual({
      cellId: null,
      partitionKey: null,
    });
    expect(resolveInsertPartition({ parsed, stored: "tenant2" })).toEqual({ cellId: "orders", partitionKey: "tenant2" });
    expect(resolveInsertPartition({ targetCell: "orders", stored: null })).toEqual({ cellId: "orders", partitionKey: null });
  });
});

describe("ipc contract", () => {
  test("outbox.authorize present, signal.emit banned, state_epoch post-write", () => {
    expect(IPC_METHODS).toContain("outbox.authorize");
    expect(IPC_METHODS).not.toContain("signal.emit");
    expect(IPC_REQUEST_KEYS["outbox.authorize"]).toEqual(["io_id"]);
    expect(() => assertIpcRequestParams("outbox.authorize", { io_id: "io1" })).not.toThrow();
    expect(() => assertIpcRequestParams("outbox.authorize", { io_id: "io1", extra: 1 })).toThrow("unknown ipc outbox.authorize");
    expect(STATE_EPOCH_SEMANTICS).toBe("post_write_live_partition_epoch");
    expect(IPC_REQUEST_KEYS["log.snapshot"]).toContain("limit");
    expect(IPC_REQUEST_KEYS["log.snapshot"]).toContain("after_key");
    expect(IPC_REQUEST_KEYS["log.snapshot"]).toContain("max_taint");
    expect(IPC_REQUEST_KEYS["log.tail"]).toContain("max_taint");
    expect(() => assertIpcRequestParams("log.snapshot", { mode: "state", limit: 10, after_key: "k", max_taint: "clean" })).not.toThrow();
  });
});

describe("canonical error and io helpers", () => {
  test("contractFail, ioUpstreamError, bunExecutableNotFoundError", () => {
    expect(() => contractFail("boom")).toThrow("boom");
    const io = ioUpstreamError("spawn failed", Object.assign(new Error("nope"), { code: "ENOENT" }));
    expect(io.diagnostic.code).toBe("E_IO_UPSTREAM");
    expect(io.diagnostic.remedy).toBe("spawn failed (ENOENT): nope");
    expect(bunExecutableNotFoundError("/x/bun").diagnostic.remedy).toContain("bun executable not found (process.execPath=/x/bun)");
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

  test("retryOnWindowsBusyCore retries busy on windows only", () => {
    let attempts = 0;
    const sleeps: number[] = [];
    const out = retryOnWindowsBusyCore(
      () => {
        attempts += 1;
        if (attempts < 3) throw Object.assign(new Error("busy"), { code: "EBUSY" });
        return "ok";
      },
      (ms) => sleeps.push(ms),
      true,
    );
    expect(out).toBe("ok");
    expect(sleeps).toEqual([25, 25]);
    expect(() =>
      retryOnWindowsBusyCore(
        () => {
          throw Object.assign(new Error("busy"), { code: "EBUSY" });
        },
        () => undefined,
        false,
      ),
    ).toThrow("busy");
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
