import { describe, expect, test } from "bun:test";
import { parseSignalTarget, validateSchemaNode } from "../src/index.js";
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
