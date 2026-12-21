import { cell, s } from "@capcli/sdk";

export const { manifest, handle, fixtures } = cell("risk_policy")
  .doc("Per-scope singleton risk policy state with tombstone reset")
  .summary("Per-scope singleton risk thresholds")
  .singleton()
  .rights([])
  .state(s.object({ high_value_cents: s.int(), freeze_captures: s.boolean() }))
  .messages({
    configure: {
      schema: s.object({ high_value_cents: s.int(), freeze_captures: s.boolean() }),
      requireClean: true,
      requireRight: "approve:escrow.policy",
    },
    reset: { schema: s.object({}), requireClean: true, requireRight: "approve:escrow.policy" },
  })
  .handlers({
    configure: ({ payload, ctx }) => [ctx.mutate({ ...payload })],
    reset: ({ state, ctx }) => (state ? [ctx.delete()] : []),
  })
  .fixtures((f) => [
    f.turn({
      name: "singleton_configure_and_delete",
      golden: false,
      state: { high_value_cents: 50_000, freeze_captures: true },
      message: "reset",
      payload: {},
      expectEffects: [{ kind: "Mutate" }],
    }),
  ])
  .build();
