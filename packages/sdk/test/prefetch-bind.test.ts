import { describe, expect, test } from "bun:test";
import { normalizePrefetch, normalizeRights } from "../src/cell-normalize.core.js";
import { bind, int } from "../src/index.js";
import { normalizePrefetchParams } from "../src/prefetch-bind.core.js";

describe("prefetch bind descriptors", () => {
  test("payload/state/const descriptors normalize to manifest bindings", () => {
    const bound = normalizePrefetchParams(
      {
        account_id: bind.payload("buyer_account_id"),
        owner_id: bind.state("buyer.account_id", "*"),
        status_filter: bind.const("open"),
        limit: bind.const(10),
      },
      "cell.msg.risk",
    );
    expect(bound).toEqual({
      account_id: { source: "payload", path: "buyer_account_id" },
      owner_id: { source: "state", path: "buyer.account_id", fallback: "*" },
      status_filter: { source: "const", value: "open" },
      limit: { source: "const", value: 10 },
    });
  });

  test("slot tuple normalizes view_id and params at the casing boundary", () => {
    expect(normalizePrefetch({ risk: ["buyer_risk", { account_id: bind.payload("buyer_account_id") }] }, "cell.msg")).toEqual({
      risk: { view_id: "buyer_risk", params: { account_id: { source: "payload", path: "buyer_account_id" } } },
    });
  });

  test("computed or function params are rejected, never probed", () => {
    expect(() => normalizePrefetchParams({ account_id: "buyer_account_id" }, "cell.msg.risk")).toThrow("bind.payload");
    expect(() => normalizePrefetchParams({ account_id: () => "x" }, "cell.msg.risk")).toThrow("bind.payload");
    expect(() =>
      normalizePrefetch({ risk: ["buyer_risk", (p: { account_id: string }) => ({ account_id: p.account_id })] }, "cell.msg"),
    ).toThrow("bind descriptors");
  });

  test("invalid paths, fallbacks, and descriptor keys are rejected", () => {
    expect(() => bind.payload("buyer..account_id")).toThrow();
    expect(() => bind.payload("")).toThrow();
    expect(() => normalizePrefetchParams({ a: { source: "payload", path: "x", fallback: { nested: true } } }, "l")).toThrow("scalar");
    expect(() => normalizePrefetchParams({ a: { source: "const", value: "x", path: "y" } }, "l")).toThrow("descriptor key");
    expect(() => normalizePrefetchParams({ a: { source: "env", path: "x" } }, "l")).toThrow("bind.payload");
  });
});

describe("int brand constructor", () => {
  test("safe integer accepted, float rejected", () => {
    expect(Number(int(42))).toBe(42);
    expect(() => int(4.2)).toThrow("safe integer");
  });
});

describe("rights grammar", () => {
  test("valid rights pass, malformed rejected", () => {
    expect(normalizeRights(["emit:ledger.reserve", "io:stripe.capture", "view:buyer_risk"])).toEqual([
      "emit:ledger.reserve",
      "io:stripe.capture",
      "view:buyer_risk",
    ]);
    expect(() => normalizeRights(["ledger.reserve"])).toThrow();
    expect(() => normalizeRights(["emit:"])).toThrow();
  });
});
