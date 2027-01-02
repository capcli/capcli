import {
  DiagCode,
  type ExternalViewSpec,
  type ModuleManifestEntry,
  type RegistryCellEntry,
  type RegistryJson,
  type RegistryViewColumn,
  type ResourceSpec,
  type SchemaNode,
  type SchemaPrimitiveKind,
  type SourceArchive,
  type SourceArchiveEntry,
  type StagedBundleArtifact,
  type SystemManifest,
  type VaultRef,
  type ViewSpec,
  assertEntityId,
  assertSafeRelativePath,
  canonicalizeJcs,
  cmpLex,
  decodeUtf8,
  failCore,
  fromEntries,
  objectEntries,
  objectValues,
  sortRecord,
  sortRecordEntries,
  utf8Bytes,
} from "@capcli/protocol";
import {
  buildModuleIndexCore,
  entityVisibleCore,
  isPrivateModuleEntityCore,
  qualifiedModuleOfCore,
  stampOfCore,
  stampOfRegistryCore,
} from "./modules.core.js";
import { proveViewEntryWithRefsCore } from "./sql-proof.core.js";

const NON_RUNTIME_FILE_RE = /(?:^|\/)SKILL\.md$/;
const NON_RUNTIME_DIR_RE = /(?:^|\/)scenarios\//;
const INSTANCE_CONFIG_RE = /(?:^|\/)(?:\.capcli-root|instance\.json)$/;
const MODULE_SOURCE_ENTRY_RE = /^modules\/[a-z][a-z0-9_]*\/(?:(?:cells|views|resources|lib|scenarios)\/.+|contracts\/views\/.+)$/;
export const isRuntimeArchiveEntry = (entryPath: string): boolean => {
  if (NON_RUNTIME_FILE_RE.test(entryPath) || NON_RUNTIME_DIR_RE.test(entryPath) || INSTANCE_CONFIG_RE.test(entryPath)) return false;
  if (entryPath.startsWith("modules/")) return MODULE_SOURCE_ENTRY_RE.test(entryPath);
  return true;
};
export const runtimeArchiveEntries = (archive: SourceArchive): readonly SourceArchiveEntry[] =>
  archive.entries.filter((e) => isRuntimeArchiveEntry(e.path));
export interface BundleSeedInput extends Pick<RegistryJson, "cells" | "views" | "resources"> {
  readonly archive: SourceArchive;
  readonly systemManifest: SystemManifest;
  readonly externalViews: NonNullable<RegistryJson["external_views"]>;
  readonly sha256Bytes: (bytes: Uint8Array) => string;
}

type RegistrySeedFields = Pick<BundleSeedInput, "cells" | "views" | "resources" | "externalViews"> & {
  readonly systemManifest: SystemManifest;
};

const sortedModuleEntriesCore = (modules: readonly ModuleManifestEntry[]): readonly ModuleManifestEntry[] =>
  [...modules]
    .sort((a, b) => cmpLex(a.id, b.id))
    .map((entry) => ({
      id: entry.id,
      source: entry.source,
      sha256: entry.sha256,
      exports: {
        cells: [...entry.exports.cells].sort(cmpLex),
        views: [...entry.exports.views].sort(cmpLex),
        external_views: [...entry.exports.external_views].sort(cmpLex),
        resources: [...entry.exports.resources].sort(cmpLex),
      },
    }));

const registrySeedFields = (input: RegistrySeedFields) => ({
  limits: input.systemManifest.limits,
  blobs: input.systemManifest.blobs,
  cells: sortRecord(input.cells),
  views: registryViewsCore(input.views),
  resources: sortRecord(input.resources),
  ...(Object.keys(input.externalViews).length > 0 ? { external_views: sortRecord(input.externalViews) } : {}),
  ...(input.systemManifest.modules !== undefined && input.systemManifest.modules.length > 0
    ? { modules: sortedModuleEntriesCore(input.systemManifest.modules) }
    : {}),
});

