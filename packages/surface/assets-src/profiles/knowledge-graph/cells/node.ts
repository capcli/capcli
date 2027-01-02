import { cell, s } from "@capcli/sdk";

const nodeState = s.object({ id: s.string(), title: s.string(), links: s.array(s.string()) });

export const { manifest, handle, fixtures } = cell("node")
  .doc("Knowledge-graph node with outbound links")
  .summary("Graph node")
  .meta("role", "node")
  .partitioned("id")
  .state(nodeState)
  .messages({
    upsert: { schema: nodeState, require_clean: false },
  })
  .handlers({
    upsert: ({ ctx, payload }) => (payload.id !== ctx.partition_key ? [ctx.fail("partition_key_mismatch")] : [ctx.mutate(payload)]),
  })
  .fixtures((f) => [
    f.turn({
      name: "upsert_node",
      golden: true,
      state: null,
      message: "upsert",
      payload: { id: "n1", title: "Root", links: ["n2"] },
      expect_effects: [{ kind: "Mutate" }],
    }),
  ])
  .build();

void manifest;
void handle;
void fixtures;
