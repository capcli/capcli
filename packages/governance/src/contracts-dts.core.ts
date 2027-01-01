import type { ModuleManifestEntry, RegistryJson, RegistryViewColumn, SchemaNode, SchemaPrimitiveKind } from "@capcli/protocol";
import { cmpLex, sortRecordEntries } from "@capcli/protocol";
import { buildModuleIndexCore, qualifiedModuleOfCore } from "./modules.core.js";

export type ContractsAudience = { readonly kind: "public" } | { readonly kind: "module"; readonly module_id: string };

const entityVisibleCore = (
  audience: ContractsAudience,
  entity: { readonly module?: string | undefined; readonly visibility?: "public" | "private" | undefined },
): boolean => {
  if (entity.module === undefined) return true;
  if (audience.kind === "module" && audience.module_id === entity.module) return true;
  return entity.visibility === "public";
};

const PRIM_TS: Readonly<Record<SchemaPrimitiveKind, string>> = { string: "string", int: "Int", number: "number", boolean: "boolean" };
const VIEW_COL_TS: Readonly<Record<RegistryViewColumn["type"], string>> = {
  string: "string",
  int: "Int",
  number: "number",
  boolean: "boolean",
  json: "JcsValue",
};

const viewColTs = (col: RegistryViewColumn): string => {
  const base =
    col.values !== undefined && col.values.length > 0 ? col.values.map((v) => JSON.stringify(v)).join(" | ") : VIEW_COL_TS[col.type];
  return col.nullable ? `(${base}) | null` : base;
};

const SCHEMA_TS_MAP: Readonly<Record<SchemaNode["kind"], (node: SchemaNode, reg: RegistryJson) => string>> = {
  primitive: (n) => (n.kind === "primitive" ? PRIM_TS[n.primitive] : "never"),
  enum: (n) => (n.kind === "enum" && n.values.length > 0 ? n.values.map((v) => JSON.stringify(v)).join(" | ") : "never"),
  literal: (n) => (n.kind === "literal" ? JSON.stringify(n.value) : "never"),
  array: (n, reg) => (n.kind === "array" ? `readonly (${schemaTs(n.items, reg)})[]` : "never"),
  optional: (n, reg) => (n.kind === "optional" ? `(${schemaTs(n.inner, reg)}) | undefined` : "never"),
  nullable: (n, reg) => (n.kind === "nullable" ? `(${schemaTs(n.inner, reg)}) | null` : "never"),
  opaque: () => "JcsObject",
  io_reply: (n, reg) => {
    if (n.kind !== "io_reply") return "never";
    const res = reg.resources[n.resource]?.operations[n.op]?.res;
    return `IoReply<${res === undefined ? "JcsValue" : schemaTs(res, reg)}>`;
  },
  object: (n, reg) => {
    if (n.kind !== "object") return "never";
    const req = new Set(n.required);
    const fields = sortRecordEntries(n.properties).map(([k, v]) => {
      const opt = !req.has(k) || v.kind === "optional";
      const inner = v.kind === "optional" ? v.inner : v;
      return `readonly ${JSON.stringify(k)}${opt ? "?" : ""}: ${schemaTs(inner, reg)}${opt ? " | undefined" : ""}`;
    });
    return fields.length === 0 ? "Record<string, never>" : `{ ${fields.join("; ")} }`;
  },
};

const schemaTs = (node: SchemaNode, reg: RegistryJson): string => SCHEMA_TS_MAP[node.kind](node, reg);

const ifaceBlock = (name: string, lines: readonly string[]): string =>
  lines.length === 0 ? `  interface ${name} {}` : `  interface ${name} {\n${lines.join("\n")}\n  }`;

