import type { RegistryJson, RegistryViewColumn, SchemaNode, SchemaPrimitiveKind } from "@capcli/protocol";
import { cmpLex, fromEntries, objectEntries } from "@capcli/protocol";

const PRIM_TS: Readonly<Record<SchemaPrimitiveKind, string>> = { string: "string", int: "Int", number: "number", boolean: "boolean" };
const VIEW_COL_TS: Readonly<Record<RegistryViewColumn["type"], string>> = {
  string: "string",
  int: "Int",
  number: "number",
  boolean: "boolean",
  json: "JcsValue",
};

export const sortRecord = <T>(rec: Readonly<Record<string, T>>): Readonly<Record<string, T>> =>
  fromEntries(objectEntries(rec).sort(([a], [b]) => cmpLex(a, b)));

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
    const fields = objectEntries(n.properties)
      .sort(([a], [b]) => cmpLex(a, b))
      .map(([k, v]) => {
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

export function emitContractsDtsCore(registry: RegistryJson): string {
  const sortedCells = objectEntries(registry.cells).sort(([a], [b]) => cmpLex(a, b));
  const cellLines = sortedCells.flatMap(([cid, cell]) =>
    objectEntries(cell.messages)
      .sort(([a], [b]) => cmpLex(a, b))
      .map(([msg, spec]) => `    readonly ${JSON.stringify(`${cid}.${msg}`)}: ${schemaTs(spec.schema, registry)};`),
  );
  const topicMap = new Map<string, Set<string>>();
  for (const [, cell] of sortedCells) {
    for (const [topic, sub] of objectEntries(cell.subscribes).sort(([a], [b]) => cmpLex(a, b))) {
      const set = topicMap.get(topic) ?? new Set<string>();
      set.add(schemaTs(sub.schema, registry));
      topicMap.set(topic, set);
    }
  }
  const topicLines = [...topicMap.entries()]
    .sort(([a], [b]) => cmpLex(a, b))
    .map(([topic, types]) => `    readonly ${JSON.stringify(topic)}: ${[...types].sort(cmpLex).join(" | ")};`);
  const ioLines = objectEntries(registry.resources)
    .sort(([a], [b]) => cmpLex(a, b))
    .map(([rid, res]) => {
      const ops = objectEntries(res.operations)
        .sort(([a], [b]) => cmpLex(a, b))
        .map(
          ([op, spec]) =>
            `readonly ${JSON.stringify(op)}: { readonly req: ${schemaTs(spec.req, registry)}; readonly res: ${schemaTs(spec.res, registry)} }`,
        );
      return `    readonly ${JSON.stringify(rid)}: ${ops.length === 0 ? "Record<string, never>" : `{ ${ops.join("; ")} }`};`;
    });
  const stateLines = sortedCells.map(
    ([cid, cell]) => `    readonly ${JSON.stringify(cid)}: ${cell.state_schema === null ? "null" : schemaTs(cell.state_schema, registry)};`,
  );
  const viewLines = objectEntries(registry.views)
    .sort(([a], [b]) => cmpLex(a, b))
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
  // ExternalViews is the 6th interface, strictly separate from SQL Views:
  // keys are `<provider>.<view>`, params/row come from the declared schemas.
  const externalViewLines = objectEntries(registry.external_views ?? {})
    .sort(([a], [b]) => cmpLex(a, b))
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
