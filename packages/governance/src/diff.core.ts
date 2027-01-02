import {
  type ChangeClass,
  DiagCode,
  type Diagnostic,
  type ExternalViewSpec,
  type ModuleManifestEntry,
  type RegistryCellEntry,
  type RegistryJson,
  type RegistryViewColumn,
  type ResourceSpec,
  type RiskCard,
  type SchemaNode,
  canonicalizeJcs,
  cmpLex,
  hasOwn,
  isNullableSchema,
  objectEntries,
  unwrapSchema,
} from "@capcli/protocol";
import { goldenFixtureMapCore } from "./graph.core.js";
import { diagCore, stampOfRegistryCore } from "./modules.core.js";

type ChangeDirection = "tightening" | "loosening" | "same";

export const setDelta = (
  prev: readonly string[],
  next: readonly string[],
): { readonly added: readonly string[]; readonly removed: readonly string[] } => {
  const p = new Set(prev);
  const n = new Set(next);
  return { added: [...n].filter((x) => !p.has(x)).sort(cmpLex), removed: [...p].filter((x) => !n.has(x)).sort(cmpLex) };
};

const classifyEnumChange = (
  p: Extract<SchemaNode, { readonly kind: "enum" }>,
  n: Extract<SchemaNode, { readonly kind: "enum" }>,
): ChangeDirection => {
  const oldVals = new Set(p.values);
  const newVals = new Set(n.values);
  return n.values.some((v) => !oldVals.has(v)) && p.values.every((v) => newVals.has(v)) ? "loosening" : "tightening";
};

const classifyObjectChange = (
  p: Extract<SchemaNode, { readonly kind: "object" }>,
  n: Extract<SchemaNode, { readonly kind: "object" }>,
): ChangeDirection => {
  const pKeys = Object.keys(p.properties);
  const nKeys = Object.keys(n.properties);
  if (pKeys.some((k) => !hasOwn(n.properties, k))) return "tightening";
  const prevReq = new Set(p.required.filter((k) => hasOwn(p.properties, k)));
  const nextReq = new Set(n.required.filter((k) => hasOwn(n.properties, k)));
  let verdict: ChangeDirection =
    nKeys.some((k) => !hasOwn(p.properties, k)) || [...prevReq].some((k) => !nextReq.has(k)) ? "loosening" : "same";
  if (
    [...nextReq].some((k) => {
      const pk = p.properties[k];
      return !prevReq.has(k) && pk !== undefined && unwrapSchema(pk).kind !== "optional";
    })
  )
    verdict = "tightening";
  for (const k of nKeys) {
    const pk = p.properties[k];
    const nk = n.properties[k];
    if (pk === undefined || nk === undefined) continue;
    const sub = classifySchemaChangeCore(pk, nk);
    if (sub === "tightening") return "tightening";
    if (sub === "loosening") verdict = "loosening";
  }
  return verdict;
};

const nullableDirection = (prev: SchemaNode, next: SchemaNode): ChangeDirection | null => {
  if (!isNullableSchema(prev) && isNullableSchema(next)) return "loosening";
  if (isNullableSchema(prev) && !isNullableSchema(next)) return "tightening";
  return null;
};

const classifyPrimitiveChange = (
  p: Extract<SchemaNode, { readonly kind: "primitive" }>,
  n: Extract<SchemaNode, { readonly kind: "primitive" }>,
): ChangeDirection => {
  if (p.primitive === n.primitive) return "same";
  return p.primitive === "int" && n.primitive === "number" ? "loosening" : "tightening";
};

const classifySameKindChange = (p: SchemaNode, n: SchemaNode): ChangeDirection | null => {
  if (p.kind === "enum" && n.kind === "enum") return classifyEnumChange(p, n);
  if (p.kind === "object" && n.kind === "object") return classifyObjectChange(p, n);
  if (p.kind === "array" && n.kind === "array") return classifySchemaChangeCore(p.items, n.items);
  if (p.kind === "primitive" && n.kind === "primitive") return classifyPrimitiveChange(p, n);
  return null;
};

