import { cell, s } from "@capcli/sdk";

const buyerFields = () => ({
  account_id: s.string(),
  blocked: s.boolean(),
  manual_review: s.boolean(),
  tier: s.enum(["standard", "vip"]),
});

export const { manifest, handle, fixtures } = cell("buyer_profile")
  .doc("Buyer risk posture & manual-review flags keyed by account_id")
  .summary("Buyer risk posture and review flags")
  .partitioned("account_id")
  .state(
    s.object({
      ...buyerFields(),
      blocked: s.boolean().index().doc("Hard block prevents new escrow creation"),
      manual_review: s.boolean().index().doc("Forces steward approval before capture"),
    }),
  )
  .rights([])
  .messages({
    upsert: {
      schema: s.object(buyerFields()),
      require_clean: true,
    },
  })
  .handlers({
    upsert: ({ payload, ctx }) =>
      payload.account_id !== ctx.partitionKey ? [ctx.fail("partition_key_mismatch")] : [ctx.mutate({ ...payload })],
  })
  .fixtures((f) => [
    f.turn({
      name: "buyer_flagged_review",
      golden: true,
      state: null,
      message: "upsert",
      payload: { account_id: "acct_vip_1", blocked: false, manual_review: true, tier: "vip" },
      expectEffects: [{ kind: "Mutate" }],
    }),
  ])
  .build();
