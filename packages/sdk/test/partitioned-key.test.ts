import { describe, expect, test } from "bun:test";
import { cell, s } from "../src/dsl.wire.js";

describe("partitioned key static typing", () => {
  test("payload-only partition key builds", () => {
    const built = cell("payload_keyed")
      .doc("payload keyed")
      .partitioned("order_id")
      .state(s.object({ status: s.string() }))
      .messages({ ping: { schema: s.object({ order_id: s.string() }) } })
      .handlers({ ping: () => [] })
      .fixtures((f) => [
        f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: { order_id: "ord_1" }, expectEffects: [] }),
      ])
      .build();
    expect(built.manifest.concurrency).toEqual({ mode: "partitioned", partition_by: "order_id" });
  });

  test("state-only partition key builds", () => {
    const built = cell("state_keyed")
      .doc("state keyed")
      .partitioned("account_id")
      .state(s.object({ account_id: s.string() }))
      .messages({ ping: { schema: s.object({ note: s.string() }) } })
      .handlers({ ping: () => [] })
      .fixtures((f) => [f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: { note: "hi" }, expectEffects: [] })])
      .build();
    expect(built.manifest.concurrency).toEqual({ mode: "partitioned", partition_by: "account_id" });
  });

  test("partition key in neither state nor payload makes build never", () => {
    const bad = cell("unkeyed")
      .doc("unkeyed")
      .partitioned("order_id")
      .state(s.object({ status: s.string() }))
      .messages({ ping: { schema: s.object({ note: s.string() }) } })
      .handlers({ ping: () => [] })
      .fixtures((f) => [f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: { note: "hi" }, expectEffects: [] })]);
    const buildIsNever: typeof bad.build extends never ? true : false = true;
    expect(buildIsNever).toBe(true);
  });

  test("singleton state without a partition key still builds", () => {
    const built = cell("single")
      .doc("single")
      .singleton()
      .state(s.object({ status: s.string() }))
      .messages({ ping: { schema: s.object({ note: s.string() }) } })
      .handlers({ ping: () => [] })
      .fixtures((f) => [f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: { note: "hi" }, expectEffects: [] })])
      .build();
    expect(built.manifest.concurrency).toEqual({ mode: "singleton" });
  });
  test("wide string partition key defers to the verify graph check", () => {
    const partitionBy: string = "order_id";
    const built = cell("dynamic_keyed")
      .doc("dynamic keyed")
      .partitioned(partitionBy)
      .state(s.object({ status: s.string() }))
      .messages({ ping: { schema: s.object({ order_id: s.string() }) } })
      .handlers({ ping: () => [] })
      .fixtures((f) => [
        f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: { order_id: "ord_1" }, expectEffects: [] }),
      ])
      .build();
    expect(built.manifest.concurrency).toEqual({ mode: "partitioned", partition_by: "order_id" });
  });
});
