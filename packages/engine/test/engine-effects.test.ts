import { describe, expect, test } from "bun:test";
import type { SchemaNode } from "@capcli/protocol";
import { deriveRequiredRightCore } from "../src/dispatch-admission.core.js";
import { assertSignalEffectsAllowedCore } from "../src/dispatch-turn.core.js";
import { redactSecrets } from "../src/privacy.core.js";

describe("cell rights enforcement", () => {
  test("empty required_rights denies Send and Io", () => {
    const sendRight = deriveRequiredRightCore("other.msg");
    expect(sendRight).toBe("emit:other.msg");
    expect(() =>
      assertSignalEffectsAllowedCore([{ kind: "Send", target: "other.msg", payload: 1 }], "singleton", [], "self", "_singleton"),
    ).toThrow();
    expect(() =>
      assertSignalEffectsAllowedCore([{ kind: "Send", target: "other.msg", payload: 1 }], "singleton", [sendRight], "self", "_singleton"),
    ).not.toThrow();
    expect(() =>
      assertSignalEffectsAllowedCore(
        [{ kind: "Io", resource_id: "r1", op: "get", request: 1, reply_to: "topic.reply" }],
        "singleton",
        [],
        "self",
        "_singleton",
      ),
    ).toThrow();
    expect(() =>
      assertSignalEffectsAllowedCore(
        [{ kind: "Io", resource_id: "r1", op: "get", request: 1, reply_to: "topic.reply" }],
        "singleton",
        ["io:r1.get"],
        "self",
        "_singleton",
      ),
    ).not.toThrow();
    expect(() =>
      assertSignalEffectsAllowedCore([{ kind: "Send", target: "self:p1.timeout", payload: 1 }], "partitioned", [], "self", "p1"),
    ).not.toThrow();
  });
});

describe("journal secret redaction", () => {
  test("secret-marked schema fields are removed", () => {
    const schema: SchemaNode = {
      kind: "object",
      properties: {
        name: { kind: "primitive", primitive: "string", meta: {} },
        api_key: { kind: "primitive", primitive: "string", meta: { secret: true } },
        nested: {
          kind: "object",
          properties: { token: { kind: "primitive", primitive: "string", meta: { secret: true } } },
          required: ["token"],
          additionalProperties: false,
          meta: {},
        },
      },
      required: ["name", "api_key", "nested"],
      additionalProperties: false,
      meta: {},
    };
    const out = redactSecrets({ name: "ok", api_key: "supersecret", nested: { token: "tok123456" } }, schema);
    expect(out).toEqual({ name: "ok", api_key: "[REDACTED]", nested: { token: "[REDACTED]" } });
  });
});
