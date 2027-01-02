import { cell, partitionedUpsert, s } from "@capcli/sdk";

const fieldSpecSchema = s.object({
  name: s.string(),
  type: s.enum(["string", "number", "boolean"]),
  required: s.boolean(),
});

const schemaDefSchema = s.object({
  kind: s.string(),
  fields: s.array(fieldSpecSchema),
});

export const { manifest, handle, fixtures } = cell("schema_def")
  .doc("Data-defined soft-schema registry validated inside pure Cell handlers without bundle recompilation")
  .summary("Soft-schema registry")
  .partitioned("kind")
  .state(schemaDefSchema)
  .rights([])
  .messages({
    define: { schema: schemaDefSchema, require_clean: true },
  })
  .handlers({ define: partitionedUpsert("kind") })
  .fixtures((f) => [
    f.turn({
      name: "define_note_schema",
      golden: true,
      state: null,
      message: "define",
      payload: { kind: "note", fields: [{ name: "priority", type: "number", required: true }] },
      expect_effects: [{ kind: "Mutate" }],
    }),
  ])
  .build();
