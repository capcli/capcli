import { cell, s } from "@capcli/sdk";

export const { manifest, handle, fixtures } = cell("notify")
  .doc("Stateless alert dispatcher routing operational notices to Slack")
  .summary("Stateless Slack alert dispatcher")
  .stateless()
  .rights(["io:slack.post_message"])
  .messages({ slack_ack: { schema: s.io_reply("slack", "post_message"), require_clean: false } })
  .handlers({
    slack_ack: ({ payload, ctx }) => {
      if (!payload.ok) return [ctx.fail(payload.error_code)];
      return payload.data.ok ? [] : [ctx.fail("slack_post_failed")];
    },
  })
  .subscribes({
    "topic.escrow_event": {
      schema: s.object({ account_id: s.string(), kind: s.string(), gate_id: s.string().optional() }),
      require_clean: true,
      handle: ({ payload, ctx }) => {
        const channel = payload.kind === "steward_approval_needed" ? "#ops-approvals" : "#escrow-events";
        const text = payload.gate_id
          ? `[${payload.kind}] acct=${payload.account_id} gate=${payload.gate_id}`
          : `[${payload.kind}] acct=${payload.account_id}`;
        return [ctx.io("slack", "post_message", { channel, text }, ctx.self("slack_ack"))];
      },
    },
  })
  .fixtures((f) => [
    f.turn({
      name: "approval_notice_emits_io",
      golden: true,
      state: null,
      message: "topic.escrow_event",
      payload: { account_id: "acct_1", kind: "steward_approval_needed", gate_id: "g_1" },
      expect_effects: [{ kind: "Io" }],
    }),
  ])
  .build();
