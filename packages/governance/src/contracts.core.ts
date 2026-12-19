import {
  type Diagnostic,
  type JcsValue,
  type RegistryCellEntry,
  type RegistryJson,
  type RegistryViewColumn,
  type RegistryViewEntry,
  type ResourceSpec,
  type SchemaNode,
  type SchemaPrimitiveKind,
  type SourceArchive,
  type StagedBundleArtifact,
  type VaultRef,
  assertSafeRelativePath,
  createDiagnostic,
} from "@capcli/protocol";
import { assertStrictJcs, canonicalizeJcs } from "@capcli/sdk";

const PRIM_TS: Readonly<Record<SchemaPrimitiveKind, string>> = { string: "string", int: "number", number: "number", boolean: "boolean" };
const VIEW_COL_TS: Readonly<Record<RegistryViewColumn["type"], string>> = {
  string: "string",
  int: "number",
  number: "number",
  boolean: "boolean",
  json: "JcsValue",
};
const SLICE_CELL_RE = /(?:^|\/)cells\/([^/]+)\.ts$/;

export const cmpStr = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
export const jcsStr = (value: JcsValue | object): string => canonicalizeJcs(assertStrictJcs(value));
export const sortRecord = <T>(rec: Readonly<Record<string, T>>): Readonly<Record<string, T>> =>
  Object.fromEntries(Object.entries(rec).sort(([a], [b]) => cmpStr(a, b)));

const bytesHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const isCellEdge = (edge: string): boolean => !edge.startsWith("io.") && !edge.startsWith("topic.");

const schemaShape = (node: SchemaNode): JcsValue => {
  switch (node.kind) {
    case "primitive":
      return ["p", node.primitive];
    case "enum":
      return ["e", [...node.values].sort((a, b) => cmpStr(String(a), String(b)))];
    case "literal":
      return ["l", node.value];
    case "array":
      return ["a", schemaShape(node.items)];
    case "object":
      return [
        "o",
        Object.entries(node.properties)
          .sort(([a], [b]) => cmpStr(a, b))
          .map(([k, v]) => [k, schemaShape(v)]),
        [...node.required].sort(cmpStr),
      ];
    case "optional":
      return ["?", schemaShape(node.inner)];
    case "nullable":
      return ["n", schemaShape(node.inner)];
    case "io_reply":
      return ["io", node.resource, node.op];
  }
};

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
        .sort(([a], [b]) => cmpStr(a, b))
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

export const normalizeArchivePathsCore = (archive: SourceArchive): SourceArchive => ({
  entries: archive.entries.map((e) => ({ path: assertSafeRelativePath(e.path), bytes: e.bytes })).sort((a, b) => cmpStr(a.path, b.path)),
  sliceCell: archive.sliceCell,
});

export const buildManifestSeedJsonCore = (
  archive: SourceArchive,
  cells: Readonly<Record<string, RegistryCellEntry>>,
  views: Readonly<Record<string, RegistryViewEntry>>,
  resources: Readonly<Record<string, ResourceSpec>>,
): string =>
  jcsStr({
    entries: [...archive.entries]
      .sort((a, b) => cmpStr(a.path, b.path))
      .map((e) => ({ path: assertSafeRelativePath(e.path), hex: bytesHex(e.bytes) })),
    cells: sortRecord(cells),
    views: sortRecord(views),
    resources: sortRecord(resources),
  });

export const emitRegistryJsonCore = (
  bundleSha: string,
  cells: Readonly<Record<string, RegistryCellEntry>>,
  views: Readonly<Record<string, RegistryViewEntry>>,
  resources: Readonly<Record<string, ResourceSpec>>,
): RegistryJson => ({ bundle_sha256: bundleSha, cells: sortRecord(cells), views: sortRecord(views), resources: sortRecord(resources) });

