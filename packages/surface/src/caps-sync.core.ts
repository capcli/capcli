import { type CapsResult, type JcsObject, type ViewSpec, viewColCore } from "@capcli/protocol";

export const CAPS_VIEW_ENTRY: ViewSpec = {
  key_col: "id",
  optional_params: ["attention", "slice", "permit_id"],
  fence_cols: ["kind", "rows", "awaiting_approval", "quarantined", "dlq", "ambiguous", "can_invoke"],
  volatile_cols: [],
  secret_cols: [],
  root_only: false,
  columns: [
    viewColCore("id", "string", "key"),
    viewColCore("kind", "string", "semantic"),
    viewColCore("name", "string", "semantic"),
    viewColCore("schema_ver", "int", "semantic"),
    viewColCore("summary", "string", "semantic"),
    viewColCore("retired", "boolean", "semantic"),
    viewColCore("rows", "int", "semantic"),
    viewColCore("awaiting_approval", "int", "semantic"),
    viewColCore("quarantined", "int", "semantic"),
    viewColCore("dlq", "int", "semantic"),
    viewColCore("ambiguous", "int", "semantic"),
    viewColCore("can_invoke", "string", "semantic"),
    viewColCore("in_slice", "boolean", "semantic"),
  ],
};

const capsEntityCore = (fields: JcsObject): JcsObject => ({
  schema_ver: 0,
  retired: false,
  rows: 0,
  awaiting_approval: 0,
  quarantined: 0,
  dlq: 0,
  ambiguous: 0,
  can_invoke: "-",
  in_slice: false,
  ...fields,
});

export function toCapsSyncEntitiesCore(caps: CapsResult): readonly JcsObject[] {
  const cells = caps.cells.map((c) =>
    capsEntityCore({
      id: `cell:${c.id}`,
      kind: "cell",
      name: c.id,
      schema_ver: c.schema_ver,
      summary: c.summary,
      retired: c.retired,
      rows: c.rows,
      awaiting_approval: c.status_counts["awaiting_approval"] ?? 0,
      quarantined: c.quarantined,
      dlq: c.dlq,
      can_invoke: `${c.can_invoke.covered}/${c.can_invoke.total}`,
      in_slice: Boolean(c.in_slice),
    }),
  );
  const resources = caps.resources.map((r) =>
    capsEntityCore({
      id: `resource:${r.id}`,
      kind: "resource",
      name: r.id,
      summary: `${r.ops_count} ops`,
      rows: r.ops_count,
      ambiguous: r.ambiguous,
    }),
  );
  const views = caps.views.map((v) => capsEntityCore({ id: `view:${v}`, kind: "view", name: v, summary: "view" }));
  const applies = caps.pending_applies.map((p) =>
    capsEntityCore({
      id: `pending:${p.id}`,
      kind: "pending_apply",
      name: p.id,
      summary: `${p.change_class} ${p.env}`,
      rows: 1,
    }),
  );
  const serverEntities = caps.servers.map((s) =>
    capsEntityCore({
      id: `server:${s.id}`,
      kind: "server",
      name: s.id,
      summary: `${s.status} lag=${s.lag_commit_seq} quarantined=${s.quarantined_count}${s.degraded ? " degraded" : ""}`,
      quarantined: s.quarantined_count,
    }),
  );
  return [...cells, ...resources, ...views, ...applies, ...serverEntities];
}
