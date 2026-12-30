import { describe, expect, test } from "bun:test";
import { resource, s } from "../src/index.js";

type Loose = Record<string, (...args: unknown[]) => unknown>;
const loose = (value: unknown): Loose => {
  if (typeof value !== "object" || value === null) throw new Error("loose() requires an object");
  const out: Loose = {};
  for (const [key, member] of Object.entries(value)) {
    if (typeof member === "function") out[key] = (...args: unknown[]): unknown => Reflect.apply(member, value, args);
  }
  return out;
};
const call = (builder: unknown, method: string, arg: unknown): unknown => {
  const fn = loose(builder)[method];
  if (fn === undefined) throw new Error(`missing builder method ${method}`);
  return fn(arg);
};

const http = {
  baseUrlRef: "endpoint://stripe",
  auth: { type: "bearer", vaultRef: "vault://stripe/key" },
  rateLimit: { callsPerMin: 10, callsPerMonth: 100 },
};
const operations = {
  charge: {
    method: "POST",
    path: "/charge",
    delivery: "idempotent",
    idempotencyHeader: "Idempotency-Key",
    req: s.object({}),
    res: s.object({}),
  },
};

describe("sdk resource closed keys", () => {
  test("unknown keys reject at every level", () => {
    expect(() => call(resource("stripe"), "http", { ...http, bogus: 1 })).toThrow("unknown http key");
    expect(() => call(resource("stripe"), "http", { ...http, auth: { ...http.auth, bogus: 1 } })).toThrow("unknown http.auth key");
    expect(() => call(resource("stripe"), "http", { ...http, rateLimit: { ...http.rateLimit, bogus: 1 } })).toThrow(
      "unknown http.rateLimit key",
    );
    expect(() =>
      call(call(resource("stripe"), "http", http), "openapiLock", { specSha256: "a".repeat(64), ops: ["charge"], bogus: 1 }),
    ).toThrow("unknown openapiLock key");
    expect(() => call(call(resource("stripe"), "http", http), "operations", { charge: { ...operations.charge, bogus: 1 } })).toThrow(
      "unknown operation charge key",
    );
    expect(() =>
      call(call(call(resource("stripe"), "http", http), "operations", operations), "webhook", {
        signatureHeader: "x-sig",
        scheme: "hmac_sha256",
        vaultRef: "vault://stripe/hook",
        toleranceSeconds: 300,
        target: "orders.paid",
        scopeKey: "tenant_a",
        bogus: 1,
      }),
    ).toThrow("unknown webhook key");
  });

  test("schema object node uses snake_case keys", () => {
    const node = s.object({ id: s.string() }).node;
    expect(node.kind).toBe("object");
    if (node.kind === "object") expect(node.additional_properties).toBe(false);
    const ref = s.ref("orders").node;
    expect(ref.meta.ref_cell).toBe("orders");
  });
});