export function classifySchemaChangeCore(prev: SchemaNode, next: SchemaNode): ChangeDirection {
  const nullable = nullableDirection(prev, next);
  if (nullable !== null) return nullable;
  const p = unwrapSchema(prev);
  const n = unwrapSchema(next);
  return classifySameKindChange(p, n) ?? (p.kind === "literal" && n.kind === "literal" && p.value === n.value ? "same" : "tightening");
}

export function diffTransitions(
  label: string,
  pTrans: readonly (readonly [string, string])[],
  nTrans: readonly (readonly [string, string])[],
): { readonly added: readonly string[]; readonly removed: readonly string[] } {
  const delta = setDelta(
    pTrans.map((t) => `${t[0]}->${t[1]}`),
    nTrans.map((t) => `${t[0]}->${t[1]}`),
  );
  return { added: delta.added.map((k) => `+transition:${label}:${k}`), removed: delta.removed.map((k) => `-transition:${label}:${k}`) };
}

export const classifyViewChangeCore = (
  prevCols: readonly RegistryViewColumn[],
  nextCols: readonly RegistryViewColumn[],
): ChangeDirection => {
  const pNames = new Set(prevCols.map((c) => c.name));
  const nNames = new Set(nextCols.map((c) => c.name));
  if ([...pNames].some((k) => !nNames.has(k))) return "tightening";
  if ([...nNames].some((k) => !pNames.has(k))) return "loosening";
  const pMap = new Map(prevCols.map((c) => [c.name, c]));
  return nextCols.some((col) => {
    const p = pMap.get(col.name);
    return (
      p !== undefined &&
      (p.type !== col.type ||
        p.field_class !== col.field_class ||
        Boolean(p.nullable) !== Boolean(col.nullable) ||
        JSON.stringify(p.values ?? null) !== JSON.stringify(col.values ?? null))
    );
  })
    ? "tightening"
    : "same";
};

interface DeltaAcc {
  readonly authority: readonly string[];
  readonly egress: readonly string[];
  readonly loosening: boolean;
  readonly tightening: boolean;
  readonly additiveSurface: boolean;
}

const EMPTY_DELTA: DeltaAcc = { authority: [], egress: [], loosening: false, tightening: false, additiveSurface: false };
const EMPTY_OBJ_SCHEMA: SchemaNode = { kind: "object", properties: {}, required: [], additional_properties: false, meta: {} };
const mergeDelta = (a: DeltaAcc, b: Partial<DeltaAcc>): DeltaAcc => ({
  authority: b.authority ? [...a.authority, ...b.authority] : a.authority,
  egress: b.egress ? [...a.egress, ...b.egress] : a.egress,
  loosening: a.loosening || b.loosening === true,
  tightening: a.tightening || b.tightening === true,
  additiveSurface: a.additiveSurface || b.additiveSurface === true,
});

const diffViews = (prev: RegistryJson | null, next: RegistryJson): DeltaAcc => {
  if (prev === null) {
    return {
      authority: objectEntries(next.cells).flatMap(([cid, c]) => c.required_rights.map((r) => `+right:${cid}:${r}`)),
      egress: Object.keys(next.resources).map((rid) => `+resource:${rid}`),
      loosening: false,
      tightening: false,
      additiveSurface: Object.keys(next.cells).length > 0 || Object.keys(next.resources).length > 0,
    };
  }
  let acc: DeltaAcc = { ...EMPTY_DELTA, additiveSurface: Object.keys(next.views).some((vid) => !hasOwn(prev.views, vid)) };
  for (const vid of Object.keys(prev.views)) {
    const nv = next.views[vid];
    if (nv === undefined) {
      acc = mergeDelta(acc, { tightening: true, authority: [`-view:${vid}`] });
      continue;
    }
    const pv = stampOfRegistryCore(prev, "views", vid);
    const nvStamp = stampOfRegistryCore(next, "views", vid);
    if (pv?.module !== nvStamp?.module || pv?.visibility !== nvStamp?.visibility) {
      acc = mergeDelta(acc, {
        loosening: pv?.visibility === "private" && nvStamp?.visibility !== "private",
        tightening: pv?.visibility !== "private" && nvStamp?.visibility === "private",
        authority: [`view_visibility:${vid}:${pv?.visibility ?? "root"}->${nvStamp?.visibility ?? "root"}`],
      });
    }
    const vc = classifyViewChangeCore(prev.views[vid]?.columns ?? [], nv.columns);
    if (vc === "tightening") acc = mergeDelta(acc, { tightening: true, authority: [`view_tightened:${vid}`] });
    else if (vc === "loosening") acc = mergeDelta(acc, { additiveSurface: true, authority: [`view_added_cols:${vid}`] });
  }
  return acc;
};

