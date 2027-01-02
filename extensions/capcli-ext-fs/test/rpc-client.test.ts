import { describe, expect, test } from "bun:test";
import { createRpcInvoker } from "../src/rpc-client.wire.js";

const invoker = () => createRpcInvoker({ endpoint: "/nonexistent/capcli.sock", permit_token: "permit-token", env: {} });

describe("rpc client payload decoding", () => {
  test("emit payload rejects hostile fields before transport", async () => {
    await expect(invoker().invoke("emit", { target: "buyer.register" })).rejects.toThrow("emit payload must carry");
    await expect(
      invoker().invoke("emit", { target: "", payload: {}, expected_epoch: 0, dedup_key: "d", intent: "create" }),
    ).rejects.toThrow("emit target must be a non-empty string");
    await expect(
      invoker().invoke("emit", { target: "buyer.register", payload: {}, expected_epoch: -1, dedup_key: "d", intent: "create" }),
    ).rejects.toThrow("emit expected_epoch must be an integer >= 0");
    await expect(
      invoker().invoke("emit", {
        target: "buyer.register",
        payload: {},
        expected_epoch: 0,
        dedup_key: "d",
        intent: "create",
        bogus: true,
      }),
    ).rejects.toThrow('unknown emit payload key "bogus"');
  });

  test("query payload rejects hostile fields before transport", async () => {
    await expect(invoker().invoke("query", { view: "", params: {} })).rejects.toThrow("query view must be a non-empty string");
    await expect(invoker().invoke("query", { view: "buyer_list", params: [] })).rejects.toThrow("query params must be a plain object");
    await expect(invoker().invoke("query", { view: "buyer_list", params: {}, bogus: 1 })).rejects.toThrow(
      'unknown query payload key "bogus"',
    );
  });
});
