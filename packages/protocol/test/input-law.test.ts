import { describe, expect, test } from "bun:test";
import { BUNDLE_FILE_RE, isLoopbackHost, parseBindAddrCore, parseSignalTarget, validateSchemaNode } from "../src/index.js";
import type { SchemaNode } from "../src/index.js";

describe("partition key grammar", () => {
  test("accepts entity-style partition keys", () => {
    expect(parseSignalTarget("escrow_order:ord_900.checkout_submitted")).toEqual({
      kind: "cell",
      cellId: "escrow_order",
      partitionKey: "ord_900",
      msgName: "checkout_submitted",
    });
    expect(parseSignalTarget("escrow_order:ORD-1.checkout_submitted").kind).toBe("cell");
    expect(parseSignalTarget("escrow_order:ord.1.checkout_submitted")).toEqual({
      kind: "cell",
      cellId: "escrow_order",
      partitionKey: "ord.1",
      msgName: "checkout_submitted",
    });
  });

  test("rejects slash, dotdot, colon, and bidi-override partition keys", () => {
    for (const key of ["ord/1", "..", "ord..1", ".ord", "ord.", "ord:1", "ord\u202e1", "ord 1", "ord\u00001", ""]) {
      expect(() => parseSignalTarget(`escrow_order:${key}.checkout_submitted`)).toThrow("invalid cell reference");
    }
  });
});

describe("schema string control characters", () => {
  const schema: SchemaNode = {
    kind: "object",
    properties: { buyer_email: { kind: "primitive", primitive: "string", meta: {} } },
    required: ["buyer_email"],
    additionalProperties: false,
    meta: {},
  };

  test("NUL and bidi override in a string field are schema errors", () => {
    expect(validateSchemaNode(schema, { buyer_email: "alice\u0000@acme.io" })).toEqual(["$.buyer_email: expected string"]);
    expect(validateSchemaNode(schema, { buyer_email: "alice\u202e@acme.io" })).toEqual(["$.buyer_email: expected string"]);
    expect(validateSchemaNode(schema, { buyer_email: "alice\u0007@acme.io" })).toEqual(["$.buyer_email: expected string"]);
  });

  test("ordinary strings and tab/newline text still validate", () => {
    expect(validateSchemaNode(schema, { buyer_email: "alice@acme.io" })).toEqual([]);
    expect(validateSchemaNode(schema, { buyer_email: "line one\nline\ttwo" })).toEqual([]);
  });
});

describe("bind address and loopback", () => {
  test("isLoopbackHost covers v4, v6, mapped, and localhost forms only", () => {
    for (const host of ["127.0.0.1", "127.5.0.9", "::1", "[::1]", "::ffff:127.0.0.1", "localhost", "api.localhost"])
      expect(isLoopbackHost(host), host).toBe(true);
    for (const host of ["0.0.0.0", "192.168.1.1", "example.com", "localhost.evil.com", "::", "127.999.0.1"])
      expect(isLoopbackHost(host), host).toBe(false);
  });
  test("parseBindAddrCore reports protocol and gates https on allowHttps", () => {
    expect(parseBindAddrCore("127.0.0.1:8080")).toEqual({ hostname: "127.0.0.1", port: 8080, path: "/", protocol: "http" });
    expect(parseBindAddrCore("https://example.com:8443/hooks", { allowHttps: true }).protocol).toBe("https");
    expect(() => parseBindAddrCore("https://example.com:8443")).toThrow("unsupported rpc protocol");
  });
  test("BUNDLE_FILE_RE allows signature and vault refs, rejects other files", () => {
    for (const name of ["registry.json", "contracts.d.ts", "bundle.sig.json", "vault_refs.json", "cells/order.js", "views/v1.sql"])
      expect(BUNDLE_FILE_RE.test(name), name).toBe(true);
    for (const name of ["../bundle.sig.json", "cells/order.ts", "secrets.json", "views/v1.js"])
      expect(BUNDLE_FILE_RE.test(name), name).toBe(false);
  });
});