const diffHandlerSpec = (
  label: string,
  pSpec: {
    readonly schema: SchemaNode;
    readonly require_clean: boolean;
    readonly transitions?: readonly (readonly [string, string])[] | undefined;
    readonly require_right?: string | undefined;
  },
  nSpec: typeof pSpec,
): DeltaAcc => {
  let acc = EMPTY_DELTA;
  if (canonicalizeJcs(pSpec.schema) !== canonicalizeJcs(nSpec.schema)) {
    const sc = classifySchemaChangeCore(pSpec.schema, nSpec.schema);
    acc = mergeDelta(acc, { tightening: sc === "tightening", loosening: sc === "loosening" });
  }
  if (pSpec.require_clean && !nSpec.require_clean) acc = mergeDelta(acc, { loosening: true, authority: [`taint_relaxed:${label}`] });
  if (!pSpec.require_clean && nSpec.require_clean) acc = mergeDelta(acc, { tightening: true, authority: [`taint_tightened:${label}`] });
  if (pSpec.require_right !== nSpec.require_right) {
    acc = mergeDelta(acc, {
      loosening: pSpec.require_right === undefined,
      tightening: pSpec.require_right !== undefined,
      authority: [`msg_right:${label}:${pSpec.require_right ?? "none"}->${nSpec.require_right ?? "none"}`],
    });
  }
  const td = diffTransitions(label, pSpec.transitions ?? [], nSpec.transitions ?? []);
  return mergeDelta(acc, { loosening: td.added.length > 0, tightening: td.removed.length > 0, authority: [...td.added, ...td.removed] });
};

const cellStateSchemaDelta = (cid: string, pCell: RegistryCellEntry, nCell: RegistryCellEntry): DeltaAcc => {
  if (canonicalizeJcs(pCell.state_schema ?? null) === canonicalizeJcs(nCell.state_schema ?? null)) return EMPTY_DELTA;
  if (nCell.schema_ver === pCell.schema_ver)
    return mergeDelta(EMPTY_DELTA, { loosening: true, authority: [`state_schema_unbumped:${cid}`] });
  const sc = classifySchemaChangeCore(pCell.state_schema ?? EMPTY_OBJ_SCHEMA, nCell.state_schema ?? EMPTY_OBJ_SCHEMA);
  return mergeDelta(EMPTY_DELTA, { tightening: sc === "tightening", loosening: sc === "loosening" });
};

interface SetDelta {
  readonly added: readonly string[];
  readonly removed: readonly string[];
}
const taggedSetTags = (specs: readonly (readonly [SetDelta, string, string])[]): readonly string[] =>
  specs.flatMap(([delta, addedTag, removedTag]) => [
    ...delta.added.map((item) => `${addedTag}${item}`),
    ...delta.removed.map((item) => `${removedTag}${item}`),
  ]);

const cellSetDelta = (cid: string, pCell: RegistryCellEntry, nCell: RegistryCellEntry): DeltaAcc => {
  const md = setDelta(Object.keys(pCell.messages), Object.keys(nCell.messages));
  const sd = setDelta(Object.keys(pCell.subscribes), Object.keys(nCell.subscribes));
  const rd = setDelta(pCell.required_rights, nCell.required_rights);
  return mergeDelta(EMPTY_DELTA, {
    tightening: md.removed.length > 0 || sd.removed.length > 0 || rd.removed.length > 0,
    loosening: rd.added.length > 0,
    additiveSurface: md.added.length > 0 || sd.added.length > 0,
    authority: taggedSetTags([
      [md, `+msg:${cid}.`, `-msg:${cid}.`],
      [sd, `+sub:${cid}.`, `-sub:${cid}.`],
      [rd, `+right:${cid}:`, `-right:${cid}:`],
    ]).filter((tag) => !tag.startsWith("+msg:") && !tag.startsWith("+sub:")),
  });
};