export const buildManifestSeedJsonCore = (input: BundleSeedInput): string => {
  const { archive, systemManifest, cells, views, resources, externalViews, sha256Bytes } = input;
  return canonicalizeJcs({
    entries: runtimeArchiveEntries(archive)
      .map((e) => ({ path: assertSafeRelativePath(e.path), sha256: sha256Bytes(e.bytes) }))
      .sort((a, b) => cmpLex(a.path, b.path)),
    ...registrySeedFields({ systemManifest, cells, views, resources, externalViews }),
    ...(systemManifest.view_providers !== undefined && systemManifest.view_providers.length > 0
      ? { view_providers: [...systemManifest.view_providers].sort(cmpLex) }
      : {}),
  });
};
const registryViewEntry = (
  entry: ViewSpec & { readonly canonical_sql?: string | undefined; readonly distinct?: boolean | undefined },
): ViewSpec => {
  const { key_cell, priority_col, params, canonical_sql: _canonical_sql, distinct: _distinct, ...rest } = entry;
  return Object.assign(
    { ...rest },
    key_cell !== undefined ? { key_cell } : {},
    priority_col !== undefined ? { priority_col } : {},
    params !== undefined ? { params } : {},
  );
};
const registryViewsCore = (views: Readonly<Record<string, ViewSpec>>): Readonly<Record<string, ViewSpec>> =>
  fromEntries(sortRecordEntries(views).map(([id, entry]) => [id, registryViewEntry(entry)]));
export const collectVaultRefsCore = (resources: Readonly<Record<string, ResourceSpec>>): readonly VaultRef[] =>
  [...new Set(objectValues(resources).flatMap((r) => r.vault_refs))].sort(cmpLex);
export const emitRegistryJsonCore = (
  bundleSha: string,
  systemManifest: SystemManifest,
  cells: Readonly<Record<string, RegistryCellEntry>>,
  views: Readonly<Record<string, ViewSpec>>,
  resources: Readonly<Record<string, ResourceSpec>>,
  externalViews: Readonly<Record<string, ExternalViewSpec>>,
): RegistryJson => ({
  bundle_sha256: bundleSha,
  ...registrySeedFields({ systemManifest, cells, views, resources, externalViews }),
});

export const assembleStagedBundleCore = (input: {
  readonly bundleSha: string;
  readonly bundleDir: string;
  readonly registry: RegistryJson;
  readonly contractsDts: string;
  readonly cellJsFiles: Readonly<Record<string, Uint8Array>>;
  readonly vaultRefs: readonly VaultRef[];
}): StagedBundleArtifact => {
  const { bundleSha, bundleDir, registry, contractsDts, cellJsFiles, vaultRefs } = input;
  return {
    bundle_sha256: bundleSha,
    bundle_dir: bundleDir,
    registry,
    contracts_dts: contractsDts,
    cell_js_files: sortRecord(cellJsFiles),
    vault_refs: [...new Set(vaultRefs)].sort(cmpLex),
  };
};

