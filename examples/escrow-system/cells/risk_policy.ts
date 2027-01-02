import { cell, int, s } from "@capcli/sdk";

const riskPolicySchema = s.object({ high_value_cents: s.int(), freeze_captures: s.boolean() });

export const { manifest, handle, fixtures } = cell("risk_policy")
  .doc("Per-scope singleton risk policy state with tombstone reset")
  .summary("Per-scope singleton risk thresholds")
  .singleton()
  .state(riskPolicySchema)
  .rights([])
  .messages({
    configure: {
      schema: riskPolicySchema,
      require_clean: true,
      require_right: "approve:escrow.policy",
    },
    reset: { schema: s.object({}), require_clean: true, require_right: "approve:escrow.policy" },
  })
  .handlers({
    configure: ({ payload, ctx }) => [ctx.mutate({ ...payload })],
    reset: ({ state, ctx }) => (state ? [ctx.delete()] : []),
  })
  .fixtures((f) => [
    f.turn({
      name: "singleton_configure",
      golden: false,
      state: null,
      message: "configure",
      payload: { high_value_cents: int(50_000), freeze_captures: true },
      expect_effects: [{ kind: "Mutate" }],
    }),
    f.turn({
      name: "singleton_reset_deletes",
      golden: false,
      state: { high_value_cents: int(50_000), freeze_captures: true },
      message: "reset",
      payload: {},
      expect_effects: [{ kind: "Mutate" }],
    }),
  ])
  .build();