const cellHandlerDelta = (cid: string, pCell: RegistryCellEntry, nCell: RegistryCellEntry): DeltaAcc => {
  let acc = EMPTY_DELTA;
  for (const [msg, nSpec] of objectEntries(nCell.messages).sort(([a], [b]) => cmpLex(a, b))) {
    if (pCell.messages[msg] !== undefined) acc = mergeDelta(acc, diffHandlerSpec(`${cid}.${msg}`, pCell.messages[msg], nSpec));
  }
  for (const [sub, nSub] of objectEntries(nCell.subscribes).sort(([a], [b]) => cmpLex(a, b))) {
    if (pCell.subscribes[sub] !== undefined) acc = mergeDelta(acc, diffHandlerSpec(`${cid}.${sub}`, pCell.subscribes[sub], nSub));
  }
  return acc;
};

const diffCell = (cid: string, pCell: RegistryCellEntry | undefined, nCell: RegistryCellEntry): DeltaAcc => {
  if (pCell === undefined)
    return { ...EMPTY_DELTA, additiveSurface: true, authority: nCell.required_rights.map((r) => `+right:${cid}:${r}`) };
  let acc: DeltaAcc = { ...EMPTY_DELTA, additiveSurface: nCell.schema_ver > pCell.schema_ver };
  if (nCell.schema_ver < pCell.schema_ver)
    acc = mergeDelta(acc, { tightening: true, authority: [`schema_ver_down:${cid}:${pCell.schema_ver}->${nCell.schema_ver}`] });
  if (pCell.module !== nCell.module || pCell.visibility !== nCell.visibility)
    acc = mergeDelta(acc, {
      loosening: pCell.visibility === "private" && nCell.visibility !== "private",
      tightening: pCell.visibility !== "private" && nCell.visibility === "private",
      authority: [`visibility:${cid}:${pCell.visibility ?? "root"}->${nCell.visibility ?? "root"}`],
    });
  if (canonicalizeJcs(pCell.concurrency) !== canonicalizeJcs(nCell.concurrency))
    acc = mergeDelta(acc, { tightening: true, authority: [`concurrency_changed:${cid}`] });
  if (pCell.turn_budget_ceiling !== nCell.turn_budget_ceiling)
    acc = mergeDelta(acc, { tightening: true, authority: [`turn_budget_ceiling:${cid}`] });
  acc = mergeDelta(acc, cellStateSchemaDelta(cid, pCell, nCell));
  acc = mergeDelta(acc, cellSetDelta(cid, pCell, nCell));
  return mergeDelta(acc, cellHandlerDelta(cid, pCell, nCell));
};

const resourceSetDelta = (rid: string, p: ResourceSpec, n: ResourceSpec): DeltaAcc => {
  const od = setDelta(Object.keys(p.operations), Object.keys(n.operations));
  const vd = setDelta(p.vault_refs, n.vault_refs);
  return mergeDelta(EMPTY_DELTA, {
    additiveSurface: od.added.length > 0,
    tightening: od.removed.length > 0 || vd.removed.length > 0,
    loosening: vd.added.length > 0,
    egress: taggedSetTags([
      [od, `+op:${rid}.`, `-op:${rid}.`],
      [vd, "+vault:", "-vault:"],
    ]),
  });
};

const resourceWebhookDelta = (rid: string, p: ResourceSpec, n: ResourceSpec): Partial<DeltaAcc> | null => {
  if (canonicalizeJcs(p.webhook ?? null) === canonicalizeJcs(n.webhook ?? null)) return null;
  if (n.webhook === undefined) return { tightening: true, egress: [`-webhook:${rid}`] };
  return p.webhook === undefined
    ? { loosening: true, egress: [`+webhook:${rid}`] }
    : { tightening: true, egress: [`webhook_changed:${rid}`] };
};

