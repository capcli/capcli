import {
  type BuiltCellModule,
  type RegistryCellEntry,
  type RegistryRefEdge,
  type SchemaNode,
  hasOwn,
  isPlainObject,
} from "@capcli/protocol";

export interface CellModuleDescriptor {
  readonly manifest: BuiltCellModule["manifest"];
  readonly fixtures: BuiltCellModule["fixtures"];
}

const MANIFEST_KEYS: readonly string[] = ["id", "doc", "schema_ver", "concurrency", "lifecycle", "messages", "subscribes"];

export const isCellModuleDescriptor = (o: object): o is CellModuleDescriptor => {
  if (!hasOwn(o, "manifest") || !hasOwn(o, "fixtures")) return false;
  const manifest = Object.getOwnPropertyDescriptor(o, "manifest")?.value;
  const fixtures = Object.getOwnPropertyDescriptor(o, "fixtures")?.value;
  if (!isPlainObject(manifest) || !Array.isArray(fixtures)) return false;
  return MANIFEST_KEYS.every((k) => hasOwn(manifest, k));
};

const collectSchemaRefs = (node: SchemaNode | null, path = "$"): readonly RegistryRefEdge[] => {
  if (node === null) return [];
  const self = node.meta.refCell !== undefined ? [{ path, target_cell: node.meta.refCell }] : [];
  if (node.kind === "object")
    return [...self, ...Object.entries(node.properties).flatMap(([k, v]) => collectSchemaRefs(v, `${path}.${k}`))];
  if (node.kind === "array") return [...self, ...collectSchemaRefs(node.items, `${path}[]`)];
  if (node.kind === "optional" || node.kind === "nullable") return [...self, ...collectSchemaRefs(node.inner, path)];
  return self;
};

export function toRegistryCell(mod: CellModuleDescriptor): RegistryCellEntry {
  const m = mod.manifest;
  const refs = [
    ...collectSchemaRefs(m.state_schema),
    ...Object.entries(m.messages).flatMap(([msg, spec]) => collectSchemaRefs(spec.schema, `$.${msg}`)),
  ];
  const transitions = Object.fromEntries(
    Object.entries(m.messages).flatMap(([msg, spec]) => (spec.transitions !== undefined ? [[msg, spec.transitions]] : [])),
  );
  return {
    doc: m.doc,
    ...(m.summary !== undefined ? { summary: m.summary } : {}),
    ...(m.supersedes !== undefined ? { supersedes: m.supersedes } : {}),
    schema_ver: m.schema_ver,
    concurrency: m.concurrency,
    lifecycle: m.lifecycle,
    ...(m.retired ? { retired: true } : {}),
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
