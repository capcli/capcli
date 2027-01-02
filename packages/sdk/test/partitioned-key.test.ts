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
        f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: { order_id: "ord_1" }, expect_effects: [] }),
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
      .fixtures((f) => [f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: { note: "hi" }, expect_effects: [] })])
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
      .fixtures((f) => [f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: { note: "hi" }, expect_effects: [] })]);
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
      .fixtures((f) => [f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: { note: "hi" }, expect_effects: [] })])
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
        f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: { order_id: "ord_1" }, expect_effects: [] }),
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
        f.turn({
          name: "evt",
          golden: true,
          state: null,
          message: "topic.order_event",
          payload: { order_id: "ord_1" },
          expect_effects: [],
        }),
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
      .fixtures((f) => [f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: { note: "hi" }, expect_effects: [] })])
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
        f.turn({ name: "evt", golden: true, state: null, message: "topic.order_event", payload: { note: "hi" }, expect_effects: [] }),
      ]);
    const buildIsNever: typeof bad.build extends never ? true : false = true;
    expect(buildIsNever).toBe(true);
    const build: unknown = bad.build;
    if (typeof build !== "function") throw new Error("build must be a function at runtime");
    expect(() => build()).toThrow("partition_by order_id");
  });
});

describe("subscribes order variants", () => {
  test("messages then subscribes then handlers builds", () => {
    const built = cell("msg_sub_handlers")
      .doc("msg sub handlers")
      .partitioned("id")
      .state(s.object({ id: s.string(), status: s.enum(["open"]) }))
      .messages({ record: { schema: s.object({ id: s.string() }), require_clean: true } })
      .subscribes({
        "topic.events": {
          schema: s.object({ id: s.string() }),
          require_clean: false,
          handle: ({ ctx, payload }) => [ctx.mutate({ id: payload.id, status: "open" })],
        },
      })
      .handlers({ record: ({ ctx, payload }) => [ctx.mutate({ id: payload.id, status: "open" })] })
      .fixtures((f) => [
        f.turn({
          name: "record",
          golden: true,
          state: null,
          message: "record",
          payload: { id: "s1" },
          expect_effects: [{ kind: "Mutate" }],
        }),
        f.turn({
          name: "evt",
          golden: true,
          state: null,
          message: "topic.events",
          payload: { id: "s2" },
          expect_effects: [{ kind: "Mutate" }],
        }),
      ])
      .build();
    expect(Object.keys(built.manifest.messages)).toEqual(["record"]);
    expect(Object.keys(built.manifest.subscribes)).toEqual(["topic.events"]);
    expect(built.fixtures.map((fixture) => fixture.message)).toEqual(["record", "topic.events"]);
  });

  test("subscribes then messages then handlers builds", () => {
    const built = cell("sub_msg_handlers")
      .doc("sub msg handlers")
      .partitioned("id")
      .state(s.object({ id: s.string(), status: s.enum(["open"]) }))
      .subscribes({
        "topic.events": {
          schema: s.object({ id: s.string() }),
          handle: ({ ctx, payload }) => [ctx.mutate({ id: payload.id, status: "open" })],
        },
      })
      .messages({ record: { schema: s.object({ id: s.string() }), require_clean: true } })
      .handlers({ record: ({ ctx, payload }) => [ctx.mutate({ id: payload.id, status: "open" })] })
      .fixtures((f) => [
        f.turn({
          name: "evt",
          golden: true,
          state: null,
          message: "topic.events",
          payload: { id: "s1" },
          expect_effects: [{ kind: "Mutate" }],
        }),
      ])
      .build();
    expect(Object.keys(built.manifest.messages)).toEqual(["record"]);
    expect(Object.keys(built.manifest.subscribes)).toEqual(["topic.events"]);
  });

  test("messages then handlers then subscribes builds", () => {
    const built = cell("msg_handlers_sub")
      .doc("msg handlers sub")
      .singleton()
      .state(s.object({ status: s.string() }))
      .messages({ ping: { schema: s.object({ note: s.string() }) } })
      .handlers({ ping: () => [] })
      .subscribes({ "topic.events": { schema: s.object({ note: s.string() }), handle: () => [] } })
      .fixtures((f) => [
        f.turn({ name: "evt", golden: true, state: null, message: "topic.events", payload: { note: "hi" }, expect_effects: [] }),
      ])
      .build();
    expect(Object.keys(built.manifest.subscribes)).toEqual(["topic.events"]);
  });

  test("subscribe payload before handlers satisfies partition key state and messages lack", () => {
    const built = cell("sub_before_handlers_keyed")
      .doc("sub before handlers keyed")
      .partitioned("order_id")
      .state(s.object({ status: s.string() }))
      .messages({ ping: { schema: s.object({ note: s.string() }) } })
      .subscribes({ "topic.order_event": { schema: s.object({ order_id: s.string() }), handle: () => [] } })
      .handlers({ ping: () => [] })
      .fixtures((f) => [f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: { note: "hi" }, expect_effects: [] })])
      .build();
    expect(built.manifest.id).toBe("sub_before_handlers_keyed");
  });

  test("subscribe payload first satisfies partition key state and later messages lack", () => {
    const built = cell("sub_first_keyed")
      .doc("sub first keyed")
      .partitioned("order_id")
      .state(s.object({ status: s.string() }))
      .subscribes({ "topic.order_event": { schema: s.object({ order_id: s.string() }), handle: () => [] } })
      .messages({ ping: { schema: s.object({ note: s.string() }) } })
      .handlers({ ping: () => [] })
      .fixtures((f) => [f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: { note: "hi" }, expect_effects: [] })])
      .build();
    expect(built.manifest.id).toBe("sub_first_keyed");
  });

  test("partition key in no schema across messages and pre-handlers subscribes makes build never", () => {
    const bad = cell("msg_sub_unkeyed")
      .doc("msg sub unkeyed")
      .partitioned("order_id")
      .state(s.object({ status: s.string() }))
      .messages({ ping: { schema: s.object({ note: s.string() }) } })
      .subscribes({ "topic.order_event": { schema: s.object({ note: s.string() }), handle: () => [] } })
      .handlers({ ping: () => [] })
      .fixtures((f) => [f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: { note: "hi" }, expect_effects: [] })]);
    const buildIsNever: typeof bad.build extends never ? true : false = true;
    expect(buildIsNever).toBe(true);
  });

  test("second subscribes is never after subscribes in either position", () => {
    const afterMessages = cell("double_sub_a")
      .doc("double sub a")
      .singleton()
      .state(s.object({ status: s.string() }))
      .messages({ ping: { schema: s.object({}) } })
      .subscribes({ "topic.events": { schema: s.object({}), handle: () => [] } });
    const subscribesIsNeverA: typeof afterMessages.subscribes extends never ? true : false = true;
    expect(subscribesIsNeverA).toBe(true);
    const afterHandlers = cell("double_sub_b")
      .doc("double sub b")
      .singleton()
      .state(s.object({ status: s.string() }))
      .subscribes({ "topic.events": { schema: s.object({}), handle: () => [] } })
      .messages({ ping: { schema: s.object({}) } })
      .handlers({ ping: () => [] });
    const subscribesIsNeverB: typeof afterHandlers.subscribes extends never ? true : false = true;
    expect(subscribesIsNeverB).toBe(true);
  });
});