export function assertBundleViewsCanonicalCore(bundle: StagedBundleArtifact): void {
  const stateSchemas = fromEntries(
    objectEntries(bundle.registry.cells).flatMap(([id, e]) => (e.state_schema !== null ? ([[id, e.state_schema]] as const) : [])),
  );
  const index = buildModuleIndexCore(bundle.registry.modules);
  for (const [viewId, entry] of objectEntries(bundle.registry.views)) {
    const sqlBytes = bundle.cell_js_files[`views/${viewId}.sql`];
    if (sqlBytes === undefined) failCore(DiagCode.E_VERIFY_VIEW, `view ${viewId} sql missing from bundle`, "cell");
    const { entry: proven, cell_type_refs } = proveViewEntryWithRefsCore(viewId, decodeUtf8(sqlBytes), stateSchemas, entry);
    const owner = stampOfRegistryCore(bundle.registry, "views", viewId)?.module;
    for (const ref of cell_type_refs) {
      const target = bundle.registry.cells[ref];
      if (
        (target !== undefined && target.visibility === "private" && target.module !== owner) ||
        isPrivateModuleEntityCore(index, "cells", ref, owner)
      )
        failCore(DiagCode.E_VERIFY_SCOPE, `view ${viewId} references private module cell_type ${ref}`, "cell");
    }
    if (owner !== undefined && !proven.canonical_sql.includes(":scope_key"))
      failCore(DiagCode.E_VERIFY_SCOPE, `module view ${viewId} must bind :scope_key`, "cell");
    const canonicalBytes = utf8Bytes(proven.canonical_sql);
    if (canonicalBytes.byteLength !== sqlBytes.byteLength || canonicalBytes.some((b, i) => b !== sqlBytes[i]))
      failCore(DiagCode.E_SCHEMA_DRIFT, "bundle view SQL is not in canonical proven form; re-run verify", "engine");
  }
  for (const path of Object.keys(bundle.cell_js_files)) {
    if (path.startsWith("views/") && path.endsWith(".sql") && !Object.hasOwn(bundle.registry.views, path.slice(6, -4)))
      failCore(DiagCode.E_VERIFY_VIEW, `unregistered view sql in bundle: ${path}`, "cell");
  }
}

export function countCodeLoc(text: string): number {
  return text.split("\n").reduce(
    (acc: { readonly count: number; readonly inBlock: boolean }, line) => {
      const t = line.trim();
      if (acc.inBlock) return { count: acc.count, inBlock: !t.includes("*/") };
      if (t.length === 0 || t.startsWith("//")) return acc;
      if (t.startsWith("/*")) return { count: acc.count, inBlock: !t.includes("*/") };
      return { count: acc.count + 1, inBlock: false };
    },
    { count: 0, inBlock: false },
  ).count;
}

export const parseCellPath = (rel: string): { readonly cellId: string; readonly isEntry: boolean } => {
  const sub = rel.slice(6);
  const slash = sub.indexOf("/");
  if (slash === -1) return { cellId: assertEntityId(sub.slice(0, -3), "cell id"), isEntry: true };
  const cellId = assertEntityId(sub.slice(0, slash), "cell id");
  return { cellId, isEntry: sub.slice(slash + 1) === "index.ts" };
};

export const externalViewSourceId = (rel: string): string => assertEntityId(rel.slice("contracts/views/".length, -3), "external view id");

export const isExternalViewSourcePath = (rel: string): boolean =>
  rel.startsWith("contracts/views/") && rel.endsWith(".ts") && !rel.slice("contracts/views/".length).includes("/");

export type ContractsAudience = { readonly kind: "public" } | { readonly kind: "module"; readonly module_id: string };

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
  const index = buildModuleIndexCore(modules ?? registry.modules);
  const cellVisible = (cid: string, cell: RegistryJson["cells"][string]): boolean => {
    if (stampOfCore(index, "cells", cid) !== undefined) return entityVisibleCore(index, audience, "cells", cid);
    if (cell.module === undefined) return true;
    return (audience.kind === "module" && audience.module_id === cell.module) || cell.visibility === "public";
  };
  const sortedCells = sortRecordEntries(registry.cells).filter(([cid, cell]) => cellVisible(cid, cell));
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
    const knownModule = index.by_id.has(owner) || Object.values(registry.cells).some((cell) => cell.module === owner);
    if (!knownModule) return true;
    return audience.kind === "module" && audience.module_id === owner;
  };
  const topicLines = [...topicMap.entries()]
    .filter(([topic]) => topicVisible(topic))
    .sort(([a], [b]) => cmpLex(a, b))
    .map(([topic, types]) => `    readonly ${JSON.stringify(topic)}: ${[...types].sort(cmpLex).join(" | ")};`);
  const resourceVisible = (rid: string): boolean => entityVisibleCore(index, audience, "resources", rid);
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
    .filter(([vid]) => entityVisibleCore(index, audience, "views", vid))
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
    .filter(([key]) => entityVisibleCore(index, audience, "external_views", key))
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
