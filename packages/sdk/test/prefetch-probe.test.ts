import { describe, expect, test } from "bun:test";
import { normalizeRights } from "../src/cell-normalize.core.js";
import { int } from "../src/dsl.wire.js";
import { probePrefetchParamsCore } from "../src/prefetch-probe.core.js";

describe("prefetch param probe (11e)", () => {
  test("payload path binding captured", () => {
    const bound = probePrefetchParamsCore((p: object) => ({ account_id: Reflect.get(p, "buyer_account_id") }), "cell.msg.risk");
    expect(bound).toEqual({ account_id: { source: "payload", path: "buyer_account_id" } });
  });

  test("state path with null-state fallback captured", () => {
    const bound = probePrefetchParamsCore(
      (_p: object, st: object | null) => ({
        account_id: st === null ? "*" : Reflect.get(Reflect.get(st, "buyer"), "account_id"),
      }),
      "cell.msg.risk",
    );
    expect(bound).toEqual({ account_id: { source: "state", path: "buyer.account_id", fallback: "*" } });
  });

  test("constant binding captured", () => {
    expect(probePrefetchParamsCore(() => ({ status_filter: "open" }), "cell.msg.q")).toEqual({
      status_filter: { source: "const", value: "open" },
    });
  });

  test("computed param value rejected", () => {
    expect(() => probePrefetchParamsCore((p: object) => ({ account_id: `${Reflect.get(p, "account_id")}-x` }), "cell.msg.risk")).toThrow();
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
