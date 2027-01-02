import { cell, int, s } from "@capcli/sdk";

const ZERO_CENTS = int(0);

const orderOnlyMessage = (transitions: readonly (readonly [string, string])[]) => ({
  schema: s.object({ order_id: s.string() }),
  require_clean: true,
  transitions,
});

export const { manifest, handle, fixtures } = cell("ledger")
  .doc("Double-entry escrow fund reservation actor keyed by order_id")
  .summary("Double-entry escrow fund reservation")
  .partitioned("order_id")
  .state(
    s.object({
      status: s.enum(["open", "reserved", "committed", "released", "refunded"]).index(),
      amount_cents: s.int().doc("Reserved funds in USD cents"),
      hold_id: s.string().nullable(),
    }),
  )
  .rights(["emit:escrow_order.ledger_reserved"])
  .messages({
    reserve: {
      schema: s.object({ order_id: s.string(), amount_cents: s.int() }),
      require_clean: true,
      transitions: [
        ["null", "reserved"],
        ["open", "reserved"],
        ["open", "open"],
      ],
    },
    commit: {
      schema: s.object({ order_id: s.string(), settled_cents: s.int() }),
      require_clean: true,
      transitions: [["reserved", "committed"]],
    },
    release: orderOnlyMessage([["reserved", "released"]]),
    refund: orderOnlyMessage([["committed", "refunded"]]),
  })
  .handlers({
    reserve: ({ state, payload, ctx }) => {
      if (payload.order_id !== ctx.partition_key) return [ctx.fail("partition_key_mismatch")];
      if (state?.status === "reserved" && payload.amount_cents === state.amount_cents) {
        if (state.hold_id === null) return [ctx.fail("missing_hold_id")];
        return [ctx.send("escrow_order.ledger_reserved", { hold_id: state.hold_id, ok: true }, { partition_key: payload.order_id })];
      }
      if (payload.amount_cents <= 0 || (state && state.status !== "open")) {
        return [ctx.send("escrow_order.ledger_reserved", { hold_id: "", ok: false }, { partition_key: payload.order_id })];
      }
      const holdId = ctx.uuid();
      return [
        ctx.mutate({ status: "reserved", amount_cents: payload.amount_cents, hold_id: holdId }),
        ctx.send("escrow_order.ledger_reserved", { hold_id: holdId, ok: true }, { partition_key: payload.order_id }),
      ];
    },
    commit: ({ state, payload, ctx }) => {
      if (payload.order_id !== ctx.partition_key) return [ctx.fail("partition_key_mismatch")];
      if (state?.status === "committed" && payload.settled_cents === state.amount_cents) return [];
      if (!state || state.status !== "reserved") return [ctx.fail("ledger_not_reserved")];
      return [ctx.mutate({ status: "committed", amount_cents: payload.settled_cents, hold_id: state.hold_id })];
    },
    release: ({ state, payload, ctx }) => {
      if (payload.order_id !== ctx.partition_key) return [ctx.fail("partition_key_mismatch")];
      if (!state || state.status === "committed" || state.status === "released" || state.status === "refunded") return [];
      return [ctx.mutate({ status: "released", amount_cents: ZERO_CENTS, hold_id: state.hold_id })];
    },
    refund: ({ state, payload, ctx }) => {
      if (payload.order_id !== ctx.partition_key) return [ctx.fail("partition_key_mismatch")];
      if (state?.status === "refunded") return [];
      if (!state || state.status !== "committed") return [ctx.fail("ledger_not_committed")];
      return [ctx.mutate({ status: "refunded", amount_cents: ZERO_CENTS, hold_id: state.hold_id })];
    },
  })
  .fixtures((f) => [
    f.turn({
      name: "reserve_happy_path",
      golden: true,
      state: null,
      message: "reserve",
      payload: { order_id: "ord_1", amount_cents: int(5000) },
      expect_effects: [{ kind: "Mutate" }, { kind: "Send", target: "escrow_order:ord_1.ledger_reserved" }],
    }),
  ])
  .build();
