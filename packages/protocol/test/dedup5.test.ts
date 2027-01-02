import { describe, expect, test } from "bun:test";
import {
  DiagCode,
  assertSafeEgressUrl,
  classifySchemaField,
  createCapcliError,
  decodeRpcErrorPayload,
  decodeSchemaMetaMapCore,
  decodeStruct,
  encodeKeysetCursor,
  errorOfRpcPayload,
  normalizeVaultBackendCore,
  parseKeysetCursor,
  schemaColumnType,
  schemaLookupAtPath,
  sortRecord,
  sortRecordEntries,
  toErrorPayload,
  unwrapSchemaMeta,
} from "../src/index.js";
import type { SchemaNode } from "../src/index.js";

describe("decodeStruct", () => {
  const spec = {
    name: { kind: "string", non_empty: true },
    count: { kind: "int", min: 0, max: 10 },
    ratio: { kind: "number", optional: true },
    mode: { kind: "enum", values: ["a", "b"] },
    tags: { kind: "array", items: { kind: "string" } },
    nested: { kind: "struct", optional: true, fields: { flag: { kind: "boolean" }, note: { kind: "string", nullable: true } } },
    labels: { kind: "record", optional: true, values: { kind: "int" } },
    maybe: { kind: "string", optional: true, nullable: true },
    raw: { kind: "jcs", optional: true },
    obj: { kind: "object", optional: true },
    custom: {
      kind: "custom",
      optional: true,
      decode: (value: unknown, label: string, fail: (message: string) => never) =>
        typeof value === "string" ? value.length : fail(`${label} must be a string`),
    },
  } as const;

  test("decodes required optional nullable enum array nested record custom", () => {
    const out = decodeStruct(
      {
        name: "x",
        count: 3,
        mode: "b",
        tags: ["t"],
        nested: { flag: true, note: null },
        labels: { a: 1 },
        maybe: null,
        raw: [1],
        obj: { k: 1 },
        custom: "abcd",
      },
      spec,
      { label: "thing" },
    );
    expect(out).toEqual({
      name: "x",
      count: 3,
      mode: "b",
      tags: ["t"],
      nested: { flag: true, note: null },
      labels: { a: 1 },
      maybe: null,
      raw: [1],
      obj: { k: 1 },
      custom: 4,
    });
    expect(decodeStruct({ name: "x", count: 0, mode: "a", tags: [] }, spec)).toEqual({
      name: "x",
      count: 0,
      mode: "a",
      tags: [],
    });
  });

  test("closed keys and field errors use label and fail callback", () => {
    expect(() => decodeStruct({ name: "x", count: 1, mode: "a", tags: [], bogus: 1 }, spec, { label: "thing" })).toThrow(
      "unknown thing key",
    );
    expect(() => decodeStruct({ name: "", count: 1, mode: "a", tags: [] }, spec, { label: "thing" })).toThrow(
      "thing name must be a non-empty string",
    );
    expect(() => decodeStruct({ name: "x", count: 11, mode: "a", tags: [] }, spec)).toThrow("must be an integer <= 10");
    expect(() => decodeStruct({ name: "x", count: 1, mode: "z", tags: [] }, spec)).toThrow("must be one of: a, b");
    expect(() => decodeStruct("nope", spec)).toThrow("must be a plain object");
    expect(() =>
      decodeStruct({ name: "x", count: 1, mode: "a", tags: [] }, spec, (message) => {
        throw new Error(`custom:${message}`);
      }),
    ).not.toThrow();
    expect(() =>
      decodeStruct({ count: 1, mode: "a", tags: [] }, spec, (message) => {
        throw new Error(`custom:${message}`);
      }),
    ).toThrow("custom:");
  });
});

describe("rpc error payload", () => {
  test("toErrorPayload capcli and unknown", () => {
    const err = createCapcliError({
      code: DiagCode.E_CAS_DRIFT,
      remedy: "drifted",
      culprit: "caller",
      trace_id: "t1",
      retry_after_ms: 5,
      expected: "a",
      actual: "b",
      op_id: "op1",
    });
    expect(toErrorPayload(err)).toEqual({
      code: "E_CAS_DRIFT",
      message: "drifted",
      retryable: true,
      trace_id: "t1",
      retry_after_ms: 5,
      expected: "a",
      actual: "b",
      op_id: "op1",
    });
    expect(toErrorPayload(new Error("boom"), { retryable: true })).toEqual({
      code: "E_IO_UPSTREAM",
      message: "boom",
      retryable: true,
    });
    expect(toErrorPayload("wat", { message: "mcp tool call failed" }).message).toBe("mcp tool call failed");
  });

  test("decode and errorOf round trip, closed keys", () => {
    const payload = { code: "E_IO_RATE_LIMIT", message: "slow", retryable: true, trace_id: "t", retry_after_ms: 1 };
    expect(decodeRpcErrorPayload(payload)).toEqual(payload);
    expect(errorOfRpcPayload(payload).diagnostic.remedy).toBe("slow");
    expect(() => decodeRpcErrorPayload({ ...payload, hint: "x" })).toThrow("unknown rpc error key");
    expect(() => decodeRpcErrorPayload({ ...payload, retry_after_ms: -1 })).toThrow("non-negative");
  });
});

