import {
  DiagCode,
  type Diagnostic,
  type EntityVisibility,
  MODULE_SOURCE_DIRS,
  type ModuleManifestEntry,
  type RegistryJson,
  type SchemaNode,
  cmpLex,
  createCapcliError,
  createDiagnostic,
  isModuleIdCore,
  isModuleIdQualifiedCore,
  objectEntries,
  sha256BytesHexPure,
  utf8Bytes,
} from "@capcli/protocol";

export type ModuleExportKind = "cells" | "views" | "external_views" | "resources";

export interface ModuleDigestEntry {
  readonly rel_path: string;
  readonly bytes: Uint8Array;
}

interface ModulePathClass {
  readonly module_id: string;
  readonly inner_path: string;
  readonly source: boolean;
  readonly excluded: boolean;
}

export function classifyModulePathCore(relPath: string): ModulePathClass | null {
  const segments = relPath.split("/");
  if (segments[0] !== "modules") return null;
  const moduleId = segments[1];
  if (moduleId === undefined || segments.length < 3 || !isModuleIdCore(moduleId)) return null;
  const inner = segments.slice(2).join("/");
  const head = segments[2] ?? "";
  const source =
    (MODULE_SOURCE_DIRS.includes(head) && segments.length > 3) || (head === "contracts" && segments[3] === "views" && segments.length > 4);
  const excluded = head === "extensions" || inner === "tsconfig.json";
  return { module_id: moduleId, inner_path: inner, source, excluded };
}

export function moduleOwnerOfPathCore(relPath: string): string | undefined {
  const segments = relPath.split("/");
  const modulesAt = segments.lastIndexOf("modules");
  if (modulesAt === -1) return undefined;
  const moduleId = segments[modulesAt + 1];
  if (moduleId === undefined || !isModuleIdCore(moduleId)) return undefined;
  if (segments.length < modulesAt + 4) return undefined;
  return moduleId;
}

const normalizeLfBytes = (bytes: Uint8Array): Uint8Array => {
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i] ?? 0;
    if (byte === 0x0d) {
      out.push(0x0a);
      if (bytes[i + 1] === 0x0a) i += 1;
    } else {
      out.push(byte);
    }
  }
  return Uint8Array.from(out);
};

