import { bind, cell, s } from "@capcli/sdk";

// Minimal partitioned cell: prefetch + transitions + upcast + golden fixture.
// Pairs with views/minimal_peers.sql (`-- @cell minimal`, `-- @key id`, sealed
// columns only, `:scope_key`/`:id`/`:cursor` binds, `LIMIT :limit`).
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
      requireClean: true,
      transitions: [["null", "open"]],
    },
    close: {
      schema: s.object({ id: s.string(), note: s.string() }),
      requireClean: true,
      transitions: [["open", "closed"]],
    },
  })
  .handlers({
    open: ({ payload, views, ctx }) => {
      if (payload.id !== ctx.partitionKey) return [ctx.fail("partition_key_mismatch")];
      if (views.peers.items.length > 0) return [ctx.fail("already_open")];
      return [ctx.mutate({ id: payload.id, status: "open", note: null })];
    },
    close: ({ state, payload, ctx }) => {
      if (!state) return [ctx.fail("unknown_minimal")];
      if (payload.id !== ctx.partitionKey) return [ctx.fail("partition_key_mismatch")];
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
      expectEffects: [{ kind: "Mutate" }],
    }),
    f.turn({
      name: "close_minimal",
      golden: true,
      state: { id: "m1", status: "open", note: null },
      message: "close",
      payload: { id: "m1", note: "done" },
      expectEffects: [{ kind: "Mutate" }],
    }),
  ])
  .build();

void manifest;
void handle;
void fixtures;
