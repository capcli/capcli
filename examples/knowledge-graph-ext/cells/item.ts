import { type JcsValue, isJcsObject } from "@capcli/protocol";
import { bind, cell, int, s } from "@capcli/sdk";

interface FieldRule {
  readonly name: string;
  readonly type: "string" | "number" | "boolean";
  readonly required: boolean;
}

const parseFieldRule = (r: JcsValue): FieldRule | null => {
  if (!isJcsObject(r)) return null;
  const name = r["name"];
  const type = r["type"];
  const required = r["required"];
  if (typeof name !== "string") return null;
  if (type !== "string" && type !== "number" && type !== "boolean") return null;
  if (typeof required !== "boolean") return null;
  return { name, type, required };
};

const rulesOf = (rawRules: JcsValue | undefined): ReadonlyMap<string, FieldRule> | null => {
  if (!Array.isArray(rawRules)) return null;
  const rules = new Map<string, FieldRule>();
  for (const r of rawRules) {
    const rule = parseFieldRule(r);
    if (rule === null) return null;
    rules.set(rule.name, rule);
  }
  return rules;
};

const fieldTypeOk = (v: JcsValue, type: FieldRule["type"]): boolean => {
  switch (type) {
    case "string":
      return typeof v === "string";
    case "number":
      return typeof v === "number";
    case "boolean":
      return typeof v === "boolean";
  }
};

const propsMatchRules = (props: Readonly<Record<string, JcsValue>>, rules: ReadonlyMap<string, FieldRule>): boolean => {
  for (const [k, v] of Object.entries(props)) {
    const rule = rules.get(k);
    if (!rule || !fieldTypeOk(v, rule.type)) return false;
  }
  for (const rule of rules.values()) {
    if (rule.required && !(rule.name in props)) return false;
  }
  return true;
};

const isValidOpaque = (props: Readonly<Record<string, JcsValue>>, rawRules: JcsValue | undefined): boolean => {
  const rules = rulesOf(rawRules);
  return rules !== null && propsMatchRules(props, rules);
};

const itemStateSchema = s.object({
  id: s.string(),
  kind: s.ref("schema_def").index(),
  title: s.string(),
  links: s.array(s.string()),
  note: s.string().nullable(),
  props: s.opaque(),
});

interface UpsertPayload {
  readonly id: string;
  readonly kind: string;
  readonly title: string;
  readonly links: readonly string[];
  readonly props: Readonly<Record<string, JcsValue>>;
}

interface UpsertCtx<TEffect> {
  readonly partitionKey: string;
  readonly fail: (reason: string) => TEffect;
  readonly mutate: (state: UpsertPayload & { readonly note: string | null }) => TEffect;
}

const schemaDefOf = (items: readonly JcsValue[], kind: string): JcsValue | undefined =>
  items.find((r) => isJcsObject(r) && r["kind"] === kind);

const upsertItem = <TEffect>(input: {
  readonly state: { readonly note: string | null } | null;
  readonly payload: UpsertPayload;
  readonly views: { readonly schema: { readonly items: readonly JcsValue[] } };
  readonly ctx: UpsertCtx<TEffect>;
}): readonly TEffect[] => {
  const { state, payload, views, ctx } = input;
  if (payload.id !== ctx.partitionKey) return [ctx.fail("partition_key_mismatch")];
  const def = schemaDefOf(views.schema.items, payload.kind);
  if (!def) return [ctx.fail("unknown_schema_kind")];
  if (!isJcsObject(def) || !isValidOpaque(payload.props, def["fields"])) return [ctx.fail("invalid_soft_props")];
  return [ctx.mutate({ ...payload, note: state?.note ?? null })];
};

export const { manifest, handle, fixtures } = cell("item")
  .doc("Knowledge-graph node with closed sealed core, data-defined s.opaque() properties, and explicit untrusted bridge msg")
  .summary("Graph node w/ soft props")
  .meta("role", "node")
  .partitioned("id")
  .state(itemStateSchema)
  .rights(["view:schema_def_by_kind"])
  .messages({
    upsert: {
      schema: s.object({
        id: s.string(),
        kind: s.ref("schema_def"),
        title: s.string(),
        links: s.array(s.string()),
        props: s.opaque(),
      }),
      prefetch: {
        schema: ["schema_def_by_kind", { kind: bind.payload("kind") }],
      },
      requireClean: true,
    },
    ingest_untrusted: {
      schema: s.object({ id: s.string(), kind: s.ref("schema_def"), title: s.string(), links: s.array(s.string()), props: s.opaque() }),
      prefetch: {
        schema: ["schema_def_by_kind", { kind: bind.payload("kind") }],
      },
      requireClean: false,
    },
    ext_patch: {
      schema: s.object({ id: s.string(), note: s.string() }),
      requireClean: false,
    },
  })
  .handlers({
    upsert: upsertItem,
    ingest_untrusted: upsertItem,
    ext_patch: ({ state, payload, ctx }) => {
      if (!state) return [ctx.fail("unknown_item")];
      if (payload.id !== ctx.partitionKey) return [ctx.fail("partition_key_mismatch")];
      return [ctx.mutate({ ...state, note: payload.note })];
    },
  })
  .fixtures((f) => [
    f.turn({
      name: "upsert_validates_soft_props",
      golden: true,
      state: null,
      message: "upsert",
      payload: { id: "n1", kind: "note", title: "Root", links: ["n2"], props: { priority: 1 } },
      prefetched: {
        schema: { items: [{ kind: "note", fields: [{ name: "priority", type: "number", required: true }], row_epoch: int(1) }] },
      },
      expectEffects: [{ kind: "Mutate" }],
    }),
  ])
  .build();
