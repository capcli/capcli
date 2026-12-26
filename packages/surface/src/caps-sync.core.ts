import type { CapsResult, JcsObject, RegistryViewColumn, RegistryViewEntry } from "@capcli/protocol";
import type { CapsServerEntry } from "./caps-projection.core.js";

export const CAPS_VIEW_ENTRY: RegistryViewEntry = {
  key_col: "id",
  optional_params: ["attention", "slice", "permit_id"],
  fence_cols: ["kind", "rows", "awaiting_approval", "quarantined", "dlq", "ambiguous", "can_invoke"],
  columns: [
    capsCol("id", "string", "key"),
    capsCol("kind", "string", "semantic"),
    capsCol("name", "string", "semantic"),
    capsCol("schema_ver", "int", "semantic"),
    capsCol("summary", "string", "semantic"),
    capsCol("retired", "boolean", "semantic"),
    capsCol("rows", "int", "semantic"),
    capsCol("awaiting_approval", "int", "semantic"),
    capsCol("quarantined", "int", "semantic"),
    capsCol("dlq", "int", "semantic"),
    capsCol("ambiguous", "int", "semantic"),
    capsCol("can_invoke", "string", "semantic"),
    capsCol("in_slice", "boolean", "semantic"),
  ],
};

function capsCol(name: string, type: RegistryViewColumn["type"], field_class: RegistryViewColumn["field_class"]): RegistryViewColumn {
  return { name, type, field_class };
}

export function toCapsSyncEntitiesCore(caps: CapsResult, servers: readonly CapsServerEntry[] = []): readonly JcsObject[] {
  const cells: readonly JcsObject[] = caps.cells.map((c) => ({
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
    ambiguous: 0,
    can_invoke: `${c.can_invoke.covered}/${c.can_invoke.total}`,
    in_slice: Boolean(c.in_slice),
  }));
  const resources: readonly JcsObject[] = caps.resources.map((r) => ({
    id: `resource:${r.id}`,
    kind: "resource",
    name: r.id,
    schema_ver: 0,
    summary: `${r.ops_count} ops`,
    retired: false,
    rows: r.ops_count,
    awaiting_approval: 0,
    quarantined: 0,
    dlq: 0,
    ambiguous: r.ambiguous,
    can_invoke: "-",
    in_slice: false,
  }));
  const views: readonly JcsObject[] = caps.views.map((v) => ({
    id: `view:${v}`,
    kind: "view",
    name: v,
    schema_ver: 0,
    summary: "view",
    retired: false,
    rows: 0,
    awaiting_approval: 0,
    quarantined: 0,
    dlq: 0,
    ambiguous: 0,
    can_invoke: "-",
    in_slice: false,
  }));
  const applies: readonly JcsObject[] = caps.pending_applies.map((p) => ({
    id: `pending:${p.id}`,
    kind: "pending_apply",
    name: p.id,
    schema_ver: 0,
    summary: `${p.change_class} ${p.env}`,
    retired: false,
    rows: 1,
    awaiting_approval: 0,
    quarantined: 0,
    dlq: 0,
    ambiguous: 0,
    can_invoke: "-",
    in_slice: false,
  }));
  const serverEntities: readonly JcsObject[] = servers.map((s) => ({
    id: `server:${s.id}`,
    kind: "server",
    name: s.id,
    schema_ver: 0,
    summary: `${s.status} lag=${s.lag_commit_seq} quarantined=${s.quarantined_count}${s.degraded ? " degraded" : ""}`,
    retired: false,
    rows: 0,
    awaiting_approval: 0,
    quarantined: s.quarantined_count,
    dlq: 0,
    ambiguous: 0,
    can_invoke: "-",
    in_slice: false,
  }));
  return [...cells, ...resources, ...views, ...applies, ...serverEntities];
}
