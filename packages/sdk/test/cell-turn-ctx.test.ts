import { describe, expect, test } from "bun:test";
import type { CellContext, Effect, Taint } from "@capcli/protocol";
import { type ContractIoMap, type ContractSendMap, cell, s } from "../src/index.js";

declare module "../src/builder.types.js" {
  interface CellMessages {
    readonly "turnctx.done": { readonly order_id: string };
    readonly "turnctx.ping": { readonly order_id: string };
  }
  interface IoOperations {
    readonly turnctx_io: {
      readonly fetch: {
        readonly req: { readonly order_id: string };
        readonly res: { readonly ok: boolean };
      };
    };
  }
}

interface ProbeState {
  readonly status: string;
}

type ProbeCtx = CellContext<"partitioned", ProbeState, "done", Taint, ContractSendMap, ContractIoMap, "turnctx">;
type CleanProbeCtx = CellContext<"partitioned", ProbeState, "done", "clean", ContractSendMap, ContractIoMap, "turnctx">;

const probeEffects = (ctx: ProbeCtx): readonly Effect[] => [
  ctx.mutate({ status: "done" }),
  ctx.send("turnctx.done", { order_id: ctx.partition_key }),
  ctx.io("turnctx_io", "fetch", { order_id: ctx.partition_key }, ctx.self("done")),
  ...ctx.awaitSend(
    "turnctx.done",
    { order_id: ctx.partition_key },
    {
      reply_to: ctx.self("done"),
      timeout_slot: "saga",
      timeout_ms: 1_000,
      on_timeout: ctx.self("done"),
      timeout_payload: { order_id: ctx.partition_key },
    },
  ),
];

const cleanTaint = (ctx: CleanProbeCtx): "clean" => ctx.taint;

const rejectedEffects = (ctx: ProbeCtx): readonly Effect[] => [
  // @ts-expect-error send payload must match the contract map
  ctx.send("turnctx.done", { wrong_id: ctx.partition_key }),
  // @ts-expect-error self target must be a declared self message
  ctx.io("turnctx_io", "fetch", { order_id: ctx.partition_key }, ctx.self("ping")),
  // @ts-expect-error mutate state must match the cell state
  ctx.mutate({ wrong_status: "done" }),
];

describe("CellContext", () => {
  test("handler ctx delegates to a derived-ctx helper with contract-typed effects", () => {
    const built = cell("turnctx")
      .doc("probe")
      .partitioned("order_id")
      .state(s.object({ status: s.string() }))
      .messages({
        ping: { schema: s.object({ order_id: s.string() }), require_clean: true },
        done: { schema: s.object({ order_id: s.string() }), require_clean: true },
      })
      .handlers({
        ping: ({ ctx }) => [...probeEffects(ctx), ctx.fail(cleanTaint(ctx))],
        done: () => [],
      })
      .fixtures((f) => [
        f.turn({ name: "ping", golden: true, state: null, message: "ping", payload: { order_id: "ord_1" }, expect_effects: [] }),
      ])
      .build();
    expect(built.manifest.id).toBe("turnctx");
    expect(typeof rejectedEffects).toBe("function");
  });
});