export function emitContractsDtsCore(registry: RegistryJson): string {
  const sortedCells = Object.entries(registry.cells).sort(([a], [b]) => cmpStr(a, b));
  const cellLines = sortedCells.flatMap(([cid, cell]) =>
    Object.entries(cell.messages)
      .sort(([a], [b]) => cmpStr(a, b))
      .map(([msg, spec]) => `    readonly ${JSON.stringify(`${cid}.${msg}`)}: ${schemaTs(spec.schema, registry)};`),
  );
  const topicMap = new Map<string, Set<string>>();
  for (const [, cell] of sortedCells) {
    for (const [topic, sub] of Object.entries(cell.subscribes).sort(([a], [b]) => cmpStr(a, b))) {
      const set = topicMap.get(topic) ?? new Set<string>();
      set.add(schemaTs(sub.schema, registry));
      topicMap.set(topic, set);
    }
  }
  const topicLines = [...topicMap.entries()]
    .sort(([a], [b]) => cmpStr(a, b))
    .map(([topic, types]) => `    readonly ${JSON.stringify(topic)}: ${[...types].sort(cmpStr).join(" | ")};`);
  const ioLines = Object.entries(registry.resources)
    .sort(([a], [b]) => cmpStr(a, b))
    .map(([rid, res]) => {
      const ops = Object.entries(res.operations)
        .sort(([a], [b]) => cmpStr(a, b))
        .map(
          ([op, spec]) =>
            `readonly ${JSON.stringify(op)}: { readonly req: ${schemaTs(spec.req, registry)}; readonly res: ${schemaTs(spec.res, registry)} }`,
        );
      return `    readonly ${JSON.stringify(rid)}: ${ops.length === 0 ? "Record<string, never>" : `{ ${ops.join("; ")} }`};`;
    });
  const viewLines = Object.entries(registry.views)
    .sort(([a], [b]) => cmpStr(a, b))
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
  vault_refs: [...new Set(vaultRefs)].sort(cmpStr),
});

export const checkRefReachabilityCore = (registry: RegistryJson): readonly Diagnostic[] => [
  ...Object.entries(registry.cells).flatMap(([cid, cell]) => [
    ...cell.refs
      .filter((r) => !(r.target_cell in registry.cells))
      .map((r) => createDiagnostic("E_VERIFY_SCENARIO", `cell ${cid} ref targets unknown cell ${r.target_cell}`, "cell")),
    ...cell.outbound_edges
      .filter((edge) => isCellEdge(edge) && !(edge in registry.cells))
      .map((edge) => createDiagnostic("E_VERIFY_SCENARIO", `cell ${cid} outbound edge targets unknown cell ${edge}`, "cell")),
  ]),
  ...Object.entries(registry.views).flatMap(([vid, view]) =>
    view.key_cell !== undefined && !(view.key_cell in registry.cells)
      ? [createDiagnostic("E_VERIFY_VIEW", `view ${vid} key_cell references unknown cell ${view.key_cell}`, "cell")]
      : [],
  ),
];

export function detectNearDuplicateCellsCore(registry: RegistryJson): readonly Diagnostic[] {
  const seen = new Map<string, readonly [string, RegistryCellEntry]>();
  return Object.entries(registry.cells)
    .filter(([, cell]) => !cell.retired && Object.keys(cell.messages).length > 0)
    .sort(([a], [b]) => cmpStr(a, b))
    .flatMap(([id, cell]) => {
      const fp = jcsStr({
        msgs: Object.keys(cell.messages).sort(cmpStr),
        state: cell.state_schema === null ? null : schemaShape(cell.state_schema),
      });
      const prev = seen.get(fp);
      if (prev !== undefined && prev[1].supersedes !== id && cell.supersedes !== prev[0]) {
        return [createDiagnostic("E_VERIFY_SCENARIO", `cell ${id} duplicates ${prev[0]} without supersedes`, "cell")];
      }
      seen.set(fp, [id, cell]);
      return [];
    });
}

export const checkSliceBoundaryCore = (filePaths: readonly string[], sliceCell?: string): readonly Diagnostic[] =>
  sliceCell === undefined || sliceCell.length === 0
    ? []
    : filePaths.flatMap((p) => {
        const hit = SLICE_CELL_RE.exec(p);
        return hit !== null && hit[1] !== sliceCell
          ? [createDiagnostic("E_VERIFY_SCOPE", `slice ${sliceCell} excludes ${p}`, "caller")]
          : [];
      });