export function computeModuleDigestCore(entries: readonly ModuleDigestEntry[]): string {
  const sorted = [...entries].sort((a, b) => cmpLex(a.rel_path, b.rel_path));
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (const entry of sorted) {
    const body = normalizeLfBytes(entry.bytes);
    const header = utf8Bytes(`${entry.rel_path}\n${body.byteLength}\n`);
    chunks.push(header, body, utf8Bytes("\n"));
    total += header.byteLength + body.byteLength + 1;
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return sha256BytesHexPure(joined);
}

export interface ModuleIndexCore {
  readonly ids: readonly string[];
  readonly by_id: ReadonlyMap<string, ModuleManifestEntry>;
  readonly exports: Readonly<Record<ModuleExportKind, ReadonlySet<string>>>;
}

export function buildModuleIndexCore(modules: readonly ModuleManifestEntry[] | undefined): ModuleIndexCore {
  const list = modules ?? [];
  const collect = (kind: ModuleExportKind): ReadonlySet<string> => new Set(list.flatMap((entry) => [...entry.exports[kind]]));
  return {
    ids: list.map((entry) => entry.id),
    by_id: new Map(list.map((entry) => [entry.id, entry])),
    exports: {
      cells: collect("cells"),
      views: collect("views"),
      external_views: collect("external_views"),
      resources: collect("resources"),
    },
  };
}

export const qualifiedModuleOfCore = (entityId: string): string | undefined =>
  isModuleIdQualifiedCore(entityId) ? entityId.slice(0, entityId.indexOf("__")) : undefined;

export function visibilityOfCore(
  index: ModuleIndexCore,
  kind: ModuleExportKind,
  entityKey: string,
  ownerModule: string | undefined,
): EntityVisibility | undefined {
  if (ownerModule === undefined) return undefined;
  return index.exports[kind].has(entityKey) ? "public" : "private";
}

export function isPrivateModuleEntityCore(
  index: ModuleIndexCore,
  kind: ModuleExportKind,
  entityKey: string,
  callerModule: string | undefined,
): boolean {
  const head = kind === "external_views" ? (entityKey.split(".")[0] ?? "") : entityKey;
  const namespace = qualifiedModuleOfCore(head);
  if (namespace === undefined || !index.by_id.has(namespace)) return false;
  if (index.exports[kind].has(entityKey)) return false;
  return callerModule !== namespace;
}

export const scopeDiagCore = (remedy: string): Diagnostic => createDiagnostic({ code: DiagCode.E_VERIFY_SCOPE, remedy, culprit: "cell" });

const compileDiagCore = (remedy: string): Diagnostic => createDiagnostic({ code: DiagCode.E_VERIFY_COMPILE, remedy, culprit: "cell" });

interface PrefixMessages {
  readonly owner: string;
  readonly root: (namespace: string) => string;
}

const checkQualifiedPrefixCore = (
  index: ModuleIndexCore,
  name: string,
  ownerModule: string | undefined,
  messages: PrefixMessages,
  ownerDiag: (remedy: string) => Diagnostic,
): readonly Diagnostic[] => {
  if (ownerModule !== undefined) return isModuleIdQualifiedCore(name, ownerModule) ? [] : [ownerDiag(messages.owner)];
  const namespace = qualifiedModuleOfCore(name);
  if (namespace !== undefined && index.by_id.has(namespace)) return [scopeDiagCore(messages.root(namespace))];
  return [];
};

export function checkEntityPrefixCore(
  index: ModuleIndexCore,
  kindLabel: string,
  entityId: string,
  ownerModule: string | undefined,
): readonly Diagnostic[] {
  return checkQualifiedPrefixCore(
    index,
    entityId,
    ownerModule,
    {
      owner: `${kindLabel} ${entityId} in module ${ownerModule ?? ""} must be qualified as ${ownerModule ?? ""}__<local>`,
      root: (namespace) => `root ${kindLabel} ${entityId} uses module ${namespace} prefix; move it into modules/${namespace}/ or rename it`,
    },
    compileDiagCore,
  );
}

const NAMESPACE_WILDCARD_RE = /__\*($|\.)/;
const WILDCARD_RIGHTS: readonly string[] = Object.freeze(["*", "emit:*", "view:*", "io:*"]);

const ioReplyResourcesOf = (node: SchemaNode | null): readonly string[] => {
  if (node === null) return [];
  if (node.kind === "io_reply") return [node.resource];
  if (node.kind === "object") return Object.values(node.properties).flatMap((child) => ioReplyResourcesOf(child));
  if (node.kind === "array") return ioReplyResourcesOf(node.items);
  if (node.kind === "optional" || node.kind === "nullable") return ioReplyResourcesOf(node.inner);
  return [];
};

type RegistryCell = RegistryJson["cells"][string];

const cellOf = (registry: RegistryJson, cellId: string): RegistryCell | undefined => registry.cells[cellId];

const cellSchemaIoResources = (cell: RegistryCell): readonly string[] => {
  const handlerSchemas = [...Object.values(cell.messages), ...Object.values(cell.subscribes)].map((spec) => spec.schema);
  const found = [...ioReplyResourcesOf(cell.state_schema), ...handlerSchemas.flatMap((schema) => ioReplyResourcesOf(schema))];
  return [...new Set(found)];
};

const topicOwnerOf = (topic: string): string | undefined => {
  if (!topic.startsWith("topic.")) return undefined;
  const head = topic.slice(6).split(".")[0] ?? "";
  return qualifiedModuleOfCore(head);
};

const checkTopicRefCore = (
  index: ModuleIndexCore,
  label: string,
  topic: string,
  callerModule: string | undefined,
  subscribes: boolean,
): readonly Diagnostic[] => {
  const owner = topicOwnerOf(topic);
  if (owner !== undefined && index.by_id.has(owner)) {
    return callerModule === owner ? [] : [scopeDiagCore(`${label} references private module topic ${topic} of module ${owner}`)];
  }
  if (subscribes && callerModule !== undefined)
    return [scopeDiagCore(`${label} in module ${callerModule} subscribes un-namespaced root topic ${topic}`)];
  if (!subscribes && callerModule !== undefined)
    return [scopeDiagCore(`${label} in module ${callerModule} sends to un-namespaced root topic ${topic}`)];
  return [];
};

const checkRightCore = (index: ModuleIndexCore, cellId: string, callerModule: string | undefined, right: string): readonly Diagnostic[] => {
  const label = `cell ${cellId} required_rights`;
  if (NAMESPACE_WILDCARD_RE.test(right))
    return [scopeDiagCore(`${label} declares namespace wildcard right ${right}; declare explicit entity rights`)];
  if (callerModule !== undefined && WILDCARD_RIGHTS.includes(right))
    return [scopeDiagCore(`${label} in module ${callerModule} declares wildcard right ${right}; declare explicit entity rights`)];
  if (right.startsWith("emit:topic.")) return checkTopicRefCore(index, label, right.slice(5), callerModule, false);
  if (right.startsWith("emit:")) {
    const target = right.slice(5).split(".")[0] ?? "";
    return isPrivateModuleEntityCore(index, "cells", target, callerModule)
      ? [scopeDiagCore(`${label} references private module cell ${target}`)]
      : [];
  }
  if (right.startsWith("view:")) {
    const target = right.slice(5);
    const kind: ModuleExportKind = target.includes(".") ? "external_views" : "views";
    return isPrivateModuleEntityCore(index, kind, target, callerModule)
      ? [scopeDiagCore(`${label} references private module view ${target}`)]
      : [];
  }
  if (right.startsWith("io:")) {
    const target = right.slice(3).split(".")[0] ?? "";
    return isPrivateModuleEntityCore(index, "resources", target, callerModule)
      ? [scopeDiagCore(`${label} references private module resource ${target}`)]
      : [];
  }
  return [];
};

const checkPrefetchCore = (
  index: ModuleIndexCore,
  cellId: string,
  callerModule: string | undefined,
  prefetch: PrefetchMapCore | undefined,
): readonly Diagnostic[] =>
  prefetchSlotsCore(prefetch).flatMap(({ slot, view_id }) =>
    isPrivateModuleEntityCore(index, "views", view_id, callerModule)
      ? [scopeDiagCore(`cell ${cellId} prefetch.${slot} references private module view ${view_id}`)]
      : [],
  );

const checkOutboundEdgeCore = (index: ModuleIndexCore, cellId: string, caller: string | undefined, edge: string): readonly Diagnostic[] => {
  if (edge.startsWith("topic.")) return checkTopicRefCore(index, `cell ${cellId} outbound edge`, edge, caller, false);
  if (isPrivateModuleEntityCore(index, "cells", edge, caller))
    return [scopeDiagCore(`cell ${cellId} outbound edge references private module cell ${edge}`)];
  return [];
};

const checkMessageScopeCore = (
  index: ModuleIndexCore,
  cellId: string,
  caller: string | undefined,
  msg: string,
  spec: RegistryJson["cells"][string]["messages"][string],
): readonly Diagnostic[] => [
  ...(spec.require_right !== undefined && NAMESPACE_WILDCARD_RE.test(spec.require_right)
    ? [scopeDiagCore(`cell ${cellId}.${msg} require_right declares namespace wildcard ${spec.require_right}`)]
    : []),
  ...checkPrefetchCore(index, cellId, caller, spec.prefetch),
];

export type PrefetchMapCore = Readonly<Record<string, { readonly view_id: string }>>;

interface PrefetchSlotCore {
  readonly slot: string;
  readonly view_id: string;
}

export const prefetchSlotsCore = (prefetch: PrefetchMapCore | undefined): readonly PrefetchSlotCore[] =>
  objectEntries(prefetch ?? {}).map(([slot, binding]) => ({ slot, view_id: binding.view_id }));

export function assertNoDiagsCore(diags: readonly Diagnostic[]): void {
  const diag = diags[0];
  if (diag !== undefined) throw createCapcliError({ code: diag.code, remedy: diag.remedy, culprit: "cell" });
}

const checkCellScopeCore = (index: ModuleIndexCore, registry: RegistryJson, cellId: string): readonly Diagnostic[] => {
  const cell = cellOf(registry, cellId);
  if (cell === undefined) return [];
  const caller = cell.module;
  return [
    ...cell.required_rights.flatMap((right) => checkRightCore(index, cellId, caller, right)),
    ...objectEntries(cell.messages).flatMap(([msg, spec]) => checkMessageScopeCore(index, cellId, caller, msg, spec)),
    ...checkPrefetchCore(index, cellId, caller, cell.prefetch),
    ...cell.refs.flatMap((ref) =>
      isPrivateModuleEntityCore(index, "cells", ref.target_cell, caller)
        ? [scopeDiagCore(`cell ${cellId} s.ref references private module cell ${ref.target_cell}`)]
        : [],
    ),
    ...Object.keys(cell.subscribes).flatMap((topic) => checkTopicRefCore(index, `cell ${cellId} subscribes`, topic, caller, true)),
    ...cell.outbound_edges.flatMap((edge) => checkOutboundEdgeCore(index, cellId, caller, edge)),
    ...(cell.supersedes !== undefined && isPrivateModuleEntityCore(index, "cells", cell.supersedes, caller)
      ? [scopeDiagCore(`cell ${cellId} supersedes private module cell ${cell.supersedes}`)]
      : []),
    ...cellSchemaIoResources(cell).flatMap((resource) =>
      isPrivateModuleEntityCore(index, "resources", resource, caller)
        ? [scopeDiagCore(`cell ${cellId} io_reply schema references private module resource ${resource}`)]
        : [],
    ),
  ];
};

const refNameOf = (ref: string, scheme: string): string => ref.slice(scheme.length).split("/")[0] ?? "";

const checkRefPrefixCore = (
  index: ModuleIndexCore,
  label: string,
  ref: string,
  scheme: "endpoint://" | "vault://",
  ownerModule: string | undefined,
): readonly Diagnostic[] => {
  const name = refNameOf(ref, scheme);
  return checkQualifiedPrefixCore(
    index,
    name,
    ownerModule,
    {
      owner: `${label} ${ref} in module ${ownerModule ?? ""} must be qualified as ${scheme}${ownerModule ?? ""}__<local>`,
      root: (namespace) => `root ${label} ${ref} uses module ${namespace} prefix`,
    },
    scopeDiagCore,
  );
};

const checkResourceScopeCore = (
  index: ModuleIndexCore,
  registry: RegistryJson,
  resourceId: string,
  ownerModule: string | undefined,
): readonly Diagnostic[] => {
  const resource = registry.resources[resourceId];
  if (resource === undefined) return [];
  const label = `resource ${resourceId}`;
  const webhook = resource.webhook;
  const webhookRefs = webhook === undefined ? [] : [webhook.vault_ref].flat();
  const targetCell = webhook?.target.split(".")[0] ?? "";
  return [
    ...checkEntityPrefixCore(index, "resource", resourceId, ownerModule),
    ...checkRefPrefixCore(index, label, resource.http.base_url_ref, "endpoint://", ownerModule),
    ...resource.vault_refs.flatMap((ref) => checkRefPrefixCore(index, label, ref, "vault://", ownerModule)),
    ...checkRefPrefixCore(index, label, resource.http.auth.vault_ref, "vault://", ownerModule),
    ...webhookRefs.flatMap((ref) => checkRefPrefixCore(index, label, ref, "vault://", ownerModule)),
    ...(webhook !== undefined && isPrivateModuleEntityCore(index, "cells", targetCell, ownerModule)
      ? [scopeDiagCore(`${label} webhook references private module cell ${targetCell}`)]
      : []),
    ...Object.values(resource.operations).flatMap((op) =>
      [...ioReplyResourcesOf(op.req), ...ioReplyResourcesOf(op.res)].flatMap((nested) =>
        isPrivateModuleEntityCore(index, "resources", nested, ownerModule)
          ? [scopeDiagCore(`${label} io_reply schema references private module resource ${nested}`)]
          : [],
      ),
    ),
  ];
};

export function checkModuleScopeCore(
  index: ModuleIndexCore,
  registry: RegistryJson,
  resourceOwners: Readonly<Record<string, string | undefined>>,
): readonly Diagnostic[] {
  if (index.ids.length === 0) return [];
  return [
    ...Object.keys(registry.cells)
      .sort(cmpLex)
      .flatMap((cellId) => checkCellScopeCore(index, registry, cellId)),
    ...Object.keys(registry.resources)
      .sort(cmpLex)
      .flatMap((resourceId) => checkResourceScopeCore(index, registry, resourceId, resourceOwners[resourceId])),
    ...objectEntries(registry.views).flatMap(([viewId, view]) =>
      view.key_cell !== undefined && isPrivateModuleEntityCore(index, "cells", view.key_cell, view.module)
        ? [scopeDiagCore(`view ${viewId} key_cell references private module cell ${view.key_cell}`)]
        : [],
    ),
  ];
}

export function checkModuleExportsResolveCore(
  index: ModuleIndexCore,
  present: {
    readonly cells: ReadonlySet<string>;
    readonly views: ReadonlySet<string>;
    readonly external_views: ReadonlySet<string>;
    readonly resources: ReadonlySet<string>;
  },
  onlyModule: string | undefined,
): readonly Diagnostic[] {
  const entries = index.ids.filter((id) => onlyModule === undefined || id === onlyModule);
  return entries.flatMap((moduleId) => {
    const entry = index.by_id.get(moduleId);
    if (entry === undefined) return [];
    const kinds: readonly ModuleExportKind[] = ["cells", "views", "external_views", "resources"];
    return kinds.flatMap((kind) =>
      entry.exports[kind]
        .filter((key) => !present[kind].has(key))
        .map((key) => compileDiagCore(`module ${moduleId} exports.${kind} entry ${key} does not resolve to a staged artifact`)),
    );
  });
}

export interface EntityStampCore {
  readonly module: string;
  readonly visibility: EntityVisibility;
}

export function deriveStampCore(
  index: ModuleIndexCore,
  kind: ModuleExportKind,
  entityKey: string,
  ownerModule: string | undefined,
): EntityStampCore | undefined {
  const visibility = visibilityOfCore(index, kind, entityKey, ownerModule);
  if (ownerModule === undefined || visibility === undefined) return undefined;
  return { module: ownerModule, visibility };
}

export function checkSelfDeclaredStampCore(
  label: string,
  declared: { readonly module?: string | undefined; readonly visibility?: EntityVisibility | undefined },
  derived: EntityStampCore | undefined,
): readonly Diagnostic[] {
  if (declared.module === undefined && declared.visibility === undefined) return [];
  if (derived === undefined)
    return [
      compileDiagCore(
        `${label} self-declares module/visibility outside a module; visibility derives solely from system.manifest modules[].exports`,
      ),
    ];
  if (declared.module !== derived.module || declared.visibility !== derived.visibility)
    return [
      compileDiagCore(
        `${label} self-declared module/visibility ${declared.module ?? "none"}/${declared.visibility ?? "none"} contradicts system.manifest modules[].exports ${derived.module}/${derived.visibility}`,
      ),
    ];
  return [];
}