const diffResource = (rid: string, p: ResourceSpec | undefined, n: ResourceSpec | undefined): DeltaAcc => {
  if (p === undefined && n !== undefined)
    return { ...EMPTY_DELTA, additiveSurface: true, egress: [`+resource:${rid}`, ...n.vault_refs.map((v) => `+vault:${v}`)] };
  if (p !== undefined && n === undefined)
    return { ...EMPTY_DELTA, tightening: true, egress: [`-resource:${rid}`, ...p.vault_refs.map((v) => `-vault:${v}`)] };
  if (p === undefined || n === undefined) return EMPTY_DELTA;
  let acc = EMPTY_DELTA;
  if (p.http.base_url_ref !== n.http.base_url_ref)
    acc = mergeDelta(acc, { tightening: true, egress: [`endpoint:${rid}:${p.http.base_url_ref}->${n.http.base_url_ref}`] });
  acc = mergeDelta(acc, resourceSetDelta(rid, p, n));
  const webhook = resourceWebhookDelta(rid, p, n);
  return webhook !== null ? mergeDelta(acc, webhook) : acc;
};

const diffSystemManifest = (prev: RegistryJson | null, next: RegistryJson): DeltaAcc => {
  if (prev === null) return EMPTY_DELTA;
  const authority: string[] = [];
  let loosening = false;
  let tightening = false;
  if (canonicalizeJcs(prev.limits) !== canonicalizeJcs(next.limits)) {
    loosening = true;
    authority.push("system_limits_changed");
  }
  if (prev.blobs.strict_blob_isolation && !next.blobs.strict_blob_isolation) {
    loosening = true;
    authority.push("blob_isolation_disabled");
  } else if (canonicalizeJcs(prev.blobs) !== canonicalizeJcs(next.blobs)) {
    tightening = !prev.blobs.strict_blob_isolation && next.blobs.strict_blob_isolation;
    loosening = !tightening;
    authority.push("blob_policy_changed");
  }
  return { authority, egress: [], loosening, tightening, additiveSurface: false };
};

const externalViewProviders = (registry: RegistryJson | null): readonly string[] =>
  [...new Set(objectEntries(registry?.external_views ?? {}).map(([, spec]) => spec.provider))].sort(cmpLex);

const diffExternalViewSpec = (
  key: string,
  p: ExternalViewSpec,
  n: ExternalViewSpec,
  prev: RegistryJson | null,
  next: RegistryJson,
): DeltaAcc => {
  const pStamp = stampOfRegistryCore(prev, "external_views", key);
  const nStamp = stampOfRegistryCore(next, "external_views", key);
  const authorityShape = (spec: ExternalViewSpec, stamp: typeof pStamp): string =>
    canonicalizeJcs({
      provider: spec.provider,
      view: spec.view,
      module: stamp?.module ?? null,
      visibility: stamp?.visibility ?? null,
      taint_policy: spec.taint_policy,
      params: spec.params,
      row: spec.row,
    });
  if (authorityShape(p, pStamp) === authorityShape(n, nStamp)) return EMPTY_DELTA;
  const paramsChange = classifySchemaChangeCore(p.params, n.params);
  const rowChange = classifySchemaChangeCore(p.row, n.row);
  const loosening = paramsChange === "loosening" || rowChange === "loosening";
  return mergeDelta(EMPTY_DELTA, {
    loosening: loosening || (pStamp?.visibility === "private" && nStamp?.visibility !== "private"),
    tightening:
      paramsChange === "tightening" ||
      rowChange === "tightening" ||
      p.taint_policy !== n.taint_policy ||
      (pStamp?.visibility !== "private" && nStamp?.visibility === "private"),
    authority: [`external_view_changed:${key}`],
  });
};