export function emitContractsDtsCore(
  registry: RegistryJson,
  audience: ContractsAudience = { kind: "public" },
  modules?: readonly ModuleManifestEntry[] | undefined,
): string {
  const index = buildModuleIndexCore(modules);
  const sortedCells = sortRecordEntries(registry.cells).filter(([, cell]) => entityVisibleCore(audience, cell));
  const cellLines = sortedCells.flatMap(([cid, cell]) =>
    sortRecordEntries(cell.messages).map(
      ([msg, spec]) => `    readonly ${JSON.stringify(`${cid}.${msg}`)}: ${schemaTs(spec.schema, registry)};`,
    ),
  );
  const topicMap = new Map<string, Set<string>>();
  for (const [, cell] of sortedCells) {
    for (const [topic, sub] of sortRecordEntries(cell.subscribes)) {
      const set = topicMap.get(topic) ?? new Set<string>();
      set.add(schemaTs(sub.schema, registry));
      topicMap.set(topic, set);
    }
  }
  const topicVisible = (topic: string): boolean => {
    const head = topic.startsWith("topic.") ? (topic.slice(6).split(".")[0] ?? "") : "";
    const owner = qualifiedModuleOfCore(head);
    if (owner === undefined) return true;
    const knownModule =
      index.by_id.has(owner) ||
      Object.values(registry.cells).some((cell) => cell.module === owner) ||
      Object.values(registry.views).some((view) => view.module === owner);
    if (!knownModule) return true;
    return audience.kind === "module" && audience.module_id === owner;
  };
  const topicLines = [...topicMap.entries()]
    .filter(([topic]) => topicVisible(topic))
    .sort(([a], [b]) => cmpLex(a, b))
    .map(([topic, types]) => `    readonly ${JSON.stringify(topic)}: ${[...types].sort(cmpLex).join(" | ")};`);
  const resourceVisible = (rid: string): boolean => {
    const owner = qualifiedModuleOfCore(rid);
    if (owner === undefined || !index.by_id.has(owner)) return true;
    if (audience.kind === "module" && audience.module_id === owner) return true;
    return index.exports.resources.has(rid);
  };
  const ioLines = sortRecordEntries(registry.resources)
    .filter(([rid]) => resourceVisible(rid))
    .map(([rid, res]) => {
      const ops = sortRecordEntries(res.operations).map(
        ([op, spec]) =>
          `readonly ${JSON.stringify(op)}: { readonly req: ${schemaTs(spec.req, registry)}; readonly res: ${schemaTs(spec.res, registry)} }`,
      );
      return `    readonly ${JSON.stringify(rid)}: ${ops.length === 0 ? "Record<string, never>" : `{ ${ops.join("; ")} }`};`;
    });
  const stateLines = sortedCells.map(
    ([cid, cell]) => `    readonly ${JSON.stringify(cid)}: ${cell.state_schema === null ? "null" : schemaTs(cell.state_schema, registry)};`,
  );
  const viewLines = sortRecordEntries(registry.views)
    .filter(([, view]) => entityVisibleCore(audience, view))
    .map(([vid, view]) => {
      const row =
        view.columns.length === 0
          ? "Record<string, never>"
          : `{ ${view.columns.map((c) => `readonly ${JSON.stringify(c.name)}: ${viewColTs(c)}`).join("; ")} }`;
      const declared = view.params ?? view.optional_params.map((name) => ({ name, type: "json" as const, optional: true }));
      const params =
        declared.length === 0
          ? "Record<string, never>"
          : `{ ${declared
              .map((p) =>
                p.optional
                  ? `readonly ${JSON.stringify(p.name)}?: ${VIEW_COL_TS[p.type]} | null | undefined`
                  : `readonly ${JSON.stringify(p.name)}: ${VIEW_COL_TS[p.type]}`,
              )
              .join("; ")} }`;
      return `    readonly ${JSON.stringify(vid)}: { readonly params: ${params}; readonly row: ${row} };`;
    });
  const externalViewLines = sortRecordEntries(registry.external_views ?? {})
    .filter(([, spec]) => entityVisibleCore(audience, spec))
    .map(
      ([key, spec]) =>
        `    readonly ${JSON.stringify(key)}: { readonly params: ${schemaTs(spec.params, registry)}; readonly row: ${schemaTs(spec.row, registry)} };`,
    );
  const blocks = [
    ifaceBlock("CellMessages", cellLines),
    ifaceBlock("CellStates", stateLines),
    ifaceBlock("TopicMessages", topicLines),
    ifaceBlock("IoOperations", ioLines),
    ifaceBlock("Views", viewLines),
    ifaceBlock("ExternalViews", externalViewLines),
  ].join("\n");
  const used = ["Int", "IoReply", "JcsObject", "JcsValue"].filter((name) => blocks.includes(name));
  const header = used.length > 0 ? `import type { ${used.join(", ")} } from "@capcli/protocol";\n\n` : "";
  const footer = used.length > 0 ? "" : "\nexport {};\n";
  return `${header}declare module "@capcli/sdk" {\n${blocks}\n}\n${footer}`;
}
