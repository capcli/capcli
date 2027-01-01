import { fromEntries, objectEntries } from "@capcli/protocol";
import type { RegistryCellEntry, RegistryRefEdge, SchemaNode } from "@capcli/protocol";
import type { EntityStampCore } from "./modules.core.js";
import type { CellModuleDescriptor } from "./verify.types.js";

const collectSchemaRefs = (node: SchemaNode | null, path = "$"): readonly RegistryRefEdge[] => {
  if (node === null) return [];
  const self = node.meta.ref_cell !== undefined ? [{ path, target_cell: node.meta.ref_cell }] : [];
  if (node.kind === "object") return [...self, ...objectEntries(node.properties).flatMap(([k, v]) => collectSchemaRefs(v, `${path}.${k}`))];
  if (node.kind === "array") return [...self, ...collectSchemaRefs(node.items, `${path}[]`)];
  if (node.kind === "optional" || node.kind === "nullable") return [...self, ...collectSchemaRefs(node.inner, path)];
  return self;
};

export function toRegistryCell(mod: CellModuleDescriptor, stamp?: EntityStampCore): RegistryCellEntry {
  const m = mod.manifest;
  const refs = [
    ...collectSchemaRefs(m.state_schema),
    ...objectEntries(m.messages).flatMap(([msg, spec]) => collectSchemaRefs(spec.schema, `$.${msg}`)),
  ];
  const transitions = fromEntries(
    objectEntries(m.messages).flatMap(([msg, spec]) => (spec.transitions !== undefined ? [[msg, spec.transitions]] : [])),
  );
  const meta = stamp === undefined ? m.meta : { ...(m.meta ?? {}), module: stamp.module };
  return {
    doc: m.doc,
    ...(stamp !== undefined ? { module: stamp.module, visibility: stamp.visibility } : {}),
    ...(m.summary !== undefined ? { summary: m.summary } : {}),
    ...(m.supersedes !== undefined ? { supersedes: m.supersedes } : {}),
    ...(meta !== undefined ? { meta } : {}),
    schema_ver: m.schema_ver,
    concurrency: m.concurrency,
    ...(m.retired ? { retired: true } : {}),
    ...(m.limits.turn_budget_ceiling !== undefined ? { turn_budget_ceiling: m.limits.turn_budget_ceiling } : {}),
    required_rights: m.required_rights,
    ...(m.prefetch !== undefined ? { prefetch: m.prefetch } : {}),
    indexes: m.indexes,
    refs,
    outbound_edges: [
      ...new Set(
        m.required_rights
          .filter((r) => r.startsWith("emit:") && !r.startsWith("emit:topic."))
          .map((r) => r.slice(5).split(".")[0] ?? "")
          .filter((s) => s.length > 0),
      ),
    ],
    transitions,
    state_schema: m.state_schema,
    messages: m.messages,
    subscribes: m.subscribes,
    fixtures: mod.fixtures.map((f) => ({
      name: f.name,
      golden: f.golden,
      ...(f.schemaVer !== undefined ? { schema_ver: f.schemaVer } : {}),
      state: f.state,
      message: f.message,
      payload: f.payload,
      ...(f.prefetched !== undefined ? { prefetched: f.prefetched } : {}),
      ...(f.taint !== undefined ? { taint: f.taint } : {}),
      ...(f.ts !== undefined ? { ts: f.ts } : {}),
      expect_effects: f.expectEffects,
    })),
  };
}
