import {
  type JcsValue,
  type RegistryJson,
  type RegistryViewColumn,
  type SchemaNode,
  type SchemaPrimitiveKind,
  type StagedBundleArtifact,
  type VaultRef,
} from "@capcli/protocol";
import { cmpLex } from "@capcli/protocol";
import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";

const PRIM_TS: Readonly<Record<SchemaPrimitiveKind, string>> = { string: "string", int: "number", number: "number", boolean: "boolean" };
const VIEW_COL_TS: Readonly<Record<RegistryViewColumn["type"], string>> = {
  string: "string",
  int: "number",
  number: "number",
  boolean: "boolean",
  json: "JcsValue",
};

export const jcsStr = (value: JcsValue | object): string => canonicalizeJcs(assertStrictJcs(value));

export const sortRecord = <T>(rec: Readonly<Record<string, T>>): Readonly<Record<string, T>> =>
  Object.fromEntries(Object.entries(rec).sort(([a], [b]) => cmpLex(a, b)));

const schemaTs = (node: SchemaNode, reg: RegistryJson): string => {
  switch (node.kind) {
    case "primitive":
      return PRIM_TS[node.primitive];
    case "enum":
      return node.values.length === 0 ? "never" : node.values.map((v) => JSON.stringify(v)).join(" | ");
    case "literal":
      return JSON.stringify(node.value);
    case "array":
      return `readonly (${schemaTs(node.items, reg)})[]`;
    case "optional":
      return `(${schemaTs(node.inner, reg)}) | undefined`;
    case "nullable":
      return `(${schemaTs(node.inner, reg)}) | null`;
    case "io_reply": {
      const res = reg.resources[node.resource]?.operations[node.op]?.res;
      return `IoReply<${res === undefined ? "JcsValue" : schemaTs(res, reg)}>`;
    }
    case "object": {
      const req = new Set(node.required);
      const fields = Object.entries(node.properties)
        .sort(([a], [b]) => cmpLex(a, b))
        .map(([k, v]) => {
          const opt = !req.has(k) || v.kind === "optional";
          const inner = v.kind === "optional" ? v.inner : v;
          return `readonly ${JSON.stringify(k)}${opt ? "?" : ""}: ${schemaTs(inner, reg)}${opt ? " | undefined" : ""}`;
        });
      return fields.length === 0 ? "Record<string, never>" : `{ ${fields.join("; ")} }`;
    }
  }
};

const ifaceBlock = (name: string, lines: readonly string[]): string =>
  lines.length === 0 ? `  interface ${name} {}` : `  interface ${name} {\n${lines.join("\n")}\n  }`;

export function emitContractsDtsCore(registry: RegistryJson): string {
  const sortedCells = Object.entries(registry.cells).sort(([a], [b]) => cmpLex(a, b));
  const cellLines = sortedCells.flatMap(([cid, cell]) =>
    Object.entries(cell.messages)
      .sort(([a], [b]) => cmpLex(a, b))
      .map(([msg, spec]) => `    readonly ${JSON.stringify(`${cid}.${msg}`)}: ${schemaTs(spec.schema, registry)};`),
  );
  const topicMap = new Map<string, Set<string>>();
  for (const [, cell] of sortedCells) {
    for (const [topic, sub] of Object.entries(cell.subscribes).sort(([a], [b]) => cmpLex(a, b))) {
      const set = topicMap.get(topic) ?? new Set<string>();
      set.add(schemaTs(sub.schema, registry));
      topicMap.set(topic, set);
    }
  }
  const topicLines = [...topicMap.entries()]
    .sort(([a], [b]) => cmpLex(a, b))
    .map(([topic, types]) => `    readonly ${JSON.stringify(topic)}: ${[...types].sort(cmpLex).join(" | ")};`);
  const ioLines = Object.entries(registry.resources)
    .sort(([a], [b]) => cmpLex(a, b))
    .map(([rid, res]) => {
      const ops = Object.entries(res.operations)
        .sort(([a], [b]) => cmpLex(a, b))
        .map(
          ([op, spec]) =>
            `readonly ${JSON.stringify(op)}: { readonly req: ${schemaTs(spec.req, registry)}; readonly res: ${schemaTs(spec.res, registry)} }`,
        );
      return `    readonly ${JSON.stringify(rid)}: ${ops.length === 0 ? "Record<string, never>" : `{ ${ops.join("; ")} }`};`;
    });
  const viewLines = Object.entries(registry.views)
    .sort(([a], [b]) => cmpLex(a, b))
    .map(([vid, view]) => {
      const row =
        view.columns.length === 0
          ? "Record<string, never>"
          : `{ ${view.columns.map((c) => `readonly ${JSON.stringify(c.name)}: ${VIEW_COL_TS[c.type]}`).join("; ")} }`;
      return `    readonly ${JSON.stringify(vid)}: { readonly params: JcsObject; readonly row: ${row} };`;
    });
  return `import type { IoReply, JcsObject, JcsValue } from "@capcli/protocol";\n\ndeclare module "@capcli/contracts" {\n${[ifaceBlock("CellMessages", cellLines), ifaceBlock("TopicMessages", topicLines), ifaceBlock("IoOperations", ioLines), ifaceBlock("Views", viewLines)].join("\n")}\n}\n`;
}

export const assembleStagedBundleCore = (
  bundleSha: string,
  bundleDir: string,
  registry: RegistryJson,
  contractsDts: string,
  cellJsFiles: Readonly<Record<string, Uint8Array>>,
  vaultRefs: readonly VaultRef[],
): StagedBundleArtifact => ({
  bundle_sha256: bundleSha,
  bundle_dir: bundleDir,
  registry,
  contracts_dts: contractsDts,
  cell_js_files: sortRecord(cellJsFiles),
  vault_refs: [...new Set(vaultRefs)].sort(cmpLex),
});