describe("keyset cursor", () => {
  test("scalar composite and null", () => {
    expect(encodeKeysetCursor("k1")).toBe("k1");
    expect(encodeKeysetCursor("k1", 7)).toBe("7:k1");
    expect(encodeKeysetCursor(42, "3")).toBe("3:42");
    expect(encodeKeysetCursor(null, 7)).toBeNull();
    expect(encodeKeysetCursor("k1", null)).toBe("k1");
    expect(parseKeysetCursor("k1")).toEqual({ key: "k1", priority: null });
    expect(parseKeysetCursor("7:k1")).toEqual({ key: "k1", priority: 7 });
    expect(parseKeysetCursor("-2.5:tenant:a")).toEqual({ key: "tenant:a", priority: -2.5 });
    expect(parseKeysetCursor("tenant:a")).toEqual({ key: "tenant:a", priority: null });
    expect(parseKeysetCursor("")).toBeNull();
  });
});

describe("schema classifier", () => {
  const secret: SchemaNode = {
    kind: "optional",
    meta: {},
    inner: { kind: "nullable", meta: { secret: true }, inner: { kind: "primitive", primitive: "string", meta: {} } },
  };
  test("unwrap meta merges wrappers", () => {
    const unwrapped = unwrapSchemaMeta(secret);
    expect(unwrapped.node.kind).toBe("primitive");
    expect(unwrapped.meta.secret).toBe(true);
    expect(unwrapped.optional).toBe(true);
    expect(unwrapped.nullable).toBe(true);
    expect(unwrapped.wrapped).toBe(true);
    expect(classifySchemaField(secret)).toBe("secret");
    expect(classifySchemaField({ kind: "primitive", primitive: "int", meta: { indexed: true } })).toBe("semantic");
    expect(classifySchemaField({ kind: "primitive", primitive: "int", meta: { indexed: true } }, { identity_on_indexed: true })).toBe(
      "identity",
    );
    expect(classifySchemaField({ kind: "primitive", primitive: "int", meta: {} }, { is_key: true })).toBe("key");
    expect(schemaColumnType(secret)).toBe("string");
    expect(schemaColumnType({ kind: "enum", values: [1, 2], meta: {} })).toBe("int");
    expect(schemaColumnType({ kind: "opaque", meta: {} })).toBe("json");
  });

  test("lookup at path and meta map decode", () => {
    const root: SchemaNode = {
      kind: "object",
      properties: { a: { kind: "object", properties: { b: secret }, required: [], additional_properties: false, meta: {} } },
      required: [],
      additional_properties: false,
      meta: {},
    };
    expect(schemaLookupAtPath(root, "$.a.b")?.meta.secret).toBe(true);
    expect(schemaLookupAtPath(root, "a.missing")).toBeNull();
    expect(decodeSchemaMetaMapCore(undefined)).toBeUndefined();
    expect(decodeSchemaMetaMapCore({ role: "node", tier: 2 })).toEqual({ role: "node", tier: 2 });
    expect(() => decodeSchemaMetaMapCore("x")).toThrow("meta_tags must be an object");
    expect(() => decodeSchemaMetaMapCore({ role: ["node"] })).toThrow("meta_tags.role");
    expect(() => decodeSchemaMetaMapCore(JSON.parse('{"__proto__":"polluted"}'))).toThrow("meta_tags.__proto__ is forbidden");
  });
});

describe("egress and misc canonical helpers", () => {
  test("s3 and loopback modes", () => {
    expect(assertSafeEgressUrl("https://bucket.s3.example.com/k", { s3: true }).hostname).toBe("bucket.s3.example.com");
    expect(assertSafeEgressUrl("http://127.0.0.1:9000/k", { s3: true }).hostname).toBe("127.0.0.1");
    expect(() => assertSafeEgressUrl("http://example.com/k", { s3: true })).toThrow("https or loopback http");
    expect(() => assertSafeEgressUrl("https://user:pass@example.com/k", { s3: true })).toThrow("must not embed credentials");
    expect(assertSafeEgressUrl("http://localhost:8080/x", { allow_loopback: true }).hostname).toBe("localhost");
    expect(() => assertSafeEgressUrl("http://localhost:8080/x", { allow_loopback: true, https_only: true })).toThrow(
      "blocked egress protocol",
    );
    expect(() => assertSafeEgressUrl("https://127.0.0.1/x", {})).toThrow("blocked");
  });

  test("sort record and vault backend", () => {
    expect(sortRecordEntries({ b: 1, a: 2 })).toEqual([
      ["a", 2],
      ["b", 1],
    ]);
    expect(Object.keys(sortRecord({ b: 1, a: 2 }))).toEqual(["a", "b"]);
    expect(normalizeVaultBackendCore("aes256gcm", "env")).toBe("aes256gcm");
    expect(normalizeVaultBackendCore("plaintext", "env")).toBe("plaintext");
    expect(() => normalizeVaultBackendCore("bogus", "CAPCLI_VAULT_BACKEND")).toThrow("invalid vault backend in CAPCLI_VAULT_BACKEND");
  });
});
