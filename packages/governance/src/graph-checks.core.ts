import {
  type Diagnostic,
  type JcsValue,
  type RegistryCellEntry,
  type RegistryFixtureEntry,
  type RegistryJson,
  type SchemaNode,
  createDiagnostic,
} from "@capcli/protocol";
import { cmpLex, hasOwn } from "@capcli/protocol";
import { jcsStr } from "./contracts-dts.core";

const SLICE_CELL_RE = /(?:^|\/)cells\/([^/]+)\.ts$/;
const isCellEdge = (edge: string): boolean => !edge.startsWith("io.") && !edge.startsWith("topic.");

export const schemaShape = (node: SchemaNode): JcsValue => {
  switch (node.kind) {
    case "primitive":
      return ["p", node.primitive];
    case "enum":
      return ["e", [...node.values].sort((a, b) => cmpLex(String(a), String(b)))];
    case "literal":
      return ["l", node.value];
    case "array":
      return ["a", schemaShape(node.items)];
    case "object":
      return [
        "o",
        Object.entries(node.properties)
          .sort(([a], [b]) => cmpLex(a, b))
          .map(([k, v]) => [k, schemaShape(v)]),
        [...node.required].sort(cmpLex),
      ];
    case "optional":
      return ["?", schemaShape(node.inner)];
    case "nullable":
      return ["n", schemaShape(node.inner)];
    case "io_reply":
      return ["io", node.resource, node.op];
  }
};

export const checkRefReachabilityCore = (registry: RegistryJson): readonly Diagnostic[] => [
  ...Object.entries(registry.cells).flatMap(([cid, cell]) => [
    ...cell.refs
      .filter((r) => !hasOwn(registry.cells, r.target_cell))
      .map((r) => createDiagnostic("E_VERIFY_SCENARIO", `cell ${cid} ref targets unknown cell ${r.target_cell}`, "cell")),
    ...cell.outbound_edges
      .filter((edge) => isCellEdge(edge) && !hasOwn(registry.cells, edge))
      .map((edge) => createDiagnostic("E_VERIFY_SCENARIO", `cell ${cid} outbound edge targets unknown cell ${edge}`, "cell")),
  ]),
  ...Object.entries(registry.views).flatMap(([vid, view]) =>
    view.key_cell !== undefined && !hasOwn(registry.cells, view.key_cell)
      ? [createDiagnostic("E_VERIFY_VIEW", `view ${vid} key_cell references unknown cell ${view.key_cell}`, "cell")]
      : [],
  ),
];

export function detectNearDuplicateCellsCore(registry: RegistryJson): readonly Diagnostic[] {
  const seen = new Map<string, readonly [string, RegistryCellEntry]>();
  return Object.entries(registry.cells)
    .filter(([, cell]) => !cell.retired && Object.keys(cell.messages).length > 0)
    .sort(([a], [b]) => cmpLex(a, b))
    .flatMap(([id, cell]) => {
      const fp = jcsStr({
        msgs: Object.keys(cell.messages).sort(cmpLex),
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

export const goldenFixtureMapCore = (reg: RegistryJson): ReadonlyMap<string, RegistryFixtureEntry> =>
  new Map(
    Object.entries(reg.cells).flatMap(([cid, cell]) =>
      cell.fixtures.filter((f) => f.golden).map((f): readonly [string, RegistryFixtureEntry] => [`${cid}.${f.name}`, f]),
    ),
  );