const proofInvalidChains = (): void => {
  // @ts-expect-error doc is mandatory before mode
  cell("no_doc").partitioned("id");
  // @ts-expect-error doc is mandatory before build
  cell("no_doc_build").build();
  const afterDoc = cell("after_doc").doc("x");
  // @ts-expect-error doc is once-only
  afterDoc.doc("y");
  // @ts-expect-error build requires mode, state, messages, handlers, fixtures
  afterDoc.build();
  const afterMode = cell("after_mode").doc("x").partitioned("id");
  // @ts-expect-error state is mandatory before messages
  afterMode.messages({ ping: { schema: s.object({ id: s.string() }) } });
  // @ts-expect-error build requires state
  afterMode.build();
  const afterState = cell("after_state")
    .doc("x")
    .singleton()
    .state(s.object({ status: s.string() }));
  // @ts-expect-error handlers require messages first
  afterState.handlers({});
  // @ts-expect-error build requires messages and fixtures
  afterState.build();
  const afterMessages = cell("after_messages")
    .doc("x")
    .singleton()
    .state(s.object({ status: s.string() }))
    .messages({ ping: { schema: s.object({}) } });
  // @ts-expect-error fixtures require handlers first
  afterMessages.fixtures(() => []);
  // @ts-expect-error messages is once-only
  afterMessages.messages({ pong: { schema: s.object({}) } });
  const afterHandlers = afterMessages.handlers({ ping: () => [] });
  // @ts-expect-error build requires fixtures
  afterHandlers.build();
  // @ts-expect-error handlers is once-only
  afterHandlers.handlers({ ping: () => [] });
  const stateless = cell("stateless_probe").doc("x").stateless();
  // @ts-expect-error stateless has no state phase
  stateless.state(s.object({ status: s.string() }));
  cell("stateless_mutate")
    .doc("x")
    .stateless()
    .messages({ ping: { schema: s.object({}) } })
    .handlers({
      ping: ({ ctx }) => [
        // @ts-expect-error stateless mutate is never
        ctx.mutate(null),
        // @ts-expect-error stateless delete is never
        ctx.delete(),
      ],
    })
    .fixtures(() => [])
    .build();
  const unkeyed = cell("unkeyed_probe")
    .doc("x")
    .partitioned("order_id")
    .state(s.object({ status: s.string() }))
    .messages({ ping: { schema: s.object({ note: s.string() }) } })
    .handlers({ ping: () => [] })
    .fixtures(() => []);
  // @ts-expect-error partition_by absent from state and every payload makes build never
  unkeyed.build();
};

describe("builder step type safety", () => {
  test("invalid chains are compile-time errors", () => {
    expect(typeof proofInvalidChains).toBe("function");
  });
});
