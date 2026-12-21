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

const SLICE_CELL_RE = /(?:^|\/)cells\/([^/]+)(?:\.ts|\/.*\.ts)$/;
const isCellEdge = (edge: string): boolean => !edge.startsWith("io.") && !edge.startsWith("topic.");

const SCHEMA_SHAPE_MAP: Readonly<Record<SchemaNode["kind"], (node: SchemaNode) => JcsValue>> = {
  primitive: (n) => (n.kind === "primitive" ? ["p", n.primitive] : null),
  enum: (n) => (n.kind === "enum" ? ["e", [...n.values].sort((a, b) => cmpLex(String(a), String(b)))] : null),
  literal: (n) => (n.kind === "literal" ? ["l", n.value] : null),
  array: (n) => (n.kind === "array" ? ["a", schemaShape(n.items)] : null),
  object: (n) =>
    n.kind === "object"
      ? [
          "o",
          Object.entries(n.properties)
            .sort(([a], [b]) => cmpLex(a, b))
            .map(([k, v]) => [k, schemaShape(v)]),
          [...n.required].sort(cmpLex),
        ]
      : null,
  optional: (n) => (n.kind === "optional" ? ["?", schemaShape(n.inner)] : null),
  nullable: (n) => (n.kind === "nullable" ? ["n", schemaShape(n.inner)] : null),
  io_reply: (n) => (n.kind === "io_reply" ? ["io", n.resource, n.op] : null),
};

export const schemaShape = (node: SchemaNode): JcsValue => SCHEMA_SHAPE_MAP[node.kind](node);

export const checkRefReachabilityCore = (registry: RegistryJson, sliced = false): readonly Diagnostic[] => [
  ...Object.entries(registry.cells).flatMap(([cid, cell]) => [
    ...(sliced
      ? []
      : cell.refs
          .filter((r) => !hasOwn(registry.cells, r.target_cell))
          .map((r) => createDiagnostic("E_VERIFY_SCENARIO", `cell ${cid} ref targets unknown cell ${r.target_cell}`, "cell"))),
    ...(sliced
      ? []
      : cell.outbound_edges
          .filter((edge) => isCellEdge(edge) && !hasOwn(registry.cells, edge))
          .map((edge) => createDiagnostic("E_VERIFY_SCENARIO", `cell ${cid} outbound edge targets unknown cell ${edge}`, "cell"))),
    ...Object.entries(cell.prefetch ?? {})
      .filter(([, p]) => !hasOwn(registry.views, p.view_id))
      .map(([slot, p]) =>
        createDiagnostic("E_VERIFY_VIEW", `cell ${cid} prefetch.${slot} references non-workspace view ${p.view_id}`, "cell"),
      ),
    ...Object.entries(cell.messages).flatMap(([msg, spec]) =>
      Object.entries(spec.prefetch ?? {})
        .filter(([, p]) => !hasOwn(registry.views, p.view_id))
        .map(([slot, p]) =>
          createDiagnostic("E_VERIFY_VIEW", `cell ${cid}.${msg} prefetch.${slot} references non-workspace view ${p.view_id}`, "cell"),
        ),
    ),
  ]),
  ...Object.entries(registry.views).flatMap(([vid, view]) =>
    view.key_cell !== undefined && !hasOwn(registry.cells, view.key_cell)
      ? [createDiagnostic("E_VERIFY_VIEW", `view ${vid} key_cell references unknown cell ${view.key_cell}`, "cell")]
      : [],
  ),
];

export function detectNearDuplicateCellsCore(registry: RegistryJson): readonly Diagnostic[] {
  const seen = new Map<string, readonly [string, RegistryCellEntry]>();
  const diags: Diagnostic[] = [];
  const active = Object.entries(registry.cells)
    .filter(([, cell]) => !cell.retired && Object.keys(cell.messages).length > 0)
    .sort(([a], [b]) => cmpLex(a, b));
  for (const [id, cell] of active) {
    const fp = jcsStr({
      msgs: Object.keys(cell.messages).sort(cmpLex),
      state: cell.state_schema === null ? null : schemaShape(cell.state_schema),
    });
    const prev = seen.get(fp);
    if (prev !== undefined && prev[1].supersedes !== id && cell.supersedes !== prev[0]) {
      diags.push(createDiagnostic("E_VERIFY_SCENARIO", `cell ${id} duplicates ${prev[0]} without supersedes`, "cell"));
      continue;
    }
    seen.set(fp, [id, cell]);
  }
  return diags;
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