const diffExternalViews = (prev: RegistryJson | null, next: RegistryJson): DeltaAcc => {
  let acc = EMPTY_DELTA;
  const prevProviders = externalViewProviders(prev);
  const nextProviders = externalViewProviders(next);
  const providerDelta = setDelta(prevProviders, nextProviders);
  acc = mergeDelta(acc, {
    loosening: providerDelta.added.length > 0,
    tightening: providerDelta.removed.length > 0,
    additiveSurface: providerDelta.added.length > 0,
    authority: [
      ...providerDelta.added.map((provider) => `+view_provider:${provider}`),
      ...providerDelta.removed.map((provider) => `-view_provider:${provider}`),
    ],
  });
  const prevViews = prev?.external_views ?? {};
  const nextViews = next.external_views ?? {};
  for (const key of [...new Set([...Object.keys(prevViews), ...Object.keys(nextViews)])].sort(cmpLex)) {
    const p = prevViews[key];
    const n = nextViews[key];
    if (p === undefined && n !== undefined)
      acc = mergeDelta(acc, { additiveSurface: true, loosening: true, authority: [`+external_view:${key}`] });
    else if (p !== undefined && n === undefined) acc = mergeDelta(acc, { tightening: true, authority: [`-external_view:${key}`] });
    else if (p !== undefined && n !== undefined) acc = mergeDelta(acc, diffExternalViewSpec(key, p, n, prev, next));
  }
  return acc;
};

export function analyzeDeltaCore(prev: RegistryJson | null, next: RegistryJson): DeltaAcc {
  let acc = mergeDelta(mergeDelta(diffViews(prev, next), diffSystemManifest(prev, next)), diffExternalViews(prev, next));
  for (const [cid, nCell] of objectEntries(next.cells).sort(([a], [b]) => cmpLex(a, b))) {
    acc = mergeDelta(acc, diffCell(cid, prev?.cells[cid], nCell));
  }
  for (const rid of [...new Set([...Object.keys(prev?.resources ?? {}), ...Object.keys(next.resources)])].sort(cmpLex)) {
    acc = mergeDelta(acc, diffResource(rid, prev?.resources[rid], next.resources[rid]));
  }
  return { ...acc, authority: [...acc.authority].sort(cmpLex), egress: [...acc.egress].sort(cmpLex) };
}

export const diffGoldenNamesCore = (prev: RegistryJson | null, next: RegistryJson): readonly string[] => {
  if (prev === null) return [];
  const nextMap = goldenFixtureMapCore(next);
  return [...goldenFixtureMapCore(prev).entries()]
    .filter(([k, p]) => {
      const n = nextMap.get(k);
      return n === undefined || canonicalizeJcs(p) !== canonicalizeJcs(n);
    })
    .map(([k]) => k)
    .sort(cmpLex);
};

export const checkGoldenDiffCore = (prevRegistry: RegistryJson | null, nextRegistry: RegistryJson): readonly Diagnostic[] =>
  diffGoldenNamesCore(prevRegistry, nextRegistry).map((name) =>
    diagCore(DiagCode.E_APPROVAL_REQUIRED, `golden fixture ${name} modified or removed`, {
      culprit: "caller",
      next_command: "capcli apply",
    }),
  );

export function classifyBundleDiffCore(prevRegistry: RegistryJson | null, nextRegistry: RegistryJson): ChangeClass {
  if (prevRegistry === null) return "additive_surface";
  if (
    objectEntries(prevRegistry.cells).some(
      ([id, prev]) => !hasOwn(nextRegistry.cells, id) || (!prev.retired && nextRegistry.cells[id]?.retired === true),
    )
  )
    return "retire";
  if (checkGoldenDiffCore(prevRegistry, nextRegistry).length > 0) return "golden_edit";
  const delta = analyzeDeltaCore(prevRegistry, nextRegistry);
  if (delta.loosening) return "loosening";
  if (delta.tightening) return "tightening";
  return delta.additiveSurface ? "additive_surface" : "additive_test";
}

export const computeChangedCellIdsCore = (prevRegistry: RegistryJson | null, nextRegistry: RegistryJson): readonly string[] => {
  const prevCells = prevRegistry?.cells ?? {};
  return [...new Set([...Object.keys(prevCells), ...Object.keys(nextRegistry.cells)])].sort(cmpLex).filter((id) => {
    const p = prevCells[id];
    const n = nextRegistry.cells[id];
    return p === undefined || n === undefined || canonicalizeJcs(p) !== canonicalizeJcs(n);
  });
};

