import { describe, expect, test } from "bun:test";
import { cell } from "../src/cell-builder.core.js";
import { s } from "../src/schema.core.js";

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

describe("partitioned key subscribes parity", () => {
  test("subscribe-payload-only partition key builds (subscribes-only cell)", () => {
    const built = cell("sub_keyed")
      .doc("sub keyed")
      .partitioned("order_id")
      .state(s.object({ status: s.string() }))
      .subscribes({
        "topic.order_event": {
          schema: s.object({ order_id: s.string() }),
          require_clean: true,
          handle: () => [],
        },
      })
      .fixtures((f) => [
        f.turn({ name: "evt", golden: true, state: null, message: "topic.order_event", payload: { order_id: "ord_1" }, expectEffects: [] }),
      ])
      .build();
    expect(built.manifest.concurrency).toEqual({ mode: "partitioned", partition_by: "order_id" });
    expect(built.manifest.subscribes["topic.order_event"]?.require_clean).toBe(true);
  });

  test("subscribe payload satisfies key that state and messages lack", () => {
    const built = cell("sub_rescues")
      .doc("sub rescues")
      .partitioned("order_id")
      .state(s.object({ status: s.string() }))
      .messages({ ping: { schema: s.object({ note: s.string() }) } })
      .handlers({ ping: () => [] })
      .subscribes({
        "topic.order_event": { schema: s.object({ order_id: s.string() }), handle: () => [] },
      })
      .fixtures((f) => [f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: { note: "hi" }, expectEffects: [] })])
      .build();
    expect(built.manifest.id).toBe("sub_rescues");
  });

  test("partition key in neither state, messages, nor subscribes makes build never and throws at runtime", () => {
    const bad = cell("sub_unkeyed")
      .doc("sub unkeyed")
      .partitioned("order_id")
      .state(s.object({ status: s.string() }))
      .subscribes({
        "topic.order_event": { schema: s.object({ note: s.string() }), handle: () => [] },
      })
      .fixtures((f) => [
        f.turn({ name: "evt", golden: true, state: null, message: "topic.order_event", payload: { note: "hi" }, expectEffects: [] }),
      ]);
    const buildIsNever: typeof bad.build extends never ? true : false = true;
    expect(buildIsNever).toBe(true);
    const build: unknown = bad.build;
    if (typeof build !== "function") throw new Error("build must be a function at runtime");
    expect(() => build()).toThrow("partition_by order_id");
  });
});
