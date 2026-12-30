import { describe, expect, test } from "bun:test";
import {
  decodeSchemaNodeCore,
  decodeTransportErrorPayloadCore,
  mapTransportFailure,
  pageHelpTextCore,
  parseJsonValue,
  parsedCommandOfWireCore,
  queryRouteRequestOfParamsCore,
  reqInt,
  resolvedViewSpecOfJcsCore,
  rpcErrorOfTransportPayloadCore,
} from "../src/index.js";

describe("strict decoder residue", () => {
  test("parseJsonValue rejects duplicate keys, overflow, and negative zero", () => {
    expect(() => parseJsonValue('{"a":1,"a":2}')).toThrow("duplicate JSON key");
    expect(() => parseJsonValue('{"a":{"b":1,"b":2}}')).toThrow("duplicate JSON key");
    expect(() => parseJsonValue("1e999")).toThrow("invalid JSON number");
    expect(() => parseJsonValue('{"a":[1e999]}')).toThrow("invalid JSON number");
    expect(() => parseJsonValue("-0")).toThrow("invalid JSON number");
    expect(parseJsonValue('{"a":[1,2.5,null]}')).toEqual({ a: [1, 2.5, null] });
  });

  test("reqInt rejects negative zero", () => {
    expect(() => reqInt({ n: -0 }, "n")).toThrow("must be an integer");
    expect(reqInt({ n: 0 }, "n")).toBe(0);
  });

  test("query.route is strict with closed keys and no silent def drop", () => {
    const base = { provider: "p", view: "v", scope_key: "s", params: {} };
    expect(queryRouteRequestOfParamsCore(base).provider).toBe("p");
    expect(() => queryRouteRequestOfParamsCore({ ...base, bogus: 1 })).toThrow("unknown query.route params key");
    expect(() => queryRouteRequestOfParamsCore({ ...base, max_taint: "bogus" })).toThrow("max_taint");
    expect(() => queryRouteRequestOfParamsCore({ ...base, limit: 1.5 })).toThrow("limit must be an integer");
    expect(() => queryRouteRequestOfParamsCore({ ...base, def: { id: "x" } })).toThrow("view def");
    expect(() => queryRouteRequestOfParamsCore({ provider: "p" })).toThrow("view");
  });

  test("view def closed keys at every level", () => {
    const def = {
      id: "orders",
      sql: "SELECT id FROM orders",
      key_col: "id",
      optional_params: [],
      fence_cols: ["id"],
      volatile_cols: [],
      secret_cols: [],
      root_only: false,
      columns: [{ name: "id", type: "string", field_class: "key" }],
      params: [{ name: "limit", type: "int", optional: true }],
    };
    expect(resolvedViewSpecOfJcsCore(def)?.id).toBe("orders");
    expect(() => resolvedViewSpecOfJcsCore({ ...def, bogus: 1 })).toThrow("unknown view def key");
    expect(() => resolvedViewSpecOfJcsCore({ ...def, columns: [{ name: "id", type: "string", field_class: "key", bogus: 1 }] })).toThrow(
      "unknown view def column key",
    );
    expect(() => resolvedViewSpecOfJcsCore({ ...def, params: [{ name: "limit", type: "int" }] })).toThrow("optional");
    expect(resolvedViewSpecOfJcsCore(undefined)).toBeUndefined();
  });

  test("schema node snake keys and strict closed objects", () => {
    const fail = (m: string): never => {
      throw new Error(m);
    };
    const node = decodeSchemaNodeCore(
      {
        kind: "object",
        properties: { ref: { kind: "primitive", primitive: "string", meta: { ref_cell: "orders" } } },
        required: ["ref"],
        additional_properties: false,
        meta: {},
      },
      "schema",
      fail,
    );
    expect(node.kind).toBe("object");
    expect(() => decodeSchemaNodeCore({ kind: "object", properties: {}, required: [], meta: {} }, "schema", fail)).toThrow(
      "additional_properties must be false",
    );
    expect(
      decodeSchemaNodeCore({ kind: "object", properties: {}, required: [], additionalProperties: false, meta: {} }, "schema", fail),
    ).toEqual({ kind: "object", properties: {}, required: [], additional_properties: false, meta: {} });
    expect(() =>
      decodeSchemaNodeCore({ kind: "object", properties: {}, required: [], additionalProperties: true, meta: {} }, "schema", fail),
    ).toThrow("additional_properties must be false");
    expect(() =>
      decodeSchemaNodeCore(
        { kind: "object", properties: {}, required: [], additional_properties: false, additionalProperties: false, meta: {} },
        "schema",
        fail,
      ),
    ).toThrow("exactly one of");
  });

  test("single rpc error mapper preserves code and details", () => {
    const payload = {
      code: "E_IO_RATE_LIMIT",
      retryable: true,
      trace_id: "trace_1",
      hint: "slow down",
      retry_after_ms: 250,
      expected: "a",
      actual: "b",
      op_id: "op_1",
    };
    expect(decodeTransportErrorPayloadCore(payload)).toEqual(payload);
    const err = rpcErrorOfTransportPayloadCore(payload);
    expect(err.diagnostic.code).toBe("E_IO_RATE_LIMIT");
    expect(err.diagnostic.retryable).toBe(true);
    expect(err.diagnostic.retry_after_ms).toBe(250);
    expect(err.diagnostic.trace_id).toBe("trace_1");
    expect(err.diagnostic.expected).toBe("a");
    expect(err.diagnostic.actual).toBe("b");
    expect(err.diagnostic.op_id).toBe("op_1");
    const mapped = mapTransportFailure({ kind: "capcli", diagnostic: err.diagnostic, exitCode: err.exitCode }, "other_trace");
    expect(mapped.error).toEqual(payload);
    expect(() => decodeTransportErrorPayloadCore({ ...payload, bogus: 1 })).toThrow("unknown rpc error key");
    expect(() => rpcErrorOfTransportPayloadCore({ ...payload, code: "E_BOGUS" })).toThrow("not a diagnostic code");
  });

  test("parsed command builder is strict", () => {
    const cmd = parsedCommandOfWireCore("emit", ["orders.place"], { dedup_key: "k1", wait: true });
    expect(cmd.verb).toBe("emit");
    if (cmd.verb === "emit") expect(cmd.options.dedupKey).toBe("k1");
    expect(() => parsedCommandOfWireCore("emit", [], { wait: "yes" })).toThrow("wait");
    expect(() => parsedCommandOfWireCore("permit", ["grant"], { taint: "bogus" })).toThrow("taint");
  });

  test("help paging honors budget and after", () => {
    const text = Array.from({ length: 40 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n");
    const page = pageHelpTextCore(text, "0", 50);
    expect(page.nextOffset).not.toBeNull();
    expect(page.text).toContain("next page: sync.after=");
    expect(() => pageHelpTextCore(text, "bogus", 50)).toThrow("line offset");
    expect(() => pageHelpTextCore(text, "0", 0)).toThrow("budget");
  });
});
