import { bind, cell, s } from "@capcli/sdk";

const stateSchema = s.object({
  id: s.string(),
  status: s.enum(["open", "closed"]),
  note: s.string().nullable(),
});

const stateV1Schema = s.object({ id: s.string(), status: s.enum(["open", "closed"]) });

export const { manifest, handle, fixtures } = cell("minimal")
  .doc("Minimal partitioned record with one lifecycle transition")
  .summary("Minimal record")
  .partitioned("id")
  .state(stateSchema, (st) => st.upcast(1, stateV1Schema, (old) => ({ ...old, note: null })))
  .rights(["view:minimal_peers"])
  .messages({
    open: {
      schema: s.object({ id: s.string() }),
      prefetch: { peers: ["minimal_peers", { id: bind.payload("id") }] },
      require_clean: true,
      transitions: [["null", "open"]],
    },
    close: {
      schema: s.object({ id: s.string(), note: s.string() }),
      require_clean: true,
      transitions: [["open", "closed"]],
    },
  })
  .handlers({
    open: ({ payload, views, ctx }) => {
      if (payload.id !== ctx.partition_key) return [ctx.fail("partition_key_mismatch")];
      if (views.peers.items.length > 0) return [ctx.fail("already_open")];
      return [ctx.mutate({ id: payload.id, status: "open", note: null })];
    },
    close: ({ state, payload, ctx }) => {
      if (!state) return [ctx.fail("unknown_minimal")];
      if (payload.id !== ctx.partition_key) return [ctx.fail("partition_key_mismatch")];
      return [ctx.mutate({ ...state, status: "closed", note: payload.note })];
    },
  })
  .fixtures((f) => [
    f.turn({
      name: "open_minimal",
      golden: true,
      state: null,
      message: "open",
      payload: { id: "m1" },
      prefetched: { peers: { items: [] } },
      expect_effects: [{ kind: "Mutate" }],
    }),
    f.turn({
      name: "close_minimal",
      golden: true,
      state: { id: "m1", status: "open", note: null },
      message: "close",
      payload: { id: "m1", note: "done" },
      expect_effects: [{ kind: "Mutate" }],
    }),
  ])
  .build();

void manifest;
void handle;
void fixtures;