interface ModuleGroupingCore {
  readonly declared: boolean;
  readonly ids: ReadonlySet<string>;
  readonly entries: ReadonlyMap<string, ModuleManifestEntry>;
  readonly inconsistent: ReadonlySet<string>;
}

const moduleGroupingOfRegistry = (registry: RegistryJson | null): ModuleGroupingCore => {
  if (registry === null) return { declared: false, ids: new Set(), entries: new Map(), inconsistent: new Set() };
  const cellStamps = objectEntries(registry.cells).flatMap(([id, cell]) =>
    cell.module === undefined ? [] : [{ id, module: cell.module, visibility: cell.visibility }],
  );
  if (registry.modules === undefined)
    return { declared: false, ids: new Set(cellStamps.map((stamp) => stamp.module)), entries: new Map(), inconsistent: new Set() };
  const entries = new Map(registry.modules.map((entry) => [entry.id, entry]));
  const inconsistent = new Set(
    cellStamps
      .filter((stamp) => {
        const declared = entries.get(stamp.module);
        return declared === undefined || (stamp.visibility === "public") !== declared.exports.cells.includes(stamp.id);
      })
      .map((stamp) => stamp.module),
  );
  return { declared: true, ids: new Set([...entries.keys(), ...inconsistent]), entries, inconsistent };
};

const moduleSliceOfRegistry = (registry: RegistryJson | null, moduleId: string): string => {
  if (registry === null) return "null";
  const pick = <T>(kind: "cells" | "views" | "external_views", record: Readonly<Record<string, T>>) =>
    objectEntries(record).filter(([id]) => stampOfRegistryCore(registry, kind, id)?.module === moduleId);
  return canonicalizeJcs({
    cells: pick("cells", registry.cells),
    views: pick("views", registry.views),
    external_views: pick("external_views", registry.external_views ?? {}),
    resources: objectEntries(registry.resources).filter(
      ([id]) => stampOfRegistryCore(registry, "resources", id)?.module === moduleId || id.startsWith(`${moduleId}__`),
    ),
  });
};

const moduleEntryUnchangedCore = (prev: ModuleGroupingCore, next: ModuleGroupingCore, moduleId: string): boolean => {
  if (!prev.declared && !next.declared) return true;
  const prevEntry = prev.entries.get(moduleId);
  const nextEntry = next.entries.get(moduleId);
  return prevEntry !== undefined && nextEntry !== undefined && canonicalizeJcs(prevEntry) === canonicalizeJcs(nextEntry);
};

export const buildSemanticRiskCardCore = (
  prevRegistry: RegistryJson | null,
  nextRegistry: RegistryJson,
  affectedCells: number,
): RiskCard => {
  const delta = analyzeDeltaCore(prevRegistry, nextRegistry);
  const prevGrouping = moduleGroupingOfRegistry(prevRegistry);
  const nextGrouping = moduleGroupingOfRegistry(nextRegistry);
  const moduleIds = [...new Set([...prevGrouping.ids, ...nextGrouping.ids])].sort(cmpLex);
  const unchanged = moduleIds.filter(
    (id) =>
      prevGrouping.ids.has(id) &&
      nextGrouping.ids.has(id) &&
      !prevGrouping.inconsistent.has(id) &&
      !nextGrouping.inconsistent.has(id) &&
      moduleEntryUnchangedCore(prevGrouping, nextGrouping, id) &&
      moduleSliceOfRegistry(prevRegistry, id) === moduleSliceOfRegistry(nextRegistry, id),
  );
  const changed = moduleIds.filter((id) => !unchanged.includes(id));
  return {
    authority_delta: delta.authority,
    egress_delta: delta.egress,
    golden_changed: [...diffGoldenNamesCore(prevRegistry, nextRegistry)],
    affected_cells: affectedCells,
    ...(moduleIds.length > 0 ? { unchanged_modules: unchanged, changed_modules: changed } : {}),
  };
};
