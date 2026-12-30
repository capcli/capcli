import { describe, expect, test } from "bun:test";
import { parseJcs, validateSchemaNode } from "../src/index.js";
import type { SchemaNode } from "../src/index.js";

const obj = (properties: Readonly<Record<string, SchemaNode>>, required: readonly string[]): SchemaNode =>
  ({
    kind: "object",
    properties,
    required,
    additional_properties: false,
    meta: {},
  }) satisfies SchemaNode;

describe("JSON boundary", () => {
  test("duplicate keys rejected with path", () => {
    expect(() => parseJcs('{"a":1,"a":2}')).toThrow("duplicate JSON key $.a");
    expect(() => parseJcs('{"outer":{"b":1,"b":2}}')).toThrow("duplicate JSON key $.outer.b");
  });

  test("valid JSON still parses and canonicalizes", () => {
    expect(parseJcs('{"b":1,"a":[true,null,"x"]}')).toEqual({ a: [true, null, "x"], b: 1 });
  });

  test("trailing characters rejected", () => {
    expect(() => parseJcs('{"a":1} garbage')).toThrow("invalid JSON");
  });
});

describe("schema validation", () => {
  const replySchema: SchemaNode = { kind: "io_reply", resource: "stripe", op: "capture", meta: {} };
  const resolve = (rid: string, op: string): SchemaNode | undefined =>
    rid === "stripe" && op === "capture" ? obj({ id: { kind: "primitive", primitive: "string", meta: {} } }, ["id"]) : undefined;

  test("io_reply ok:false carrying data rejected", () => {
    const errs = validateSchemaNode(replySchema, { ok: false, data: { id: "pi_1" } }, resolve);
    expect(errs.join("\n")).toContain("must not carry data");
  });

  test("io_reply ok:true data validated against response schema", () => {
    expect(validateSchemaNode(replySchema, { ok: true, data: { id: "pi_1" } }, resolve)).toEqual([]);
    expect(validateSchemaNode(replySchema, { ok: true, data: { id: 7 } }, resolve).length).toBeGreaterThan(0);
    expect(validateSchemaNode(replySchema, { ok: true, data: { id: "pi_1", extra: 1 } }, resolve).join("\n")).toContain("extra");
  });

  test("int schema rejects non-integer, extra object fields rejected", () => {
    const schema = obj({ amount: { kind: "primitive", primitive: "int", meta: {} } }, ["amount"]);
    expect(validateSchemaNode(schema, { amount: 5 })).toEqual([]);
    expect(validateSchemaNode(schema, { amount: 5.5 }).length).toBeGreaterThan(0);
    expect(validateSchemaNode(schema, { amount: 5, bogus: 1 }).join("\n")).toContain("bogus");
  });
});
