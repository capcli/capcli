import {
  type ExternalViewSpec,
  type RegistryCellEntry,
  type RegistryJson,
  type ResourceSpec,
  type SchemaNode,
  canonicalizeJcs,
  cmpLex,
  hasOwn,
  objectEntries,
} from "@capcli/protocol";
import { goldenFixtureMapCore } from "./graph-refs.core.js";
import { classifySchemaChangeCore, classifyViewChangeCore, diffTransitions, setDelta } from "./schema-diff.core.js";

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
    const pv = prev.views[vid];
    if (pv !== undefined && (pv.module !== nv.module || pv.visibility !== nv.visibility)) {
      acc = mergeDelta(acc, {
        loosening: pv.visibility === "private" && nv.visibility !== "private",
        tightening: pv.visibility !== "private" && nv.visibility === "private",
        authority: [`view_visibility:${vid}:${pv.visibility ?? "root"}->${nv.visibility ?? "root"}`],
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

type SetDelta = ReturnType<typeof setDelta>;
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

const diffExternalViewSpec = (key: string, p: ExternalViewSpec, n: ExternalViewSpec): DeltaAcc => {
  const authorityShape = (spec: ExternalViewSpec): string =>
    canonicalizeJcs({
      provider: spec.provider,
      view: spec.view,
      module: spec.module ?? null,
      visibility: spec.visibility ?? null,
      taint_policy: spec.taint_policy,
      params: spec.params,
      row: spec.row,
    });
  if (authorityShape(p) === authorityShape(n)) return EMPTY_DELTA;
  const paramsChange = classifySchemaChangeCore(p.params, n.params);
  const rowChange = classifySchemaChangeCore(p.row, n.row);
  const loosening = paramsChange === "loosening" || rowChange === "loosening";
  return mergeDelta(EMPTY_DELTA, {
    loosening: loosening || (p.visibility === "private" && n.visibility !== "private"),
    tightening:
      paramsChange === "tightening" ||
      rowChange === "tightening" ||
      p.taint_policy !== n.taint_policy ||
      (p.visibility !== "private" && n.visibility === "private"),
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
    else if (p !== undefined && n !== undefined) acc = mergeDelta(acc, diffExternalViewSpec(key, p, n));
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
